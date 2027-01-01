import { readManifest } from "../backup.ts";
import { readReplica, type ReplicaCheck } from "../beforeStop.ts";
import { failureOf } from "../context.ts";
import { describeFailure, messageOf, OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { fixedText, literal } from "../redact.ts";
import { leavesReplicaOpen, MAX_SKEW_MS } from "../replica.ts";
import { isClockRefusal } from "../serverTime.ts";
import { checkCutover, guardRollback, newReleaseStart, scopeOf, UnprovenEnd, writtenSince } from "./guard.ts";
import { readUpdateRun } from "./journal.ts";
import { outcomeOf } from "./outcome.ts";
import { previousReleaseStart, startedPrevious } from "./previousStart.ts";
import { replicaLag } from "./replicaLag.ts";
import { endedOnlyBy, EndedOnlyByError } from "./startedByHand.ts";
import { stoppedAfterRollback } from "./status.ts";
import {
  UPDATE_EXIT,
  type RollbackResult,
  type UpdateContext,
  type UpdateOutcome,
  type UpdatePhase,
  type UpdateRun,
  type VerifyResult,
} from "./types.ts";
import { rowsOf, type Written } from "./written.ts";

/** Why an automatic rollback holds its run instead of going back. */
export interface RollbackHold {
  /** What follows the failure, such as `verification failed (…)`, in the message of the command. */
  reason: OpsError;
  /** `update resume` can end otherwise than this command, so `update status` names it and not `update rollback`. */
  resumable: boolean;
}

const UNTOUCHED = fixedText`nothing was rolled back automatically: the release was not stopped and nothing was changed`;

const discards = (ctx: UpdateContext): string =>
  fixedText`update rollback ${scopeOf(ctx)} reports what it discards, asks and takes a safety backup before it rolls back`;

const keeps = (ctx: UpdateContext): string =>
  fixedText`update resume ${scopeOf(ctx)} verifies the release again, and once that passes, update accept ${scopeOf(ctx)} keeps what it wrote`;

const unprovenNext = (ctx: UpdateContext): string =>
  fixedText`anything saved after that time and before the stop is lost either way; update rollback ${scopeOf(ctx)} asks before it discards what was written since, also "unsealed-stop" when its stop leaves no seal again, and takes a safety backup before it rolls back; update resume ${scopeOf(ctx)} helps when the release starts now and stays up: it verifies the release again, and once that passes, update accept ${scopeOf(ctx)} keeps what it wrote`;

function blocked(ctx: UpdateContext, cause: unknown): RollbackHold {
  const scope = scopeOf(ctx);
  return {
    reason: new OpsError(
      fixedText` and the automatic rollback did not begin: ${describeFailure(cause)}; nothing was stopped or changed; once the cause is gone, update resume ${scope} verifies the release again and rolls it back when that fails and it wrote nothing, and update rollback ${scope} rolls it back without that verification`,
      1,
      undefined,
      { cause },
    ),
    resumable: true,
  };
}

type Unread = "newest" | "promoted" | "lag";

function unread(ctx: UpdateContext, cause: unknown, running: boolean | null, what: Unread): RollbackHold {
  const scope = scopeOf(ctx);
  const resumable = running !== false;
  const damaged = what === "newest" && cause instanceof OpsError;
  const lasting = what === "lag" || (cause instanceof OpsError && !leavesReplicaOpen(cause));
  const first = !lasting
    ? literal("once the replica can be read, ")
    : what === "promoted"
      ? literal("")
      : literal("after a new snapshot of the running app with replication.snapshot, ");
  const unknown =
    running === null
      ? literal("whether an instance of the release runs could not be read; while one runs, ")
      : literal("");
  const rollback = damaged
    ? fixedText`update rollback ${scope} asks before it goes back; while the replica cannot be read, it cannot list what is lost, and its safety backup holds no database`
    : what === "lag"
      ? fixedText`${discards(ctx)}; what never reached the replica is neither listed nor in the backup`
      : fixedText`update rollback ${scope} names what is lost as far as that can be read, asks and takes a safety backup before it rolls back`;
  const message = fixedText`, and what the new release wrote since its start could not be read: ${describeFailure(cause)}; ${UNTOUCHED}; ${resumable ? fixedText`${unknown}${first}${keeps(ctx)}; ` : literal("")}${rollback}`;
  return { reason: new OpsError(message, 1, undefined, lasting ? {} : { cause }), resumable };
}

async function writtenNow(
  ctx: UpdateContext,
  start: { generation: string; since: number },
  instanceState: readonly string[],
): Promise<{ hold: RollbackHold } | { hold: null; running: boolean }> {
  let replica: ReplicaCheck;
  try {
    replica = await readReplica(ctx, "rollback", { replaces: true });
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    return {
      hold: unread(
        ctx,
        cause,
        await ctx.target.status().then(
          (status) => status.instances > 0,
          () => null,
        ),
        "newest",
      ),
    };
  }
  if (replica.unreadable !== null)
    return { hold: unread(ctx, replica.unreadable.cause, replica.unreadable.running, "newest") };
  const { running } = replica;
  let written: Written;
  try {
    written = await writtenSince(ctx, replica.file, start.generation, start.since, instanceState);
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    return { hold: unread(ctx, cause, running, "promoted") };
  }
  if (written.content.length === 0) return { hold: null, running };
  return {
    hold: {
      reason: new OpsError(
        fixedText`, but the new release wrote since its start: ${rowsOf(written.loss, written.content)}; ${UNTOUCHED}; ${running ? literal("") : literal("once an instance of the release runs again, ")}${keeps(ctx)}; ${discards(ctx)}`,
      ),
      resumable: true,
    },
  };
}

/**
 * Decides whether an automatic rollback of deploy run `run` may begin, before anything is stopped. It holds the run
 * when the clock, the cutover backup or the recorded configuration would refuse the rollback, when the new release
 * wrote stored content since its start ({@link writtenSince}), which the newest generation of the replica shows against
 * the promoted one, and when that cannot be read, whatever the release answers. The replica of a running release counts
 * as read only once it is current ({@link replicaLag}); a release that shows no sync for longer than
 * `update.syncWindowSeconds` is held therefore. The result says which of these it is, and names the ways out in the
 * order in which they lose least. Null when the rollback may begin, also for a run whose new release never started.
 */
export async function automaticRollbackHold(ctx: UpdateContext, run: UpdateRun): Promise<RollbackHold | null> {
  const start = newReleaseStart(run);
  if (start === null) return null;
  if (run.cutoverBackup !== null) {
    try {
      const manifest = await readManifest(ctx, run.cutoverBackup);
      if (manifest === null)
        throw new OpsError(
          fixedText`the cutover backup ${literal(run.cutoverBackup)} does not exist or is incomplete`,
          1,
          run.cutoverBackup,
        );
      await checkCutover(ctx, run, manifest);
    } catch (cause) {
      if (cause instanceof Interrupted) throw cause;
      return blocked(ctx, cause);
    }
  }
  const first = await writtenNow(ctx, start, run.instanceState);
  if (first.hold !== null || !first.running || run.promoted === null) return first.hold;
  try {
    const lag = await replicaLag(ctx, run.promoted, { wait: true, refuseSealed: true });
    if (lag.cause !== null) return unread(ctx, lag.cause, lag.running, "lag");
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    return unread(ctx, cause, null, "newest");
  }
  return (await writtenNow(ctx, start, run.instanceState)).hold;
}

/** A deploy run that failed after its stop, as {@link rollBackAutomatically} takes it. */
export interface FailedRun {
  phase: UpdatePhase;
  /** What failed, as the message of the outcome begins. */
  what: string;
  /** The failure the rollback records as its reason. */
  failure: string;
  /** The verification that failed, which is recorded; null when a step failed before the verification had a verdict. */
  verdict: VerifyResult | null;
  /** Fills in what the caller knows of the run and its journal listing may not show yet. */
  known: (run: UpdateRun) => UpdateRun;
}

/** The verdict of a verification that a failed start or a failed step stands in for. */
export function failedStart(failure: string): VerifyResult {
  return {
    verdict: "failed",
    checks: [{ name: "instance", hard: true, ok: false, detail: failure }],
    ready: { outcome: "not-ready", status: 0 },
    ownGeneration: null,
  };
}

function neverSynced(backupId: string): string {
  return fixedText`; no instance ran and the replica shows no sync of the release since its start: what it saved before its first sync is in no backup, and the pre-restore backup ${literal(backupId)} holds the state it started on`;
}

async function heldOrNull(ctx: UpdateContext, failed: FailedRun): Promise<RollbackHold | null> {
  let release = "";
  try {
    const run = failed.known(await readUpdateRun(ctx, ctx.run.id));
    if (newReleaseStart(run) !== null) release = ", and the new release was not stopped";
    const hold = await automaticRollbackHold(ctx, run);
    const interrupted = hold === null ? null : await ctx.interrupt?.arrived();
    if (interrupted) throw interrupted;
    return hold;
  } catch (error) {
    if (error instanceof Interrupted)
      throw new Interrupted(
        error.signal,
        fixedText`${failed.what}; nothing was rolled back yet${literal(release)}; update resume ${scopeOf(ctx)} continues the run`,
      );
    throw error;
  }
}

async function unfinished(
  ctx: UpdateContext,
  failed: FailedRun,
  run: UpdateRun,
  cause: unknown,
  held: string,
): Promise<UpdateOutcome> {
  const scope = scopeOf(ctx);
  const lost = literal("once the run goes on, it asks before it discards what the app saves after a start by hand");
  if (isClockRefusal(cause)) {
    const next =
      cause.element === "clock"
        ? fixedText`rolls back from a machine whose clock is within ${MAX_SKEW_MS / 1000} s of the store's`
        : literal("runs the rollback again once the hint is followed");
    return outcomeOf(
      ctx,
      UPDATE_EXIT.refused,
      fixedText`${failed.what}, and the automatic rollback stopped before it changed anything: ${messageOf(cause)}; the app stays stopped, and ${lost}; update resume ${scope} ${next}${run.promoted === null ? fixedText`, update abort ${scope} starts the previous release on the unchanged replica` : literal("")}${held}`,
      cause,
    );
  }
  if (cause instanceof EndedOnlyByError)
    return outcomeOf(
      ctx,
      UPDATE_EXIT.refused,
      fixedText`${failed.what}, and the automatic rollback stopped the app and did not finish: ${messageOf(cause)}${held}`,
      cause,
    );
  const attempt = await readUpdateRun(ctx, ctx.run.id).catch(() => null);
  const reached = attempt === null ? "none" : previousReleaseStart(attempt);
  const state =
    attempt !== null && reached === "started"
      ? fixedText`the rollback started the previous release, which runs unverified; update resume ${scope} ${startedPrevious(attempt) === null ? literal("runs the rollback again") : literal("verifies it again; once that release is stopped by hand, it runs the whole rollback again, which discards what was saved since, after a question")}`
      : reached === "starting"
        ? fixedText`it was starting the previous release, so the app may run or be stopped (the status of the target shows which); update resume ${scope} continues the rollback: it verifies that release while it runs, and otherwise runs the rollback again`
        : fixedText`the app stays stopped, and ${lost}; update resume ${scope} runs the rollback again`;
  return outcomeOf(
    ctx,
    UPDATE_EXIT.refused,
    fixedText`${failed.what}, and the automatic rollback did not finish: ${messageOf(cause)}; ${state}${held}`,
    cause,
  );
}

/**
 * Rolls a failed deploy run back without a question and returns the outcome of the command; every automatic rollback goes
 * through it. Once the new release started, it goes back only after it has read that the release wrote no stored
 * content: {@link automaticRollbackHold} reads that while the release runs, and `guardRollback` in mode `backup` again
 * once it is stopped, and takes a `pre-restore` backup. Otherwise the run is held, without a stop or with the release
 * started again: it reads `halted` and ends with exit 1. Exit 3 once the cutover state is back, with what was discarded
 * and the backup in the message. Exit 1 when the rollback did not finish or had no previous droplet to start, so the app
 * stays stopped, and when it did not begin because the app was started by hand ({@link endedOnlyBy}).
 */
export async function rollBackAutomatically(ctx: UpdateContext, failed: FailedRun): Promise<UpdateOutcome> {
  const { what, phase } = failed;
  const verdict = failed.verdict ?? failedStart(failed.failure);
  const record = (hold: Pick<RollbackHold, "resumable"> | null): Promise<void> =>
    ctx.journal.record("verify", "done", {
      phase,
      verdict: verdict.verdict,
      checks: verdict.checks,
      ownGeneration: verdict.ownGeneration,
      ...(hold === null ? {} : { held: true, ...(hold.resumable ? { resumable: true } : {}) }),
    });
  const hold = await heldOrNull(ctx, failed);
  if (hold !== null || failed.verdict !== null) await record(hold);
  if (hold !== null) return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`${what}${hold.reason.message}`, hold.reason);
  const run = failed.known(await readUpdateRun(ctx, ctx.run.id));
  const manifest =
    run.cutoverBackup === null || newReleaseStart(run) === null ? null : await readManifest(ctx, run.cutoverBackup);
  let kept = "";
  let held = "";
  if (manifest !== null) {
    const guard = await guardRollback(ctx, run, manifest, "backup", { kind: "automatic", failure: failed.failure });
    if (!guard.ok) {
      const scope = scopeOf(ctx);
      const unproven = guard.cause instanceof UnprovenEnd;
      if (guard.runs) await record({ resumable: !unproven });
      const next = !guard.runs
        ? failed.verdict === null
          ? discards(ctx)
          : fixedText`update resume ${scope} asks before it discards what the release wrote and takes a safety backup before it rolls back`
        : unproven
          ? unprovenNext(ctx)
          : fixedText`${guard.wrote ? keeps(ctx) : fixedText`update resume ${scope} verifies the release again and rolls it back when that fails and it wrote nothing`}; ${discards(ctx)}`;
      return outcomeOf(
        ctx,
        UPDATE_EXIT.refused,
        fixedText`${what} and the automatic rollback did not begin: ${guard.message}; ${next}`,
        guard.cause,
      );
    }
    ({ discarded: kept, held } = guard);
    if (guard.backupId !== null && guard.neverSynced) kept = held = neverSynced(guard.backupId);
  }
  let ended: RollbackResult["ended"];
  try {
    const ends = await endedOnlyBy(ctx, run);
    if (ends !== null)
      return await outcomeOf(
        ctx,
        UPDATE_EXIT.refused,
        fixedText`${what}, and the automatic rollback did not begin: ${ends.text}`,
      );
    ended = (await ctx.steps.rollback(ctx, run, { kind: "automatic", failure: failed.failure })).ended;
  } catch (caught) {
    return unfinished(ctx, failed, run, await failureOf(ctx, caught), held);
  }
  if (ended === "stopped")
    return outcomeOf(
      ctx,
      UPDATE_EXIT.refused,
      fixedText`${stoppedAfterRollback(ctx, what, run.versions?.from ?? null)}${kept}`,
    );
  return outcomeOf(
    ctx,
    UPDATE_EXIT.rolledBack,
    run.cutoverBackup === null
      ? fixedText`${what} before its cutover backup; nothing was promoted, and the previous release runs again on the unchanged replica`
      : fixedText`${what}; rolled back to the cutover state${kept}`,
  );
}
