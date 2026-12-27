import { failureOf, type OpsContext } from "./context.ts";
import { describeFailure, messageOf, notesOf, OpsError, type FailureNotes } from "./errors.ts";
import { Interrupted } from "./interrupt.ts";
import { refuseUnfinishedPlacement, unfinishedPlacements } from "./placements.ts";
import { confirm } from "./questions.ts";
import { rebuildOnce, type RebuildOptions } from "./rebuilt.ts";
import { fixedLines, fixedText, literal } from "./redact.ts";
import { completeGeneration, leavesReplicaOpen, noGeneration, stableGenerations, type SealReport } from "./replica.ts";
import { checkClockForPromotion } from "./serverTime.ts";
import { integrityProblem } from "./sqlite.ts";

/** What a command that ends before it stops the app left behind. */
export const UNTOUCHED = fixedText`nothing was stopped or changed`;

/** Runs what the command `what` names needs before it stops the app; when that fails or a signal ends it, the error adds `state`. */
export async function beforeStop<T>(
  ctx: OpsContext,
  what: string,
  work: () => Promise<T>,
  state: string = UNTOUCHED,
): Promise<T> {
  try {
    return await work();
  } catch (caught) {
    const cause = await failureOf(ctx, caught);
    if (cause instanceof Interrupted) throw new Interrupted(cause.signal, state);
    const known = cause instanceof OpsError ? cause : undefined;
    throw new OpsError(fixedText`${describeFailure(cause, what)}; ${state}`, known?.exitCode ?? 1, known?.element, {
      backupId: known?.backupId,
      cause,
    });
  }
}

/** The refusal of a target that takes neither a promoted generation nor a database file. */
export function noTransport(ctx: OpsContext): OpsError {
  return new OpsError(
    `the target adapter ${ctx.env.target.adapter} can take neither a promoted generation nor a database file`,
    2,
    "target",
    { hint: fixedText`use a target adapter with the transport "promote" or with installDatabase` },
  );
}

/** Refuses what the placement of the restored database would refuse once the app is stopped: a target that takes none ({@link noTransport}), and for a promotion what {@link checkClockForPromotion} refuses. */
export async function checkTransport(ctx: OpsContext): Promise<void> {
  if (ctx.target.transport === "promote") await checkClockForPromotion(ctx);
  else if (!ctx.target.installDatabase) throw noTransport(ctx);
}

/** Asks `unreadable-current` and, in `production`, `access-changes`, for a restore over a database nobody can read, which `lines` describe. */
export async function confirmUnreadable(ctx: OpsContext, lines: readonly string[]): Promise<void> {
  await confirm(ctx.answers, "unreadable-current", fixedLines(lines));
  if (ctx.env.production)
    await confirm(
      ctx.answers,
      "access-changes",
      fixedLines([
        ...lines,
        fixedText`access changes cannot be listed; every login session ends; everyone signs in again`,
      ]),
    );
}

const BACKUP_AGAIN_HINT = fixedText`the running app may still hold a sound database: take a new snapshot there with replication.snapshot, then run the backup again`;

/** Refuses a backup over a replica that cannot be read while the app runs; it says so when a start on an empty disk cannot read it either. */
export function refuseLiveReplica(cause: unknown): never {
  if (!(cause instanceof OpsError)) throw cause;
  if (leavesReplicaOpen(cause))
    throw new OpsError(fixedText`${cause.message}; no backup was written`, 1, cause.element, { cause });
  throw new OpsError(
    fixedText`${cause.message}; no backup was written, and a start on an empty disk cannot take this generation either`,
    1,
    cause.element,
    { cause, hint: BACKUP_AGAIN_HINT },
  );
}

/** Refuses `file`, the database rebuilt from `generation`, when it fails `integrity_check`; `live` names what a running app can still save. */
export function refuseDamaged(file: string, generation: string, live: boolean): void {
  const problem = integrityProblem(file);
  if (problem !== null)
    throw new OpsError(
      `the database rebuilt from generation ${generation} ${problem.text}`,
      1,
      "db.sqlite",
      live && problem.damaged ? { hint: BACKUP_AGAIN_HINT } : { cause: problem.cause },
    );
}

/** The newest generation of the replica as the running app has written it, listed without a gap; refuses an unfinished placement on top. */
export async function liveSeal(ctx: OpsContext, runtime: string | null): Promise<SealReport> {
  const prefix = ctx.env.app.replicaPrefix;
  const gens = await stableGenerations(ctx.app, prefix, ctx.poll);
  const newest = gens.at(-1);
  if (newest === undefined) throw noGeneration(prefix);
  await refuseUnfinishedPlacement(ctx, gens);
  const listed = await completeGeneration(ctx.app, prefix, newest, ctx.poll).catch(refuseLiveReplica);
  return { state: "live", generation: newest.name, lastFrameAt: listed.lastFrameAt, seal: null, runtime, listed };
}

/**
 * Refuses a frozen backup, before it stops the app, when the newest generation of the replica cannot be rebuilt: the
 * backup could not be written, and an app on an empty disk could not start again. While no instance runs, a stop takes
 * nothing away and nothing is checked.
 */
export async function checkFreeze(ctx: OpsContext): Promise<void> {
  if ((await ctx.target.status()).instances === 0) return;
  const { listed, generation } = await liveSeal(ctx, null);
  refuseDamaged((await rebuildOnce(ctx, listed).catch(refuseLiveReplica)).file, generation, true);
}

/** Why the newest generation of the replica cannot be rebuilt, and what that means for a command that is about to stop the app. */
export interface UnreadableReplica {
  cause: OpsError;
  /** Whether an instance of the app runs. */
  running: boolean;
  /** What cannot be read and what is lost with it, one statement a line. */
  lines: string[];
  notes: FailureNotes;
}

/** What {@link readReplica} found: the newest generation with the `file` it was rebuilt into, which nobody changes, and whether an instance of the app ran then; or why it cannot be rebuilt. */
export type ReplicaCheck =
  { seal: SealReport; file: string; running: boolean; unreadable: null } | { unreadable: UnreadableReplica };

/**
 * Rebuilds the newest generation of the replica before `command`, `restore` or `rollback`, stops the app, since an app
 * on an empty disk starts from it again when the command ends after the stop. An unfinished placement on top is passed over.
 * `options` are those of {@link rebuildOnce}.
 */
export async function readReplica(
  ctx: OpsContext,
  command: "restore" | "rollback",
  options: RebuildOptions = {},
): Promise<ReplicaCheck> {
  const running = (await ctx.target.status()).instances > 0;
  const prefix = ctx.env.app.replicaPrefix;
  const gens = await stableGenerations(ctx.app, prefix, ctx.poll);
  const unfinished = await unfinishedPlacements(ctx, gens);
  const newest = gens[gens.length - unfinished.length - 1];
  try {
    if (newest === undefined)
      throw noGeneration(prefix, unfinished.length > 0 ? " besides the unfinished placement" : "");
    const listed = await completeGeneration(ctx.app, prefix, newest, ctx.poll);
    const { file } = await rebuildOnce(ctx, listed, options);
    return {
      file,
      running,
      seal: {
        state: "live",
        generation: newest.name,
        lastFrameAt: listed.lastFrameAt,
        seal: null,
        runtime: null,
        listed,
      },
      unreadable: null,
    };
  } catch (cause) {
    if (!(cause instanceof OpsError)) throw cause;
    const open = leavesReplicaOpen(cause);
    const lines = [
      running
        ? fixedText`the replica of the running app cannot be read: ${messageOf(cause)}`
        : fixedText`the current database cannot be read: ${messageOf(cause)}`,
      ...(running && !open && ctx.target.transport === "promote"
        ? [fixedText`once the app stops, a start on an empty disk cannot bring back the current database`]
        : []),
      fixedText`what was saved after the ${command === "restore" ? literal("restored") : literal("cutover")} state is discarded: it cannot be listed, and the pre-restore backup holds the originals and delivery keys but no database`,
    ];
    const hint = fixedText`take a new snapshot of the running app with replication.snapshot, then run the ${literal(command)} again, whose pre-restore backup then holds the current database`;
    return {
      unreadable: {
        cause,
        running,
        lines,
        notes: !running || newest === undefined || open ? notesOf(cause) : { hint },
      },
    };
  }
}

/** Prints the lines of `unreadable`, the last one with its notes. */
export function warnUnreadable(ctx: OpsContext, { lines, notes }: UnreadableReplica): void {
  lines.forEach((line, index) => ctx.out.warn(line, index < lines.length - 1 ? {} : notes));
}

/**
 * Checks before a restore stops the app that the newest generation can be rebuilt ({@link readReplica}). When it
 * cannot, the running app may hold the only sound copy of the database: it says so and asks ({@link confirmUnreadable})
 * before anything is stopped. Resolves to true once that is accepted, to false when the generation can be rebuilt or no
 * instance of the app runs, so a stop takes nothing away.
 */
export async function acceptUnreadableReplica(ctx: OpsContext): Promise<boolean> {
  if ((await ctx.target.status()).instances === 0) return false;
  const { unreadable } = await readReplica(ctx, "restore");
  if (unreadable === null) return false;
  warnUnreadable(ctx, unreadable);
  await confirmUnreadable(ctx, unreadable.lines);
  return true;
}
