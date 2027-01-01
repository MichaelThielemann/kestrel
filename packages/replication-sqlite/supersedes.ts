import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr } from "@michaelthielemann/kestrel/result";
import { snapshotTime, type ReplicaListing } from "./listing.ts";
import { readMarker, timeOrNull } from "./markers.ts";
import type { SupersededGenerationNote } from "./noteCodes.ts";

/** The content of `supersedes.json`: the sealed generation of another process that a process wrote its own snapshot over. Its later generations carry it too, while the retention keeps the other one. */
export interface Superseded {
  /** The generation of the other process. */
  generation: string;
  /** When that process ended, the `at` of its `sealed.json` in epoch milliseconds; null when that file holds none or could not be read. */
  sealedAt: number | null;
}

/** Until when at least the retention keeps `generation`, in epoch milliseconds, going by `listing`; null when that shows no snapshot of it. */
export function keptUntil(listing: ReplicaListing, generation: string, retentionSeconds: number): number | null {
  const own = listing.points.filter((point) => point.generation === generation);
  if (!own.some((point) => point.kind === "snapshot")) return null;
  const next = [...new Set([...listing.points.map((point) => point.generation), ...listing.markers.keys()])]
    .filter((name) => name > generation)
    .sort()[0];
  return (
    Math.max(...own.map((point) => point.at), next === undefined ? 0 : Math.floor(snapshotTime(next) / 1000) * 1000) +
    retentionSeconds * 1000
  );
}

/** `superseded` while the retention keeps its generation at `now`, going by `listing`, else null. */
export function whileKept(
  superseded: Superseded | null,
  listing: ReplicaListing,
  retentionSeconds: number,
  now: number,
): Superseded | null {
  return superseded !== null && (keptUntil(listing, superseded.generation, retentionSeconds) ?? 0) > now
    ? superseded
    : null;
}

const iso = (at: number): string => new Date(at).toISOString();

/**
 * Logs and answers the note of a start that rebuilt the missing `file` from `generation`, when that one carries
 * `supersedes.json`; null otherwise, and after a warning when the file cannot be read.
 */
export async function supersededNote(
  config: { file: string; prefix: string; retentionSeconds: number },
  blobs: Blobstore,
  listing: ReplicaListing,
  generation: string,
  logger: Logger,
): Promise<SupersededGenerationNote | null> {
  if (listing.markers.get(generation)?.has("supersedes") !== true) return null;
  const read = await readMarker(blobs, config.prefix, generation, "supersedes");
  const superseded = isErr(read) ? undefined : read.value?.generation;
  if (typeof superseded !== "string") {
    logWarn(
      logger,
      "replication/sqlite: the process that wrote the generation restored from had written a snapshot over one of another process, but the supersedes.json, which names that one, could not be read; what only the other process saved is not in this database",
      {
        file: config.file,
        generation,
        ...(isErr(read) ? errorData(read.error) : {}),
        hint: "look for an older generation with sealed.json in the replica and compare its data",
      },
    );
    return null;
  }
  const sealedAt = isErr(read) ? null : timeOrNull(read.value?.sealedAt);
  const kept = keptUntil(listing, superseded, config.retentionSeconds);
  const facts = { generation, supersededGeneration: superseded, sealedAt, keptUntil: kept };
  const situation = `replication/sqlite: the missing database file ${config.file} was restored from generation ${generation}, whose process had written a snapshot over generation ${superseded} of another process with the configuration of this site, after that one had ended${sealedAt === null ? "" : ` at ${iso(sealedAt)}`}; what only the ended process saved is not in this database`;
  const place =
    kept === null
      ? "the replica no longer holds that generation"
      : `the retention keeps that generation at least until ${iso(kept)}`;
  const fix =
    kept === null
      ? ""
      : `if it holds the wanted data, run kestrel restore --generation ${superseded} of kestrel-ops, or call replication.prepareRestore with that generation and restart on this disk`;
  logWarn(logger, `${situation}, and ${place}`, { file: config.file, ...facts, ...(fix === "" ? {} : { hint: fix }) });
  return {
    code: "superseded-generation",
    ...facts,
    text: `${situation}, and ${place}${fix === "" ? "" : `; ${fix}`}. This note goes away with the next start`,
  };
}
