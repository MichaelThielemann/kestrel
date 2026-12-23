import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { ENTRIES, JOBS, UNSCHEDULED, type EntryRow, type JobRow } from "./store.ts";

/**
 * A request claims a job with one write, which moves the phase and holds the job (`busyAt`), and only then changes its
 * entries. One that loses the claim has changed nothing. While the job is held, `transfer.advance` raises no entry of
 * it; when the request is cut off, {@link resumeClaim} repeats its work on the entries.
 */
export type ClaimedJob = Pick<JobRow, "id" | "phase" | "nonce">;

const UNDONE = { state: "pending", outcome: null, attempts: 0, runId: null } as const satisfies Partial<EntryRow>;
const FAILED = { outcome: "failed" };
const STOPPED = { outcome: "skipped", reason: "stopped" };
const UNLINKED = { outcome: "deferred", reason: { in: ["relink-not-run", "target-not-imported"] } };
const LEFT_WAITING = [{ state: "pending" }, { outcome: "deferred", relink: true, reason: null }];

/** The states of an entry that runs later. */
export const UNDER_WAY = ["pending", "scheduled", "retrying"];

/** The deferred entries with `relink` whose references are still to be filled in. Any other one was run by the relink pass, and its reason says why it was left alone. */
export const WAITS_FOR_REFERENCES = [{ state: { in: UNDER_WAY } }, { state: "settled", reason: null }, { state: "settled", reason: { in: ["exists-possibly-written-by-this-job", "written-before-lost-outcome"] } }];

/** Whether a finished job has an entry or a reference to try again. */
export async function hasUndone(db: Persistence, jobId: string): Promise<Result<boolean, KestrelError>> {
  for (const filter of [FAILED, STOPPED, UNLINKED, ...LEFT_WAITING]) {
    const found = await db.count(ENTRIES, { jobId, ...filter });
    if (isErr(found)) return found;
    if (found.value > 0) return ok(true);
  }
  return ok(false);
}

async function resetEntries(db: Persistence, jobId: string, now: () => number): Promise<Result<Partial<JobRow>, KestrelError>> {
  const reset = await db.updateMany<EntryRow>(ENTRIES, { jobId }, { ...UNSCHEDULED, state: "staged", passes: [], updatedAt: now() });
  if (isErr(reset)) return reset;
  const removed = await db.deleteMany(ENTRIES, { jobId, area: { in: ["details", "flag"] } });
  return isErr(removed) ? removed : ok({ planned: true });
}

async function reopenEntries(db: Persistence, jobId: string, now: () => number): Promise<Result<Partial<JobRow>, KestrelError>> {
  const changes: Array<[filter: Record<string, unknown>, patch: Partial<EntryRow>]> = [
    [FAILED, { ...UNDONE, failure: null }],
    [STOPPED, { ...UNDONE, reason: null }],
    [UNLINKED, { relink: true, reason: null }],
  ];
  for (const [filter, patch] of changes) {
    const changed = await db.updateMany<EntryRow>(ENTRIES, { jobId, ...filter }, { ...patch, updatedAt: now() });
    if (isErr(changed)) return changed;
  }
  const next = await db.findMany<EntryRow>(ENTRIES, { jobId, state: "pending", pass: "import" }, { sort: { wave: "asc" }, limit: 1 });
  return isErr(next) ? next : ok({ wave: next.value.items[0]?.wave ?? null });
}

/** Changes the entries of a job the caller holds, for a check or for a retry, and then releases the job. Repeating it changes nothing more. */
export async function prepareEntries(db: Persistence, { id, phase, nonce }: ClaimedJob, now: () => number): Promise<Result<void, KestrelError>> {
  const prepared = await (phase === "checking" ? resetEntries(db, id, now) : reopenEntries(db, id, now));
  if (isErr(prepared)) return prepared;
  const released = await db.updateMany<JobRow>(JOBS, { id, phase, nonce }, { ...prepared.value, busyAt: 0, updatedAt: now() });
  return isErr(released) ? released : ok(undefined);
}

/** Whether the entries of a job still wait for {@link prepareEntries}. */
export function isClaimed(job: Pick<JobRow, "phase" | "planned" | "busyAt">): boolean {
  return job.phase === "checking" ? !job.planned : job.phase === "importing" && job.planned && job.busyAt !== 0;
}

/** Runs {@link prepareEntries} for a request that was cut off, once nobody has held the job for `stuckMs`. */
export async function resumeClaim(db: Persistence, job: ClaimedJob, now: () => number, stuckMs: number): Promise<KestrelError | null> {
  const claimed = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: job.phase, busyAt: { lt: now() - stuckMs } }, { busyAt: now() });
  if (isErr(claimed)) return claimed.error;
  const prepared = claimed.value === 1 ? await prepareEntries(db, job, now) : ok(undefined);
  return isErr(prepared) ? prepared.error : null;
}
