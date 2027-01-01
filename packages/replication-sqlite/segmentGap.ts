import { snapshotTime, type Point } from "./listing.ts";

const seqOf = (point: Point): number => Number(/\/wal\/\d+-(\d+)-[0-9TZ]+\.wal$/.exec(point.key)?.[1] ?? Number.NaN);

/**
 * The newest state of `generation` that `kestrel restore --at` of kestrel-ops rebuilds although its listing lacks
 * WAL segments: the latest time, among the snapshot time and the segment times, at which no sequence number is
 * missing among the segments it applies, those before the first segment in key order stamped after it. `last` is
 * the sequence number of the last segment that time applies, -1 for the snapshot alone. Null when every such time
 * applies a segment after a missing one.
 */
export function newestCompletePoint(points: readonly Point[], generation: string): { at: number; last: number } | null {
  const wal = points
    .filter((p) => p.generation === generation && p.kind === "wal")
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const shown = new Set(wal.map(seqOf));
  const taken = snapshotTime(generation);
  const times = [...new Set([taken, ...wal.map((p) => p.at)])].filter((at) => at >= taken).sort((a, b) => b - a);
  for (const at of times) {
    const later = wal.findIndex((p) => p.at > at);
    const applied = (later < 0 ? wal : wal.slice(0, later)).map(seqOf);
    const until = Math.max(-1, ...applied) + 1;
    if (Array.from({ length: until }, (_, seq) => seq).every((seq) => shown.has(seq))) return { at, last: until - 1 };
  }
  return null;
}

/** The reason a start refuses to rebuild a missing database file from `generation`, which has no seal and whose listing lacks the WAL segments numbered `gaps`. */
export function segmentGapError(
  file: string,
  prefix: string,
  generation: string,
  gaps: readonly number[],
  points: readonly Point[],
): string {
  const numbers = `segment${gaps.length > 1 ? "s" : ""} ${gaps.join(", ")}`;
  const head = `refusing to restore ${file} from generation ${generation}: it has no sealed.json, and repeated listings of ${prefix}gen/${generation}/wal/ lack WAL ${numbers} below later ones, so applying the segments after the gap would build a state that never existed. The blobstore lists new keys late, or segments were removed; when the listing catches up, start again.`;
  const point = newestCompletePoint(points, generation);
  if (point === null)
    return `${head} No time rebuilds this generation without a segment after the gap; to start from its last complete state, move the WAL segments from number ${gaps[0] ?? 0} on out of ${prefix}gen/${generation}/wal/ and start again.`;
  const at = new Date(point.at).toISOString();
  const upTo = point.last < 0 ? "its snapshot alone" : `its segments up to number ${point.last}`;
  return `${head} To start from the newest complete state, ${upTo}, run \`kestrel restore --at ${at}\` of kestrel-ops: it rebuilds the generation as of that time, reports what the restore discards and starts the app from it.`;
}
