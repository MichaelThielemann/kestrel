import { randomUUID } from "node:crypto";
import { runPaced, type Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { LEASE_MS, LockLost } from "./buildLock.ts";
import type { RebuildPlan } from "./rebuild.ts";
import type { Move } from "./routes.ts";
import { mergedMoves, runParts, type Diff } from "./runs.ts";
import { need } from "./store.ts";
import { docKey, eachInParts, reachablePath, rowId, RUNS, type Formatter, type RunRow } from "./table.ts";

const RUN_DOCUMENTS = 2_000;
const REPLACED = -1;
const COMPARED = -2;
const STORE_CALL_MS = 20_000;
const CORRECTED_NAMED = 20;

/**
 * How long after a takeover all paths are compared again. A part of the rows that the earlier process had handed to the store
 * before the takeover is written by then, or has failed: a store call of `persistence-sqlite` waits 15 s for its turn and 5 s for
 * the file by default, and the lease is over before a takeover. The factor leaves room for longer limits and for a process that stood still.
 */
export const LATE_ROWS_MS = 4 * (LEASE_MS + STORE_CALL_MS);

/** Why all paths are compared after a takeover, as the log says it. */
export const TAKEN_OVER =
  "a process took over the storing of the paths from another one in the last 7 days, and that one may have written single paths after it";

/** Logs the paths a comparison after a takeover corrects, the first 20 of them by name. */
export function logCorrected(logger: Logger, { changed }: Diff): void {
  logger.info(
    `site/default: stored paths are corrected that differ from the entries; the likely cause is that ${TAKEN_OVER}`,
    {
      total: changed.length,
      paths: changed.slice(0, CORRECTED_NAMED).flatMap(({ before, after }) => {
        const row = after ?? before;
        return row === null
          ? []
          : [
              {
                type: row.type,
                id: row.docId,
                locale: row.locale,
                from: before?.tail ?? null,
                to: after?.tail ?? null,
              },
            ];
      }),
    },
  );
}

/** The stored runs as a rebuild reads and writes them. */
export interface RebuildRuns {
  /** The documents the runs after `seq` touched. */
  touchedSince(seq: number): Promise<Set<string>>;
  /** The runs of rebuilds that write or stopped halfway. */
  interrupted(): Promise<RunRow[]>;
  /**
   * Stores what `current` changes, together with the interrupted runs it replaces, as runs that do not count yet and answers
   * their ids. Beside other processes a replaced run stays as a mark for {@link RebuildRuns.mayHaveLateRows}.
   */
  store(current: RebuildPlan, seq: number, pace: Pace): Promise<string[]>;
  /** Lets the runs `ids` count as `seq`. Throws {@link LockLost} when another rebuild has replaced one of them. */
  count(ids: readonly string[], seq: number): Promise<void>;
  /** Whether a rebuild was taken over whose process can have written one more part of the rows after that. */
  mayHaveLateRows(): Promise<boolean>;
  /** Whether a takeover happened by `until` after which the paths were not compared again. */
  isComparisonDue(until: number): Promise<boolean>;
  /** Records that the paths were compared again after every takeover by `until`. */
  recordComparison(until: number): Promise<void>;
}

export function createRebuildRuns({
  db,
  format,
  shared,
  now,
}: {
  db: Persistence;
  format: Formatter;
  shared: boolean;
  now: () => number;
}): RebuildRuns {
  const interrupted = async (): Promise<RunRow[]> =>
    need(await db.findMany<RunRow>(RUNS, { seq: 0 }, { sort: { at: "asc" } }), "persistence@2").items;

  return {
    async touchedSince(seq) {
      const { items } = need(await db.findMany<RunRow>(RUNS, { seq: { gt: seq } }), "persistence@2");
      return new Set(items.flatMap((run) => run.touched));
    },

    interrupted,

    async store(current, seq, pace) {
      const taken = await interrupted();
      const run = await runPaced(runParts(format, current.change, seq), pace);
      if (taken.length > 0) {
        const byId = new Map(current.derived.rows.map((row) => [row.id, row]));
        const earlier = taken
          .flatMap(({ moves }) => moves)
          .map((move) => ({ ...move, to: reachablePath(format, byId.get(rowId(move.type, move.id, move.locale))) }));
        run.moves = mergedMoves(earlier, run.moves, seq);
        for (const { touched } of taken) for (const key of touched) run.touched.add(key);
      }
      const moves = new Map<string, Move[]>();
      await runPaced(
        eachInParts(current.previous ? run.moves : [], (move) => {
          const key = docKey(move.type, move.id);
          const known = moves.get(key);
          if (known === undefined) moves.set(key, [move]);
          else known.push(move);
        }),
        pace,
      );
      const ids: string[] = [];
      const keys = [...run.touched];
      for (let from = 0; from === 0 || from < keys.length; from += RUN_DOCUMENTS) {
        await pace();
        const touched = keys.slice(from, from + RUN_DOCUMENTS);
        const id = randomUUID();
        need(
          await db.createOne<RunRow>(RUNS, {
            id,
            runId: null,
            seq: 0,
            touched,
            moves: touched.flatMap((key) => moves.get(key) ?? []),
            announced: true,
            at: now(),
          }),
          "persistence@2",
        );
        ids.push(id);
      }
      const replaced = { id: { in: taken.map(({ id }) => id) } };
      if (taken.length > 0)
        need(
          shared
            ? await db.updateMany<RunRow>(RUNS, replaced, { seq: REPLACED, touched: [], moves: [], at: now() })
            : await db.deleteMany(RUNS, replaced),
          "persistence@2",
        );
      return ids;
    },

    async count(ids, seq) {
      const counted = await db.updateMany<RunRow>(RUNS, { id: { in: [...ids] }, seq: 0 }, { seq, announced: false });
      if (need(counted, "persistence@2") !== ids.length) throw new LockLost();
    },

    async mayHaveLateRows() {
      return need(await db.count(RUNS, { seq: { lte: 0 } }), "persistence@2") > 0;
    },

    async isComparisonDue(until) {
      return need(await db.count(RUNS, { seq: REPLACED, at: { lte: until } }), "persistence@2") > 0;
    },

    async recordComparison(until) {
      need(
        await db.updateMany<RunRow>(RUNS, { seq: REPLACED, at: { lte: until } }, { seq: COMPARED }),
        "persistence@2",
      );
    },
  };
}
