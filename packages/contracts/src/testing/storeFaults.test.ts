import { describe, expect, it } from "vitest";
import type { AtomicVerdict } from "@michaelthielemann/kestrel/atomic";
import { createFakeBlobstore } from "./fakeBlobstore.ts";
import { createFakePersistence } from "./fakePersistence.ts";
import { expectErr, expectOk } from "./result.ts";
import { createStoreFaults, type FaultKind } from "./storeFaults.ts";

const DATA = new Uint8Array([1]);
const KINDS: FaultKind[] = ["refused", "kept", "dead", "late"];
const INFO = { pipeline: "save", group: 1 };

async function stores() {
  const store = createFakePersistence();
  const files = createFakeBlobstore();
  expectOk(await store.ensureCollection("rows", { name: "string" }));
  const faults = createStoreFaults();
  const ids = async () => expectOk(await store.findMany("rows", {}, { sort: { id: "asc" } })).items.map(({ id }) => id);
  const keys = async () => expectOk(await files.list("")).map(({ key }) => key);
  return { store, files, faults, db: faults.persistence(store), blobs: faults.blobstore(files), ids, keys };
}

const unanswered = async (call: Promise<unknown>): Promise<boolean> =>
  (await Promise.race([call, new Promise((resolve) => setTimeout(resolve, 5, "unanswered"))])) === "unanswered";

describe("storeFaults: a single call", () => {
  it("counts the calls to both stores in their order, and only while armed", async () => {
    const { db, blobs, faults } = await stores();
    await blobs.put("before", DATA);
    faults.arm();
    expectOk(await blobs.put("a", DATA));
    expectOk(await db.count("rows", {}));
    faults.disarm();
    await blobs.put("after", DATA);
    expect(faults.calls).toEqual([
      { store: "blobstore", method: "put", target: "a", inGroup: false },
      { store: "persistence", method: "count", target: "rows", inGroup: false },
    ]);
    expect(faults.hit).toBeUndefined();
  });

  it("refused: answers a retryable error, stores nothing, and the next call succeeds", async () => {
    const { blobs, faults, keys } = await stores();
    faults.arm({ call: 2, kind: "refused" });
    expectOk(await blobs.put("a", DATA));
    expect(expectErr(await blobs.put("b", DATA), "TRANSIENT").retryable).toBe(true);
    expectOk(await blobs.put("c", DATA));
    expect(await keys()).toEqual(["a", "c"]);
    expect(faults.hit).toMatchObject({ method: "put", target: "b" });
    expect(await faults.land()).toBe(false);
  });

  it("kept: answers an error and stores", async () => {
    const { db, faults, ids } = await stores();
    faults.arm({ call: 1, kind: "kept" });
    expectErr(await db.createOne("rows", { id: "a", name: "a" }), "TRANSIENT");
    expect(await ids()).toEqual(["a"]);
  });

  it("dead: neither this call nor a later one is carried out or answered, also once disarmed", async () => {
    const { db, blobs, faults, ids, keys } = await stores();
    faults.arm({ call: 1, kind: "dead" });
    const first = db.createOne("rows", { id: "a", name: "a" });
    await faults.died;
    expect(faults.dead).toBe(true);
    faults.disarm();
    expect(await Promise.all([first, blobs.put("a", DATA), db.count("rows", {})].map(unanswered))).toEqual([
      true,
      true,
      true,
    ]);
    expect([await ids(), await keys()]).toEqual([[], []]);
  });

  it("dead: a call already on its way takes effect and is not answered", async () => {
    const { db, blobs, faults, ids } = await stores();
    faults.arm({ call: 2, kind: "dead" });
    const first = db.createOne("rows", { id: "a", name: "a" });
    void blobs.put("a", DATA);
    expect(await unanswered(first)).toBe(true);
    expect(await ids()).toEqual(["a"]);
  });

  it("late: answers an error and stores what was sent once the test lets it land, one time", async () => {
    const { files, blobs, faults, keys } = await stores();
    faults.arm({ call: 1, kind: "late" });
    const sent = new Uint8Array([1]);
    expectErr(await blobs.put("a", sent), "TRANSIENT");
    sent[0] = 2;
    expect(await keys()).toEqual([]);
    expect(await faults.land()).toBe(true);
    expect(expectOk(await files.get("a"))).toEqual(new Uint8Array([1]));
    expectOk(await files.remove("a"));
    expect(await faults.land()).toBe(false);
    expect(await keys()).toEqual([]);
  });

  it.each(["kept", "late"] as const)("%s: a call that only reads fails and has nothing to land", async (kind) => {
    const { db, faults } = await stores();
    faults.arm({ call: 1, kind });
    expectErr(await db.findMany("rows", {}), "TRANSIENT");
    expect(await faults.land()).toBe(false);
  });

  it("passes on what the store throws for a wiring error", async () => {
    const { db, faults } = await stores();
    faults.arm({ call: 2, kind: "refused" });
    await expect(db.count("nowhere", {})).rejects.toThrow(/unknown collection/);
  });

  it("replaces the methods of a store in place", async () => {
    const { store, files, faults } = await stores();
    expect(faults.blobstore(files, { inPlace: true })).toBe(files);
    expect(faults.persistence(store, { inPlace: true })).toBe(store);
    faults.arm({ call: 1, kind: "refused" });
    expectErr(await files.put("a", DATA), "TRANSIENT");
    await store.scope(INFO, async () => "commit");
    expect(faults.calls.map(({ method }) => method)).toEqual(["put", "commit"]);
  });
});

describe("storeFaults: a call inside an atomic group", () => {
  const inGroup = async (kind: FaultKind, verdict: (failed: boolean) => AtomicVerdict) => {
    const made = await stores();
    made.faults.arm({ call: 2, kind });
    const outcome = made.db.scope(INFO, async () => {
      expectOk(await made.db.createOne("rows", { id: "a", name: "a" }));
      const second = await made.db.createOne("rows", { id: "b", name: "b" });
      return verdict(!second.ok);
    });
    await Promise.race([outcome, made.faults.died]);
    return { ...made, outcome };
  };

  it.each(KINDS)("%s: has no effect once the group is rolled back", async (kind) => {
    const { faults, ids, outcome } = await inGroup(kind, (failed) => (failed ? "rollback" : "commit"));
    expect(faults.hit).toEqual({ store: "persistence", method: "createOne", target: "rows", inGroup: true });
    expect(await faults.land()).toBe(false);
    expect(await ids()).toEqual([]);
    expect(await unanswered(outcome)).toBe(kind === "dead");
  });

  it.each([
    ["refused", ["a"], ["a"]],
    ["kept", ["a", "b"], ["a", "b"]],
    ["late", ["a"], ["a", "b"]],
  ] as const)("%s: behaves as outside when the group commits in spite of it", async (kind, before, after) => {
    const { faults, ids, outcome } = await inGroup(kind, () => "commit");
    expect(await outcome).toEqual({ kind: "settled", verdict: "commit" });
    expect(await ids()).toEqual(before);
    await faults.land();
    expect(await ids()).toEqual(after);
  });

  it("a group whose body throws has no late effect either, and the throw reaches the caller", async () => {
    const { db, faults, ids } = await stores();
    faults.arm({ call: 1, kind: "late" });
    const thrown = new Error("step failed");
    const scope = db.scope(INFO, async () => {
      await db.createOne("rows", { id: "a", name: "a" });
      throw thrown;
    });
    await expect(scope).rejects.toBe(thrown);
    expect(await faults.land()).toBe(false);
    expect(await ids()).toEqual([]);
  });

  it.each([
    ["refused", [], "TRANSIENT"],
    ["late", [], "TRANSIENT"],
    ["kept", ["a"], "TRANSIENT"],
  ] as const)("%s: a commit that fails is answered as a failed commit", async (kind, stored, code) => {
    const { db, faults, ids } = await stores();
    faults.arm({ call: 2, kind });
    const outcome = await db.scope(INFO, async () => {
      await db.createOne("rows", { id: "a", name: "a" });
      return "commit";
    });
    expect(outcome).toMatchObject({ kind: "failed", phase: "commit", error: { code } });
    expect(faults.hit).toEqual({ store: "persistence", method: "commit", target: "save", inGroup: true });
    expect(await ids()).toEqual(stored);
  });

  it("dead: a process that ends at the commit stores nothing, and leaves the store free for the next one", async () => {
    const { db, store, faults, ids } = await stores();
    faults.arm({ call: 2, kind: "dead" });
    void db.scope(INFO, async () => {
      await db.createOne("rows", { id: "a", name: "a" });
      return "commit";
    });
    await faults.died;
    expectOk(await store.createOne("rows", { id: "b", name: "b" }));
    expect(await ids()).toEqual(["b"]);
  });

  it("dead: a group is rolled back when the process ends at a call outside it", async () => {
    const { db, blobs, store, faults } = await stores();
    faults.arm({ call: 2, kind: "dead" });
    let written = (): void => {};
    const first = new Promise<void>((resolve) => (written = resolve));
    void db.scope(INFO, async () => {
      await db.createOne("rows", { id: "a", name: "a" });
      written();
      return new Promise<AtomicVerdict>(() => {});
    });
    await first;
    void blobs.put("a", DATA);
    await faults.died;
    expect(expectOk(await store.count("rows", {}))).toBe(0);
  });

  it("a group that asks for a rollback makes no commit call", async () => {
    const { db, faults } = await stores();
    faults.arm();
    await db.scope(INFO, async () => "rollback");
    expect(faults.calls).toEqual([]);
  });
});
