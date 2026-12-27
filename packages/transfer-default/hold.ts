import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Result } from "@michaelthielemann/kestrel/result";
import { whileHeld as whileJobHeld, type HoldOptions } from "@michaelthielemann/kestrel-contracts/helpers/jobs.hold";
import type { Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { JOBS, type JobRow } from "./store.ts";

export type { HoldOptions } from "@michaelthielemann/kestrel-contracts/helpers/jobs.hold";

/** Holds the job while `work` changes its entries through the store it is given, then writes the patch `work` answers to the job and gives the job up; `false` when another process or a cancel had taken the job. */
export function whileHeld(
  db: Persistence,
  job: JobRow,
  options: HoldOptions,
  work: (
    held: Persistence,
    renew: () => Promise<Result<boolean, PersistenceError>>,
  ) => Promise<Result<Partial<JobRow>, KestrelError>>,
): Promise<Result<boolean, KestrelError>> {
  return whileJobHeld(
    db,
    { module: "transfer/default", jobs: JOBS, job, still: { planned: job.planned } },
    options,
    work,
  );
}
