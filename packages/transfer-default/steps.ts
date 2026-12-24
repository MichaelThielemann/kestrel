import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { JOBS, type JobRow, type Phase } from "./store.ts";

const ADVANCED: Phase[] = ["checking", "importing", "relinking"];

/** What one step of a job did: `goesOn` when the next step need not wait for the run of an entry or for another holder of the job, and how many entries it `took`. */
export interface Step {
  goesOn: boolean;
  took: number;
}

/** A step that waits for the run of an entry or for another holder of the job. */
export const WAITS: Step = { goesOn: false, took: 0 };

/** The step that `work` was, once it is done; the next one follows at once. */
export async function stepOf(work: Promise<KestrelError | null>): Promise<Result<Step, KestrelError>> {
  const failed = await work;
  return failed === null ? ok({ goesOn: true, took: 0 }) : err(failed);
}

/** Changes the job's row while it is still in the phase and generation it was read in, and in what `still` names; `false` when it is not. */
export async function moveJob(db: Persistence, job: JobRow, patch: Partial<JobRow>, still: Record<string, unknown> = {}): Promise<Result<boolean, PersistenceError>> {
  const moved = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: job.phase, generation: job.generation, ...still }, patch);
  return isErr(moved) ? moved : ok(moved.value === 1);
}

/**
 * Takes `step` after step of every import under way, job by job in turn, until each one waits or took `limit` entries;
 * `cut` when one of them stopped at the limit. Before each further step other work of the process runs, and the job is
 * read again. A job whose step failed takes none after it, and `failures` has the cause, answered or thrown.
 */
export async function advanceInSteps(db: Persistence, limit: number, stopped: () => boolean, step: (job: JobRow, limit: number) => Promise<Result<Step, KestrelError>>): Promise<Result<{ jobs: number; cut: boolean; failures: unknown[] }, KestrelError>> {
  const found = await db.findMany<JobRow>(JOBS, { phase: { in: ADVANCED } }, { sort: { updatedAt: "asc" }, limit: 20 });
  if (isErr(found)) return found;
  const limits = new Map(found.value.items.map((job) => [job.id, limit]));
  let due = found.value.items;
  const failures: unknown[] = [];
  let cut = false;
  while (due.length > 0) {
    const going: string[] = [];
    for (const job of due) {
      if (stopped()) break;
      const left = limits.get(job.id) ?? 0;
      const done = await step(job, left).catch((thrown: unknown) => ({ ok: false as const, error: thrown }));
      if (!done.ok) failures.push(done.error);
      if (!done.ok || !done.value.goesOn) continue;
      limits.set(job.id, left - done.value.took);
      if (left > done.value.took) going.push(job.id);
      else cut = true;
    }
    if (going.length === 0) break;
    await new Promise((resolve) => setImmediate(resolve));
    const next = await db.findMany<JobRow>(JOBS, { id: { in: going }, phase: { in: ADVANCED } }, { sort: { updatedAt: "asc" } });
    if (isErr(next)) return next;
    due = next.value.items;
  }
  return ok({ jobs: found.value.items.length, cut, failures });
}
