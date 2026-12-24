import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { HoldOptions } from "./hold.ts";
import { ENTRIES, JOBS, UNSCHEDULED, type EntryRow, type JobRow } from "./store.ts";

/**
 * A request claims a job with one write, which moves the phase and holds the job, and only then changes its entries. One
 * that loses the claim has changed nothing. While the job is held, `transfer.advance` raises no entry of it; when the
 * request is cut off, {@link resumeClaim} repeats its work on the entries. `busyAt` is the holder's own value: a holder
 * that finds another one there, or another phase, has lost the job and changes nothing more.
 */
export type HeldJob = Pick<JobRow, "id" | "phase" | "busyAt">;
type EntryChange = (db: Persistence, jobId: string, at: number) => Promise<Result<number, KestrelError>>;

const UNDONE = { state: "pending", outcome: null, attempts: 0, runId: null } as const satisfies Partial<EntryRow>;
const FAILED = { outcome: "failed" };
const STOPPED = { outcome: "skipped", reason: "stopped" };
const UNLINKED = { outcome: "deferred", reason: { in: ["relink-not-run", "target-not-imported"] } };
const LEFT_WAITING = [{ state: "pending" }, { outcome: "deferred", relink: true, reason: null }];

const UNDER_WAY = ["pending", "scheduled", "retrying"];

/** The settled deferred entries with `relink` whose references are still to be filled in. Any other one was run by the relink pass, and its reason says why it was left alone. */
export const UNLINKED_YET = [{ state: "settled", reason: null }, { state: "settled", reason: { in: ["exists-possibly-written-by-this-job", "written-before-lost-outcome"] } }];

/** Settles the entries a cancelled import still has to run: one whose document is written and waits for its references stays `deferred`, any other one is `cancelled`. */
export async function cancelEntries(db: Persistence, jobId: string, now: () => number): Promise<KestrelError | null> {
  for (const waiting of [{ state: { in: UNDER_WAY } }, ...UNLINKED_YET]) {
    const deferred = await db.updateMany<EntryRow>(ENTRIES, { jobId, outcome: "deferred", relink: true, ...waiting }, { state: "settled", reason: "relink-not-run", updatedAt: now() });
    if (isErr(deferred)) return deferred.error;
  }
  const rows = await db.updateMany<EntryRow>(ENTRIES, { jobId, state: { in: UNDER_WAY } }, { state: "settled", outcome: "cancelled", updatedAt: now() });
  return isErr(rows) ? rows.error : null;
}

/** Runs {@link cancelEntries} again for work that changed the entries of a job while it was cancelled. */
export async function settleIfCancelled(db: Persistence, jobId: string, now: () => number): Promise<KestrelError | null> {
  const job = await db.findOne<JobRow>(JOBS, { id: jobId });
  if (isErr(job)) return job.error;
  return job.value?.phase === "cancelled" ? cancelEntries(db, jobId, now) : null;
}

/** Whether a finished job has an entry or a reference to try again. */
export async function hasUndone(db: Persistence, jobId: string): Promise<Result<boolean, KestrelError>> {
  for (const filter of [FAILED, STOPPED, UNLINKED, ...LEFT_WAITING]) {
    const found = await db.count(ENTRIES, { jobId, ...filter });
    if (isErr(found)) return found;
    if (found.value > 0) return ok(true);
  }
  return ok(false);
}

const changeWhere = (filter: Record<string, unknown>, patch: Partial<EntryRow>): EntryChange => (db, jobId, at) => db.updateMany<EntryRow>(ENTRIES, { jobId, ...filter }, { ...patch, updatedAt: at });
const RESET: readonly EntryChange[] = [changeWhere({}, { ...UNSCHEDULED, state: "staged", passes: [] }), (db, jobId) => db.deleteMany(ENTRIES, { jobId, area: { in: ["details", "flag"] } })];
const REOPEN: readonly EntryChange[] = [
  changeWhere({ ...FAILED, pass: { ne: "relink" } }, { ...UNDONE, failure: null }),
  changeWhere(STOPPED, { ...UNDONE, reason: null }),
  changeWhere(UNLINKED, { relink: true, reason: null }),
  changeWhere({ ...FAILED, pass: "relink" }, { outcome: "deferred", relink: true, reason: null, failure: null, attempts: 0, runId: null }),
];

async function firstWave(db: Persistence, jobId: string): Promise<Result<Partial<JobRow>, KestrelError>> {
  const next = await db.findMany<EntryRow>(ENTRIES, { jobId, state: "pending", pass: "import" }, { sort: { wave: "asc" }, limit: 1 });
  return isErr(next) ? next : ok({ wave: next.value.items[0]?.wave ?? null });
}

/** Changes the entries of a held job, for a check or for a retry, and then releases the job; repeating it changes nothing more. Before each change it renews the hold. `false` when the job was lost before it was released. */
export async function prepareEntries(db: Persistence, { id, phase, busyAt }: HeldJob, now: () => number): Promise<Result<boolean, KestrelError>> {
  let held = busyAt;
  for (const change of phase === "checking" ? RESET : REOPEN) {
    const next = Math.max(now(), held);
    const renewed = await db.updateMany<JobRow>(JOBS, { id, phase, busyAt: held }, { busyAt: next });
    if (isErr(renewed)) return renewed;
    if (renewed.value !== 1) return ok(false);
    held = next;
    const changed = await change(db, id, now());
    if (isErr(changed)) return changed;
  }
  const prepared = phase === "checking" ? ok({ planned: true }) : await firstWave(db, id);
  if (isErr(prepared)) return prepared;
  const released = await db.updateMany<JobRow>(JOBS, { id, phase, busyAt: held }, { ...prepared.value, busyAt: 0, updatedAt: now() });
  return isErr(released) ? released : ok(released.value === 1);
}

/** Whether the entries of a job still wait for {@link prepareEntries}. */
export function isClaimed(job: Pick<JobRow, "phase" | "planned" | "busyAt">): boolean {
  return job.phase === "checking" ? !job.planned : job.phase === "importing" && job.planned && job.busyAt !== 0;
}

/** Runs {@link prepareEntries} for a request that was cut off, once nobody has held the job for `stuckMs`; `staysHeld` is told the cause of a failure that leaves the job held. */
export async function resumeClaim(db: Persistence, job: HeldJob & Pick<JobRow, "planned">, { now, stuckMs, staysHeld }: HoldOptions): Promise<KestrelError | null> {
  const at = now();
  if (job.busyAt >= at - stuckMs) return null;
  const claimed = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: job.phase, planned: job.planned, busyAt: job.busyAt }, { busyAt: at });
  if (isErr(claimed)) return claimed.error;
  if (claimed.value !== 1) return null;
  try {
    const prepared = await prepareEntries(db, { id: job.id, phase: job.phase, busyAt: at }, now);
    if (!isErr(prepared)) return null;
    staysHeld(prepared.error);
    return prepared.error;
  } catch (error) {
    staysHeld(error);
    throw error;
  }
}
