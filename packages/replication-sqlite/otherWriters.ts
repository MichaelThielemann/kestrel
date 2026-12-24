import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { namedByTimeAlone, snapshotTime, type GenerationMarker, type Point, type ReplicaListing } from "./impl.ts";
import type { PlainNote } from "./noteCodes.ts";
import type { Superseded } from "./supersedes.ts";

/** How long, in milliseconds, a sealed generation of another process has to be the newest one in every listing before this process writes a snapshot over it. */
export const SUPERSEDE_AFTER_MS = 5 * 60_000;

const NEWER = "replication/sqlite: another process writes to this replica and its generation is newer than the one of this process, so a start on an empty disk does not bring back what only this process saved";
const PLACED = "replication/sqlite: a restore was placed in this replica on purpose (origin.json) after the newest snapshot of this process, and another process has written a newer one since";
const PLACED_FIX = "stop this process and take no snapshot in it: after replication.snapshot, or the one due every snapshotSeconds, the restore is no longer the newest generation and a start does not use it; only if the restore is not wanted, stop the other process instead and run replication.snapshot in this one";
const WRITES = "replication/sqlite: another process writes to this replica; what only that process saved is not in this database";
const WRITES_FIX = "stop the other process if it still runs; only one process may write to a prefix";
const NEWEST_AGAIN = "replication/sqlite: the newest generation of the replica is from this process again";
const SUPERSEDED = "replication/sqlite: wrote a snapshot over the newer generation of another process with the configuration of this site, which had ended; a start on an empty disk restores the data of this process again, and what only the ended process saved is not in it";

/** What an instance found in its listings of the replica that another process wrote. */
export interface OtherWriters {
  /** Counts `generation` as one of this process. */
  own(generation: string): void;
  /** Says that the snapshot of `generation` is written, which makes it the newest one of the replica; `over` is the sealed generation of another process that it was written over, if any. */
  started(generation: string, over: Superseded | null): void;
  /**
   * Looks in a listing made at `listedAt` for what another process wrote, leaving out generations placed by a tool,
   * and logs a warning for each newer generation, once more when a placed restore appears beside it or goes away, and for the first other key. Answers the newer generation when it
   * is time to write a snapshot over it: it is sealed, it was the newest in every listing for {@link SUPERSEDE_AFTER_MS},
   * and no generation newer than the one of this process carries `origin.json`.
   */
  observe(listing: ReplicaListing, listedAt: number): string | null;
  /** The newer generation of another process when the last listing shows it sealed, else null. */
  ended(): string | null;
  /** The newer generation of another process while there is one, else the first other key; null without either. */
  note(): PlainNote | null;
}

interface Newer {
  generation: string;
  ownGeneration: string;
  seenAt: number;
  points: readonly Point[];
  listedAt: number;
  sealedSince: number | null;
  placed: boolean;
}

const iso = (at: number): string => new Date(at).toISOString();

/** The {@link OtherWriters} of an instance created at `startedAt`; `listedBefore` is the one of its options. */
export function watchOtherWriters(logger: Logger, retentionSeconds: number, startedAt: number, listedBefore: { keys: Iterable<string>; at: number } | undefined): OtherWriters {
  const ownGenerations = new Set<string>();
  let known: Set<string> | null = listedBefore ? new Set(listedBefore.keys) : null;
  let since = listedBefore?.at ?? startedAt;
  let ownNewest: string | null = null;
  let newer: Newer | null = null;
  let written: { key: string; seenAt: number } | null = null;
  const keptUntil = (from: number): string => iso(from + retentionSeconds * 1000);

  const fixOf = ({ generation, seenAt, sealedSince, placed }: Newer): string => {
    const after = `a start then restores the data of this process, and ${generation} stays at least until ${keptUntil(seenAt)}, restorable by its name`;
    if (placed) return PLACED_FIX;
    if (sealedSince === null) return `stop the other process, then run replication.snapshot in this one: ${after}`;
    return `run replication.snapshot in this process, or wait: the other process has ended, and this one writes the snapshot itself when its next listing, five minutes after the one that showed the end, still shows ${generation} as the newest; ${after}`;
  };

  const findNewer = ({ points, markers }: ReplicaListing, listedAt: number, foreign: (generation: string) => boolean): void => {
    if (ownNewest === null) return;
    const ownGeneration = ownNewest;
    let newest: Point | null = null;
    for (const point of points) if (point.kind === "snapshot" && point.generation > (newest?.generation ?? ownGeneration)) newest = point;
    const seen = newer;
    if (newest === null || !foreign(newest.generation)) {
      newer = null;
      if (newest === null && seen !== null) logger.info(NEWEST_AGAIN, { generation: ownGeneration, otherGeneration: seen.generation });
      return;
    }
    const { generation, key } = newest;
    const again = seen?.generation === generation ? seen : null;
    const placed = [...markers].some(([name, files]) => name > ownGeneration && files.has("origin") && !ownGenerations.has(name));
    newer = { generation, ownGeneration, seenAt: again?.seenAt ?? listedAt, points, listedAt, sealedSince: markers.get(generation)?.has("sealed") === true ? (again?.sealedSince ?? listedAt) : null, placed };
    if (again === null || again.placed !== placed) logWarn(logger, placed ? `${PLACED}, so a start on an empty disk does not bring back what only this process saved` : NEWER, { key, generation, ownGeneration, savedSince: iso(snapshotTime(generation)), hint: fixOf(newer) });
  };

  const findWritten = (points: readonly Point[], listedAt: number, baseline: ReadonlySet<string>, foreign: (generation: string) => boolean): void => {
    if (written !== null) return;
    const below = newer?.ownGeneration;
    const found = points.find((point) => foreign(point.generation) && !baseline.has(point.key) && (point.kind === "snapshot" || point.at > since) && (below === undefined || point.generation < below));
    if (!found) return;
    written = { key: found.key, seenAt: listedAt };
    logWarn(logger, WRITES, { key: found.key, generation: found.generation, hint: WRITES_FIX });
  };

  return {
    own: (generation) => void ownGenerations.add(generation),
    started(generation, over) {
      ownNewest = generation;
      const seen = newer;
      if (seen === null) return;
      newer = null;
      known = new Set([...(known ?? []), ...seen.points.map((point) => point.key)]);
      since = seen.listedAt;
      if (over === null) logger.info(NEWEST_AGAIN, { generation, otherGeneration: seen.generation });
      else logWarn(logger, SUPERSEDED, { generation, otherGeneration: over.generation, endedAt: over.sealedAt === null ? null : iso(over.sealedAt), keptUntil: keptUntil(seen.listedAt), hint: `if ${over.generation} holds the wanted data, restore it by its name while it is kept: kestrel restore --generation ${over.generation} of kestrel-ops` });
    },
    observe(listing, listedAt) {
      known ??= new Set(listing.points.filter((point) => point.kind === "snapshot" || point.at <= since).map((point) => point.key));
      const has = (generation: string, marker: GenerationMarker): boolean => listing.markers.get(generation)?.has(marker) === true;
      const foreign = (generation: string): boolean => !ownGenerations.has(generation) && !(namedByTimeAlone(generation) && has(generation, "origin"));
      findNewer(listing, listedAt, foreign);
      findWritten(listing.points, listedAt, known, foreign);
      const due = newer !== null && !newer.placed && newer.sealedSince !== null && listedAt - newer.sealedSince >= SUPERSEDE_AFTER_MS;
      return due ? (newer?.generation ?? null) : null;
    },
    ended: () => (newer === null || newer.sealedSince === null ? null : newer.generation),
    note() {
      const prefix = "replication/sqlite: another process writes to this replica";
      if (newer !== null) {
        const { generation, ownGeneration, seenAt, placed } = newer;
        const effect = namedByTimeAlone(generation) ? "a start on an empty disk is refused while it is there" : `a start on an empty disk restores ${generation}, without what only this process saved, at least everything since ${iso(snapshotTime(generation))}`;
        return { code: placed ? "restore-elsewhere" : "other-writer", text: `${placed ? PLACED : prefix}: its generation ${generation} (seen ${iso(seenAt)}) is newer than ${ownGeneration} of this process, so ${effect}; ${fixOf(newer)}` };
      }
      if (written !== null) return { code: "other-writer", text: `${prefix} (${written.key}, seen ${iso(written.seenAt)}); what only that process saved is not in this database; stop it if it still runs` };
      return null;
    },
  };
}
