import { describe, expect, it } from "vitest";
import { customFailure, err, failure, isErr, type KestrelError, ok } from "../errors.ts";
import { createFakeBlobstore } from "../testing/fakeBlobstore.ts";
import { expectErr, expectOk } from "../testing/result.ts";
import { causedOutsideEntry, countWrites, createEntryLoop } from "./entry-failure.ts";

describe("causedOutsideEntry", () => {
  it("holds for a TRANSIENT failure, whether the same call can succeed later or not and whether it names a reason or not", () => {
    expect(causedOutsideEntry(failure("TRANSIENT", "database is busy"))).toBe(true);
    expect(causedOutsideEntry(customFailure("TRANSIENT", 503, "access denied", { retryable: false }))).toBe(true);
  });

  it("holds for every other failure that a retry can heal", () => {
    expect(causedOutsideEntry(failure("RATE_LIMITED", "too many requests"))).toBe(true);
  });

  it("does not hold for a failure of the entry itself", () => {
    for (const code of ["VALIDATION", "NOT_FOUND", "CONFLICT", "INTERNAL"] as const)
      expect(causedOutsideEntry(failure(code, "entry"))).toBe(false);
  });
});

describe("createEntryLoop", () => {
  const denied = customFailure("TRANSIENT", 503, "access denied", { retryable: false });
  const full = customFailure("TRANSIENT", 503, "no space left", { retryable: false });
  const busy = failure("TRANSIENT", "store busy");
  const broken = failure("VALIDATION", "not an image");

  type Outcome = "written" | "nothing to do" | KestrelError;

  async function run(outcomes: ReadonlyArray<readonly [string, Outcome]>) {
    let writes = 0;
    const failed: Array<[string, KestrelError]> = [];
    const undecided: boolean[] = [];
    const loop = createEntryLoop<string, KestrelError>({
      writes: () => writes,
      failed: async (entry, error) => {
        failed.push([entry, error]);
        return ok(undefined);
      },
    });
    const handled: string[] = [];
    for (const [entry, outcome] of outcomes) {
      handled.push(entry);
      const result = await loop.handle(entry, async () => {
        if (typeof outcome === "object") return err(outcome);
        if (outcome === "written") writes += 1;
        return ok(undefined);
      });
      undecided.push(loop.undecided());
      if (isErr(result)) return { halted: result.error, handled, failed, undecided };
    }
    expectOk(await loop.end());
    return { halted: null, handled, failed, undecided };
  }

  it("counts an entry as failed when the next one can be written, and goes on", async () => {
    expect(
      await run([
        ["a", "written"],
        ["b", denied],
        ["c", "written"],
        ["d", "written"],
      ]),
    ).toEqual({
      halted: null,
      handled: ["a", "b", "c", "d"],
      failed: [["b", denied]],
      undecided: [false, true, false, false],
    });
  });

  it("halts with the first failure when the next entry is refused for good too, whatever its reason, and counts neither", async () => {
    expect(
      await run([
        ["a", denied],
        ["b", full],
        ["c", "written"],
      ]),
    ).toEqual({ halted: denied, handled: ["a", "b"], failed: [], undecided: [true, true] });
  });

  it("does not take an entry with nothing to write for an answer, nor one that fails for its own reason", async () => {
    expect(
      await run([
        ["a", denied],
        ["b", "nothing to do"],
        ["c", broken],
        ["d", full],
      ]),
    ).toMatchObject({ halted: denied, failed: [["c", broken]] });
    expect(
      await run([
        ["a", denied],
        ["b", "nothing to do"],
        ["c", broken],
        ["d", "written"],
      ]),
    ).toMatchObject({
      halted: null,
      failed: [
        ["c", broken],
        ["a", denied],
      ],
    });
  });

  it("counts the undecided entry as failed when no further one comes", async () => {
    expect(
      await run([
        ["a", "written"],
        ["b", denied],
      ]),
    ).toMatchObject({ halted: null, failed: [["b", denied]] });
  });

  it("does not let a second failure of the same entry decide", async () => {
    expect(
      await run([
        ["a", denied],
        ["a", full],
        ["b", "written"],
        ["a", denied],
      ]),
    ).toMatchObject({
      halted: null,
      failed: [
        ["a", denied],
        ["a", denied],
      ],
    });
  });

  it("halts at a failure a retry can heal, also while an entry before it is undecided", async () => {
    expect(
      await run([
        ["a", busy],
        ["b", "written"],
      ]),
    ).toMatchObject({ halted: busy, handled: ["a"], failed: [] });
    expect(
      await run([
        ["a", denied],
        ["b", busy],
      ]),
    ).toMatchObject({ halted: busy, failed: [], undecided: [true, true] });
  });

  it("lets an entry that wrote and then failed for its own reason decide", async () => {
    let writes = 0;
    const failed: string[] = [];
    const loop = createEntryLoop<string, KestrelError>({
      writes: () => writes,
      failed: async (entry) => {
        failed.push(entry);
        return ok(undefined);
      },
    });
    expectOk(await loop.handle("a", async () => err(denied)));
    expectOk(
      await loop.handle("b", async () => {
        writes += 1;
        return err(broken);
      }),
    );
    expect(failed).toEqual(["a", "b"]);
    expect(loop.undecided()).toBe(false);
  });

  it("answers the error of recording a failed entry", async () => {
    const loop = createEntryLoop<string, KestrelError>({ writes: () => 0, failed: async () => err(busy) });
    expect(await loop.handle("a", async () => err(broken))).toEqual(err(busy));
  });
});

describe("countWrites", () => {
  it("counts the calls that changed the store and passes every answer on", async () => {
    const store = createFakeBlobstore();
    const { blobs, writes } = countWrites(store);
    expectOk(await blobs.put("a", new Uint8Array([1]), { contentType: "text/plain" }));
    expect(writes()).toBe(1);
    expect(Array.from(expectOk(await blobs.get("a")) ?? [])).toEqual([1]);
    expect(expectOk(await blobs.list("")).map((info) => info.key)).toEqual(["a"]);
    expect(writes()).toBe(1);
    expectOk(await blobs.move("a", "b"));
    expectOk(await blobs.remove("b"));
    expect(writes()).toBe(3);
    store.failWith(Object.assign(new Error("denied"), { code: "EACCES" }));
    expectErr(await blobs.put("a", new Uint8Array([1])), "TRANSIENT");
    expectErr(await blobs.remove("a"), "TRANSIENT");
    expect(writes()).toBe(3);
  });
});
