import { acceptSeal, createBackup, type BackupMode } from "../backup.ts";
import { beforeStop, readReplica, warnUnreadable, type ReplicaCheck } from "../beforeStop.ts";
import { runsBeforeStop, startTarget, stopTarget } from "../context.ts";
import { describeFailure, messageOf, notesOf, OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import type { Manifest } from "../layout.ts";
import { refuseUnfinishedPlacement } from "../placements.ts";
import { confirm } from "../questions.ts";
import { rebuildOnce } from "../rebuilt.ts";
import { fixedLines, fixedText, literal } from "../redact.ts";
import { completeGeneration, readAcknowledgement, stableGenerations, type SealReport } from "../replica.ts";
import { checkClockForPromotion } from "../serverTime.ts";
import { hasAccessChanges, integrityProblem, lossReport, SESSIONS_TABLE, type LossReport } from "../sqlite.ts";
import { cutoverDatabase } from "./cutover.ts";
import { ROLLBACK_GUARD_STEP } from "./journal.ts";
import { startedPrevious, stoppedVersions } from "./previousStart.ts";
import type { UpdateContext, UpdateRun } from "./types.ts";

interface Discard {
  text: string;
  since: number;
  startedOn: string | null;
}

const SESSIONS_END = fixedText`every login session ends; everyone signs in again`;

const isoOf = (at: number): ReturnType<typeof literal> => literal(new Date(at).toISOString());

/** The generation the new release of deploy run `run` started on and when, or null when it never started. */
export function newReleaseStart(run: UpdateRun): { generation: string; since: number } | null {
  const start = run.records.find((r) => r.phase === "deploy" && r.step === "start");
  if (start === undefined || run.promoted === null) return null;
  return { generation: run.promoted.generation, since: typeof start.data.startedAt === "number" ? start.data.startedAt : start.at };
}

function discardOf(run: UpdateRun, manifest: Manifest): Discard | null {
  const previous = startedPrevious(run);
  if (previous !== null) return { text: fixedText`the previous release has run since ${isoOf(previous.startedAt)} on generation ${literal(previous.generation)}, which the rollback of run ${literal(run.runId)} promoted; rolling back again discards what it wrote since then`, since: previous.startedAt, startedOn: previous.generation };
  const accepted = run.records.filter((r) => r.step === "accept" && r.state === "done").at(-1);
  if (accepted !== undefined) return { text: fixedText`run ${literal(run.runId)} was accepted ${isoOf(accepted.at)}; rolling back discards everything written since the cutover backup ${literal(manifest.id)}`, since: manifest.source.lastFrameAt ?? manifest.createdAt, startedOn: null };
  const start = newReleaseStart(run);
  if (start === null) return null;
  return { text: fixedText`the new release of run ${literal(run.runId)} has run since ${isoOf(start.since)} and is not accepted; rolling back discards what it wrote since then`, since: start.since, startedOn: start.generation };
}

/** Compares the database `current` with the generation `startedOn` a release started on at `since`. */
export async function writtenSince(ctx: UpdateContext, current: string, startedOn: string, since: number): Promise<LossReport> {
  const prefix = ctx.env.app.replicaPrefix;
  const placed = (await stableGenerations(ctx.app, prefix, ctx.poll)).find((g) => g.name === startedOn);
  if (placed === undefined) throw new OpsError(`the promoted generation ${startedOn} is not in the replica any more`, 1, `gen/${startedOn}`);
  const start = await rebuildOnce(ctx, await completeGeneration(ctx.app, prefix, placed, ctx.poll));
  return lossReport(current, start.file, since);
}

async function lossSince(ctx: UpdateContext, manifest: Manifest, discard: Discard, current: string): Promise<LossReport | null> {
  try {
    if (discard.startedOn !== null) return await writtenSince(ctx, current, discard.startedOn, discard.since);
    return lossReport(current, await cutoverDatabase(ctx, manifest), discard.since);
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    ctx.out.warn(fixedText`the report on what the rollback discards could not be built: ${describeFailure(cause)}`, notesOf(cause));
    return null;
  }
}

function lossLines(loss: LossReport | null, since: number): string[] {
  if (loss === null) return [fixedText`what the rollback discards cannot be listed, and neither can the access changes`];
  const lines = [fixedText`changes since ${isoOf(since)} that the rollback discards or reverts:`];
  for (const [table, d] of Object.entries(loss.tables)) lines.push(fixedText`  ${table}: ${d.added} newer row(s) dropped, ${d.changed} changed row(s) reverted, ${d.removed} deleted row(s) back`);
  if (loss.auditEntriesAfter > 0) lines.push(fixedText`  audit entries after the cutover: ${loss.auditEntriesAfter}`);
  const a = loss.access;
  lines.push(a.checked ? fixedText`access changes: ${hasAccessChanges(loss) ? literal("") : literal("none")}` : fixedText`access changes not checked: no authn_users table`);
  for (const [label, users] of [["created", a.created], ["deleted", a.deleted], ["deactivated", a.deactivated], ["roles changed", a.rolesChanged], ["second factor reset", a.mfaReset]] as const) if (users.length > 0) lines.push(fixedText`  ${literal(label)}: ${users.join(", ")}`);
  return lines;
}

/** The flags that name the run of `ctx`, for a command a message names. */
export const scopeOf = (ctx: UpdateContext): string => fixedText`--env ${literal(ctx.envName)} --run ${literal(ctx.run.id)}`;

/**
 * How {@link guardRollback} treats what the release wrote since its start: `ask` needs the environment's name as the
 * answer to `rollback-accepted`; `backup`, for a rollback nobody answers for, refuses it, and a replica that cannot be
 * read, and starts the release again.
 */
export type LossMode = "ask" | "backup";

/**
 * What {@link guardRollback} ended with: the `pre-restore` backup it took, null for a run whose new release never
 * started, and whether the replica it stopped was `sealed`; or why it refused, with the hint in `cause`, whether the app
 * `runs` as before, and whether the release `wrote`.
 */
export type GuardResult = { ok: true; backupId: string | null; sealed: boolean } | { ok: false; message: string; cause?: unknown; runs: boolean; wrote: boolean };

async function nameRefusal(ctx: UpdateContext, lines: readonly string[]): Promise<string | null> {
  const given = ctx.answers.answers["rollback-accepted"] ?? (await ctx.answers.prompt?.(fixedText`${fixedLines(lines)}\nType the environment's name to roll back (rollback-accepted): `));
  const name = given?.trim();
  if (name === ctx.envName) return null;
  const env = literal(ctx.envName);
  return name === undefined ? fixedText`stopped: "rollback-accepted" needs the environment's name ${env} as its answer ("rollback-accepted": "${env}" in --answers; --yes does not answer it)` : fixedText`stopped: "rollback-accepted" was answered with "${name}", not the environment's name`;
}

/** Checks while the app runs that a promotion of the cutover backup `manifest` would find a clock it accepts and a sound database. */
export async function checkCutover(ctx: UpdateContext, manifest: Manifest): Promise<void> {
  await checkClockForPromotion(ctx);
  const problem = integrityProblem(await cutoverDatabase(ctx, manifest));
  if (problem !== null) throw new OpsError(`the database of the cutover backup ${manifest.id} ${problem.text}`, 1, manifest.id, { cause: problem.cause });
}

async function checkRollback(ctx: UpdateContext, manifest: Manifest, discard: Discard, mode: LossMode): Promise<ReplicaCheck> {
  await checkCutover(ctx, manifest);
  await refuseUnfinishedPlacement(ctx, await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll));
  const replica = await readReplica(ctx, "rollback");
  if (replica.unreadable === null) return replica;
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
  backup: BackupMode;
  loss: LossReport | null;
  report: boolean;
  open: string | null;
  unreadable: boolean;
}

async function neverOpened(ctx: UpdateContext, run: UpdateRun, seal: SealReport): Promise<boolean> {
  const { promoted } = run;
  return promoted !== null && seal.state === "unsealed" && seal.generation === promoted.generation && seal.listed.segments.length === 0 && (await readAcknowledgement(ctx.app, ctx.env.app.replicaPrefix, promoted)) === "unconfirmed";
}

async function stoppedState(ctx: UpdateContext, run: UpdateRun, manifest: Manifest, discard: Discard, before: ReplicaCheck, stoppedAt: number, mode: LossMode): Promise<StoppedState> {
  let seal: SealReport;
  let file: string;
  let open: string | null = null;
  try {
    seal = await ctx.steps.waitForSeal(ctx, stoppedAt, stoppedVersions(run));
    ({ file } = await rebuildOnce(ctx, seal.listed));
  } catch (cause) {
    if (!(cause instanceof OpsError) || mode === "backup") throw cause;
    if (before.unreadable !== null) return { backup: { kind: "unreadable", reason: messageOf(cause), stoppedAt }, loss: null, report: false, open, unreadable: true };
    ({ seal, file } = before);
    open = fixedText`the replica could not be read again after the stop, so the loss report and the pre-restore backup hold the state rebuilt before it, which ends at ${isoOf(seal.lastFrameAt)}; what the app saved after that can be neither listed nor backed up: ${messageOf(cause)}`;
    ctx.out.warn(open, notesOf(cause));
  }
  if (open === null && before.unreadable === null && !(mode === "backup" && (await neverOpened(ctx, run, seal)))) await acceptSeal(ctx, seal, stoppedAt);
  const loss = await lossSince(ctx, manifest, discard, file);
  return { backup: { kind: "stopped", seal, stoppedAt }, loss, report: loss?.identical !== true || discard.startedOn === null || open !== null, open, unreadable: open !== null };
}

const listed = (parts: readonly string[]): string => parts.reduce((text, part) => (text === "" ? part : fixedText`${text}, ${part}`), "");

/** The tables of `loss` a release wrote to since its start, with the number of rows, leaving out login sessions. */
export function writtenRows(loss: LossReport): string {
  const tables = Object.entries(loss.tables).filter(([table]) => table !== SESSIONS_TABLE);
  return listed(tables.map(([table, d]) => {
    const counts = ([["added", d.added], ["changed", d.changed], ["removed", d.removed]] as const).filter(([, rows]) => rows > 0);
    return fixedText`${table} (${listed(counts.map(([what, rows]) => fixedText`${rows} ${literal(what)}`))})`;
  }));
}

/**
 * Prepares the rollback of deploy run `run` once its new release started, the run was accepted, or its last rollback
 * attempt started the previous release ({@link startedPrevious}). While the app still runs it checks what the rollback
 * needs: {@link checkCutover}, and that the newest generation of the replica can be rebuilt. What fails there leaves the
 * app as it is, and the message ends in `nothing was stopped or changed`. When only the newest generation cannot be
 * rebuilt, mode `ask` asks everything before the stop and nothing after it: `unreadable-current`, then
 * `rollback-accepted`, since what is lost cannot be listed; mode `backup` refuses, since nobody answers.
 *
 * Then it stops the app and waits for the seal, so nothing is written between the report and the stop, and compares the
 * stopped replica with the generation the release it stops started on (the one that attempt promoted, else the one the
 * deploy promoted; the cutover backup after `accept`). When it differs in more than login sessions, mode `ask` prints
 * what the rollback discards and needs the environment's name as the answer to `rollback-accepted`; without it the app
 * is started again and the result names why. Mode `backup` starts the app again and refuses, also when the comparison
 * cannot be made; when the app does not start or is not ready, it takes the backup all the same and names it. A replica
 * without a seal needs the answer to `unsealed-stop`, unless mode `backup` finds that the new release never acknowledged
 * the generation it started on. When the replica can no longer be read after the stop, mode `ask` goes on with the
 * state rebuilt before it and names where that ends, and mode `backup` refuses. A rollback that goes on always has a
 * verified `pre-restore` backup of the stopped app, which holds no database when the replica could be read neither
 * before nor after the stop.
 *
 * Right before the stop it records `ROLLBACK_GUARD_STEP` as started, so a process that ends before the rollback records
 * its own start leaves the run `rolling-back`, which `update rollback` continues; it records the step `done` with the
 * `pre-restore` backup, `skipped` when it ends without a rollback and the app runs (again), and `failed` when it ends
 * without a rollback and the app stays stopped. A run whose new release never started needs none of this.
 */
export async function guardRollback(ctx: UpdateContext, run: UpdateRun, manifest: Manifest, mode: LossMode): Promise<GuardResult> {
  const discard = discardOf(run, manifest);
  if (discard === null) return { ok: true, backupId: null, sealed: false };
  let opened = false;
  let stopping = false;
  let stopped = false;
  let unreadable = false;
  const againHint = fixedText`run update rollback ${scopeOf(ctx)}: it goes back to the cutover state without the replica that cannot be read`;
  const close = async (state: "skipped" | "failed", data: Record<string, unknown>): Promise<void> => {
    if (opened) await ctx.journal.record(ROLLBACK_GUARD_STEP, state, { phase: "rollback", ...data }).catch((cause: unknown) => ctx.out.warn(`the journal entry ${ROLLBACK_GUARD_STEP}-${state} could not be written, so the journal shows the run as rolling back: ${messageOf(cause)}`, notesOf(cause)));
  };
  const end = async (why: string, cause?: unknown, kept?: () => Promise<string>): Promise<GuardResult> => {
    const wrote = kept !== undefined;
    if (stopped) {
      let begun = false;
      const failed = await startTarget(ctx, () => {
        begun = true;
      }).then(() => null, (error: unknown) => ({ error }));
      if (failed === null) {
        await close("skipped", { reason: why });
        return { ok: false, message: fixedText`${why}; the app was started again`, cause, runs: true, wrote };
      }
      const reason = kept === undefined ? why : fixedText`${why}; ${await kept()}`;
      if (begun && mode === "backup") {
        await close("skipped", { reason: why, ready: false });
        return { ok: false, message: fixedText`${reason}; the app was started again and is not ready: ${messageOf(failed.error)}`, cause: cause ?? failed.error, runs: true, wrote };
      }
      const message = fixedText`${reason}; starting the app again failed: ${messageOf(failed.error)}; the app may be down`;
      await close("failed", { reason: why, appStopped: true });
      return { ok: false, message, cause: unreadable ? new OpsError(message, 1, "target", { cause: failed.error, hint: againHint }) : failed.error, runs: false, wrote };
    }
    const runs = !opened || (await ctx.target.status().then((status) => status.state === "started", () => false));
    await close(runs ? "skipped" : "failed", { reason: why, ...(runs ? {} : { appStopped: true }) });
    return { ok: false, message: why, cause, runs, wrote };
  };
  const backUp = async (state: StoppedState): Promise<string> => {
    const { id } = await createBackup(ctx, { kind: "pre-restore", mode: state.backup, pinFor: ctx.run.id });
    ctx.out.info(fixedText`pre-restore backup ${literal(id)} written and verified`);
    return id;
  };
  try {
    const { replica, running } = await beforeStop("the rollback", async () => {
      const checked = await checkRollback(ctx, manifest, discard, mode);
      await ctx.journal.record(ROLLBACK_GUARD_STEP, "started", { phase: "rollback", mode });
      opened = true;
      return { replica: checked, running: await runsBeforeStop(ctx) };
    });
    unreadable = replica.unreadable !== null;
    stopping = true;
    const stop = await stopTarget(ctx, { running, restartHint: unreadable ? againHint : undefined });
    stopped = stop.wasRunning;
    const state = await stoppedState(ctx, run, manifest, discard, replica, stop.stoppedAt, mode);
    unreadable ||= state.unreadable;
    if (state.report && mode === "backup") {
      const why = state.loss === null ? fixedText`what the new release wrote until the stop could not be read` : fixedText`the new release wrote between the check and the stop: ${writtenRows(state.loss)}`;
      return await end(why, undefined, () => backUp(state).then((id) => fixedText`the pre-restore backup ${literal(id)} holds it`, (cause: unknown) => fixedText`the pre-restore backup of it failed: ${messageOf(cause)}`));
    }
    if (state.report && mode === "ask") {
      const lines = [discard.text, ...lossLines(state.loss, discard.since), ...(state.open === null ? [] : [state.open]), SESSIONS_END];
      for (const line of lines) ctx.out.info(line);
      const refusal = replica.unreadable === null ? await nameRefusal(ctx, lines) : null;
      if (refusal !== null) return await end(refusal);
    }
    const backupId = await backUp(state);
    await ctx.journal.record(ROLLBACK_GUARD_STEP, "done", { phase: "rollback", backupId });
    return { ok: true, backupId, sealed: state.backup.kind === "stopped" && state.backup.seal.state === "sealed" };
  } catch (error) {
    return end(stopping ? fixedText`the rollback stopped before it changed the store: ${messageOf(error)}` : messageOf(error), error);
  }
}
