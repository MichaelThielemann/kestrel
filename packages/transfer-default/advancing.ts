import { isKestrelError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { failureLine } from "./failureLine.ts";
import { WAITS, type Step } from "./steps.ts";
import type { JobRow } from "./store.ts";

const isObject = (cause: unknown): cause is object => typeof cause === "object" && cause !== null;
const stateOf = (job: JobRow): string => `${job.phase}:${job.generation}`;

/**
 * Runs `pass`, which moves every running job on, one pass at a time: for `transfer.advance` with `advance`, and in the
 * background with `nudge`. A pass takes the steps of the jobs through `step`, so that a job that fails holds up no other
 * one. A job that failed or rests is left out of the passes `nudge` starts while it is in the same phase and generation,
 * since the end of every entry's run starts one; the next `advance` takes it again, and so does a `nudge` that names it.
 */
export function createAdvancing(logger: Logger | undefined, what: "jobs" | "exports", pass: () => Promise<Result<{ jobs: number; cut: boolean }, KestrelError>>) {
  let stopped = false;
  let running: Promise<void> | null = null;
  let again = false;
  let afresh = false;
  let failures: unknown[] = [];
  const pending = new Set<Promise<unknown>>();
  const held = new WeakSet<object>();
  const resting = new Map<string, string>();
  const seen = new Set<string>();

  const log = (cause: unknown): void => {
    const when = isObject(cause) && held.has(cause) ? "transfer.advance tries again after stuckAfterSeconds" : "the next transfer.advance tries again";
    failureLine(logger, `transfer/default: advancing the ${what} failed; ${when}`)(cause);
  };

  const onePass = async (): Promise<Result<{ jobs: number }, KestrelError>> => {
    if (afresh) resting.clear();
    afresh = false;
    failures = [];
    seen.clear();
    let passed: Awaited<ReturnType<typeof pass>> | undefined;
    try {
      passed = await pass();
    } finally {
      if (passed === undefined || isErr(passed)) failures.forEach(log);
    }
    if (isErr(passed)) return passed;
    for (const id of resting.keys()) if (!seen.has(id)) resting.delete(id);
    if (passed.value.cut) nudge();
    const [first, ...others] = failures;
    others.forEach(log);
    if (failures.length === 0) return ok({ jobs: passed.value.jobs });
    if (isKestrelError(first)) return err(first);
    throw first;
  };

  const passes = async (): Promise<Result<{ jobs: number }, KestrelError>> => {
    if (running !== null) {
      again = true;
      await running;
      return ok({ jobs: 0 });
    }
    let result: Result<{ jobs: number }, KestrelError> = ok({ jobs: 0 });
    running = Promise.resolve().then(async () => {
      do {
        again = false;
        result = await onePass();
      } while (again && !stopped && !isErr(result));
    });
    try {
      await running;
    } finally {
      running = null;
      if (again) nudge();
    }
    return result;
  };

  const track = (work: Promise<unknown>): void => {
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };

  const nudge = (jobId?: string): void => {
    if (jobId !== undefined) resting.delete(jobId);
    if (stopped) return;
    setImmediate(() => {
      if (stopped) return;
      track(
        passes().then((result) => {
          if (isErr(result)) log(result.error);
        }, log),
      );
    });
  };

  return {
    nudge,

    /** Keeps `idle` waiting until `work` is done. */
    track,

    /** Moves every running job on, those that failed before included. */
    advance: (): Promise<Result<{ jobs: number }, KestrelError>> => {
      afresh = true;
      return passes();
    },

    /** Does what `advance` does in the background, where a failure is logged. */
    advanceLater: (): void => {
      afresh = true;
      nudge();
    },

    /** Runs the next step of `job` within a pass; one that failed, or a job that is left out, ends the job's part of the pass. */
    step: async (job: JobRow, work: () => Promise<Result<Step, KestrelError>>): Promise<Step> => {
      seen.add(job.id);
      if (resting.get(job.id) === stateOf(job)) return WAITS;
      const done = await work().catch((error: unknown) => ({ ok: false as const, error }));
      if (!done.ok || done.value.rests === true) resting.set(job.id, stateOf(job));
      if (done.ok) return done.value;
      failures.push(done.error);
      return WAITS;
    },

    /** Notes that the failure with this cause left its job held, so the log names `stuckAfterSeconds`. */
    staysHeld: (cause: unknown): void => {
      if (isObject(cause)) held.add(cause);
    },

    /** Starts nothing more; the step under way ends. */
    stop: (): void => {
      stopped = true;
    },

    stopped: (): boolean => stopped,

    /** Resolves once no tracked work and no pass is under way any more. */
    idle: async (): Promise<void> => {
      while (pending.size > 0 || running !== null) await Promise.allSettled([...pending, ...(running === null ? [] : [running])]);
    },
  };
}
