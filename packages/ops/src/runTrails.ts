import type { OpsContext } from "./context.ts";
import { RUN_STALE_MS, type RunSummary } from "./journal.ts";
import { LOCK_STALE_MS } from "./lock.ts";
import type { ObjectInfo } from "./store.ts";

/** How many days the journal and lock trail of a finished run are kept when neither `backups.retention.runDays` nor `maxAgeDays` is set. */
export const RUN_TRAIL_DEFAULT_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

const IDENTIFYING = /\/\d{6}-(?:run|backup|[^/]+-backup)-(?:started|done|failed|skipped)\.json$/;

/** The runs whose journal and lock trail {@link expiredRunTrails} found, and the keys that hold them. */
export interface RunTrails {
  runs: string[];
  keys: string[];
}

/** The days the trail of a finished run is kept: `backups.retention.runDays`, else `maxAgeDays`, else {@link RUN_TRAIL_DEFAULT_DAYS}. */
export function runTrailDays(retention: OpsContext["env"]["backups"]["retention"]): number {
  return retention.runDays ?? retention.maxAgeDays ?? RUN_TRAIL_DEFAULT_DAYS;
}

/**
 * The journals and lock trails in the backup location that `backup prune` removes: those of runs of `ctx.envName`
 * opened by a command other than an update, whose last journal entry and lock entry are older than
 * {@link runTrailDays}, and that ended (an end entry, or none for {@link RUN_STALE_MS}). A run is kept while it pins
 * a backup without a release, while a backup it wrote or pinned stays after this prune (`remaining`), while a
 * placement record names it, and when it is the run of this prune. A lock trail without a journal is removed once
 * its newest entry is older than the same number of days. The keys come in the order to delete them: the lock trail,
 * then the journal, with the entries that name the run's command and backups last, so a prune that stops halfway
 * leaves a trail the next one still recognises.
 */
export async function expiredRunTrails(
  ctx: Pick<OpsContext, "backups" | "location" | "envName" | "env" | "runId">,
  runs: readonly RunSummary[],
  now: number,
  remaining: ReadonlyArray<{ id: string; pinnedBy: readonly string[] }>,
): Promise<RunTrails> {
  const limit = runTrailDays(ctx.env.backups.retention) * DAY_MS;
  const locks = new Map<string, ObjectInfo[]>();
  for (const info of await ctx.backups.list(`${ctx.location}locks/`)) {
    const runId = /^locks\/([^/]+)\//.exec(info.key.slice(ctx.location.length))?.[1];
    if (runId !== undefined) locks.set(runId, [...(locks.get(runId) ?? []), info]);
  }
  const placed = new Set<string>();
  for (const info of await ctx.backups.list(`${ctx.location}placements/`)) {
    const runId = /\/([^/]+)\.json$/.exec(info.key)?.[1];
    if (runId !== undefined) placed.add(runId);
  }
  const pinning = new Set(remaining.flatMap((b) => b.pinnedBy));
  const kept = new Set(remaining.map((b) => b.id));
  const lockAge = (runId: string): number => Math.max(0, ...(locks.get(runId) ?? []).map((info) => info.lastModified));
  const journaled = new Set(runs.map((r) => r.runId));
  const expired = runs.filter((r) => {
    if (r.runId === ctx.runId || r.env !== ctx.envName || r.command === "" || r.command.startsWith("update "))
      return false;
    if (!r.finished && now - r.lastAt < RUN_STALE_MS) return false;
    if (now - r.lastAt <= limit || now - lockAge(r.runId) <= limit) return false;
    return !pinning.has(r.runId) && !placed.has(r.runId) && !r.backups.some((id) => kept.has(id));
  });
  const lockOnly = [...locks.keys()].filter(
    (runId) => !journaled.has(runId) && runId !== ctx.runId && now - lockAge(runId) > Math.max(limit, LOCK_STALE_MS),
  );
  const removed = [...expired.map((r) => r.runId), ...lockOnly].sort();
  const keys: string[] = [];
  for (const runId of removed) {
    const journal = (await ctx.backups.list(`${ctx.location}runs/${runId}/`)).map((info) => info.key);
    const identifying = journal.filter((key) => IDENTIFYING.test(key));
    keys.push(
      ...(locks.get(runId) ?? []).map((info) => info.key),
      ...journal.filter((key) => !IDENTIFYING.test(key)),
      ...identifying,
    );
  }
  return { runs: removed, keys };
}
