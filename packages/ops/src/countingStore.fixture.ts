import type { ObjectStore } from "./store.ts";

/** What a {@link countingStore} saw. */
export interface StoreCounts {
  /** The most `get` calls that were in flight at the same time. */
  peakGets: number;
  gets: number;
  lists: number;
}

/** Wraps `store` and counts its calls, so a test can bound the concurrency and the listings of an operation. */
export function countingStore(store: ObjectStore): { store: ObjectStore; counts: StoreCounts } {
  const counts: StoreCounts = { peakGets: 0, gets: 0, lists: 0 };
  let inFlight = 0;
  return {
    counts,
    store: {
      ...store,
      list: (prefix) => {
        counts.lists += 1;
        return store.list(prefix);
      },
      get: async (key) => {
        counts.gets += 1;
        inFlight += 1;
        counts.peakGets = Math.max(counts.peakGets, inFlight);
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return await store.get(key);
        } finally {
          inFlight -= 1;
        }
      },
    },
  };
}
