import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RENDER_TIMEOUT_MS,
  VARIANTS,
  createImages,
} from "./impl.ts";
import type { Config, Variant } from "./impl.ts";
import type { Planned, Renderer } from "./generate.ts";
import type { Size } from "./sizes.ts";

type MemoryBlobstore = Blobstore & {
  blobs: Map<string, { data: Uint8Array; contentType: string }>;
  failing: Set<string>;
};

function memoryBlobstore(): MemoryBlobstore {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  const failing = new Set<string>();
  return {
    blobs,
    failing,
    async put(key, data, options) {
      if (failing.has(key)) return err(failure("TRANSIENT", `cannot write ${key}`));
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

const noLogger: Logger = { step() {}, info() {}, error() {} };
const baseConfig: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  chunk: 20,
  staleAfterMs: 60000,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
};

const ROOM: Size = { name: "room", width: 480, height: 420, fit: "cover", format: "webp", quality: 82 };
const SPLIT: Size = { ...ROOM, name: "split" };
const THUMB: Size = { name: "thumb", width: 320, fit: "inside", format: "webp", quality: 82 };

function counting(): { renderer: Renderer; calls: Array<{ size: string; planned: Planned }> } {
  const calls: Array<{ size: string; planned: Planned }> = [];
  const renderer: Renderer = async (_data, size, planned) => {
    calls.push({ size: size.name, planned });
    const bytes = new TextEncoder().encode(
      JSON.stringify({ width: planned.width, height: planned.height, crop: planned.crop ?? null, call: calls.length }),
    );
    return {
      data: bytes,
      width: planned.width,
      height: planned.height,
      format: planned.format,
      ext: planned.format,
      contentType: `image/${planned.format}`,
    };
  };
  return { renderer, calls };
}

async function setup(sizes: Size[], renderer: Renderer) {
  const blobs = memoryBlobstore();
  const db = createFakePersistence();
  const media = createFakeMedia();
  const open = (list: Size[] = sizes, r: Renderer = renderer) =>
    createImages({ ...baseConfig, sizes: list }, { blobs, db, media, logger: noLogger, render: r }, () => 1000);
  const data = await sharp({ create: { width: 1000, height: 600, channels: 3, background: "#336699" } })
    .jpeg()
    .toBuffer();
  media.add({ id: "m1", contentType: "image/jpeg", data, filename: "photo.jpg", createdAt: 1000 });
  const rows = async (): Promise<Map<string, Variant>> =>
    new Map(expectOk(await db.findMany<Variant>(VARIANTS, { mediaId: "m1" })).items.map((row) => [row.size, row]));
  const text = (key: string): string | undefined => {
    const blob = blobs.blobs.get(key);
    return blob === undefined ? undefined : new TextDecoder().decode(blob.data);
  };
  return { blobs, db, media, open, images: await open(), rows, text };
}

describe("images/default: sizes that render the same picture", () => {
  it("renders two sizes with different names and the same spec once, and keeps a row, a file and a public copy for each", async () => {
    const { renderer, calls } = counting();
    const w = await setup([ROOM, SPLIT, THUMB], renderer);
    expectOk(await w.images.generate("m1"));
    expect(calls.map((call) => call.size).sort()).toEqual(["room", "thumb"]);
    const rows = await w.rows();
    const room = rows.get("room")!;
    const split = rows.get("split")!;
    expect([room.state, split.state]).toEqual(["done", "done"]);
    expect(room.key).not.toBe(split.key);
    expect(w.text(room.key)).toBeDefined();
    expect(w.text(split.key)).toBe(w.text(room.key));
    expect(w.text("site/media/m1/variants/room.webp")).toBe(w.text(room.key));
    expect(w.text("site/media/m1/variants/split.webp")).toBe(w.text(room.key));
    expect(w.images.publicPath("m1", room)).toBe("/media/m1/variants/room.webp");
    expect(w.images.publicPath("m1", split)).toBe("/media/m1/variants/split.webp");
    expect([room.attempts, split.attempts]).toEqual([1, 1]);
  });

  it("renders sizes of the same dimensions apart when their quality or their fit differs", async () => {
    const { renderer, calls } = counting();
    const sharper: Size = { ...ROOM, name: "sharper", quality: 90 };
    const inside: Size = { name: "inside", width: 480, fit: "inside", format: "webp", quality: 82 };
    const wide: Size = { name: "wide", width: 480, height: 288, fit: "cover", format: "webp", quality: 82 };
    const w = await setup([ROOM, sharper, inside, wide], renderer);
    expectOk(await w.images.generate("m1"));
    const rows = await w.rows();
    expect([rows.get("inside")!.width, rows.get("inside")!.height]).toEqual([
      rows.get("wide")!.width,
      rows.get("wide")!.height,
    ]);
    expect(calls.map((call) => call.size).sort()).toEqual(["inside", "room", "sharper", "wide"]);
    for (const row of rows.values()) expect(row.state).toBe("done");
  });

  it("gives every size of the group the new picture after the focus changes", async () => {
    const { renderer, calls } = counting();
    const w = await setup([ROOM, SPLIT], renderer);
    expectOk(await w.images.generate("m1"));
    const before = w.text((await w.rows()).get("room")!.key);
    expectOk(await w.images.setFraming("m1", { focus: { x: 0, y: 0, w: 0.1, h: 0.1 } }));
    expectOk(await w.images.generate("m1"));
    expect(calls).toHaveLength(2);
    const rows = await w.rows();
    const after = w.text(rows.get("room")!.key);
    expect(after).not.toBe(before);
    expect(JSON.parse(after!)).toMatchObject({ crop: { left: 0, top: 0 } });
    expect(w.text(rows.get("split")!.key)).toBe(after);
    expect(w.text("site/media/m1/variants/split.webp")).toBe(after);
    expect(rows.get("room")!.renderedCrop).toBe(rows.get("split")!.renderedCrop);
  });

  it("records a failed render at every size of the group, each with its own attempt count", async () => {
    let calls = 0;
    const broken: Renderer = async () => {
      calls += 1;
      throw new Error("unsupported image");
    };
    const w = await setup([ROOM, SPLIT], broken);
    expectOk(await w.images.plan(["m1"]));
    const placed = await w.rows();
    expectOk(
      await w.db.updateMany(
        VARIANTS,
        { id: placed.get("split")!.id },
        { state: "error", attempts: 2, error: "earlier" },
      ),
    );
    await w.images.generate("m1");
    expect(calls).toBe(1);
    const rows = await w.rows();
    expect(rows.get("room")).toMatchObject({ state: "error", attempts: 1, error: "unsupported image" });
    expect(rows.get("split")).toMatchObject({ state: "error", attempts: 3, error: "unsupported image" });
  });

  it("records a timed-out render at every size of the group and leaves the remaining sizes for the next run", async () => {
    const names: string[] = [];
    const hanging: Renderer = async (_data, size) => {
      names.push(size.name);
      return new Promise(() => {});
    };
    const blobs = memoryBlobstore();
    const db = createFakePersistence();
    const media = createFakeMedia();
    const data = await sharp({ create: { width: 1000, height: 600, channels: 3, background: "#336699" } })
      .jpeg()
      .toBuffer();
    media.add({ id: "m1", contentType: "image/jpeg", data, filename: "photo.jpg", createdAt: 1000 });
    const images = await createImages(
      { ...baseConfig, renderTimeoutMs: 50, sizes: [ROOM, THUMB, SPLIT] },
      { blobs, db, media, logger: noLogger, render: hanging },
      () => 1000,
    );
    expectOk(await images.plan(["m1"]));
    await images.generate("m1");
    expect(names).toEqual(["room"]);
    const rows = new Map(
      expectOk(await db.findMany<Variant>(VARIANTS, { mediaId: "m1" })).items.map((row) => [row.size, row]),
    );
    expect(rows.get("room")!.error).toMatch(/^render timed out/);
    expect(rows.get("split")!.error).toMatch(/^render timed out/);
    expect(rows.get("thumb")!.error ?? null).toBeNull();
  });

  it("leaves the other sizes of the group as written when only the write of one size fails", async () => {
    const { renderer, calls } = counting();
    const w = await setup([ROOM, SPLIT], renderer);
    expectOk(await w.images.plan(["m1"]));
    const placed = await w.rows();
    w.blobs.failing.add(placed.get("split")!.key);
    await w.images.generate("m1");
    expect(calls).toHaveLength(1);
    const rows = await w.rows();
    expect(rows.get("room")).toMatchObject({ state: "done", attempts: 1 });
    expect(w.text(rows.get("room")!.key)).toBeDefined();
    expect(w.text("site/media/m1/variants/room.webp")).toBe(w.text(rows.get("room")!.key));
    expect(rows.get("split")).toMatchObject({ error: `cannot write ${placed.get("split")!.key}` });
    expect(w.text(rows.get("split")!.key)).toBeUndefined();
  });

  it("keeps the file and path of the other size when one size of the group is removed", async () => {
    const { renderer } = counting();
    const w = await setup([ROOM, SPLIT], renderer);
    expectOk(await w.images.generate("m1"));
    const room = (await w.rows()).get("room")!;
    const bytes = w.text(room.key);
    const narrowed = await w.open([ROOM]);
    expectOk(await narrowed.prune(["split"]));
    const rows = await w.rows();
    expect([...rows.keys()]).toEqual(["room"]);
    expect(w.text(room.key)).toBe(bytes);
    expect(w.text("site/media/m1/variants/room.webp")).toBe(bytes);
    expect(w.text("site/media/m1/variants/split.webp")).toBeUndefined();
    expect(narrowed.publicPath("m1", rows.get("room")!)).toBe("/media/m1/variants/room.webp");
  });
});
