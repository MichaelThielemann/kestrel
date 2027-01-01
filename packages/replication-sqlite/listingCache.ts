import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Point, ReplicaListing } from "./listing.ts";

/** How long, in milliseconds, a listing of the replica answers `points()` while the instance writes no snapshot or segment. */
export const LISTING_REUSE_MS = 5 * 60_000;

const LATEST_LISTING_MS = 60_000;
const LATEST_WAIT_MS = 3_000;

/** A listing with the time it was started. */
export interface SeenListing {
  listing: ReplicaListing;
  at: number;
}

/** The latest listing, or why there is none that is recent enough. */
export type LatestListing = SeenListing | "listing-failed" | "listing-slow";

const POINT_NAME = /^[^/]+\/(?:snapshot\.db|wal\/[^/]+\.wal)$/;

/** The listing an instance made last, and the blobstore through which every write of a snapshot or segment makes it stale. */
export interface ListingCache {
  /** `store`, counting each put, remove and move of a snapshot or segment under `<prefix>gen/` when it starts and when it has settled, since a listing made in between can lack it. */
  blobs: Blobstore;
  /** The reused listing while it is at most {@link LISTING_REUSE_MS} old and no snapshot or segment was written since, else a new one. */
  points: () => Promise<Result<Point[], BlobstoreError>>;
  /** Marks the start of a listing made elsewhere, such as the one of a retention pass. */
  mark: () => { at: number; writes: number };
  /** Keeps `points`, listed at `mark` and shortened by `removed` snapshots and segments since, unless anything else was written in between. */
  remember: (points: Point[], mark: { at: number; writes: number }, removed: number) => void;
  /** Keeps a listing made elsewhere at `at` for `latest()`. */
  seen: (listing: ReplicaListing, at: number) => void;
  /**
   * The latest listing of the instance while it is at most a minute old, whatever was written since, else a new one.
   * At most one new listing is started a minute, also after one that failed or has not ended, however often this is
   * called. Answers `listing-slow` when it takes longer than three seconds; it goes on, and a later call takes it.
   */
  latest: () => Promise<LatestListing>;
}

async function settledIn(task: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([task.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A {@link ListingCache} over `store` for the replica under `prefix`; `list` lists it through the returned `blobs`. */
export function createListingCache(
  store: Blobstore,
  prefix: string,
  now: () => number,
  list: (blobs: Blobstore) => Promise<Result<ReplicaListing, BlobstoreError>>,
): ListingCache {
  let writes = 0;
  let listed: { points: Point[]; at: number; writes: number } | null = null;
  const counted = async <T>(keys: string[], write: () => Promise<T>): Promise<T> => {
    const touched = keys.filter(
      (key) => key.startsWith(`${prefix}gen/`) && POINT_NAME.test(key.slice(prefix.length + 4)),
    ).length;
    writes += touched;
    try {
      return await write();
    } finally {
      writes += touched;
    }
  };
  const blobs: Blobstore = {
    get: (key) => store.get(key),
    list: (listPrefix) => store.list(listPrefix),
    put: (key, data, options) => counted([key], () => store.put(key, data, options)),
    remove: (key) => counted([key], () => store.remove(key)),
    move: (from, to) => counted([from, to], () => store.move(from, to)),
  };
  const mark = (): { at: number; writes: number } => ({ at: now(), writes });
  const recent = (at: number): boolean => now() >= at && now() - at <= LATEST_LISTING_MS;
  let latest: SeenListing | null = null;
  let attempt: { at: number; ended: Promise<unknown> } | null = null;
  const seen = (listing: ReplicaListing, at: number): void => {
    if (latest === null || at >= latest.at || latest.at > now()) latest = { listing, at };
  };
  const listNow = async (): Promise<Result<Point[], BlobstoreError>> => {
    const at = mark();
    const fresh = await list(blobs);
    if (isErr(fresh)) return fresh;
    seen(fresh.value, at.at);
    if (writes === at.writes) listed = { points: fresh.value.points, at: at.at, writes };
    return ok([...fresh.value.points]);
  };
  return {
    blobs,
    mark,
    remember: (points, at, removed) => {
      if (writes - at.writes === 2 * removed) listed = { points, at: at.at, writes };
    },
    points: async () => {
      const reusable = listed;
      if (reusable !== null && reusable.writes === writes && now() - reusable.at <= LISTING_REUSE_MS)
        return ok([...reusable.points]);
      return listNow();
    },
    seen,
    latest: async () => {
      if (latest !== null && recent(latest.at)) return latest;
      if (attempt === null || !recent(attempt.at)) attempt = { at: now(), ended: listNow().catch(() => null) };
      const ended = await settledIn(attempt.ended, LATEST_WAIT_MS);
      if (latest !== null && recent(latest.at)) return latest;
      return ended ? "listing-failed" : "listing-slow";
    },
  };
}
