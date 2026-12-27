import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { givenUp, LOST_RUN } from "./entryRun.ts";
import type { HoldOptions } from "./hold.ts";
import { ENTRIES, JOBS, UNJUDGED, type EntryRow, type JobRow } from "./store.ts";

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
const STOPPED_LOST = { outcome: "skipped", reason: LOST_RUN, claims: { gt: 0 } };
const UNLINKED = { outcome: "deferred", reason: { in: ["relink-not-run", "target-not-imported"] } };
const LEFT_WAITING = [{ state: "pending" }, { outcome: "deferred", relink: true, reason: null }];

const UNDER_WAY = ["staged", "pending", "scheduled", "retrying"];

/** The settled deferred entries with `relink` whose references are still to be filled in. Any other one was run by the relink pass, and its reason says why it was left alone. */
export const UNLINKED_YET = [
  { state: "settled", reason: null },
  { state: "settled", reason: { in: ["exists-possibly-written-by-this-job", "written-before-lost-outcome"] } },
];

/** Settles the entries a cancelled import has not run: one whose document is written and waits for its references stays `deferred`, any other one is `cancelled` and keeps the reason of a lost run, which may have written it. */
export async function cancelEntries(db: Persistence, jobId: string, now: () => number): Promise<KestrelError | null> {
  for (const waiting of [{ state: { in: UNDER_WAY } }, ...UNLINKED_YET]) {
    const deferred = await db.updateMany<EntryRow>(
      ENTRIES,
      { jobId, outcome: "deferred", relink: true, ...waiting },
      { state: "settled", reason: "relink-not-run", updatedAt: now() },
    );
    if (isErr(deferred)) return deferred.error;
  }
  for (const left of [{ state: { in: UNDER_WAY } }, { state: "settled", outcome: null }]) {
    const rows = await db.updateMany<EntryRow>(
      ENTRIES,
      { jobId, ...left },
      { state: "settled", outcome: "cancelled", updatedAt: now() },
    );
    if (isErr(rows)) return rows.error;
  }
  return null;
}

/** Settles the entries that wait for their run as `skipped` when an import stops at a failed one. The reason is `stopped`; an entry whose run was lost keeps {@link LOST_RUN}, since that run may have written it. */
export async function stopEntries(db: Persistence, jobId: string, now: () => number): Promise<KestrelError | null> {
  for (const [waiting, why] of [
    [{ reason: LOST_RUN }, {}],
    [{}, { reason: "stopped" }],
  ] as const) {
    const rows = await db.updateMany<EntryRow>(
      ENTRIES,
      { jobId, state: "pending", pass: "import", ...waiting },
      { state: "settled", outcome: "skipped", ...why, updatedAt: now() },
    );
    if (isErr(rows)) return rows.error;
  }
  return null;
}

/**
 * The imports that were cancelled and are not closed yet. Their `busyAt` is the time of the cancel: an entry was running
 * then, its settling failed, or a step that was under way may still change one.
 */
export async function cancelledImports(db: Persistence): Promise<Result<JobRow[], KestrelError>> {
  const found = await db.findMany<JobRow>(
    JOBS,
    { kind: "import", phase: "cancelled", busyAt: { gt: 0 } },
    { sort: { updatedAt: "asc" }, limit: 20 },
  );
  return isErr(found) ? found : ok(found.value.items);
}

/** Settles what a cancelled import has open: what is not running with {@link cancelEntries}, a run that reported nothing for `stuckMs` as failed. Closes the import `stuckMs` after the cancel, once every entry has ended. The time is taken and the running entries are read first: a run that ends or claims its entry while the others are settled keeps the import open for another look. */
export async function closeCancelled(
  db: Persistence,
  job: JobRow,
  { now, stuckMs }: Pick<HoldOptions, "now" | "stuckMs">,
): Promise<KestrelError | null> {
  const stale = now() - stuckMs;
  const running = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, state: "running" });
  if (isErr(running)) return running.error;
  const failed = await cancelEntries(db, job.id, now);
  if (failed !== null) return failed;
  let left = running.value.items.length;
  for (const row of running.value.items) {
    if (row.updatedAt >= stale) continue;
    const ended = await db.updateMany<EntryRow>(
      ENTRIES,
      { id: row.id, state: "running", updatedAt: row.updatedAt },
      { ...givenUp(row), updatedAt: now() },
    );
    if (isErr(ended)) return ended.error;
    left -= ended.value;
  }
  if (left > 0 || job.busyAt >= stale) return null;
  const closed = await db.updateMany<JobRow>(
    JOBS,
    { id: job.id, phase: "cancelled", busyAt: job.busyAt },
    { busyAt: 0 },
  );
  return isErr(closed) ? closed.error : null;
}

/** Whether a finished job has an entry or a reference to try again. */
export async function hasUndone(db: Persistence, jobId: string): Promise<Result<boolean, KestrelError>> {
  for (const filter of [FAILED, STOPPED, STOPPED_LOST, UNLINKED, ...LEFT_WAITING]) {
    const found = await db.count(ENTRIES, { jobId, ...filter });
    if (isErr(found)) return found;
    if (found.value > 0) return ok(true);
  }
  return ok(false);
}

const changeWhere =
  (filter: Record<string, unknown>, patch: Partial<EntryRow>): EntryChange =>
  (db, jobId, at) =>
    db.updateMany<EntryRow>(ENTRIES, { jobId, ...filter }, { ...patch, updatedAt: at });
const RESET: readonly EntryChange[] = [
  changeWhere({}, { ...UNJUDGED, state: "staged", passes: [] }),
  (db, jobId) => db.deleteMany(ENTRIES, { jobId, area: { in: ["details", "flag"] } }),
];
const REOPEN: readonly EntryChange[] = [
  changeWhere({ ...FAILED, pass: { ne: "relink" } }, { ...UNDONE, failure: null }),
  changeWhere(STOPPED, { ...UNDONE, reason: null }),
  changeWhere(STOPPED_LOST, UNDONE),
  changeWhere(UNLINKED, { relink: true, reason: null }),
  changeWhere(
    { ...FAILED, pass: "relink" },
    { outcome: "deferred", relink: true, reason: null, failure: null, attempts: 0, runId: null },
  ),
];

async function firstWave(db: Persistence, jobId: string): Promise<Result<Partial<JobRow>, KestrelError>> {
  const next = await db.findMany<EntryRow>(
    ENTRIES,
    { jobId, state: "pending", pass: "import" },
    { sort: { wave: "asc" }, limit: 1 },
  );
  return isErr(next) ? next : ok({ wave: next.value.items[0]?.wave ?? null });
}

/** Changes the entries of a held job, for a check or for a retry, and then releases the job; repeating it changes nothing more. Before each change it renews the hold. `false` when the job was lost before it was released. */
export async function prepareEntries(
  db: Persistence,
  { id, phase, busyAt }: HeldJob,
  now: () => number,
): Promise<Result<boolean, KestrelError>> {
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
  const released = await db.updateMany<JobRow>(
    JOBS,
    { id, phase, busyAt: held },
    { ...prepared.value, busyAt: 0, updatedAt: now() },
  );
  return isErr(released) ? released : ok(released.value === 1);
}

/** Whether the entries of a job still wait for {@link prepareEntries}. */
export function isClaimed(job: Pick<JobRow, "phase" | "planned" | "busyAt">): boolean {
  return job.phase === "checking" ? !job.planned : job.phase === "importing" && job.planned && job.busyAt !== 0;
}

/** Runs {@link prepareEntries} for a request that was cut off, once nobody has held the job for `stuckMs`; `staysHeld` is told the cause of a failure that leaves the job held. */
export async function resumeClaim(
  db: Persistence,
  job: HeldJob & Pick<JobRow, "planned">,
  { now, stuckMs, staysHeld }: HoldOptions,
): Promise<KestrelError | null> {
  const at = now();
  if (job.busyAt >= at - stuckMs) return null;
  const claimed = await db.updateMany<JobRow>(
    JOBS,
    { id: job.id, phase: job.phase, planned: job.planned, busyAt: job.busyAt },
    { busyAt: at },
  );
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
