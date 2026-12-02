import { describe, it, expect } from "vitest";
import { blobstoreContractTests } from "../blobstore.contract.test.ts";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";

blobstoreContractTests(async () => createFakeBlobstore());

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
});
