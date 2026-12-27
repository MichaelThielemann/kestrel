import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { changedMeanwhile } from "../../test-fixtures/changedMeanwhile.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { COLLECTION, createMediaDefault } from "./impl.ts";
import { configSchema } from "./module.ts";

const COUNT = 510;
const nameOf = (n: number): string => `photo-${String(n).padStart(3, "0")}.txt`;

async function library(folderOf: (n: number) => string = () => "") {
  const store = changedMeanwhile(createFakePersistence(), COLLECTION);
  let at = 0;
  const media = await createMediaDefault(
    configSchema.parse({ allowedTypes: ["*"], deniedTypes: [], maxBytes: 100 }),
    createFakeBlobstore(),
    store.db,
    silentLogger,
    () => ++at,
  );
  const ids: string[] = [];
  for (let n = 0; n < COUNT; n++)
    ids.push(
      expectOk(
        await media.upload(
          { filename: nameOf(n), contentType: "text/plain", data: new TextEncoder().encode(String(n)) },
          folderOf(n),
        ),
      ).item.id,
    );
  const left = (): string[] => ids.filter((id) => !store.gone.includes(id));
  return { store, media, ids, left };
}

const mostInOne = (n: number): string => (n < 500 ? "a" : `z-${n}`);

describe("media/default: a run over the library while items are deleted", () => {
  it.each([
    ["a search", () => "", { q: "photo" }],
    ["a folder with its subfolders", (n: number) => (n < 5 ? "a" : "a/b"), { folder: "a", recursive: true }],
  ])("the list of %s holds every item that is still there, the newest first", async (_what, folderOf, query) => {
    const { store, media, left } = await library(folderOf);
    store.start();
    const listed = expectOk(await media.list(query)).items.map(({ id }) => id);
    expect(store.gone).toHaveLength(2);
    expect(listed.filter((id) => !store.gone.includes(id))).toEqual(left().reverse());
  });

  it("the trash lists every item that is still there, the latest deletion first", async () => {
    const { store, media, ids, left } = await library();
    for (const id of ids) expectOk(await media.trash([id]));
    store.start();
    const listed = expectOk(await media.listTrash()).items.map(({ id }) => id);
    expect(store.gone).toHaveLength(2);
    expect(listed.filter((id) => !store.gone.includes(id))).toEqual(left().reverse());
  });

  it("the folders name every folder that holds an item", async () => {
    const { store, media, ids } = await library(mostInOne);
    store.start();
    const holding = expectOk(await media.folders())
      .filter(({ count }) => count > 0)
      .map(({ folder }) => folder);
    expect(store.gone).toHaveLength(2);
    expect(
      ids.map((id, n) => (store.gone.includes(id) ? "a" : mostInOne(n))).filter((folder) => !holding.includes(folder)),
    ).toEqual([]);
  });

  it("a renamed folder takes every item below it along", async () => {
    const { store, media, left } = await library((n) => `a/${mostInOne(n)}`);
    expectOk(await media.createFolder("a"));
    store.start();
    expectOk(await media.renameFolder("a", "b"));
    expect(store.gone).toHaveLength(2);
    const rows = expectOk(await store.db.findMany<{ id: string; folder: string }>(COLLECTION, {})).items;
    expect(rows.map(({ id }) => id).sort()).toEqual(left().sort());
    expect(rows.filter(({ folder }) => !folder.startsWith("b/"))).toEqual([]);
  });

  it("an export writes every item that is still there", async () => {
    const { store, media, ids } = await library();
    const dir = tempDir("media-export-");
    store.start();
    const exported = expectOk(await media.exportTo(dir));
    expect(store.gone).toHaveLength(2);
    expect(exported).toMatchObject({ skipped: 0, conflicts: 0 });
    const written = new Set(await readdir(dir));
    expect(ids.filter((id, n) => !store.gone.includes(id) && !written.has(nameOf(n)))).toEqual([]);
  });

  it("an export numbers items of one name in the order they were uploaded", async () => {
    const { store, media } = await library();
    expectOk(await store.db.updateMany(COLLECTION, {}, { filename: "same.txt" }));
    const dir = tempDir("media-export-");
    expect(expectOk(await media.exportTo(dir))).toMatchObject({ written: COUNT, conflicts: COUNT - 1 });
    const texts = await Promise.all(
      Array.from({ length: COUNT }, (_, n) => readFile(join(dir, n === 0 ? "same.txt" : `same-${n + 1}.txt`), "utf8")),
    );
    expect(texts).toEqual(Array.from({ length: COUNT }, (_, n) => String(n)));
  });
});
