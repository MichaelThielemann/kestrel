import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Point } from "./impl.ts";

/** How long, in milliseconds, a listing of the replica answers `points()` while the instance writes no snapshot or segment. */
export const LISTING_REUSE_MS = 5 * 60_000;

const POINT_NAME = /^[^/]+\/(?:snapshot\.db|wal\/[^/]+\.wal)$/;

/** The listing an instance made last, and the blobstore through which every write of a snapshot or segment makes it stale. */
export interface ListingCache {
  /** `store`, counting each put, remove and move of a snapshot or segment under `<prefix>gen/`. */
  blobs: Blobstore;
  /** The reused listing while it is at most {@link LISTING_REUSE_MS} old and no snapshot or segment was written since, else a new one. */
  points: () => Promise<Result<Point[], BlobstoreError>>;
  /** Marks the start of a listing made elsewhere, such as the one of a retention pass. */
  mark: () => { at: number; writes: number };
  /** Keeps `points`, listed at `mark` and shortened by `removed` snapshots and segments since, unless anything else was written in between. */
  remember: (points: Point[], mark: { at: number; writes: number }, removed: number) => void;
}

/** A {@link ListingCache} over `store` for the replica under `prefix`; `list` lists it through the returned `blobs`. */
export function createListingCache(store: Blobstore, prefix: string, now: () => number, list: (blobs: Blobstore) => Promise<Result<Point[], BlobstoreError>>): ListingCache {
  let writes = 0;
  let listed: { points: Point[]; at: number; writes: number } | null = null;
  const counted = (key: string): void => {
    if (key.startsWith(`${prefix}gen/`) && POINT_NAME.test(key.slice(prefix.length + 4))) writes += 1;
  };
  const blobs: Blobstore = {
    get: (key) => store.get(key),
    list: (listPrefix) => store.list(listPrefix),
    put: (key, data, options) => {
      counted(key);
      return store.put(key, data, options);
    },
    remove: (key) => {
      counted(key);
      return store.remove(key);
    },
    move: (from, to) => {
      counted(from);
      counted(to);
      return store.move(from, to);
    },
  };
  const mark = (): { at: number; writes: number } => ({ at: now(), writes });
  return {
    blobs,
    mark,
    remember: (points, at, removed) => {
      if (writes - at.writes === removed) listed = { points, at: at.at, writes };
    },
    points: async () => {
      const reusable = listed;
      if (reusable !== null && reusable.writes === writes && now() - reusable.at <= LISTING_REUSE_MS) return ok([...reusable.points]);
      const at = mark();
      const fresh = await list(blobs);
      if (isErr(fresh)) return fresh;
      if (writes === at.writes) listed = { points: fresh.value, at: at.at, writes };
      return ok([...fresh.value]);
    },
  };
}
