import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok } from "@michaelthielemann/kestrel/result";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_RENDER_TIMEOUT_MS,
  FRAMING,
  ITEMS,
  VARIANTS,
  createImages,
  type Config,
  type ItemLease,
  type Variant,
} from "./impl.ts";
import type { Renderer } from "./generate.ts";
import type { Size } from "./sizes.ts";

function memoryBlobs(): Blobstore & { blobs: Map<string, { data: Uint8Array; contentType: string }> } {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    blobs,
    async put(key, data, options) {
      blobs.set(key, { data, contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(key) {
      return ok(blobs.get(key)?.data ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
}

const quiet: Logger = { step() {}, info() {}, error() {} };
const THUMB: Size = { name: "thumb", width: 64, fit: "inside", format: "webp", quality: 82 };
const SQUARE: Size = { name: "square", width: 100, height: 100, fit: "cover", format: "webp", quality: 82 };
const CONFIG: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  chunk: 5,
  staleAfterMs: 60000,
  maxAttempts: 2,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
  sizes: [THUMB, SQUARE],
};

const jpeg = async (width: number, height: number): Promise<Uint8Array> =>
  new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background: "#557799" } })
      .jpeg()
      .toBuffer(),
  );

async function world() {
  const blobs = memoryBlobs();
  const db = createFakePersistence();
  const fake = createFakeMedia();
  fake.add({
    id: "m1",
    contentType: "image/jpeg",
    data: await jpeg(1000, 600),
    filename: "photo.jpg",
    createdAt: 1000,
  });
  const replaced = new Map<string, Uint8Array>();
  const media: MediaFiles = {
    ...fake,
    async load(id) {
      const loaded = await fake.load(id);
      const data = replaced.get(id);
      return isErr(loaded) || loaded.value === null || data === undefined ? loaded : ok({ ...loaded.value, data });
    },
  };
  const emitted: string[] = [];
  const events: Events = {
    async emit(name) {
      emitted.push(name);
    },
    on() {
      return () => {};
    },
  };
  const renders: Array<{ size: string; width: number; height: number }> = [];
  const render: Renderer = async (_data, size, planned) => {
    renders.push({ size: size.name, width: planned.width, height: planned.height });
    return {
      data: new TextEncoder().encode(`${size.name}|${planned.width}x${planned.height}|${renders.length}`),
      width: planned.width,
      height: planned.height,
      format: planned.format,
      ext: planned.format,
      contentType: `image/${planned.format}`,
    };
  };
  const images = await createImages(CONFIG, { blobs, db, media, logger: quiet, render, events }, () => 1000);
  const rows = async (): Promise<Map<string, Variant>> =>
    new Map(expectOk(await db.findMany<Variant>(VARIANTS, { mediaId: "m1" })).items.map((row) => [row.size, row]));
  const failRow = async (id: string): Promise<void> => {
    expectOk(
      await db.updateMany<Variant>(
        VARIANTS,
        { id },
        { state: "failed", attempts: 2, error: "cannot decode", errorCode: "undecodable" },
      ),
    );
  };
  return {
    images,
    blobs,
    db,
    rows,
    failRow,
    renders,
    emitted,
    replaceOriginal: async (data: Uint8Array) => {
      replaced.set("m1", data);
    },
  };
}

describe("images/default refresh", () => {
  it("plans every size again from the replaced original and renders each variant at its path", async () => {
    const w = await world();
    expectOk(await w.images.generate("m1"));
    const before = await w.rows();
    expect([before.get("thumb")!.width, before.get("thumb")!.height]).toEqual([64, 38]);
    w.renders.length = 0;
    w.emitted.length = 0;

    await w.replaceOriginal(await jpeg(400, 800));
    const variants = expectOk(await w.images.refresh("m1"));

    const after = await w.rows();
    expect([after.get("thumb")!.width, after.get("thumb")!.height]).toEqual([64, 128]);
    expect([after.get("thumb")!.originalWidth, after.get("thumb")!.originalHeight]).toEqual([400, 800]);
    expect([...after.values()].map((row) => row.state)).toEqual(["done", "done"]);
    expect(variants.map((row) => row.state)).toEqual(["done", "done"]);
    expect(w.renders.map((r) => `${r.size}:${r.width}x${r.height}`).sort()).toEqual(["square:100x100", "thumb:64x128"]);
    expect(after.get("thumb")!.key).toBe(before.get("thumb")!.key);
    expect(new TextDecoder().decode(w.blobs.blobs.get("site/media/m1/variants/thumb.webp")?.data)).toMatch(
      /^thumb\|64x128\|/,
    );
    expect(w.emitted).toEqual(["images.variantsChanged"]);
    await w.images.close();
  });

  it("renders an item that has no variants yet, and leaves an unknown id alone", async () => {
    const w = await world();
    expect(expectOk(await w.images.refresh("m1")).map((row) => row.state)).toEqual(["done", "done"]);
    expect(expectOk(await w.images.refresh("missing"))).toEqual([]);
    await w.images.close();
  });

  it("renders again a variant that had given up, with a fresh attempt budget", async () => {
    const w = await world();
    expectOk(await w.images.generate("m1"));
    const stuck = (await w.rows()).get("square")!;
    await w.failRow(stuck.id);
    expect((await w.rows()).get("square")!.state).toBe("failed");
    expectOk(await w.images.refresh("m1"));
    expect((await w.rows()).get("square")).toMatchObject({ state: "done", attempts: 1, error: null });
    await w.images.close();
  });
  it("plans every size again on each redo, with the framing and the original of that moment", async () => {
    const w = await world();
    expectOk(await w.images.generate("m1"));
    const frame = async (x: number): Promise<void> => {
      const crops = { "1:1": { x, y: 0, w: 0.6, h: 1 } };
      const written = await w.db.updateMany(FRAMING, { mediaId: "m1" }, { crops, updatedAt: 2000 });
      if (expectOk(written) === 0)
        expectOk(
          await w.db.createOne(FRAMING, {
            mediaId: "m1",
            focus: null,
            crops,
            width: 1000,
            height: 600,
            updatedAt: 2000,
          }),
        );
    };
    const redo = async (): Promise<void> => {
      expectOk(await w.db.updateMany<ItemLease>(ITEMS, { mediaId: "m1" }, { request: "framing-changed", redo: true }));
      expectOk(await w.images.generate("m1"));
    };
    const dimensions = async (): Promise<string> => {
      const row = (await w.rows()).get("square")!;
      return `${row.originalWidth}x${row.originalHeight} ${row.crop} ${row.state}`;
    };
    expect(await dimensions()).toBe("1000x600  done");

    await w.replaceOriginal(await jpeg(800, 800));
    await frame(0.5);
    await redo();
    expect(await dimensions()).toBe("800x800  done");

    await w.replaceOriginal(await jpeg(1000, 600));
    await frame(0.4);
    await redo();
    expect(await dimensions()).toBe("1000x600 400,0,600,600 done");
    expect(expectOk(await w.db.findOne<ItemLease>(ITEMS, { mediaId: "m1" }))).toMatchObject({
      redo: false,
      request: "",
    });
    await w.images.close();
  });
});
