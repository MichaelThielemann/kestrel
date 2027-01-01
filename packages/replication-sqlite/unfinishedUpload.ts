import { snapshotTime, type Point } from "./listing.ts";
import { newestGeneration } from "./newerGeneration.ts";

/** The warning of a start on an empty disk from a replica that holds traces of uploads but no snapshot. */
export const UNFINISHED_ONLY =
  "replication/sqlite: the replica holds no snapshot, only what an upload leaves that failed or that its process did not finish, so the database starts empty; if a database is expected here, stop, restore a backup and start again";

function continuedWithout(points: readonly Point[], generation: string): string | null {
  const before = newestGeneration(points.filter((point) => point.generation < generation));
  const segments = points.filter((point) => point.kind === "wal");
  if (segments.some((point) => point.generation === generation)) return null;
  return segments.some((point) => point.generation === before && point.at > snapshotTime(generation)) ? before : null;
}

/** The refusal of a start whose snapshot `key` has no checksum: `message`, or the older generation that went on without it. */
export function missingChecksumError(
  file: string,
  prefix: string,
  key: unknown,
  message: string,
  points: readonly Point[],
): string {
  if (typeof key !== "string") return message;
  const generation = points.find((point) => point.kind === "snapshot" && point.key === key)?.generation;
  const before = generation === undefined ? null : continuedWithout(points, generation);
  if (generation !== undefined && before !== null)
    return `replication/sqlite: refusing to restore ${file} from the replica: ${key} has no checksum ${key}.sha256, and generation ${before} before it holds changes saved after this snapshot: a 6.x release gave the upload up after an error, went on in ${before}, and the store finished the upload later. To start from ${before} with every change it holds, move ${prefix}gen/${generation}/ out of ${prefix}gen/ and start again. If two processes wrote to this replica at that time, compare the data of both generations first`;
  const lastSegment = key.endsWith(".wal")
    ? `; when ${key} is the last segment of its generation, move it out of the replica to start from the generation without it, which drops the transactions that segment committed; try kestrel restore --at of kestrel-ops first, which rebuilds the generation as far as its checksums allow`
    : "";
  return `replication/sqlite: refusing to restore ${file} from the replica: ${key} has no checksum ${key}.sha256: a release before 6.1 wrote it, or 6.1 stopped right after uploading it. To start, let the update of kestrel-ops (\`kestrel update prepare\` and the deploy) rebuild the replica, which promotes a generation with checksums, or start this project on 6.1 once and call replication.snapshot there${lastSegment}. See "Restores need a checksum" in the upgrade guide`;
}
