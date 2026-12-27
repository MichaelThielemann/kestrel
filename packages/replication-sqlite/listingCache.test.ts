import { describe, expect, it } from "vitest";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok, type Result } from "@michaelthielemann/kestrel/result";
import { listReplica } from "./impl.ts";
import { createListingCache } from "./listingCache.ts";

const SNAPSHOT = "replica/gen/20260101T000000Z/snapshot.db";
const MARKER = "replica/gen/20260101T000000Z/sealed.json";

function slowStore() {
  const keys = new Set<string>();
  const waiting: Array<(outcome: Result<void, BlobstoreError> | Error) => void> = [];
  const state = { lists: 0 };
  const settled = (): Promise<Result<void, BlobstoreError>> =>
    new Promise((resolve, reject) =>
      waiting.push((outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome))),
    );
  const store: Blobstore = {
    put: async (key) => {
      const outcome = await settled();
      keys.add(key);
      return outcome;
    },
    get: async () => ok(null),
    remove: async (key) => {
      const outcome = await settled();
      keys.delete(key);
      return outcome;
    },
    move: async (from, to) => {
      const outcome = await settled();
      keys.delete(from);
      keys.add(to);
      return outcome;
    },
    list: async (prefix) => {
      state.lists += 1;
      return ok([...keys].filter((key) => key.startsWith(prefix)).map((key) => ({ key, size: 1 })));
    },
  };
  const cache = createListingCache(
    store,
    "replica/",
    () => 0,
    (blobs) => listReplica(blobs, "replica/"),
  );
  const keysShown = async (): Promise<string[]> => expectOk(await cache.points()).map((point) => point.key);
  return {
    keys,
    state,
    cache,
    keysShown,
    settle: (outcome: Result<void, BlobstoreError> | Error) => waiting.shift()?.(outcome),
  };
}

const REFUSED = err(failure("TRANSIENT", "store answered 503 Slow Down"));

describe("the restore points after a write that was under way while the replica was listed", () => {
  it.each([
    ["was acknowledged", ok()],
    ["answered with an error", REFUSED],
  ])("show a snapshot whose upload %s", async (_case, outcome) => {
    const { cache, keysShown, settle } = slowStore();
    const put = cache.blobs.put(SNAPSHOT, new Uint8Array());
    expect(await keysShown()).toEqual([]);
    settle(outcome);
    expect(await put).toBe(outcome);
    expect(await keysShown()).toEqual([SNAPSHOT]);
  });

  it("come from a new listing when the upload threw", async () => {
    const { state, cache, keysShown, settle } = slowStore();
    const put = cache.blobs.put(SNAPSHOT, new Uint8Array());
    await keysShown();
    settle(new Error("socket hang up"));
    await expect(put).rejects.toThrow("socket hang up");
    await keysShown();
    expect(state.lists).toBe(2);
  });

  it("show a snapshot that was moved into place", async () => {
    const { cache, keysShown, settle } = slowStore();
    const moved = cache.blobs.move("elsewhere/snapshot.db", SNAPSHOT);
    expect(await keysShown()).toEqual([]);
    settle(ok());
    await moved;
    expect(await keysShown()).toEqual([SNAPSHOT]);
  });

  it("come from a new listing when more was written than the shortened one leaves out", async () => {
    const { cache, keysShown, settle } = slowStore();
    const mark = cache.mark();
    const put = cache.blobs.put(SNAPSHOT, new Uint8Array());
    settle(ok());
    await put;
    cache.remember([], mark, 0);
    expect(await keysShown()).toEqual([SNAPSHOT]);
  });

  it("no longer show a snapshot that was removed or moved away", async () => {
    const { keys, cache, keysShown, settle } = slowStore();
    for (const write of [
      () => cache.blobs.remove(SNAPSHOT),
      () => cache.blobs.move(SNAPSHOT, "elsewhere/snapshot.db"),
    ]) {
      keys.add(SNAPSHOT);
      const under = write();
      expect(await keysShown()).toEqual([SNAPSHOT]);
      settle(ok());
      await under;
      expect(await keysShown()).toEqual([]);
    }
  });

  it("answer from the listing made during the write of another file, and from one shortened by what was removed since", async () => {
    const { keys, state, cache, keysShown, settle } = slowStore();
    keys.add(SNAPSHOT);
    const put = cache.blobs.put(MARKER, new Uint8Array());
    expect(await keysShown()).toEqual([SNAPSHOT]);
    settle(ok());
    await put;
    expect(await keysShown()).toEqual([SNAPSHOT]);
    expect(state.lists).toBe(1);

    const mark = cache.mark();
    const removed = cache.blobs.remove(SNAPSHOT);
    settle(ok());
    await removed;
    cache.remember([], mark, 1);
    expect(await keysShown()).toEqual([]);
    expect(state.lists).toBe(1);
  });
});
