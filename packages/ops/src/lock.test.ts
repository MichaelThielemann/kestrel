import { describe, expect, it } from "vitest";
import { acquireLock } from "./lock.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import type { ObjectStore } from "./store.ts";

const LOCATION = "ops/";
const HELD = "aaaaaaaaaaaa";
const NEXT = "bbbbbbbbbbbb";
const POLL = { sleep: async () => undefined };

function listing(store: ObjectStore, hides: (nth: number, key: string) => boolean): ObjectStore {
  let nth = 0;
  return {
    ...store,
    list: async (prefix) => {
      const at = ++nth;
      return (await store.list(prefix)).filter((info) => !hides(at, info.key));
    },
  };
}

const startsOf = async (store: ObjectStore, runId: string): Promise<number> =>
  (await store.list(`${LOCATION}locks/${runId}/`)).filter((info) => info.key.includes("-start-")).length;

describe("taking the lock from a store whose listings lag", () => {
  it("waits for the release of a lock the first listing shows without it", async () => {
    const store = memoryStore(new MemoryBucket("lock"));
    await (await acquireLock(store, LOCATION, HELD, "backup create", Date.now)).release();
    await acquireLock(
      listing(store, (nth, key) => nth === 1 && key.includes("-released-")),
      LOCATION,
      NEXT,
      "restore",
      Date.now,
      POLL,
    );
    expect(await startsOf(store, NEXT)).toBe(1);
  });

  it("refuses while a held lock is missing in the second listing", async () => {
    const store = memoryStore(new MemoryBucket("lock"));
    await acquireLock(store, LOCATION, HELD, "backup create", Date.now);
    await expect(
      acquireLock(
        listing(store, (nth) => nth === 2),
        LOCATION,
        NEXT,
        "restore",
        Date.now,
        POLL,
      ),
    ).rejects.toThrow(`another run holds the lock: ${HELD} (backup create)`);
    expect(await startsOf(store, NEXT)).toBe(0);
  });

  it("refuses when one of two locks was released and the other one is missing in the second listing", async () => {
    const store = memoryStore(new MemoryBucket("lock"));
    const other = "cccccccccccc";
    const first = await acquireLock(store, LOCATION, HELD, "backup create", Date.now);
    await store.put(
      `${LOCATION}locks/${other}/20261224T100000Z-start-0000.json`,
      new TextEncoder().encode(JSON.stringify({ runId: other, command: "restore" })),
    );
    await first.release();
    const lagging = listing(store, (nth, key) => (nth === 1 ? key.includes("-released-") : key.includes(`/${other}/`)));
    await expect(acquireLock(lagging, LOCATION, NEXT, "restore", Date.now, POLL)).rejects.toThrow(
      `another run holds the lock: ${other}`,
    );
  });
});
