import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Document, Persistence, PersistenceError } from "../persistence2.ts";

/**
 * What the row of a job holds for the helpers that move it on. `phase` names what is under way, and `generation` goes
 * up each time the job starts anew.
 */
export interface JobState extends Document {
  phase: string;
  generation: number;
  updatedAt: number;
}

/** What one step of a job did: `goesOn` when the next step need not wait for the run of an entry or for another holder of the job, and how many entries it `took`. `rests` when only the next full advance or a request on the job finds something to do. */
export interface JobStep {
  goesOn: boolean;
  took: number;
  rests?: boolean;
}

/** A step that waits for the run of an entry or for another holder of the job. */
export const WAITS: JobStep = { goesOn: false, took: 0 };

/** A step after which the job rests. */
export const RESTS: JobStep = { goesOn: false, took: 0, rests: true };

/** The step that `work` was, once it is done; the next one follows at once. */
export async function stepOf(work: Promise<KestrelError | null>): Promise<Result<JobStep, KestrelError>> {
  const failed = await work;
  return failed === null ? ok({ goesOn: true, took: 0 }) : err(failed);
}

/** Changes the row of `job` in the collection `jobs` while it is still in the phase and generation it was read in, and in what `still` names; `false` when it is not. */
export async function moveJob(
  db: Persistence,
  jobs: string,
  job: JobState,
  patch: Record<string, unknown>,
  still: Record<string, unknown> = {},
): Promise<Result<boolean, PersistenceError>> {
  const moved = await db.updateMany(
    jobs,
    { id: job.id, phase: job.phase, generation: job.generation, ...still },
    patch,
  );
  return isErr(moved) ? moved : ok(moved.value === 1);
}

/** Which jobs {@link advanceInSteps} takes on: the rows of `jobs` in one of `phases`, until `stopped` holds. */
export interface AdvancedJobs {
  jobs: string;
  phases: readonly string[];
  /** The most entries one job takes in the pass. */
  limit: number;
  /** The most jobs that take their steps in turn, which is also the most rows of jobs held at a time. */
  atOnce: number;
  /** `every`: when the first `atOnce` jobs are done with the pass the next ones follow, in the order of their ids, until each job had its turn. `oldest`: the pass takes the `atOnce` jobs changed longest ago and no other, so that a job behind them waits until one of them ends or changes. */
  reach: "every" | "oldest";
  stopped: () => boolean;
}

/**
 * Takes `step` after step of the jobs under way, job by job in turn, until each one waits or took `limit` entries; `cut`
 * when one of them stopped at the limit, `jobs` how many had their turn. Before each further step other work of the
 * process runs, and the job is read again.
 */
export async function advanceInSteps<J extends JobState>(
  db: Persistence,
  { jobs, phases, limit, atOnce, reach, stopped }: AdvancedJobs,
  step: (job: J, limit: number) => Promise<JobStep>,
): Promise<Result<{ jobs: number; cut: boolean }, KestrelError>> {
  const underWay = { phase: { in: [...phases] } };
  const sort: Record<string, "asc"> = reach === "every" ? { id: "asc" } : { updatedAt: "asc" };
  let cut = false;

  const inTurn = async (group: J[]): Promise<Result<void, KestrelError>> => {
    const limits = new Map(group.map((job) => [job.id, limit]));
    let due = group;
    while (due.length > 0) {
      const going: string[] = [];
      for (const job of due) {
        if (stopped()) break;
        const left = limits.get(job.id) ?? 0;
        const { goesOn, took } = await step(job, left);
        if (!goesOn) continue;
        limits.set(job.id, left - took);
        if (left > took) going.push(job.id);
        else cut = true;
      }
      if (going.length === 0) break;
      await new Promise((resolve) => setImmediate(resolve));
      const next = await db.findMany<J>(jobs, { id: { in: going }, ...underWay }, { sort });
      if (isErr(next)) return next;
      due = next.value.items;
    }
    return ok(undefined);
  };

  let taken = 0;
  let after: Record<string, unknown> = {};
  for (;;) {
    const found = await db.findMany<J>(jobs, { ...underWay, ...after }, { sort, limit: atOnce });
    if (isErr(found)) return found;
    const group = found.value.items;
    const ended = await inTurn(group);
    if (isErr(ended)) return ended;
    taken += group.length;
    const last = group.at(-1);
    if (reach === "oldest" || last === undefined || group.length < atOnce || stopped()) return ok({ jobs: taken, cut });
    after = { id: { gt: last.id } };
  }
}
