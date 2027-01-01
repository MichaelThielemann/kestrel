import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { isMarker, readSealedSegments, type GenerationMarker } from "./markers.ts";
import { newestGeneration, placedWithoutSnapshot } from "./newerGeneration.ts";

export interface Point {
  generation: string;
  at: number;
  kind: "snapshot" | "wal";
  key: string;
}

/** What one listing of `<prefix>gen/` shows: the restore points and, per generation, the marker files next to them. */
export interface ReplicaListing {
  /** The snapshots and WAL segments, without the snapshot of a generation that carries `abandoned.json`. */
  points: Point[];
  markers: Map<string, Set<GenerationMarker>>;
  /** The size in bytes the store listed for each key of `points`. */
  sizes?: Map<string, number>;
  /** Every generation with a point or a marker, and every one a process named with an order key that shows only the checksum of a snapshot whose upload can still arrive. A placement in progress, named by its time alone, is not one before its snapshot or `origin.json` shows. */
  generations?: Set<string>;
  /** The keys of the snapshots left out of `points`: uploads that arrived after their process had given them up. */
  late?: string[];
}

export const pad = (n: number, w: number): string => String(n).padStart(w, "0");
export const stamp = (ms: number): string =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
export const unstamp = (s: string): number =>
  Date.parse(s.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
export const orderKey = (ms: number): string => ms.toString(16).padStart(12, "0");
const TIME_ONLY = /^\d{8}T\d{6}Z$/;

/** Whether a generation is named by its time alone, the way a 5.x release and a placement name it, without the order key this version appends. */
export function namedByTimeAlone(generation: string): boolean {
  return TIME_ONLY.test(generation);
}
export const generationTime = (generation: string): number => {
  const order = /^[0-9a-f]{12}/.exec(generation.slice(17))?.[0];
  const time = unstamp(generation.slice(0, 16));
  return order === undefined ? time : Math.max(time, Number.parseInt(order, 16));
};
/** The time the snapshot of `generation` was taken, read from its name, in epoch milliseconds: the time a restore to a point in time compares with. */
export function snapshotTime(generation: string): number {
  const parts = /^([0-9a-f]{12})([0-9a-f]{12})/.exec(generation.slice(17));
  const time = unstamp(generation.slice(0, 16));
  if (!parts) return time;
  const order = Number.parseInt(parts[1] ?? "", 16);
  const taken = Number.parseInt(parts[2] ?? "", 16);
  return order >= time && order < time + 1000 && taken <= order ? taken : time;
}

/**
 * The generations a start must not restore from: named by their time alone, without `origin.json`, and sorting
 * after `newest`, the newest generation that is named with an order key or carries `origin.json`. Both are empty
 * when the replica holds no generation of either kind, as a replica written only by 5.x releases does.
 */
export function unplacedNewerGenerations(listing: ReplicaListing): { newest: string | null; generations: string[] } {
  const generations = [...new Set(listing.points.filter((p) => p.kind === "snapshot").map((p) => p.generation))].sort();
  const newest =
    generations.filter((g) => !TIME_ONLY.test(g) || listing.markers.get(g)?.has("origin") === true).at(-1) ?? null;
  return { newest, generations: newest === null ? [] : generations.filter((g) => g > newest) };
}

/** Lists `<prefix>gen/` once: every snapshot and WAL segment as a {@link Point}, and the marker files of each generation. */
export async function listReplica(blobs: Blobstore, prefix: string): Promise<Result<ReplicaListing, BlobstoreError>> {
  const list = await blobs.list(`${prefix}gen/`);
  if (isErr(list)) return list;
  const points: Point[] = [];
  const markers = new Map<string, Set<GenerationMarker>>();
  const sizes = new Map<string, number>();
  const generations = new Set<string>();
  for (const info of list.value) {
    const awaited = /gen\/(\d{8}T\d{6}Z-[0-9a-f]+)\/snapshot\.db\.sha256$/.exec(info.key)?.[1];
    if (awaited !== undefined) generations.add(awaited);
    const m =
      /gen\/(\d{8}T\d{6}Z(?:-[0-9a-f]+)?)\/(snapshot\.db|wal\/(\d+)-(\d+)-([0-9TZ]+)\.wal|(origin|applied|sealed|synced|supersedes|abandoned)\.json)$/.exec(
        info.key,
      );
    if (!m) continue;
    const generation = m[1] ?? "";
    generations.add(generation);
    const marker = m[6];
    if (isMarker(marker)) markers.set(generation, (markers.get(generation) ?? new Set<GenerationMarker>()).add(marker));
    else {
      points.push(
        m[2] === "snapshot.db"
          ? { generation, at: snapshotTime(generation), kind: "snapshot", key: info.key }
          : { generation, at: unstamp(m[5] ?? ""), kind: "wal", key: info.key },
      );
      sizes.set(info.key, info.size);
    }
  }
  const isLate = (point: Point): boolean =>
    point.kind === "snapshot" && markers.get(point.generation)?.has("abandoned") === true;
  const late = points.filter(isLate).map((point) => point.key);
  for (const key of late) sizes.delete(key);
  const restorable = points.filter((point) => !isLate(point));
  restorable.sort(
    (a, b) =>
      a.generation.localeCompare(b.generation) ||
      (a.kind === "snapshot" ? -1 : b.kind === "snapshot" ? 1 : a.key.localeCompare(b.key)),
  );
  return ok({ points: restorable, markers, sizes, generations, late });
}

/** The generations `points` holds a snapshot of, oldest first by name. */
export const restorableGenerations = (points: readonly Point[]): string[] =>
  [...new Set(points.filter((point) => point.kind === "snapshot").map((point) => point.generation))].sort();

/** The generation that replaces `generation` for the retention, which counts from its snapshot: the next one of `restorable`, {@link restorableGenerations}. */
export const generationAfter = (restorable: readonly string[], generation: string): string | undefined =>
  restorable.find((name) => name > generation);

/** How {@link listSealedReplica} waits for a listing that lags behind a seal. */
export interface SealedListingOptions {
  /** How many listings at most. Default 10. */
  attempts?: number;
  /** Milliseconds between two listings. Default 500. */
  delayMs?: number;
  /** Waits between two listings. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

export const segmentSeq = (key: string): number =>
  Number(/\/wal\/\d+-(\d+)-[0-9TZ]+\.wal$/.exec(key)?.[1] ?? Number.NaN);

/**
 * Lists the replica, and lists it again, up to `attempts` listings, while the listing of the newest generation
 * with a snapshot lacks a WAL segment its `sealed.json` names or, without a seal, a sequence number below the
 * highest it shows, or while a generation named by its time alone that sorts after it shows `origin.json` but
 * no snapshot. The seal is read from the blobstore whether or not a listing shows it, once per generation, and
 * again when a later listing shows a seal the read did not find.
 * `missing` is how many of the sequence numbers `0` to `segments - 1` the last listing still lacks: 0 when it
 * shows them all or when the generation has no seal. `gaps` names the sequence numbers below the highest one the
 * last listing shows that it lacks, for a generation without a seal; empty with a seal. `withoutSnapshot` names the generations named by their
 * time alone after the newest one with a snapshot that the last listing shows with `origin.json` alone; a
 * generation named with an order key that shows `origin.json` alone is one whose process stopped while it
 * started it, and counts nowhere.
 */
export async function listSealedReplica(
  blobs: Blobstore,
  prefix: string,
  options: SealedListingOptions = {},
): Promise<
  Result<
    {
      listing: ReplicaListing;
      generation: string | null;
      segments: number | null;
      missing: number;
      gaps: number[];
      withoutSnapshot: string[];
    },
    BlobstoreError
  >
> {
  const attempts = Math.max(1, options.attempts ?? 10);
  const delayMs = options.delayMs ?? 500;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const seals = new Map<string, number | null>();
  for (let attempt = 1; ; attempt++) {
    const listed = await listReplica(blobs, prefix);
    if (isErr(listed)) return listed;
    const listing = listed.value;
    const generation = newestGeneration(listing.points);
    let segments: number | null = null;
    if (generation !== null) {
      if (
        !seals.has(generation) ||
        (seals.get(generation) === null && listing.markers.get(generation)?.has("sealed") === true)
      ) {
        const read = await readSealedSegments(blobs, prefix, generation);
        if (isErr(read)) return read;
        seals.set(generation, read.value);
      }
      segments = seals.get(generation) ?? null;
    }
    const shown = new Set(
      listing.points.filter((p) => p.generation === generation && p.kind === "wal").map((p) => segmentSeq(p.key)),
    );
    let missing = 0;
    for (let seq = 0; segments !== null && seq < segments; seq++) if (!shown.has(seq)) missing += 1;
    const gaps =
      segments === null
        ? Array.from({ length: Math.max(0, ...shown) }, (_, seq) => seq).filter((seq) => !shown.has(seq))
        : [];
    const withoutSnapshot = placedWithoutSnapshot(listing, generation);
    if ((missing === 0 && gaps.length === 0 && withoutSnapshot.length === 0) || attempt >= attempts)
      return ok({ listing, generation, segments, missing, gaps, withoutSnapshot });
    await sleep(delayMs);
  }
}
