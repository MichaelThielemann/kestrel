import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Result } from "@michaelthielemann/kestrel/result";
import {
  advanceInSteps as advanceJobsInSteps,
  moveJob as moveJobOf,
  type JobStep,
} from "@michaelthielemann/kestrel-contracts/helpers/jobs.steps";
import type { Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { JOBS, type JobRow, type Phase } from "./store.ts";

export { RESTS, stepOf, WAITS, type JobStep as Step } from "@michaelthielemann/kestrel-contracts/helpers/jobs.steps";

const ADVANCED: Phase[] = ["checking", "importing", "relinking"];
const JOBS_PER_PASS = 20;

/** Changes the job's row while it is still in the phase and generation it was read in, and in what `still` names; `false` when it is not. */
export function moveJob(
  db: Persistence,
  job: JobRow,
  patch: Partial<JobRow>,
  still: Record<string, unknown> = {},
): Promise<Result<boolean, PersistenceError>> {
  return moveJobOf(db, JOBS, job, patch, still);
}

/** Takes `step` after step of the imports under way, up to `JOBS_PER_PASS` of them, job by job in turn, until each one waits or took `limit` entries; `cut` when one of them stopped at the limit. */
export function advanceInSteps(
  db: Persistence,
  limit: number,
  stopped: () => boolean,
  step: (job: JobRow, limit: number) => Promise<JobStep>,
): Promise<Result<{ jobs: number; cut: boolean }, KestrelError>> {
  return advanceJobsInSteps<JobRow>(
    db,
    { jobs: JOBS, phases: ADVANCED, limit, atOnce: JOBS_PER_PASS, reach: "oldest", stopped },
    step,
  );
}
