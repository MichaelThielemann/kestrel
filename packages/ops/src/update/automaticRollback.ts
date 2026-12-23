import { readManifest } from "../backup.ts";
import { readReplica, type ReplicaCheck } from "../beforeStop.ts";
import { describeFailure, messageOf, OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { fixedText, literal } from "../redact.ts";
import { leavesReplicaOpen, MAX_SKEW_MS } from "../replica.ts";
import { isClockRefusal } from "../serverTime.ts";
import type { LossReport } from "../sqlite.ts";
import { checkCutover, guardRollback, newReleaseStart, scopeOf, writtenSince, writtenRows } from "./guard.ts";
import { readUpdateRun } from "./journal.ts";
import { outcomeOf } from "./outcome.ts";
import { previousReleaseStart, startedPrevious } from "./previousStart.ts";
import { stoppedAfterRollback } from "./status.ts";
import { UPDATE_EXIT, type RollbackResult, type UpdateContext, type UpdateOutcome, type UpdatePhase, type UpdateRun, type VerifyResult } from "./types.ts";

/** Why an automatic rollback holds its run instead of going back. */
export interface RollbackHold {
  /** What follows the failure, such as `verification failed (…)`, in the message of the command. */
  reason: OpsError;
  /** `update resume` can go on once the cause is gone, so `update status` names it. */
  resumable: boolean;
}

const UNTOUCHED = fixedText`nothing was rolled back automatically: the release was not stopped and nothing was changed`;

function blocked(ctx: UpdateContext, cause: unknown): RollbackHold {
  const scope = scopeOf(ctx);
  return { reason: new OpsError(fixedText` and the automatic rollback did not begin: ${describeFailure(cause)}; nothing was stopped or changed; update resume ${scope} verifies the release again and rolls it back when that fails and it wrote nothing; update rollback ${scope} rolls it back without that verification`, 1, undefined, { cause }), resumable: true };
}

function unread(ctx: UpdateContext, cause: unknown, running: boolean | null, newest: boolean): RollbackHold {
  const scope = scopeOf(ctx);
  const resumable = running !== false && newest;
  const damaged = newest && cause instanceof OpsError;
  const lasting = cause instanceof OpsError && !leavesReplicaOpen(cause);
  const again = lasting ? fixedText`after a new snapshot of the running app with replication.snapshot, update resume ${scope} verifies the release again` : fixedText`update resume ${scope} verifies the release again once the replica can be read`;
  const unknown = running === null ? literal("whether an instance of the release runs could not be read; while one runs, ") : literal("");
  const rollback = damaged ? literal("asks before it goes back; while the replica cannot be read, it cannot list what is lost, and its safety backup holds no database") : literal("names what is lost as far as that can be read, asks and takes a safety backup before it rolls back");
  const message = fixedText`, and what the new release wrote since its start could not be read: ${describeFailure(cause)}; ${UNTOUCHED}; ${resumable ? fixedText`${unknown}${again}; ` : literal("")}update rollback ${scope} ${rollback}`;
  return { reason: new OpsError(message, 1, undefined, lasting ? {} : { cause }), resumable };
}

/**
 * Decides whether an automatic rollback of deploy run `run` may begin, before anything is stopped. It holds the run when
 * the clock or the cutover backup would refuse the rollback, when the new release wrote anything but login sessions
 * since its start, which the newest generation of the replica shows against the promoted one, and when that cannot be
 * read, whatever the release answers and however many instances run. The result says which of these it is, and names the
 * ways out in the order in which they lose least. Null when the rollback may begin, also for a run whose new release
 * never started.
 */
export async function automaticRollbackHold(ctx: UpdateContext, run: UpdateRun): Promise<RollbackHold | null> {
  const start = newReleaseStart(run);
  if (start === null) return null;
  if (run.cutoverBackup !== null) {
    try {
      const manifest = await readManifest(ctx, run.cutoverBackup);
      if (manifest === null) throw new OpsError(fixedText`the cutover backup ${literal(run.cutoverBackup)} does not exist or is incomplete`, 1, run.cutoverBackup);
      await checkCutover(ctx, manifest);
    } catch (cause) {
      if (cause instanceof Interrupted) throw cause;
      return blocked(ctx, cause);
    }
  }
  let replica: ReplicaCheck;
  try {
    replica = await readReplica(ctx, "rollback");
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    return unread(ctx, cause, await ctx.target.status().then((status) => status.instances > 0, () => null), true);
  }
  if (replica.unreadable !== null) return unread(ctx, replica.unreadable.cause, replica.unreadable.running, true);
  let written: LossReport;
  try {
    written = await writtenSince(ctx, replica.file, start.generation, start.since);
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    return unread(ctx, cause, null, false);
  }
  if (written.identical) return null;
  return { reason: new OpsError(fixedText`, but the new release wrote since its start: ${writtenRows(written)}; ${UNTOUCHED}; update rollback ${scopeOf(ctx)} reports what it discards, asks and takes a safety backup before it rolls back`), resumable: false };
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
  return { verdict: "failed", checks: [{ name: "instance", hard: true, ok: false, detail: failure }], ready: { outcome: "not-ready", status: 0 }, ownGeneration: null };
}

async function heldOrNull(ctx: UpdateContext, failed: FailedRun): Promise<RollbackHold | null> {
  try {
    return await automaticRollbackHold(ctx, failed.known(await readUpdateRun(ctx, ctx.run.id)));
  } catch (error) {
    if (error instanceof Interrupted) throw new Interrupted(error.signal, fixedText`${failed.what}; nothing was rolled back yet, and the new release was not stopped; update resume ${scopeOf(ctx)} continues the run`);
    throw error;
  }
}

async function unfinished(ctx: UpdateContext, failed: FailedRun, run: UpdateRun, cause: unknown, kept: string): Promise<UpdateOutcome> {
  const scope = scopeOf(ctx);
  const lost = literal("what the app saves after a start by hand is lost once the run goes on");
  if (isClockRefusal(cause)) return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`${failed.what}, and the automatic rollback stopped before it changed anything: ${messageOf(cause)}; the app stays stopped, and ${lost}; update resume ${scope} rolls back from a machine whose clock is within ${MAX_SKEW_MS / 1000} s of the store's${run.promoted === null ? fixedText`, update abort ${scope} starts the previous release on the unchanged replica` : literal("")}${kept}`, cause);
  const attempt = await readUpdateRun(ctx, ctx.run.id).catch(() => null);
  const reached = attempt === null ? "none" : previousReleaseStart(attempt);
  const state =
    attempt !== null && reached === "started"
      ? fixedText`the rollback started the previous release, which runs unverified; update resume ${scope} ${startedPrevious(attempt) === null ? literal("runs the rollback again") : literal("verifies it again; once that release is stopped by hand, it runs the whole rollback again, which discards what was saved since, after a question")}`
      : reached === "starting"
        ? fixedText`it was starting the previous release, so the app may run or be stopped (the status of the target shows which); update resume ${scope} continues the rollback: it verifies that release while it runs, and otherwise runs the rollback again`
        : fixedText`the app stays stopped, and ${lost}; update resume ${scope} runs the rollback again`;
  return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`${failed.what}, and the automatic rollback did not finish: ${messageOf(cause)}; ${state}${kept}`, cause);
}

/**
 * Rolls a failed deploy run back without a question and returns the outcome of the command; every automatic rollback goes
 * through it. Once the new release started, it goes back only after it has read that the release wrote nothing but login
 * sessions: {@link automaticRollbackHold} reads that while the release runs, and `guardRollback` in mode `backup` again
 * once it is stopped, and takes a `pre-restore` backup. Otherwise the run is held, without a stop or with the release
 * started again: it reads `halted` and ends with exit 1. Exit 3 once the cutover state is back, with what was discarded
 * and the backup in the message. Exit 1 when the rollback did not finish or had no previous droplet to start, so the app
 * stays stopped.
 */
export async function rollBackAutomatically(ctx: UpdateContext, failed: FailedRun): Promise<UpdateOutcome> {
  const { what, phase } = failed;
  const verdict = failed.verdict ?? failedStart(failed.failure);
  const record = (hold: Pick<RollbackHold, "resumable"> | null): Promise<void> => ctx.journal.record("verify", "done", { phase, verdict: verdict.verdict, checks: verdict.checks, ownGeneration: verdict.ownGeneration, ...(hold === null ? {} : { held: true, ...(hold.resumable ? { resumable: true } : {}) }) });
  const hold = await heldOrNull(ctx, failed);
  if (hold !== null || failed.verdict !== null) await record(hold);
  if (hold !== null) return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`${what}${hold.reason.message}`, hold.reason);
  const run = failed.known(await readUpdateRun(ctx, ctx.run.id));
  const manifest = run.cutoverBackup === null || newReleaseStart(run) === null ? null : await readManifest(ctx, run.cutoverBackup);
  let kept = "";
  if (manifest !== null) {
    const guard = await guardRollback(ctx, run, manifest, "backup");
    if (!guard.ok) {
      const scope = scopeOf(ctx);
      if (guard.runs) await record({ resumable: !guard.wrote });
      const rollback = fixedText`update rollback ${scope} reports what it discards, asks and takes a safety backup before it rolls back`;
      const verifiesAgain = fixedText`update resume ${scope} verifies the release again and rolls it back when that fails and it wrote nothing; ${rollback}`;
      const asks = failed.verdict === null ? rollback : fixedText`update resume ${scope} asks before it discards what the release wrote and takes a safety backup before it rolls back`;
      const next = !guard.runs ? asks : guard.wrote ? rollback : verifiesAgain;
      return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`${what} and the automatic rollback did not begin: ${guard.message}; ${next}`, guard.cause);
    }
    if (guard.backupId !== null) kept = guard.sealed ? fixedText`; it discarded nothing but login sessions, and the pre-restore backup ${literal(guard.backupId)} holds the stopped state` : fixedText`; the stopped replica has no seal and shows nothing that was discarded but login sessions; the pre-restore backup ${literal(guard.backupId)} holds that state`;
  }
  let ended: RollbackResult["ended"];
  try {
    ended = (await ctx.steps.rollback(ctx, run, { kind: "automatic", failure: failed.failure })).ended;
  } catch (cause) {
    return unfinished(ctx, failed, run, cause, kept);
  }
  if (ended === "stopped") return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`${stoppedAfterRollback(ctx, what, run.versions?.from ?? null)}${kept}`);
  return outcomeOf(ctx, UPDATE_EXIT.rolledBack, run.cutoverBackup === null ? fixedText`${what} before its cutover backup; nothing was promoted, and the previous release runs again on the unchanged replica` : fixedText`${what}; rolled back to the cutover state${kept}`);
}
