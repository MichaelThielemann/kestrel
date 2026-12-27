import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Document, Persistence, PersistenceError } from "../persistence2.ts";

/**
 * What the row of an entry holds for the helpers that run it. An entry is `scheduled` once its event is raised, `running`
 * while a run holds it, `retrying` between a refused run and the next start, and in a state of the module's own before
 * and after. `generation` goes up each time the entry is raised or put back.
 */
export interface EntryState extends Document {
  state: string;
  generation: number;
  attempts: number;
  runId: string | null;
}

/**
 * Whether an event was raised for an earlier run of the entry than the one it is at: each time the entry is raised its
 * generation goes up by one, and an entry in one of the states `waiting` waits to be raised and has no run under way. It
 * proves nothing about an event that is not the job's.
 */
export function isSuperseded(
  row: Pick<EntryState, "state" | "generation">,
  event: { generation: number },
  waiting: readonly string[],
): boolean {
  return row.generation !== event.generation || waiting.includes(row.state);
}

/** Which entries {@link EntryRuns.release} looks at and what becomes of one that no run answered for. */
export interface ReleaseOptions<E extends EntryState> {
  /** The entries whose run counts as lost: the job's, and since when nothing was heard of them where the module keeps a time. */
  filter: Record<string, unknown>;
  maxAttempts: number;
  /** The most entries one call takes. */
  limit: number;
  /** What becomes of an entry that is still `retrying` before it had `maxAttempts` runs: `givenUp` where the event is delivered again by itself, so that none that came means none will; `putBack` where the module starts it again. */
  whenRetrying: "putBack" | "givenUp";
  /** The change that lets the entry run again. */
  putBack: (row: E) => Record<string, unknown>;
  /** The change that settles an entry that is not run again. */
  givenUp: (row: E) => Record<string, unknown>;
}

/** What {@link createEntryRuns} answers. Each method changes an entry only while it is as it was read, so that of two that ask one gets it. */
export interface EntryRuns<E extends EntryState> {
  /** Schedules the entry for its next run; answers the generation its event names, `null` when another process raised it. */
  raise: (row: E, patch?: Record<string, unknown>) => Promise<Result<number | null, PersistenceError>>;
  /** Gives the entry to the run `runId` that `event` started, which counts as one more attempt; `false` when the entry is past the event's generation, or another run or a cancel took it. */
  claim: (
    row: E,
    event: { generation: number },
    runId: string,
    patch?: Record<string, unknown>,
  ) => Promise<Result<boolean, PersistenceError>>;
  /** The entry the run `runId` holds, `null` when it holds none. */
  heldBy: (runId: string) => Promise<Result<E | null, PersistenceError>>;
  /** Writes what the run `runId` left of the entry it holds; `false` when it does not hold the entry any more. */
  end: (row: E, runId: string, patch: Record<string, unknown>) => Promise<Result<boolean, PersistenceError>>;
  /** Takes the entries whose run was lost back or gives them up: up after `maxAttempts` runs, and as `whenRetrying` says. */
  release: (options: ReleaseOptions<E>) => Promise<Result<void, PersistenceError>>;
}

/** Raises, claims, ends and releases the entries of jobs in the collection `entries`. `stamp` answers what every change of an entry writes besides, such as its time; without it a change leaves no trace of when it was. */
export function createEntryRuns<E extends EntryState>(
  db: Persistence,
  entries: string,
  stamp: () => Record<string, unknown> = () => ({}),
): EntryRuns<E> {
  const change = async (
    filter: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Promise<Result<boolean, PersistenceError>> => {
    const changed = await db.updateMany(entries, filter, { ...patch, ...stamp() });
    return isErr(changed) ? changed : ok(changed.value === 1);
  };
  return {
    raise: async (row, patch = {}) => {
      const generation = row.generation + 1;
      const raised = await change(
        { id: row.id, state: row.state, generation: row.generation },
        { ...patch, state: "scheduled", generation },
      );
      return isErr(raised) ? raised : ok(raised.value ? generation : null);
    },
    claim: (row, event, runId, patch = {}) =>
      change(
        { id: row.id, state: { in: ["scheduled", "retrying"] }, generation: event.generation, attempts: row.attempts },
        { ...patch, state: "running", runId, attempts: row.attempts + 1 },
      ),
    heldBy: (runId) => db.findOne<E>(entries, { runId, state: "running" }),
    end: (row, runId, patch) => change({ id: row.id, runId, state: "running" }, patch),
    release: async ({ filter, maxAttempts, limit, whenRetrying, putBack, givenUp }) => {
      const lost = await db.findMany<E>(
        entries,
        { ...filter, state: { in: ["running", "scheduled", "retrying"] } },
        { limit },
      );
      if (isErr(lost)) return lost;
      for (const row of lost.value.items) {
        const spent = row.state !== "scheduled" && row.attempts >= maxAttempts;
        const up = spent || (row.state === "retrying" && whenRetrying === "givenUp");
        const released = await change(
          {
            ...filter,
            id: row.id,
            state: row.state,
            generation: row.generation,
            attempts: row.attempts,
            runId: row.runId,
          },
          up ? givenUp(row) : putBack(row),
        );
        if (isErr(released)) return released;
      }
      return ok(undefined);
    },
  };
}
