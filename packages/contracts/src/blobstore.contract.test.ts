import { describe, it, expect, beforeEach } from "vitest";
import type { Blobstore, BlobstoreError } from "./blobstore.ts";
import type { Result } from "./errors.ts";
import { expectErr, expectOk } from "./testing/result.ts";

/**
 * The suite every `blobstore@1` provider passes. `make` answers an empty store. `makeDenied` answers one whose every IO
 * call fails until an operator acts, such as a store without permission or with rejected credentials.
 */
export function blobstoreContractTests(make: () => Promise<Blobstore>, makeDenied: () => Promise<Blobstore>) {
  describe("blobstore@1", () => {
    let store: Blobstore;
    const bytes = new TextEncoder().encode("hello");
    beforeEach(async () => {
      store = await make();
    });

    it("put then get returns the same bytes", async () => {
      expectOk(await store.put("a/b.txt", bytes, { contentType: "text/plain" }));
      expect(Array.from(expectOk(await store.get("a/b.txt")) ?? [])).toEqual(Array.from(bytes));
    });

    it("put works without a content type hint", async () => {
      expectOk(await store.put("a/raw", bytes));
      expect(Array.from(expectOk(await store.get("a/raw")) ?? [])).toEqual(Array.from(bytes));
    });

    it("get of an unknown key returns null", async () => {
      expect(expectOk(await store.get("missing"))).toBeNull();
    });

    it("put overwrites", async () => {
      expectOk(await store.put("k", bytes, { contentType: "text/plain" }));
      expectOk(await store.put("k", new Uint8Array([1, 2]), { contentType: "application/octet-stream" }));
      expect(Array.from(expectOk(await store.get("k")) ?? [])).toEqual([1, 2]);
    });

    it("remove then get returns null", async () => {
      expectOk(await store.put("k", bytes, { contentType: "text/plain" }));
      expectOk(await store.remove("k"));
      expect(expectOk(await store.get("k"))).toBeNull();
    });

    it("list returns key and size for keys with the prefix, sorted by key", async () => {
      expectOk(await store.put("img/b.png", bytes, { contentType: "image/png" }));
      expectOk(await store.put("img/a.png", new Uint8Array([1, 2, 3]), { contentType: "image/png" }));
      expectOk(await store.put("doc/x.txt", bytes, { contentType: "text/plain" }));
      expect(expectOk(await store.list("img/"))).toEqual([
        { key: "img/a.png", size: 3 },
        { key: "img/b.png", size: bytes.length },
      ]);
      expect(expectOk(await store.list(""))).toHaveLength(3);
      expect(expectOk(await store.list("nope/"))).toEqual([]);
    });

    it("remove of an unknown key is ok", async () => {
      expect(expectOk(await store.remove("missing"))).toBeUndefined();
    });

    it("move renames a blob, overwrites the target, reports unknown keys as NOT_FOUND", async () => {
      expectOk(await store.put("a/x.txt", bytes, { contentType: "text/plain" }));
      expectOk(await store.put("b/y.txt", new Uint8Array([9]), { contentType: "application/octet-stream" }));
      expectOk(await store.move("a/x.txt", "b/y.txt"));
      expect(expectOk(await store.get("a/x.txt"))).toBeNull();
      expect(Array.from(expectOk(await store.get("b/y.txt")) ?? [])).toEqual(Array.from(bytes));
      expect(expectErr(await store.move("nope", "b/z.txt"), "NOT_FOUND").message).toMatch(/not found/);
      expect(expectOk(await store.list("")).map((i) => i.key)).toEqual(["b/y.txt"]);
    });

    const calls: ReadonlyArray<readonly [string, (denied: Blobstore) => Promise<Result<unknown, BlobstoreError>>]> = [
      ["put", (denied) => denied.put("private/f00d.bin", bytes, { contentType: "text/plain" })],
      ["get", (denied) => denied.get("private/f00d.bin")],
      ["remove", (denied) => denied.remove("private/f00d.bin")],
      ["move", (denied) => denied.move("private/f00d.bin", "f00d.bin")],
      ["list", (denied) => denied.list("private/f00d")],
    ];
    it.each(calls)("%s answers a permanent failure of the store as a TRANSIENT error that is not retryable, and never rejects", async (_method, call) => {
      const error = expectErr(await call(await makeDenied()), "TRANSIENT");
      expect(error).toMatchObject({ status: 503, retryable: false });
    });

    it("names no key in what an answer carries of a failure: the message and the details", async () => {
      const denied = await makeDenied();
      const failures = [expectErr(await store.move("private/f00d.bin", "f00d.bin"), "NOT_FOUND")];
      for (const [, call] of calls) failures.push(expectErr(await call(denied), "TRANSIENT"));
      for (const { message, details } of failures) expect(JSON.stringify({ message, details })).not.toContain("f00d");
    });
  });
}
