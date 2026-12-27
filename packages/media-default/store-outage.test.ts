import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { err } from "@michaelthielemann/kestrel/result";
import { createMediaDefault, type Config } from "./impl.ts";

const FILES = 12;
const CONFIG: Config = {
  allowedTypes: ["*"],
  deniedTypes: [],
  maxBytes: 1000,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  uploadStaleAfterMs: 900_000,
  anonymousList: "ids",
};
const refusal = (fields: Record<string, unknown>) =>
  storageFailure("store: could not write the file", Object.assign(new Error("refused"), fields));

async function withoutCopies() {
  const store = createFakeBlobstore();
  const state: { refused: KestrelError<"TRANSIENT"> | null; only: string; calls: number } = {
    refused: null,
    only: "",
    calls: 0,
  };
  const refuses = (key: string): KestrelError<"TRANSIENT"> | null => {
    if (state.refused === null || !key.startsWith("site/") || !key.includes(state.only)) return null;
    state.calls += 1;
    return state.refused;
  };
  const blobs: Blobstore = {
    ...store,
    put: async (key, data, options) => {
      const refused = refuses(key);
      return refused === null ? store.put(key, data, options) : err(refused);
    },
    remove: async (key) => {
      const refused = refuses(key);
      return refused === null ? store.remove(key) : err(refused);
    },
  };
  const lines: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const logger = {
    step: () => {},
    info: () => {},
    error: (message: string, data?: Record<string, unknown>) => {
      lines.push({ message, data });
    },
  };
  const media = await createMediaDefault(CONFIG, blobs, createFakePersistence(), logger);
  const ids: string[] = [];
  for (let i = 0; i < FILES; i += 1)
    ids.push(
      expectOk(await media.upload({ filename: `f${i}.png`, contentType: "image/png", data: new Uint8Array([1, 2, 3]) }))
        .item.id,
    );
  const copies = async () => expectOk(await store.list("site/")).map((info) => info.key);
  const all = await copies();
  for (const key of all) expectOk(await store.remove(key));
  return { media, store, state, lines, ids, copies, all };
}

describe("media.syncPublic while the store refuses to write", () => {
  it("writes the copies of the other files when one is refused for good, and names that one with its cause", async () => {
    const w = await withoutCopies();
    const id = w.ids[2] ?? "";
    w.state.refused = refusal({ code: "EACCES" });
    w.state.only = id;
    expect(expectOk(await w.media.syncPublic())).toEqual({ written: FILES - 1, removed: 0, missing: 1 });
    expect(await w.copies()).toEqual(w.all.filter((key) => !key.includes(id)));
    expect(w.lines).toHaveLength(1);
    expect(w.lines[0]).toMatchObject({
      data: { id, error: "store: could not write the file: access denied", reason: "storage-access-denied" },
    });
  });

  it("goes on past a foreign file it may not remove", async () => {
    const w = await withoutCopies();
    for (const name of ["ghost-a", "ghost-b", "ghost-c"])
      expectOk(await w.store.put(`site/media/${name}/x.png`, new Uint8Array([1])));
    w.state.refused = refusal({ code: "EACCES" });
    w.state.only = "ghost-a";
    expect(expectOk(await w.media.syncPublic())).toEqual({ written: FILES, removed: 2, missing: 1 });
  });

  it.each([
    ["at the second file when the store refuses all of them for good", refusal({ code: "EACCES" }), 2],
    ["at the first file when the store can answer later", refusal({ code: "ECONNREFUSED" }), 1],
  ])("stops %s, and a second run after the fix writes every copy", async (_when, refused, calls) => {
    const w = await withoutCopies();
    w.state.refused = refused;
    expect(expectErr(await w.media.syncPublic(), "TRANSIENT")).toEqual(refused);
    expect(w.state.calls).toBe(calls);
    w.state.refused = null;
    expect(expectOk(await w.media.syncPublic())).toMatchObject({ written: FILES, missing: 0 });
    expect(await w.copies()).toEqual(w.all);
  });
});
