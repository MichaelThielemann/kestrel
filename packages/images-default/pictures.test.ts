import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { imagesContractTests } from "@michaelthielemann/kestrel-contracts/images.contract.test";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakeMedia, type FakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Step } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { observeReads } from "@michaelthielemann/kestrel/reads";
import { err } from "@michaelthielemann/kestrel/result";
import module, { configSchema } from "./module.ts";
import { createImages, VARIANTS, type Images, type Variant } from "./impl.ts";
import type { Renderer } from "./generate.ts";

const quiet: Logger = { step() {}, info() {}, error() {} };
const SIZES = [
  { name: "wide", width: 160, height: 90, fit: "cover" },
  { name: "thumb", width: 64 },
  { name: "native", width: 100, format: "original" },
];

const originals = new Map<string, Promise<Uint8Array>>();

function jpeg(width: number, height: number, orientation = 1): Promise<Uint8Array> {
  const key = `${width}x${height}/${orientation}`;
  const known =
    originals.get(key) ??
    sharp({ create: { width, height, channels: 3, background: "#557799" } })
      .withMetadata({ orientation })
      .jpeg()
      .toBuffer()
      .then((data) => new Uint8Array(data));
  originals.set(key, known);
  return known;
}

interface World {
  db: Persistence;
  media: FakeMedia;
  failing: { renders: boolean };
  open(sizes?: Array<Record<string, unknown>>): Promise<Images>;
}

function world(db: Persistence = createFakePersistence()): World {
  const blobs = createFakeBlobstore();
  const media = createFakeMedia();
  const failing = { renders: false };
  const render: Renderer = async (_data, _size, planned) => {
    if (failing.renders) throw new Error("the renderer is broken");
    return {
      data: new Uint8Array([planned.width % 256, planned.height % 256]),
      width: planned.width,
      height: planned.height,
      format: planned.format,
      ext: planned.format,
      contentType: `image/${planned.format}`,
    };
  };
  return {
    db,
    media,
    failing,
    open: (sizes = SIZES) => createImages(configSchema.parse({ sizes }), { blobs, db, media, logger: quiet, render }),
  };
}

async function picture(w: World, width = 300, height = 200): Promise<string> {
  return w.media.add({ contentType: "image/jpeg", data: await jpeg(width, height), width, height }).id;
}

async function attached(
  images: Images,
  items: Array<{ id: string; contentType: string }>,
): Promise<Array<Record<string, unknown>>> {
  const { attach } = boundaryCast<{ attach: Step }>(module.steps?.(images), "host");
  const answered = expectOk(
    await attach({ ...createContext({ trigger: { kind: "http", name: "t" } }), result: { items } }),
  );
  return boundaryCast<{ items: Array<Record<string, unknown>> }>(answered.result, "host").items;
}

const STORES: Array<[string, () => Persistence]> = [
  ["the fake persistence", () => createFakePersistence()],
  ["persistence-sqlite", () => createPersistenceSqlite({ file: ":memory:" })],
];

for (const [label, makeStore] of STORES) {
  describe(`images/default on ${label}`, () => {
    imagesContractTests(async () => {
      const w = world(makeStore());
      const images = await w.open();
      return {
        images,
        answers: async (path) => {
          const [id = "", , file = ""] = path.slice("/media/".length).split("?")[0]?.split("/") ?? [];
          return expectOk(await images.read(id, file)) !== null;
        },
        reopen: () => w.open(),
        seed: {
          async add({ width, height, turned = false }) {
            const id = turned
              ? w.media.add({
                  contentType: "image/jpeg",
                  data: await jpeg(height, width, 6),
                  width: height,
                  height: width,
                }).id
              : await picture(w, width, height);
            expectOk(await images.generate(id));
            return id;
          },
          other: async () => w.media.add({ contentType: "application/pdf", data: new Uint8Array([1]) }).id,
          async unreadable() {
            const { id } = w.media.add({ contentType: "image/jpeg", data: new Uint8Array([1, 2, 3]) });
            expectOk(await images.plan([id]));
            return id;
          },
          unplaced: () => picture(w),
          async focus(id, focus) {
            expectOk(await images.setFraming(id, { focus }));
          },
          async render(id) {
            expectOk(await images.generate(id));
          },
          async hide(id) {
            expectOk(await images.hide([id]));
          },
          async show(id) {
            expectOk(await images.show([id]));
          },
          async remove(id) {
            w.media.remove(id);
            expectOk(await images.remove(id));
          },
        },
      };
    });
  });
}

describe("images/default: the pictures of images@1", () => {
  it("are what images.attach answers, member by member, without a state, attempts, bytes or crops per ratio", async () => {
    const w = world();
    const images = await w.open();
    const framed = await picture(w);
    const waiting = await picture(w, 200, 300);
    const bare = await picture(w);
    const pdf = w.media.add({ contentType: "application/pdf", data: new Uint8Array([1]) }).id;
    expectOk(await images.generate(framed));
    expectOk(
      await images.setFraming(framed, {
        focus: { x: 0, y: 0, w: 0.1, h: 0.1 },
        crops: { "16:9": { x: 0, y: 0, w: 0.8, h: 0.675 } },
      }),
    );
    expectOk(await images.generate(framed));
    expectOk(await images.plan([waiting]));
    const ids = [framed, waiting, bare, pdf];
    const steps = await attached(
      images,
      ids.map((id) => ({ id, contentType: id === pdf ? "application/pdf" : "image/jpeg" })),
    );
    const pictures = expectOk(await images.picturesOf(ids));
    expect(pictures.map(({ id }) => id)).toEqual([framed, waiting]);
    for (const [index, shown] of pictures.entries()) {
      const step = steps[index] ?? {};
      expect(Object.keys(shown).sort()).toEqual(["focus", "framing", "id", "variants"]);
      expect(Object.keys(shown.framing).sort()).toEqual(["height", "width"]);
      expect(step.framing).toMatchObject(shown.framing);
      expect(step.focus).toEqual(shown.focus);
      const variants = boundaryCast<Array<Record<string, unknown>>>(step.variants, "host");
      expect(
        variants.map(({ size, width, height, format, path, crop }) => ({ size, width, height, format, path, crop })),
      ).toEqual(shown.variants);
    }
    expect(pictures[0]?.variants.find(({ size }) => size === "wide")?.crop).toEqual({
      left: 0,
      top: 0,
      width: 240,
      height: 135,
    });
    expect(steps.slice(2).map((step) => step.variants)).toEqual([[], []]);
    await images.close();
  });

  it("list the sizes by name, whatever this process has declared or in which order the rows were stored", async () => {
    const w = world();
    const images = await w.open();
    const id = await picture(w);
    expectOk(await images.generate(id));
    const names = ["native", "thumb", "wide"];
    expect(expectOk(await images.picturesOf([id]))[0]?.variants.map(({ size, format }) => [size, format])).toEqual([
      ["native", "jpeg"],
      ["thumb", "webp"],
      ["wide", "webp"],
    ]);
    expect(
      boundaryCast<Array<{ size: string }>>(
        (await attached(images, [{ id, contentType: "image/jpeg" }]))[0]?.variants,
        "host",
      ).map(({ size }) => size),
    ).toEqual(names);
    await images.close();
    const other = await w.open([...SIZES].reverse());
    expect(expectOk(await other.picturesOf([id]))[0]?.variants.map(({ size }) => size)).toEqual(names);
    await other.close();
  });

  it("keep a size listed with its previous path and crop while it waits for another render and after that render failed", async () => {
    const w = world();
    const images = await w.open();
    const id = await picture(w);
    expectOk(await images.generate(id));
    const before = expectOk(await images.picturesOf([id]))[0]?.variants;
    w.failing.renders = true;
    expectOk(await images.setFraming(id, { focus: { x: 0, y: 0, w: 0.1, h: 0.1 } }));
    expect(expectOk(await images.picturesOf([id]))[0]?.variants).toEqual(before);
    expectOk(await images.generate(id));
    expect(expectOk(await images.picturesOf([id]))[0]?.variants).toEqual(before);
    w.failing.renders = false;
    expectOk(await images.retryFailed(id));
    expectOk(await images.generate(id));
    const after = expectOk(await images.picturesOf([id]))[0]?.variants;
    expect(after?.find(({ size }) => size === "wide")?.path).toMatch(/\?v=/);
    expect(after?.find(({ size }) => size === "wide")?.crop).toEqual({ left: 0, top: 0, width: 300, height: 169 });
    await images.close();
  });

  it("leave out a size without dimensions, which images.attach still lists with its state for the people who mend the picture", async () => {
    const w = world();
    const images = await w.open();
    const broken = w.media.add({ contentType: "image/jpeg", data: new Uint8Array([1, 2, 3]) }).id;
    const partly = await picture(w);
    expectOk(await images.plan([broken, partly]));
    const [stored] = expectOk(await w.db.findMany<Variant>(VARIANTS, { mediaId: partly, size: "thumb" })).items;
    expectOk(await w.db.updateOne<Variant>(VARIANTS, stored?.id ?? "", { height: 0 }));
    expect(
      expectOk(await images.picturesOf([broken, partly])).map(({ id, variants }) => [
        id,
        variants.map(({ size }) => size),
      ]),
    ).toEqual([[partly, ["native", "wide"]]]);
    const step = await attached(images, [{ id: broken, contentType: "image/jpeg" }]);
    expect(
      boundaryCast<Variant[]>(step[0]?.variants, "host").map(({ size, width, state }) => [size, width, state]),
    ).toEqual([
      ["native", 0, "failed"],
      ["thumb", 0, "failed"],
      ["wide", 0, "failed"],
    ]);
    await images.close();
  });

  it("leave out a picture whose file is gone while its rows are still stored", async () => {
    const w = world();
    const images = await w.open();
    const id = await picture(w);
    expectOk(await images.generate(id));
    w.media.remove(id);
    expect(expectOk(await w.db.count(VARIANTS, { mediaId: id }))).toBe(SIZES.length);
    expect(expectOk(await images.picturesOf([id]))).toEqual([]);
    await images.close();
  });

  it("hold every size once when a row is stored while the rows are read", async () => {
    const w = world();
    const images = await w.open();
    const ids = await Promise.all(Array.from({ length: 200 }, () => picture(w)));
    expectOk(await images.plan(ids));
    const findMany = w.db.findMany.bind(w.db);
    let stored = false;
    w.db.findMany = async (collection, filter, options) => {
      const page = await findMany(collection, filter, options);
      if (collection === VARIANTS && !stored) {
        stored = true;
        expectOk(
          await w.db.createOne<Variant>(VARIANTS, {
            ...boundaryCast<{ value: { items: Variant[] } }>(page, "host").value.items[0]!,
            id: "0",
            slot: "other/other",
            mediaId: ids[0]!,
            size: "other",
          }),
        );
      }
      return boundaryCast<never>(page, "host");
    };
    for (const { id, variants } of expectOk(await images.picturesOf(ids)))
      expect(new Set(variants.map(({ size }) => size)).size, id).toBe(variants.length);
    await images.close();
  });

  it("note a document read of media per id asked, once each", async () => {
    const w = world();
    const images = await w.open();
    const { reads } = await observeReads(() => images.picturesOf(["a", "b", "a"]));
    expect(reads).toEqual(["a", "b"].map((id) => ({ kind: "document", type: "media", id })));
    await images.close();
  });

  it("are TRANSIENT when the store or the media are", async () => {
    const w = world();
    const images = await w.open();
    const id = await picture(w);
    expectOk(await images.generate(id));
    const findMany = w.db.findMany.bind(w.db);
    w.db.findMany = async () => err(failure("TRANSIENT", "the store is locked"));
    expect(expectErr(await images.picturesOf([id]), "TRANSIENT").message).toBe(
      "images/default: could not read which pictures are hidden",
    );
    w.db.findMany = async () =>
      err(storageFailure("the store did not answer", Object.assign(new Error("disk I/O error"), { errcode: 778 })));
    expect(expectErr(await images.picturesOf([id]), "TRANSIENT")).toMatchObject({
      message:
        "images/default: could not read which pictures are hidden: read or write failed; the stored data may be intact",
      retryable: false,
      details: { reason: "storage-io-failed" },
    });
    w.db.findMany = findMany;
    w.media.files = async () => err(failure("TRANSIENT", "the media are locked"));
    expectErr(await images.picturesOf([id]), "TRANSIENT");
    await images.close();
  });
});
