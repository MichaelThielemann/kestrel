import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { moveJob } from "./steps.ts";
import type { JobRow } from "./store.ts";

/** The clock of a hold, how long a hold counts without being renewed, and what is told when a failure leaves the job held. */
export interface HoldOptions {
  now: () => number;
  stuckMs: number;
  staysHeld: (cause: unknown) => void;
}

/**
 * Holds the job while `work` changes its entries, then writes the patch `work` answers to the job and gives the job up;
 * `false` when another process or a cancel had taken the job, which then changed nothing more here. `work` writes
 * through the store it is given: each write renews the hold first. `renew` does so between them and answers `false` once
 * the job is lost. A failure gives the job up as well, so that the next attempt need not wait; `staysHeld` is told the
 * cause when the store refuses that too.
 */
export async function whileHeld(db: Persistence, job: JobRow, { now, stuckMs, staysHeld }: HoldOptions, work: (held: Persistence, renew: () => Promise<Result<boolean, PersistenceError>>) => Promise<Result<Partial<JobRow>, KestrelError>>): Promise<Result<boolean, KestrelError>> {
  let token = now();
  const claimed = await moveJob(db, job, { busyAt: token }, { planned: job.planned, busyAt: { lt: token - stuckMs } });
  if (isErr(claimed) || !claimed.value) return claimed;
  let lost = false;
  const renew = async (): Promise<Result<boolean, PersistenceError>> => {
    const next = Math.max(now(), token);
    const renewal = await moveJob(db, job, { busyAt: next }, { busyAt: token });
    if (isErr(renewal)) return renewal;
    lost = !renewal.value;
    if (!lost) token = next;
    return renewal;
  };
  const renewed = async <T>(write: () => Promise<Result<T, PersistenceError>>): Promise<Result<T, PersistenceError>> => {
    const renewal = await renew();
    if (isErr(renewal)) return renewal;
    if (!renewal.value) return err(failure("CONFLICT", "transfer/default: another process or a cancel took the job, so its entries were left as they are"));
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
    const given = await moveJob(db, job, { busyAt: 0 }, { busyAt: token }).catch(() => null);
    if (given === null || isErr(given)) staysHeld(cause);
  };
  try {
    const worked = await work(held, renew);
    if (lost) return ok(false);
    const done = isErr(worked) ? worked : await moveJob(db, job, { ...worked.value, busyAt: 0, updatedAt: now() }, { busyAt: token });
    if (isErr(done)) await giveUp(done.error);
    return done;
  } catch (error) {
    await giveUp(error);
    throw error;
  }
}
