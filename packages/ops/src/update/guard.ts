import { printable } from "@michaelthielemann/kestrel/logger";
import { acceptSeal, createBackup, verifiedText, type BackupMode } from "../backup.ts";
import { beforeStop, readReplica, UNTOUCHED, warnUnreadable, type ReplicaCheck } from "../beforeStop.ts";
import { failureOf, startTarget } from "../context.ts";
import { describeFailure, messageOf, notesOf, OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { parseJsonOrNull, type Manifest } from "../layout.ts";
import { refuseUnfinishedPlacement, unfinishedPlacements } from "../placements.ts";
import { confirm } from "../questions.ts";
import { dropRebuilt, rebuildOnce } from "../rebuilt.ts";
import { fixedLines, fixedText, literal } from "../redact.ts";
import {
  completeGeneration,
  markerKey,
  namedByTimeAlone,
  readAcknowledgement,
  stableGenerations,
  type SealReport,
} from "../replica.ts";
import { checkClockForPromotion } from "../serverTime.ts";
import { hasAccessChanges, integrityProblem, type LossReport } from "../sqlite.ts";
import { prepareStop, stopTarget, type Stopped } from "../stop.ts";
import { lackingRecord, warnLacking } from "../stored.ts";
import { cutoverDatabase, cutoverEntries, recordedConfiguration } from "./cutover.ts";
import { readUpdateRun, ROLLBACK_GUARD_STEP, RUN_STEP } from "./journal.ts";
import { sealedBeforeStops, startedPrevious, stoppedVersions } from "./previousStart.ts";
import { replicaLag, type StartedOn } from "./replicaLag.ts";
import { byHandText, startedByHand, type StartedByHand } from "./startedByHand.ts";
import type { RollbackReason, UpdateContext, UpdateRecord, UpdateRun } from "./types.ts";
import {
  backupHoldsFrom,
  compareWritten,
  discardedText,
  heldText,
  rowsOf,
  writtenRows,
  writtenRowsFrom,
  type BackupHolds,
  type StoppedApp,
  type Written,
} from "./written.ts";

interface Discard {
  text: string;
  since: number;
  startedOn: string | null;
  running: StartedOn | null;
  instanceState: readonly string[];
}

const SESSIONS_END = fixedText`every login session ends; everyone signs in again`;

const isoOf = (at: number): ReturnType<typeof literal> => literal(new Date(at).toISOString());

/** The generation the new release of deploy run `run` started on and when, or null when it never started. */
export function newReleaseStart(run: UpdateRun): { generation: string; since: number } | null {
  const start = run.records.find((r) => r.phase === "deploy" && r.step === "start");
  if (start === undefined || run.promoted === null) return null;
  return {
    generation: run.promoted.generation,
    since: typeof start.data.startedAt === "number" ? start.data.startedAt : start.at,
  };
}

function discardOf(run: UpdateRun, manifest: Manifest): Discard | null {
  const previous = startedPrevious(run);
  if (previous !== null)
    return {
      text: fixedText`the previous release has run since ${isoOf(previous.startedAt)} on generation ${literal(previous.generation)}, which the rollback of run ${literal(run.runId)} promoted; rolling back again discards what it wrote since then`,
      since: previous.startedAt,
      startedOn: previous.generation,
      running: { generation: previous.generation, nonce: previous.nonce },
      instanceState: [],
    };
  const accepted = run.records.filter((r) => r.step === "accept" && r.state === "done").at(-1);
  if (accepted !== undefined)
    return {
      text: fixedText`run ${literal(run.runId)} was accepted ${isoOf(accepted.at)}; rolling back discards everything written since the cutover backup ${literal(manifest.id)}`,
      since: manifest.source.lastFrameAt ?? manifest.createdAt,
      startedOn: null,
      running: run.promoted === null ? null : { generation: run.promoted.generation, nonce: null },
      instanceState: [],
    };
  const start = newReleaseStart(run);
  if (start === null) return null;
  return {
    text: fixedText`the new release of run ${literal(run.runId)} has run since ${isoOf(start.since)} and is not accepted; rolling back discards what it wrote since then`,
    since: start.since,
    startedOn: start.generation,
    running: run.promoted,
    instanceState: run.instanceState,
  };
}

function discardByHand(
  ctx: UpdateContext,
  run: UpdateRun,
  { startedOn, since, placed }: StartedByHand,
): Discard | null {
  if (startedOn === null) return null;
  const kept = placed ? literal("") : fixedText`; update abort ${scopeOf(ctx)} ends the run and keeps it`;
  return {
    text: fixedText`the app was started by hand on generation ${literal(startedOn)} after run ${literal(run.runId)} had stopped it; rolling back discards what it wrote since then${kept}`,
    since,
    startedOn,
    running: { generation: startedOn, nonce: null },
    instanceState: [],
  };
}

/** Compares the database `current` with the generation `startedOn` a release started on at `since`; `instanceState` names the tables of that release that hold only instance state ({@link compareWritten}). */
export async function writtenSince(
  ctx: UpdateContext,
  current: string,
  startedOn: string,
  since: number,
  instanceState: readonly string[],
): Promise<Written> {
  const prefix = ctx.env.app.replicaPrefix;
  const placed = (await stableGenerations(ctx.app, prefix, ctx.poll)).find((g) => g.name === startedOn);
  if (placed === undefined)
    throw new OpsError(`the promoted generation ${startedOn} is not in the replica any more`, 1, `gen/${startedOn}`);
  const start = await rebuildOnce(ctx, await completeGeneration(ctx.app, prefix, placed, ctx.poll));
  return compareWritten(current, start.file, since, instanceState);
}

async function placedCutover(ctx: UpdateContext, run: UpdateRun, generation: string): Promise<boolean> {
  const origin = await ctx.app.get(markerKey(ctx.env.app.replicaPrefix, generation, "origin"));
  const placed: unknown = origin === null ? null : parseJsonOrNull(origin);
  return (
    typeof placed === "object" &&
    placed !== null &&
    Reflect.get(placed, "kind") === "restore" &&
    Reflect.get(placed, "source") === run.cutoverBackup
  );
}

async function cutoverPlacedSince(ctx: UpdateContext, run: UpdateRun, startedOn: string): Promise<boolean> {
  const names = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).map((g) => g.name);
  for (const name of names.slice(names.indexOf(startedOn) + 1)) if (await placedCutover(ctx, run, name)) return true;
  return false;
}

async function lossSince(
  ctx: UpdateContext,
  run: UpdateRun,
  manifest: Manifest,
  discard: Discard,
  current: string,
): Promise<Written | null> {
  try {
    if (
      discard.startedOn !== null &&
      discard.startedOn !== manifest.source.generation &&
      !(await cutoverPlacedSince(ctx, run, discard.startedOn))
    )
      return await writtenSince(ctx, current, discard.startedOn, discard.since, discard.instanceState);
    return compareWritten(current, await cutoverDatabase(ctx, manifest), discard.since, discard.instanceState);
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    ctx.out.warn(
      fixedText`the report on what the rollback discards could not be built: ${describeFailure(cause)}`,
      notesOf(cause),
    );
    return null;
  }
}

function lossLines(loss: LossReport | null, since: number): string[] {
  if (loss === null)
    return [fixedText`what the rollback discards cannot be listed, and neither can the access changes`];
  const lines = [fixedText`changes since ${isoOf(since)} that the rollback discards or reverts:`];
  for (const [table, d] of Object.entries(loss.tables))
    lines.push(
      fixedText`  ${table}: ${d.added} newer row(s) dropped, ${d.changed} changed row(s) reverted, ${d.removed} deleted row(s) back`,
    );
  if (loss.auditEntriesAfter > 0) lines.push(fixedText`  audit entries after the cutover: ${loss.auditEntriesAfter}`);
  const a = loss.access;
  lines.push(
    a.checked
      ? fixedText`access changes: ${hasAccessChanges(loss) ? literal("") : literal("none")}`
      : fixedText`access changes not checked: no authn_users table`,
  );
  for (const [label, users] of [
    ["created", a.created],
    ["deleted", a.deleted],
    ["deactivated", a.deactivated],
    ["roles changed", a.rolesChanged],
    ["second factor reset", a.mfaReset],
  ] as const)
    if (users.length > 0) lines.push(fixedText`  ${literal(label)}: ${users.map(printable).join(", ")}`);
  return lines;
}

/** The flags that name the run of `ctx`, for a command a message names. */
export const scopeOf = (ctx: UpdateContext): string =>
  fixedText`--env ${literal(ctx.envName)} --run ${literal(ctx.run.id)}`;

/**
 * How {@link guardRollback} treats what the release wrote since its start: `ask` needs the environment's name as the
 * answer to `rollback-accepted`; `backup`, for a rollback nobody answers for, refuses it, and a replica that cannot be
 * read, and starts the release again.
 */
export type LossMode = "ask" | "backup";

/**
 * What {@link guardRollback} ended with: the `pre-restore` backup it took, null for a run after whose stop no app
 * ran, and whether it was `neverSynced`: no instance ran and the replica shows no sync of the release since its start;
 * `discarded` ends the message of the finished rollback ({@link discardedText}) and `held` that of one that did not
 * finish ({@link heldText}); both also name the backups of the earlier attempts of the run;
 * or why it refused, with the hint in `cause`, whether the app `runs` as before, and whether the release `wrote`.
 */
export type GuardResult =
  | { ok: true; backupId: string | null; neverSynced: boolean; discarded: string; held: string }
  | { ok: false; message: string; cause?: unknown; runs: boolean; wrote: boolean };

async function nameRefusal(ctx: UpdateContext, lines: readonly string[]): Promise<string | null> {
  const given =
    ctx.answers.answers["rollback-accepted"] ??
    (await ctx.answers.prompt?.(
      fixedText`${fixedLines(lines)}\nType the environment's name to roll back (rollback-accepted): `,
    ));
  const name = given?.trim();
  if (name === ctx.envName) return null;
  const env = literal(ctx.envName);
  return name === undefined
    ? fixedText`stopped: "rollback-accepted" needs the environment's name ${env} as its answer ("rollback-accepted": "${env}" in --answers; --yes does not answer it)`
    : fixedText`stopped: "rollback-accepted" was answered with "${name}", not the environment's name`;
}

/** Checks while the app runs what a rollback of run `run` reads later: a clock the promotion accepts, the database and the lists of the cutover backup `manifest`, and the recorded configuration. */
export async function checkCutover(ctx: UpdateContext, run: UpdateRun, manifest: Manifest): Promise<void> {
  await checkClockForPromotion(ctx);
  const problem = integrityProblem(await cutoverDatabase(ctx, manifest));
  if (problem !== null)
    throw new OpsError(`the database of the cutover backup ${manifest.id} ${problem.text}`, 1, manifest.id, {
      cause: problem.cause,
    });
  for (const list of ["blobs", "site", "derived", "stored"] as const) await cutoverEntries(ctx, manifest, list);
  await recordedConfiguration(ctx, run.runId);
}

async function checkRollback(
  ctx: UpdateContext,
  run: UpdateRun,
  manifest: Manifest,
  discard: Discard,
  mode: LossMode,
): Promise<ReplicaCheck> {
  await checkCutover(ctx, run, manifest);
  await refuseUnfinishedPlacement(ctx, await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll));
  const replica = await readReplica(ctx, "rollback");
  if (replica.unreadable === null) {
    const lag =
      replica.running && discard.running !== null
        ? await replicaLag(ctx, discard.running, { wait: mode === "backup", refuseSealed: mode === "backup" })
        : null;
    if (lag === null) return replica;
    if (lag.cause === null) return { ...replica, running: lag.running ?? replica.running };
    if (mode === "backup") throw lag.cause;
    const question = fixedText`${lag.cause.message}; when the stop leaves no seal, what the replica lacks is lost: it is neither listed nor in the pre-restore backup`;
    if (ctx.answers.answers["stale-replica"] !== undefined) ctx.out.warn(question);
    await confirm(
      ctx.answers,
      "stale-replica",
      question,
      fixedText`take a new snapshot of the running app with replication.snapshot, then run the command again within ${ctx.update.syncWindowSeconds} s`,
    );
    return replica;
  }
  if (mode === "backup") throw replica.unreadable.cause;
  warnUnreadable(ctx, replica.unreadable);
  await confirm(ctx.answers, "unreadable-current", fixedLines(replica.unreadable.lines));
  const lines = [discard.text, ...lossLines(null, discard.since), SESSIONS_END];
  for (const line of lines) ctx.out.info(line);
  const refusal = await nameRefusal(ctx, lines);
  if (refusal !== null) throw new OpsError(refusal, 1, "rollback-accepted");
  return replica;
}

interface StoppedState {
  neverSynced: boolean;
  backup: BackupMode;
  written: Written | null;
  report: boolean;
  open: string | null;
  holds: BackupHolds;
  unreadable: boolean;
}

/** The refusal of a rollback nobody answers for after a stop that left no seal of its own, so the replica does not prove the last state of the release. */
export class UnprovenEnd extends OpsError {}

async function refuseUnsealed(ctx: UpdateContext, seal: SealReport): Promise<void> {
  if (seal.state !== "unsealed") return;
  for (const line of (await ctx.target.stopEvidence?.()) ?? []) ctx.out.warn(line);
  if (seal.seal !== null)
    throw new UnprovenEnd(
      fixedText`the replica still shows the seal of ${isoOf(seal.seal.at)}, which was there before this stop, and the release left no other, so what it saved after that is not known and in no backup`,
      1,
      `gen/${seal.generation}`,
    );
  throw new UnprovenEnd(
    fixedText`the release left no seal when it stopped, so what it saved after its last shipped segment of ${isoOf(seal.lastFrameAt)} is not known and in no backup`,
    1,
    `gen/${seal.generation}`,
  );
}

async function showsNoSync(ctx: UpdateContext, run: UpdateRun, seal: SealReport): Promise<boolean> {
  const { promoted } = run;
  return (
    promoted !== null &&
    seal.state === "unsealed" &&
    seal.generation === promoted.generation &&
    seal.listed.segments.length === 0 &&
    (await readAcknowledgement(ctx.app, ctx.env.app.replicaPrefix, promoted)) === "unconfirmed"
  );
}

function endedInOrder(run: UpdateRun, seal: SealReport): number | null {
  const start = run.records.find((r) => r.phase === "deploy" && r.step === "start");
  if (seal.state !== "unsealed" || seal.seal === null || run.promoted === null || start === undefined) return null;
  const startedByThisCommand = !run.records.some((r) => r.seq > start.seq && r.step === RUN_STEP);
  return startedByThisCommand && seal.generation > run.promoted.generation ? seal.seal.at : null;
}

async function stoppedState(
  ctx: UpdateContext,
  run: UpdateRun,
  manifest: Manifest,
  discard: Discard,
  before: ReplicaCheck,
  { stoppedAt, sealedBefore }: Stopped,
  mode: LossMode,
): Promise<StoppedState> {
  let seal: SealReport;
  let file: string;
  let open: string | null = null;
  try {
    seal = await ctx.steps.waitForSeal(ctx, stoppedAt, stoppedVersions(run), [
      ...sealedBeforeStops(run),
      ...sealedBefore,
    ]);
    ({ file } = await rebuildOnce(ctx, seal.listed, { replaces: mode === "backup" }));
  } catch (cause) {
    if (!(cause instanceof OpsError) || mode === "backup") throw cause;
    if (before.unreadable !== null)
      return {
        neverSynced: false,
        backup: { kind: "unreadable", reason: messageOf(cause), stoppedAt },
        written: null,
        report: false,
        open,
        holds: { state: "none" },
        unreadable: true,
      };
    ({ seal, file } = before);
    open = fixedText`the replica could not be read again after the stop, so the loss report and the pre-restore backup hold the state rebuilt before it, which ends at ${isoOf(seal.lastFrameAt)}; what the app saved after that can be neither listed nor backed up: ${messageOf(cause)}`;
    ctx.out.warn(open, notesOf(cause));
  }
  const ended = mode === "backup" && before.unreadable === null && !before.running;
  const unsynced = ended && (await showsNoSync(ctx, run, seal));
  const inOrderAt = ended ? endedInOrder(run, seal) : null;
  if (open === null && before.unreadable === null && !unsynced && inOrderAt === null)
    await (mode === "backup" ? refuseUnsealed(ctx, seal) : acceptSeal(ctx, seal, stoppedAt));
  const written = await lossSince(ctx, run, manifest, discard, file);
  dropRebuilt(ctx, (rebuilt) => rebuilt.file === file);
  const cause = open !== null ? "unread" : seal.state === "unsealed" ? "unsealed" : null;
  const holds: BackupHolds =
    inOrderAt !== null
      ? { state: "until", since: inOrderAt, cause: "ended" }
      : cause === null
        ? { state: "complete" }
        : { state: "until", since: seal.lastFrameAt, cause };
  return {
    neverSynced: unsynced,
    backup: { kind: "stopped", seal, stoppedAt },
    written,
    report: written === null || written.content.length > 0 || discard.startedOn === null || open !== null,
    open,
    holds,
    unreadable: open !== null,
  };
}

/**
 * Prepares the rollback of deploy run `run` once its new release started, the run was accepted, or its last rollback
 * attempt started the previous release ({@link startedPrevious}). While the app still runs it checks what the rollback
 * needs: {@link checkCutover}, that the newest generation of the replica can be rebuilt, and that the replica of a
 * running release is current ({@link replicaLag}). What fails there leaves the app as it is, and the message ends in
 * `nothing was stopped or changed`. Mode `backup` waits up to `update.syncWindowSeconds` for a replica that is not
 * current and ends when it still is not; mode `ask` waits for nothing and asks `stale-replica`, since a release that
 * saves nothing can look the same. When only the newest generation cannot be rebuilt, mode `ask` asks
 * everything before the stop and nothing after it: `unreadable-current`, then `rollback-accepted`, since what is lost
 * cannot be listed; mode `backup` refuses, since nobody answers.
 *
 * Then it stops the app and waits for the seal, so nothing is written between the report and the stop, and compares the
 * stopped replica with the generation the release it stops started on (the one that attempt promoted, else the one the
 * deploy promoted; the cutover backup after `accept` and once an attempt placed it again). When it differs in stored
 * content ({@link compareWritten}), mode `ask` prints
 * what the rollback discards and needs the environment's name as the answer to `rollback-accepted`; without it the app
 * is started again and the result names why. Mode `backup` starts the app again and refuses, also when the comparison
 * cannot be made; when the app does not start or is not ready, it takes the backup all the same and names it. A replica
 * without a seal needs the answer to `unsealed-stop` in mode `ask`; mode `backup` refuses it, whatever was answered for
 * the stop before the update, with two exceptions, both only when it found no running instance: the replica shows no
 * sync of the new release since its start, or it ends with a seal the new release wrote as it stopped in order and no
 * other command of the run was opened since the deploy started that release. A seal that was there before the stop is
 * no proof after that, since the app can have been started by hand, and such a start shows in neither the journal nor
 * the replica before its first sync. When the replica can no longer be read after the stop, mode `ask` goes on with the
 * state rebuilt before it and names where that ends, and mode `backup` refuses. A rollback that goes on always has a
 * verified `pre-restore` backup of the stopped app, which holds no database when the replica could be read neither
 * before nor after the stop.
 *
 * Right before the stop it records `ROLLBACK_GUARD_STEP` as started, so a process that ends before the rollback records
 * its own start leaves the run `rolling-back`, which `update rollback` continues; it records the step `done` with the
 * `reason` of the rollback that follows, the `pre-restore` backup, what that holds and what the release wrote, after
 * which `update resume` runs that rollback, `skipped` when it ends without a rollback and the app runs (again), and
 * `failed` when it ends without a rollback and the app stays stopped. A run whose new release never started needs none
 * of this, unless the app was started by hand after the run had stopped it ({@link startedByHand}). While the newest
 * generation is a placement the run did not finish, no release starts on it: it refuses when an instance of that app
 * runs or the app saved a generation before that placement, and needs none of this otherwise.
 */
export async function guardRollback(
  ctx: UpdateContext,
  run: UpdateRun,
  manifest: Manifest,
  mode: LossMode,
  reason: RollbackReason,
): Promise<GuardResult> {
  const own = discardOf(run, manifest);
  const hand = own === null ? await startedByHand(ctx, run) : null;
  if (hand !== null && hand.cutOff !== null && !hand.placed)
    return { ok: false, message: byHandText(run, hand), runs: hand.cutOff.state === "runs", wrote: hand.wrote };
  const discard = own ?? (hand === null || hand.cutOff !== null ? null : discardByHand(ctx, run, hand));
  if (discard === null) return { ok: true, backupId: null, neverSynced: false, discarded: "", held: "" };
  let opened = false;
  let stopping = false;
  let stopped = false;
  let unreadable = false;
  const againHint = fixedText`run update rollback ${scopeOf(ctx)}: it goes back to the cutover state without the replica that cannot be read`;
  const close = async (state: "skipped" | "failed", data: Record<string, unknown>): Promise<void> => {
    if (opened)
      await ctx.journal
        .record(ROLLBACK_GUARD_STEP, state, { phase: "rollback", ...data })
        .catch((cause: unknown) =>
          ctx.out.warn(
            `the journal entry ${ROLLBACK_GUARD_STEP}-${state} could not be written, so the journal shows the run as rolling back: ${messageOf(cause)}`,
            notesOf(cause),
          ),
        );
  };
  const end = async (why: string, cause?: unknown, kept?: () => Promise<string>): Promise<GuardResult> => {
    const wrote = kept !== undefined;
    if (stopped) {
      let begun = false;
      const failed = await startTarget(ctx, () => {
        begun = true;
      }).then(
        () => null,
        (error: unknown) => ({ error }),
      );
      if (failed === null) {
        await close("skipped", { reason: why });
        return { ok: false, message: fixedText`${why}; the app was started again`, cause, runs: true, wrote };
      }
      const whole = kept === undefined ? why : fixedText`${why}; ${await kept()}`;
      if (begun && mode === "backup") {
        await close("skipped", { reason: why, ready: false });
        return {
          ok: false,
          message: fixedText`${whole}; the app was started again and is not ready: ${messageOf(failed.error)}`,
          cause: cause ?? failed.error,
          runs: true,
          wrote,
        };
      }
      const message = fixedText`${whole}; starting the app again failed: ${messageOf(failed.error)}; the app may be down`;
      await close("failed", { reason: why, appStopped: true });
      return {
        ok: false,
        message,
        cause: unreadable ? new OpsError(message, 1, "target", { cause: failed.error, hint: againHint }) : failed.error,
        runs: false,
        wrote,
      };
    }
    const runs =
      !opened ||
      (await ctx.target.status().then(
        (status) => status.state === "started",
        () => false,
      ));
    await close(runs ? "skipped" : "failed", { reason: why, ...(runs ? {} : { appStopped: true }) });
    return { ok: false, message: why, cause, runs, wrote };
  };
  const backUp = async (state: StoppedState): Promise<string> => {
    const { id, verification } = await createBackup(ctx, {
      kind: "pre-restore",
      mode: state.backup,
      pinFor: ctx.run.id,
    });
    dropRebuilt(ctx);
    ctx.out.info(fixedText`pre-restore backup ${literal(id)} written and ${literal(verifiedText(verification))}`);
    return id;
  };
  try {
    const { replica, before } = await beforeStop(ctx, "the rollback", async () => {
      warnLacking(ctx, manifest, "the rollback");
      const checked = await checkRollback(ctx, run, manifest, discard, mode);
      await ctx.journal.record(ROLLBACK_GUARD_STEP, "started", { phase: "rollback", mode, ...lackingRecord(manifest) });
      opened = true;
      return { replica: checked, before: await prepareStop(ctx) };
    });
    unreadable = replica.unreadable !== null;
    stopping = true;
    const stop = await stopTarget(ctx, { before, restartHint: unreadable ? againHint : undefined });
    stopped = stop.wasRunning;
    const state = await stoppedState(ctx, run, manifest, discard, replica, stop, mode);
    unreadable ||= state.unreadable;
    if (state.report && mode === "backup") {
      const why =
        state.written === null
          ? fixedText`what the new release wrote until the stop could not be read`
          : fixedText`the new release wrote between the check and the stop: ${rowsOf(state.written.loss, state.written.content)}`;
      return await end(why, undefined, () =>
        backUp(state).then(
          (id) => fixedText`the pre-restore backup ${literal(id)} holds it`,
          (cause: unknown) => fixedText`the pre-restore backup of it failed: ${messageOf(cause)}`,
        ),
      );
    }
    if (state.report && mode === "ask") {
      const lines = [
        discard.text,
        ...lossLines(state.written?.loss ?? null, discard.since),
        ...(state.open === null ? [] : [state.open]),
        SESSIONS_END,
      ];
      for (const line of lines) ctx.out.info(line);
      const refusal = replica.unreadable === null ? await nameRefusal(ctx, lines) : null;
      if (refusal !== null) return await end(refusal);
    }
    const backupId = await backUp(state);
    const generation =
      state.backup.kind === "stopped"
        ? state.backup.seal.generation
        : ((await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).at(-1)?.name ?? null);
    const rows = state.written === null ? null : writtenRows(state.written);
    await ctx.journal.record(ROLLBACK_GUARD_STEP, "done", {
      phase: "rollback",
      ...reasonData(reason),
      backupId,
      generation,
      holds: state.holds,
      rows,
    });
    const attempts = [...stoppedBefore(run.records), { backupId, holds: state.holds, rows }];
    return {
      ok: true,
      backupId,
      neverSynced: state.neverSynced,
      discarded: discardedText(attempts, state.report || rows === null),
      held: heldText(attempts),
    };
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    const untouched = error === caught ? messageOf(error) : fixedText`${messageOf(error)}; ${UNTOUCHED}`;
    return end(
      stopping ? fixedText`the rollback stopped before it changed the store: ${messageOf(error)}` : untouched,
      error,
    );
  }
}

/** `reason` as the journal records it. */
export const reasonData = (reason: RollbackReason): Record<string, string> =>
  reason.kind === "automatic" ? { reason: reason.kind, failure: reason.failure } : { reason: reason.kind };

const finishedGuards = (records: readonly UpdateRecord[]): UpdateRecord[] =>
  records.filter((r) => r.step === ROLLBACK_GUARD_STEP && r.state === "done");

/** Whether a {@link guardRollback} ended `done` since `run` was read, so it already said before the stop what the rollback cannot bring back; false when the journal cannot be read. */
export async function guardedSince(ctx: UpdateContext, run: UpdateRun): Promise<boolean> {
  try {
    return finishedGuards((await readUpdateRun(ctx, run.runId)).records).some((r) => r.seq > run.lastSeq);
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    return false;
  }
}

/**
 * The stopped app as every attempt in `records` to roll back found it, oldest first: what a {@link guardRollback} that
 * ended `done` recorded, and for a verified `pre-restore` backup that no such record names only its id, as after an
 * attempt whose journal holds no such step or that ended right after its backup.
 */
export function stoppedBefore(records: readonly UpdateRecord[]): StoppedApp[] {
  const guards = finishedGuards(records);
  const guarded = new Set(guards.map((r) => r.data.backupId));
  const taken = new Set(
    records
      .filter((r) => r.step === "backup" && r.state === "started" && r.data.kind === "pre-restore")
      .map((r) => r.data.backupId),
  );
  return records.flatMap((r) => {
    const { backupId, holds, rows } = r.data;
    if (typeof backupId !== "string") return [];
    if (guards.includes(r)) return [{ backupId, holds: backupHoldsFrom(holds), rows: writtenRowsFrom(rows) }];
    return r.step === "backup" && r.state === "done" && taken.has(backupId) && !guarded.has(backupId)
      ? [{ backupId, holds: null, rows: null }]
      : [];
  });
}

function onlyFoundStopped(records: readonly UpdateRecord[], since: number): boolean {
  const later = records.filter(
    (r) =>
      r.seq > since &&
      ((r.step === ROLLBACK_GUARD_STEP && r.state === "started") ||
        (r.step === "stop" && typeof r.data.wasRunning === "boolean")),
  );
  return later.every((r, i) => (r.step === "stop" ? !r.data.wasRunning : later[i + 1]?.step === "stop"));
}

/**
 * Whether a stopped app still holds the state the last {@link guardRollback} of run `run` that ended `done` backed up:
 * every later one recorded that it found the app stopped, and the newest generation of the replica is the one that was
 * backed up, or the cutover backup as a rollback placed it since, which no release acknowledged. An app started by hand
 * in between shows as a generation of its own, or, while it shipped nothing, only by the stop of a later guard, and not
 * at all when it was stopped by hand before.
 */
export async function guardStillHolds(ctx: UpdateContext, run: UpdateRun): Promise<boolean> {
  const guard = finishedGuards(run.records).at(-1);
  if (guard === undefined || !onlyFoundStopped(run.records, guard.seq)) return false;
  const prefix = ctx.env.app.replicaPrefix;
  const gens = await stableGenerations(ctx.app, prefix, ctx.poll);
  const newest = gens[gens.length - (await unfinishedPlacements(ctx, gens)).length - 1];
  if (newest === undefined || newest.name === guard.data.generation) return newest !== undefined;
  if (
    !namedByTimeAlone(newest.name) ||
    newest.segments.length > 0 ||
    (await ctx.app.get(markerKey(prefix, newest.name, "applied"))) !== null
  )
    return false;
  return placedCutover(ctx, run, newest.name);
}
