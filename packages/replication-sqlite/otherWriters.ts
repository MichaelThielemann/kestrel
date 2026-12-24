import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { namedByTimeAlone, type Point, type ReplicaListing } from "./impl.ts";
import type { PlainNote } from "./noteCodes.ts";

const NEWER = "replication/sqlite: another process writes to this replica and its generation is newer than the one of this process, so a start on an empty disk does not bring back what only this process saved";
const NEWER_FIX = "stop the other process, then run replication.snapshot in this one";
const WRITES = "replication/sqlite: another process writes to this replica; what only that process saved is not in this database";
const WRITES_FIX = "stop the other process if it still runs; only one process may write to a prefix";
const NEWEST_AGAIN = "replication/sqlite: the newest generation of the replica is from this process again";

/** What an instance found in its listings of the replica that another process wrote. */
export interface OtherWriters {
  /** Counts `generation` as one of this process. */
  own(generation: string): void;
  /** Says that the snapshot of `generation` is written, which makes it the newest one of the replica. */
  started(generation: string): void;
  /** Looks for what another process wrote, leaving out generations placed by a tool, and logs a warning for each newer generation and for the first other key. */
  observe(listing: ReplicaListing): void;
  /** The newer generation of another process while there is one, else the first other key; null without either. */
  note(): PlainNote | null;
}

/** The {@link OtherWriters} of an instance created at `startedAt`; `listedBefore` is the one of its options. */
export function watchOtherWriters(logger: Logger, now: () => number, startedAt: number, listedBefore: { keys: Iterable<string>; at: number } | undefined): OtherWriters {
  const ownGenerations = new Set<string>();
  let known: Set<string> | null = listedBefore ? new Set(listedBefore.keys) : null;
  let since = listedBefore?.at ?? startedAt;
  let ownNewest: string | null = null;
  let newer: { generation: string; ownGeneration: string; seenAt: number; listed: readonly Point[]; listedAt: number } | null = null;
  let written: { key: string; seenAt: number } | null = null;

  const findNewer = (points: readonly Point[], foreign: (point: Point) => boolean): void => {
    if (ownNewest === null) return;
    const ownGeneration = ownNewest;
    let newest: Point | null = null;
    for (const point of points) if (point.kind === "snapshot" && point.generation > (newest?.generation ?? ownGeneration)) newest = point;
    const seen = newer;
    if (newest === null || !foreign(newest)) {
      newer = null;
      if (newest === null && seen !== null) logger.info(NEWEST_AGAIN, { generation: ownGeneration, otherGeneration: seen.generation });
      return;
    }
    const { generation, key } = newest;
    const again = seen?.generation === generation;
    newer = { generation, ownGeneration, seenAt: again ? seen.seenAt : now(), listed: points, listedAt: now() };
    if (!again) logWarn(logger, NEWER, { key, generation, ownGeneration, hint: NEWER_FIX });
  };

  return {
    own: (generation) => void ownGenerations.add(generation),
    started(generation) {
      ownNewest = generation;
      if (newer === null) return;
      known = new Set([...(known ?? []), ...newer.listed.map((point) => point.key)]);
      since = newer.listedAt;
      logger.info(NEWEST_AGAIN, { generation, otherGeneration: newer.generation });
      newer = null;
    },
    observe({ points, markers }) {
      known ??= new Set(points.filter((point) => point.kind === "snapshot" || point.at <= since).map((point) => point.key));
      const baseline = known;
      const foreign = (point: Point): boolean => !ownGenerations.has(point.generation) && !(namedByTimeAlone(point.generation) && markers.get(point.generation)?.has("origin") === true);
      findNewer(points, foreign);
      if (written !== null) return;
      const below = newer?.ownGeneration;
      const found = points.find((point) => foreign(point) && !baseline.has(point.key) && (point.kind === "snapshot" || point.at > since) && (below === undefined || point.generation < below));
      if (!found) return;
      written = { key: found.key, seenAt: now() };
      logWarn(logger, WRITES, { key: found.key, generation: found.generation, hint: WRITES_FIX });
    },
    note() {
      const prefix = "replication/sqlite: another process writes to this replica";
      const seen = (at: number): string => `seen ${new Date(at).toISOString()}`;
      if (newer !== null) return { code: "other-writer", text: `${prefix}: its generation ${newer.generation} (${seen(newer.seenAt)}) is newer than ${newer.ownGeneration} of this process, so a start on an empty disk does not bring back what only this process saved; stop the other process, then run replication.snapshot here` };
      if (written !== null) return { code: "other-writer", text: `${prefix} (${written.key}, ${seen(written.seenAt)}); what only that process saved is not in this database; stop it if it still runs` };
      return null;
    },
  };
}
