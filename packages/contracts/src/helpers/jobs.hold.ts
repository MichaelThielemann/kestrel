import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Persistence, PersistenceError } from "../persistence2.ts";
import { moveJob, type JobState } from "./jobs.steps.ts";

/** The clock of a hold, how long a hold counts without being renewed, and what is told when a failure leaves the job held. */
export interface HoldOptions {
  now: () => number;
  stuckMs: number;
  staysHeld: (cause: unknown) => void;
}

/** What the row of a job holds besides for {@link whileHeld}: `busyAt` is the holder's own time, 0 while nobody holds the job. */
export interface HoldState extends JobState {
  busyAt: number;
}

/** The job {@link whileHeld} holds: its row in the collection `jobs`, what else must `still` hold when it is taken, and the `module` a refused write names. */
export interface HeldJob {
  module: string;
  jobs: string;
  job: HoldState;
  still?: Record<string, unknown>;
}

/**
 * Holds the job while `work` changes its entries, then writes the patch `work` answers to the job and gives the job up;
 * `false` when another process or a cancel had taken the job, which then changed nothing more here. `work` writes
 * through the store it is given: each write renews the hold first. `renew` does so between them and answers `false` once
 * the job is lost. A failure gives the job up as well, so that the next attempt need not wait; `staysHeld` is told the
 * cause when the store refuses that too.
 */
export async function whileHeld(
  db: Persistence,
  { module, jobs, job, still = {} }: HeldJob,
  { now, stuckMs, staysHeld }: HoldOptions,
  work: (
    held: Persistence,
    renew: () => Promise<Result<boolean, PersistenceError>>,
  ) => Promise<Result<Record<string, unknown>, KestrelError>>,
): Promise<Result<boolean, KestrelError>> {
  let token = now();
  const claimed = await moveJob(db, jobs, job, { busyAt: token }, { ...still, busyAt: { lt: token - stuckMs } });
  if (isErr(claimed) || !claimed.value) return claimed;
  let lost = false;
  const renew = async (): Promise<Result<boolean, PersistenceError>> => {
    const next = Math.max(now(), token);
    const renewal = await moveJob(db, jobs, job, { busyAt: next }, { busyAt: token });
    if (isErr(renewal)) return renewal;
    lost = !renewal.value;
    if (!lost) token = next;
    return renewal;
  };
  const renewed = async <T>(
    write: () => Promise<Result<T, PersistenceError>>,
  ): Promise<Result<T, PersistenceError>> => {
    const renewal = await renew();
    if (isErr(renewal)) return renewal;
    if (!renewal.value)
      return err(
        failure(
          "CONFLICT",
          `${module}: another process or a cancel took the job, so its entries were left as they are`,
        ),
      );
    return write();
  };
  const held: Persistence = {
    ...db,
    createOne: (...args) => renewed(() => db.createOne(...args)),
    createMany: (...args) => renewed(() => db.createMany(...args)),
    updateOne: (...args) => renewed(() => db.updateOne(...args)),
    updateMany: (...args) => renewed(() => db.updateMany(...args)),
    deleteOne: (...args) => renewed(() => db.deleteOne(...args)),
    deleteMany: (...args) => renewed(() => db.deleteMany(...args)),
  };
  const giveUp = async (cause: unknown): Promise<void> => {
    const given = await moveJob(db, jobs, job, { busyAt: 0 }, { busyAt: token }).catch(() => null);
    if (given === null || isErr(given)) staysHeld(cause);
  };
  try {
    const worked = await work(held, renew);
    if (lost) return ok(false);
    const done = isErr(worked)
      ? worked
      : await moveJob(db, jobs, job, { ...worked.value, busyAt: 0, updatedAt: now() }, { busyAt: token });
    if (isErr(done)) await giveUp(done.error);
    return done;
  } catch (error) {
    await giveUp(error);
    throw error;
  }
}
