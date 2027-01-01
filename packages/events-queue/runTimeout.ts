import type { PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { EventData } from "@michaelthielemann/kestrel-contracts/events";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, type Result } from "@michaelthielemann/kestrel/result";
import { rowData } from "./deadLetter.ts";

/** A run of this process that has gone on for `runTimeoutSeconds` and holds up its lane until it ends. */
export interface BlockedRun {
  id: string;
  event: string;
  pipeline: string;
  startedAt: number;
}

/** The fields of a queue row the watch reads. */
export interface WatchedRow {
  id: string;
  name: string;
  pipeline: string | null;
  payload: EventData;
  attempts: number;
  startedAt: number | null;
  lockedAt: number | null;
}

/** The error a row's attempt is counted with when its run does not end within `runTimeoutSeconds`. */
export const RUN_TIMED_OUT = "the run did not end within runTimeoutSeconds";

/** A run of this process that has not ended, in `lane` or in a request (`null`). */
export interface RunningRun {
  row: WatchedRow;
  lane: string | null;
  /** Epoch milliseconds. */
  since: number;
}

/** Keeps the runs of one process while they go on and watches them for `runTimeoutSeconds`. */
export interface RunWatch<R extends WatchedRow> {
  /** Starts watching the run of `row`, in `lane` or in a request (`null`); the returned function ends the watch when the run ends. */
  watch(row: R, lane: string | null): () => void;
  /** The run past `runTimeoutSeconds` that holds up `lane`, or `null`. */
  blocked(lane: string): BlockedRun | null;
  /** The runs that have not ended. */
  running: () => readonly RunningRun[];
}

/** Creates the watch for a `runTimeoutSeconds` of `limit`, none when unset; `countAttempt` writes the counted attempt over the row the run still holds and answers how many rows it changed. */
export function createRunWatch<R extends WatchedRow>(
  limit: number | undefined,
  logger: Logger,
  now: () => number,
  countAttempt: (row: R, attempts: number) => Promise<Result<number, PersistenceError>>,
): RunWatch<R> {
  const blocked = new Map<string, BlockedRun>();

  async function timedOut(row: R, lane: string | null, seconds: number): Promise<void> {
    if (lane !== null)
      blocked.set(lane, {
        id: row.id,
        event: row.name,
        pipeline: row.pipeline ?? "",
        startedAt: row.startedAt ?? row.lockedAt ?? now(),
      });
    const attempts = row.attempts + 1;
    const fields = { ...rowData(row), lane, runTimeoutSeconds: seconds };
    try {
      const counted = await countAttempt(row, attempts);
      if (isErr(counted))
        logger.error("events/queue: a run did not end within runTimeoutSeconds and its attempt could not be counted", {
          ...fields,
          ...errorData(counted.error),
        });
      else if (counted.value === 1)
        logger.error(
          "events/queue: a run did not end within runTimeoutSeconds and counts as a failed attempt; it goes on and holds up its lane until it ends",
          { ...fields, attempts },
        );
    } catch (error) {
      logger.error("events/queue: a run did not end within runTimeoutSeconds and its attempt could not be counted", {
        ...fields,
        ...errorData(error),
      });
    }
  }

  function limited(row: R, lane: string | null, seconds: number): () => void {
    let fired = false;
    const timer = setTimeout(() => {
      fired = true;
      void timedOut(row, lane, seconds);
    }, seconds * 1000);
    timer.unref();
    return () => {
      clearTimeout(timer);
      if (!fired) return;
      if (lane !== null && blocked.get(lane)?.id === row.id) blocked.delete(lane);
      logger.info("events/queue: a run that did not end within runTimeoutSeconds has ended", { ...rowData(row), lane });
    };
  }

  const running = new Set<RunningRun>();

  return {
    watch(row, lane) {
      const run = { row, lane, since: now() };
      running.add(run);
      const unlimit = limit === undefined ? undefined : limited(row, lane, limit);
      return () => {
        running.delete(run);
        unlimit?.();
      };
    },
    blocked: (lane) => blocked.get(lane) ?? null,
    running: () => [...running],
  };
}
