import { isKestrelError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { WAITS, type JobState, type JobStep } from "./jobs.steps.ts";

/** Writes the line `message` for a failure, answered or thrown, with the ids of `run` when the line is about one. */
export function failureLine(
  logger: Logger | undefined,
  message: string,
  run?: { runId: string; requestId?: string | undefined },
): (cause: unknown) => void {
  const ids =
    run === undefined ? {} : { runId: run.runId, ...(run.requestId === undefined ? {} : { requestId: run.requestId }) };
  return (cause) => logger?.error(message, { ...ids, ...errorData(cause) });
}

/** The log line of a failed pass: `failed` says what did, then comes when it is tried again, `next` or, for a job that stays held, `held`. */
export interface AdvancingLines {
  failed: string;
  next: string;
  held: string;
}

const isObject = (cause: unknown): cause is object => typeof cause === "object" && cause !== null;
const stateOf = (job: JobState): string => `${job.phase}:${job.generation}`;

/** What {@link createAdvancing} answers. */
export interface Advancing {
  /** Starts a pass in the background, where a failure is logged. Naming a job takes it along even when it was left out. */
  nudge: (jobId?: string) => void;
  /** Keeps `idle` waiting until `work` is done. */
  track: (work: Promise<unknown>) => void;
  /** Moves every running job on, those that failed before included. */
  advance: () => Promise<Result<{ jobs: number }, KestrelError>>;
  /** Does what `advance` does in the background, where a failure is logged. */
  advanceLater: () => void;
  /** Runs the next step of `job` within a pass; one that failed, or a job that is left out, ends the job's part of the pass. */
  step: (job: JobState, work: () => Promise<Result<JobStep, KestrelError>>) => Promise<JobStep>;
  /** Notes that the failure with this cause left its job held, so that the log line says `held`. */
  staysHeld: (cause: unknown) => void;
  /** Starts nothing more; the step under way ends. */
  stop: () => void;
  stopped: () => boolean;
  /** Resolves once no tracked work and no pass is under way any more. */
  idle: () => Promise<void>;
}

/**
 * Runs `pass`, which moves every running job on, one pass at a time: for a request with `advance`, and in the
 * background with `nudge`. A pass takes the steps of the jobs through `step`, so that a job that fails holds up no other
 * one. A job that failed or rests is left out of the passes `nudge` starts while it is in the same phase and generation,
 * since the end of every entry's run starts one; the next `advance` takes it again, and so does a `nudge` that names it.
 */
export function createAdvancing(
  logger: Logger | undefined,
  lines: AdvancingLines,
  pass: () => Promise<Result<{ jobs: number; cut: boolean }, KestrelError>>,
): Advancing {
  let stopped = false;
  let running: Promise<void> | null = null;
  let again = false;
  let afresh = false;
  let failures: unknown[] = [];
  const pending = new Set<Promise<unknown>>();
  const held = new WeakSet<object>();
  const resting = new Map<string, string>();
  const seen = new Set<string>();

  const log = (cause: unknown): void =>
    failureLine(logger, `${lines.failed}; ${isObject(cause) && held.has(cause) ? lines.held : lines.next}`)(cause);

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
    track,
    advance: () => {
      afresh = true;
      return passes();
    },
    advanceLater: () => {
      afresh = true;
      nudge();
    },
    step: async (job, work) => {
      seen.add(job.id);
      if (resting.get(job.id) === stateOf(job)) return WAITS;
      const done = await work().catch((error: unknown) => ({ ok: false as const, error }));
      if (!done.ok || done.value.rests === true) resting.set(job.id, stateOf(job));
      if (done.ok) return done.value;
      failures.push(done.error);
      return WAITS;
    },
    staysHeld: (cause) => {
      if (isObject(cause)) held.add(cause);
    },
    stop: () => {
      stopped = true;
    },
    stopped: () => stopped,
    idle: async () => {
      while (pending.size > 0 || running !== null)
        await Promise.allSettled([...pending, ...(running === null ? [] : [running])]);
    },
  };
}
