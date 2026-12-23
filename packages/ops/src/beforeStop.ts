import { rmSync } from "node:fs";
import type { OpsContext } from "./context.ts";
import { describeFailure, messageOf, notesOf, OpsError } from "./errors.ts";
import { Interrupted } from "./interrupt.ts";
import { unfinishedPlacements } from "./placements.ts";
import { confirm } from "./questions.ts";
import { fixedLines, fixedText } from "./redact.ts";
import { buildDatabase, completeGeneration, leavesReplicaOpen, noGeneration, stableGenerations } from "./replica.ts";
import { checkClockForPromotion } from "./serverTime.ts";

/** Runs what a command needs before it stops the app; when that fails, the error adds that nothing was stopped or changed. */
export async function beforeStop<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    const known = cause instanceof OpsError ? cause : undefined;
    throw new OpsError(fixedText`${describeFailure(cause, what)}; nothing was stopped or changed`, known?.exitCode ?? 1, known?.element, { backupId: known?.backupId, cause });
  }
}

/** The refusal of a target that takes neither a promoted generation nor a database file. */
export function noTransport(ctx: OpsContext): OpsError {
  return new OpsError(`the target adapter ${ctx.env.target.adapter} can take neither a promoted generation nor a database file`, 2, "target", { hint: fixedText`use a target adapter with the transport "promote" or with installDatabase` });
}

/** Refuses what the placement of the restored database would refuse once the app is stopped: a target that takes none ({@link noTransport}), and for a promotion what {@link checkClockForPromotion} refuses. */
export async function checkTransport(ctx: OpsContext): Promise<void> {
  if (ctx.target.transport === "promote") await checkClockForPromotion(ctx);
  else if (!ctx.target.installDatabase) throw noTransport(ctx);
}

/** Asks `unreadable-current` and, in `production`, `access-changes`, for a restore over a database nobody can read, which `lines` describe. */
export async function confirmUnreadable(ctx: OpsContext, lines: readonly string[]): Promise<void> {
  await confirm(ctx.answers, "unreadable-current", fixedLines(lines));
  if (ctx.env.production) await confirm(ctx.answers, "access-changes", fixedLines([...lines, fixedText`access changes cannot be listed; every login session ends; everyone signs in again`]));
}

const NEW_SNAPSHOT_HINT = fixedText`take a new snapshot of the running app with replication.snapshot, then run the restore again, whose pre-restore backup then holds the current database`;

/**
 * Rebuilds the newest generation of the replica while the app runs, since an app on an empty disk starts from it
 * again when the command ends after the stop without a restore. When it cannot be rebuilt, the running app may hold
 * the only sound copy of the database: it says so and asks ({@link confirmUnreadable}) before anything is stopped.
 * Resolves to true once that is accepted, to false when the generation can be rebuilt or no instance of the app runs, so a stop takes nothing away.
 */
export async function acceptUnreadableReplica(ctx: OpsContext): Promise<boolean> {
  if ((await ctx.target.status()).instances === 0) return false;
  const prefix = ctx.env.app.replicaPrefix;
  const file = ctx.workspace.path("running.db");
  const gens = await stableGenerations(ctx.app, prefix, ctx.poll);
  const unfinished = await unfinishedPlacements(ctx, gens);
  const newest = gens[gens.length - unfinished.length - 1];
  try {
    if (newest === undefined) throw noGeneration(prefix, unfinished.length > 0 ? " besides the unfinished placement" : "");
    await buildDatabase(ctx.app, prefix, await completeGeneration(ctx.app, prefix, newest, ctx.poll), file, undefined, ctx.replicaSigningKey);
    return false;
  } catch (cause) {
    if (!(cause instanceof OpsError)) throw cause;
    const open = leavesReplicaOpen(cause);
    const lines = [
      fixedText`the replica of the running app cannot be read: ${messageOf(cause)}`,
      ...(open ? [] : [fixedText`once the app stops, a start on an empty disk cannot bring back the current database`]),
      fixedText`what was saved after the restored state is discarded: it cannot be listed, and the pre-restore backup holds the originals and delivery keys but no database`,
    ];
    lines.forEach((line, index) => ctx.out.warn(line, index < lines.length - 1 ? {} : newest === undefined || open ? notesOf(cause) : { hint: NEW_SNAPSHOT_HINT }));
    await confirmUnreadable(ctx, lines);
    return true;
  } finally {
    rmSync(file, { force: true });
  }
}
