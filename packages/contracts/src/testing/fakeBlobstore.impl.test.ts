import { describe, it, expect } from "vitest";
import { blobstoreContractTests } from "../blobstore.contract.test.ts";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";

const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });

blobstoreContractTests(
  async () => createFakeBlobstore(),
  async () => {
    const store = createFakeBlobstore();
    store.failWith(denied);
    return store;
  },
);

describe("fakeBlobstore", () => {
  it("keeps its own copy of the bytes it is given and hands out", async () => {
    const store = createFakeBlobstore();
    const data = new Uint8Array([1, 2, 3]);
    expectOk(await store.put("k", data));
    data[0] = 9;
    const first = expectOk(await store.get("k"));
    first![1] = 9;
    expect(Array.from(expectOk(await store.get("k")) ?? [])).toEqual([1, 2, 3]);
  });

  it("reports sizes in bytes, not characters", async () => {
    const store = createFakeBlobstore();
    expectOk(await store.put("k", new TextEncoder().encode("äö")));
    expect(expectOk(await store.list(""))).toEqual([{ key: "k", size: 4 }]);
  });

  it("answers the failure of its cause until it recovers, and keeps what it held", async () => {
    const store = createFakeBlobstore();
    expectOk(await store.put("k", new Uint8Array([1])));
    store.failWith(denied);
    expect(expectErr(await store.put("k", new Uint8Array([2])), "TRANSIENT")).toMatchObject({
      message: "blobstore/fake: could not write the file: access denied",
      details: { reason: "storage-access-denied" },
      cause: { message: 'write "k"', cause: denied },
    });
    expectErr(await store.remove("k"), "TRANSIENT");
    store.recover();
    expect(Array.from(expectOk(await store.get("k")) ?? [])).toEqual([1]);
  });
});
