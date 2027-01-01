import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err } from "@michaelthielemann/kestrel/result";
import { countGateCalls, patchGate, runWithGapAt } from "../../test-fixtures/interleave.ts";
import { createMediaDefault, type Config, type Media, type MediaItem } from "./impl.ts";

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
  replaceOriginals: true,
};
const ID = "00000000-0000-4000-8000-000000000001";

const pdf = (text: "old" | "new" | "two") => ({
  filename: "statute.pdf",
  contentType: "application/pdf",
  data: new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF`),
});
const sha = (data: Uint8Array | null): string | null =>
  data === null ? null : createHash("sha256").update(data).digest("hex");

interface World {
  media: Media;
  blobs: Blobstore;
  db: FakePersistence;
}
type Act = (w: World) => Promise<unknown>;

async function world(
  prepare: Act = async () => undefined,
  first: { file: ReturnType<typeof pdf>; config: Partial<Config> } = { file: pdf("old"), config: {} },
): Promise<World> {
  const blobs = createFakeBlobstore();
  const db = createFakePersistence();
  const before = await createMediaDefault({ ...CONFIG, ...first.config }, blobs, db, silentLogger);
  expectOk(await before.uploadWithId(ID, first.file, "docs"));
  const w = { blobs, db, media: await createMediaDefault(CONFIG, blobs, db, silentLogger) };
  await prepare(w);
  patchGate(blobs, ["put", "get", "remove", "list"]);
  patchGate(db, ["createOne", "findOne", "findMany", "count", "updateOne", "updateMany", "deleteOne", "deleteMany"]);
  return w;
}

async function expectSettled({ blobs, db }: World, at: string): Promise<MediaItem | null> {
  const row = expectOk(await db.findOne<MediaItem>("media_items", { id: ID }));
  const name = row?.key.split("/").at(-1) ?? "statute.pdf";
  const original = sha(expectOk(await blobs.get(`media/${ID}/${name}`)));
  const copy = sha(expectOk(await blobs.get(`site/media/${ID}/${name}`)));
  if (row === null) expect(expectOk(await blobs.list("")), at).toEqual([]);
  const kept = row?.status === "failed" ? null : (row?.checksum ?? null);
  expect({ original, copy, claim: row?.replaceClaim ?? null }, `${at}, ${row?.status ?? "deleted"}`).toEqual({
    original: kept,
    copy: row?.status === "ready" ? kept : null,
    claim: null,
  });
  return row;
}

async function atEveryGap(
  start: () => Promise<World>,
  target: Act,
  between: Act,
  check: (row: MediaItem | null, at: string) => void = () => undefined,
): Promise<void> {
  const alone = await start();
  const calls = await countGateCalls(async () => void (await target(alone)));
  await expectSettled(alone, "alone");
  expect(calls).toBeGreaterThan(0);
  for (let gap = 0; gap <= calls; gap++) {
    const w = await start();
    await runWithGapAt(
      gap,
      async () => void (await target(w)),
      async () => void (await between(w)),
    );
    check(await expectSettled(w, `gap ${gap}`), `gap ${gap}`);
  }
}

const trash: Act = ({ media }) => media.trash([ID]);
const restore: Act = ({ media }) => media.restore([ID]);
const ACTS: Record<string, Act> = {
  "a second replacement": ({ media }) => media.replace(ID, pdf("two")),
  "the same replacement": ({ media }) => media.replace(ID, pdf("new")),
  "the earlier file sent again": ({ media }) => media.replace(ID, pdf("old")),
  trash,
  "trash and restore": async (w) => [await trash(w), await restore(w)],
  remove: ({ media }) => media.remove(ID),
  "trash and purge": async (w) => [await trash(w), await w.media.purge([ID])],
  "a new name": ({ media }) => media.update(ID, { filename: "renamed.pdf" }),
  "another folder": ({ media }) => media.renameFolder("docs", "elsewhere"),
  "media.syncPublic": ({ media }) => media.syncPublic(),
  "media.reconcile with delete": ({ media }) => media.reconcile({ delete: true }),
  "a replacement that is given up": async ({ media, blobs }) => {
    const put = blobs.put.bind(blobs);
    let failed = false;
    blobs.put = async (key, ...rest) => {
      if (failed || !key.startsWith("site/")) return put(key, ...rest);
      failed = true;
      return err(failure("TRANSIENT", "the store is down"));
    };
    await media.replace(ID, pdf("two"));
    blobs.put = put;
  },
};
const replace: Act = ({ media }) => media.replace(ID, pdf("new"));
const GONE: Record<string, MediaItem["status"] | null> = { trash: "trashed", remove: null, "trash and purge": null };

describe("media/default replace at every point of another call", () => {
  for (const [name, act] of Object.entries(ACTS)) {
    const check = (row: MediaItem | null, at: string) => {
      if (name in GONE) expect(row?.status ?? null, at).toBe(GONE[name]);
      else expect(row?.status, at).toBe("ready");
    };
    it(`leaves the files the row names with ${name} at every point of a replacement`, () =>
      atEveryGap(world, replace, act, check));
    it(`leaves the files the row names with a replacement at every point of ${name}`, () =>
      atEveryGap(world, act, replace, check));
  }

  it("leaves the files the row names with a replacement at every point of a restore", () =>
    atEveryGap(
      () => world(trash),
      restore,
      replace,
      (row, at) => expect(row?.status, at).toBe("ready"),
    ));
});

describe("media/default calls that write or remove the same files at every point of each other", () => {
  const PAIRS: Array<[string, Act | undefined, Act, string, Act]> = [
    ["trash", undefined, trash, "a restore", restore],
    ["a restore", trash, restore, "trash", trash],
    ["a restore", trash, restore, "remove", ACTS.remove!],
    ["remove", trash, ACTS.remove!, "a restore", restore],
    ["a restore", trash, restore, "media.syncPublic", ACTS["media.syncPublic"]!],
    ["media.syncPublic", trash, ACTS["media.syncPublic"]!, "a restore", restore],
    ["media.syncPublic", undefined, ACTS["media.syncPublic"]!, "trash", trash],
    ["media.syncPublic", undefined, ACTS["media.syncPublic"]!, "remove", ACTS.remove!],
    ["remove", undefined, ACTS.remove!, "a second remove", ACTS.remove!],
    ["a purge", trash, ({ media }) => media.purge([ID]), "a restore", restore],
    [
      "media.syncPublic",
      undefined,
      ACTS["media.syncPublic"]!,
      "remove and an import under the same id",
      async (w) => [await w.media.remove(ID), await w.media.uploadWithId(ID, pdf("two"), "docs")],
    ],
  ];
  for (const [name, prepare, target, other, between] of PAIRS)
    it(`leaves the files the row names with ${other} at every point of ${name}`, () =>
      atEveryGap(() => world(prepare), target, between));
});

describe("media/default stripStored at every point of a replacement and the other way round", () => {
  const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const chunk = (type: string, data: number[]): number[] =>
    [u32(data.length), [...Buffer.from(type)], data, u32(0)].flat();
  const png = (pixel: number) => ({
    filename: "statute.png",
    contentType: "image/png",
    data: Uint8Array.from([
      ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      ...chunk("IHDR", [...u32(16), ...u32(8), 8, 2, 0, 0, 0]),
      ...chunk("tEXt", [...Buffer.from("Comment\0taken at home")]),
      ...chunk("IDAT", [pixel, 2, 3, 4]),
      ...chunk("IEND", []),
    ]),
  });
  const withMetadata = () => world(undefined, { file: png(1), config: { stripImageMetadata: false } });
  const strip: Act = ({ media }) => media.stripStored();
  const swap: Act = ({ media }) => media.replace(ID, png(9));

  const PAIRS: Array<[string, Act, Act]> = [
    ["a replacement at every point of media.stripStored", strip, swap],
    ["media.stripStored at every point of a replacement", swap, strip],
    ["trash at every point of media.stripStored", strip, trash],
    ["remove at every point of media.stripStored", strip, ACTS.remove!],
    ["media.stripStored at every point of trash", trash, strip],
    ["media.syncPublic at every point of media.stripStored", strip, ACTS["media.syncPublic"]!],
  ];
  for (const [name, target, between] of PAIRS)
    it(`leaves the files the row names with ${name}`, () => atEveryGap(withMetadata, target, between));
});

describe("media/default syncPublic and an import that repeats an upload which did not finish", () => {
  const importAgain: Act = ({ media }) => media.uploadWithId(ID, pdf("old"), "docs");
  const failed: Act = async ({ media, blobs }) => {
    expectOk(await media.remove(ID));
    const put = blobs.put.bind(blobs);
    blobs.put = async () => err(failure("TRANSIENT", "the store is down"));
    await media.uploadWithId(ID, pdf("old"), "docs");
    blobs.put = put;
  };
  const stopped: Act = async (w) => {
    await failed(w);
    const at = { status: "uploading", updatedAt: 1, location: "docs/statute.pdf" };
    expect(expectOk(await w.db.updateMany("media_items", { status: "failed" }, at))).toBe(1);
  };
  const ready = (row: MediaItem | null, at: string) => expect(row?.status, at).toBe("ready");

  for (const [name, prepare] of Object.entries({ "that failed": failed, "whose process stopped": stopped })) {
    it(`keeps the file of the import at every point of the sync, after an upload ${name}`, async () => {
      const calls = { seen: 0 };
      await atEveryGap(
        () => world(prepare),
        ({ media }) => media.syncPublic(),
        async (w) => {
          calls.seen += 1;
          await importAgain(w);
        },
        ready,
      );
      expect(calls.seen).toBeGreaterThan(3);
    });

    it(`keeps the file of the import with the sync at every point of it, after an upload ${name}`, () =>
      atEveryGap(
        () => world(prepare),
        importAgain,
        ({ media }) => media.syncPublic(),
        ready,
      ));
  }
});
