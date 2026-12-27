import { continueJournal, listUpdateRuns, readUpdateRun } from "./journal.ts";
import type { UpdateContext, UpdateRun } from "./types.ts";

/** The deploy runs of the environment after `run` that changed the app and were not rolled back or aborted. */
export async function laterDeploys(ctx: UpdateContext, run: UpdateRun): Promise<UpdateRun[]> {
  const listed = await listUpdateRuns(ctx, ctx.envName);
  const at = listed.findIndex((entry) => entry.runId === run.runId);
  const later: UpdateRun[] = [];
  for (const entry of listed.slice(at + 1)) {
    if (entry.command !== "update deploy") continue;
    const other = await readUpdateRun(ctx, entry.runId);
    if (other.state !== "untouched" && other.state !== "rolled-back" && other.state !== "aborted") later.push(other);
  }
  return later;
}

/** Records in each of `later`, the {@link laterDeploys} of `run`, that the rollback of `run` supersedes it, so it reads `rolled-back`. */
export async function recordSuperseded(ctx: UpdateContext, run: UpdateRun, later: readonly UpdateRun[]): Promise<void> {
  for (const other of later)
    await continueJournal(ctx, other).record("superseded", "done", {
      phase: "rollback",
      by: run.runId,
      cutoverBackup: run.cutoverBackup,
    });
}
