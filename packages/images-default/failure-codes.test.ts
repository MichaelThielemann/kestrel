import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_RENDER_TIMEOUT_MS,
  IMAGE_FAILURE_CODES,
  VARIANTS,
  createImages,
} from "./impl.ts";
import type { Config, ImageFailureCode, Variant } from "./impl.ts";
import { failureCodeOf } from "./failureCodes.ts";
import module from "./module.ts";
import type { Renderer } from "./generate.ts";

const noLogger: Logger = { step() {}, info() {}, error() {} };
const baseConfig: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  chunk: 20,
  staleAfterMs: 60000,
  maxAttempts: 2,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
  sizes: [{ name: "thumb", width: 320, fit: "inside", format: "webp", quality: 82 }],
};

function memoryBlobstore(failPuts = false): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
    async put(key, data) {
      if (failPuts) return err(failure("TRANSIENT", "store down"));
      blobs.set(key, data);
      return ok();
    },
    async get(key) {
      return ok(blobs.get(key) ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", from));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.byteLength })));
    },
  };
}

async function jpeg(): Promise<Uint8Array> {
  return sharp({ create: { width: 800, height: 400, channels: 3, background: "#336699" } })
    .jpeg()
    .toBuffer();
}

async function open(
  options: { config?: Partial<Config>; render?: Renderer; blobs?: Blobstore; clock?: () => number } = {},
) {
  const db = createFakePersistence();
  const media = createFakeMedia();
  const images = await createImages(
    { ...baseConfig, ...options.config },
    {
      blobs: options.blobs ?? memoryBlobstore(),
      db,
      media,
      logger: noLogger,
      ...(options.render ? { render: options.render } : {}),
    },
    options.clock ?? (() => 1000),
  );
  return { images, db, media };
}

async function onlyFailure(images: Awaited<ReturnType<typeof open>>["images"]) {
  const status = expectOk(await images.status());
  expect(status.failed.recent).toHaveLength(1);
  return status.failed.recent[0]!;
}

const empty: Renderer = async (_data, _size, planned) => ({
  data: new Uint8Array(0),
  width: planned.width,
  height: planned.height,
  format: planned.format,
  ext: planned.format,
  contentType: `image/${planned.format}`,
});

describe("images/default failure codes", () => {
  it("reports undecodable for an original that cannot be decoded", async () => {
    const { images, media } = await open();
    media.add({
      id: "m1",
      contentType: "image/jpeg",
      data: new Uint8Array([1, 2, 3]),
      filename: "broken.jpg",
      createdAt: 1000,
      width: 10,
      height: 10,
    });
    expectOk(await images.plan(["m1"]));
    expect(await onlyFailure(images)).toMatchObject({
      mediaId: "m1",
      size: "thumb",
      error: "cannot decode",
      code: "undecodable",
    });
  });

  it("reports render-timeout for a render that ran out of time", async () => {
    const slow: Renderer = async () => {
      throw new Error("timeout: 10% complete");
    };
    const { images, media } = await open({ render: slow });
    media.add({ id: "m1", contentType: "image/jpeg", data: await jpeg(), filename: "a.jpg", createdAt: 1000 });
    expectOk(await images.plan(["m1"]));
    await images.generate("m1");
    await images.generate("m1");
    expect(await onlyFailure(images)).toMatchObject({ code: "render-timeout", attempts: 2 });
  });

  it("reports content-mismatch for an original whose bytes do not match its media type", async () => {
    const blobs = memoryBlobstore();
    const db = createFakePersistence();
    const planned = createFakeMedia();
    planned.add({ id: "m1", contentType: "image/jpeg", data: await jpeg(), filename: "a.jpg", createdAt: 1000 });
    const deps = { blobs, db, logger: noLogger };
    expectOk(await (await createImages(baseConfig, { ...deps, media: planned }, () => 1000)).plan(["m1"]));
    const replaced = createFakeMedia();
    replaced.add({
      id: "m1",
      contentType: "image/jpeg",
      data: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'),
      filename: "a.jpg",
      createdAt: 1000,
    });
    const images = await createImages(baseConfig, { ...deps, media: replaced }, () => 1000);
    await images.generate("m1");
    await images.generate("m1");
    expect(await onlyFailure(images)).toMatchObject({ code: "content-mismatch" });
  });

  it("reports render-failed for a renderer that raises", async () => {
    const broken: Renderer = async () => {
      throw new Error("vips: corrupt header");
    };
    const { images, media } = await open({ render: broken });
    media.add({ id: "m1", contentType: "image/jpeg", data: await jpeg(), filename: "a.jpg", createdAt: 1000 });
    expectOk(await images.plan(["m1"]));
    await images.generate("m1");
    await images.generate("m1");
    expect(await onlyFailure(images)).toMatchObject({ code: "render-failed", error: "vips: corrupt header" });
  });

  it("reports empty-render for a render without bytes", async () => {
    const { images, media } = await open({ render: empty });
    media.add({ id: "m1", contentType: "image/jpeg", data: await jpeg(), filename: "a.jpg", createdAt: 1000 });
    expectOk(await images.plan(["m1"]));
    await images.generate("m1");
    await images.generate("m1");
    expect(await onlyFailure(images)).toMatchObject({ code: "empty-render", error: "the render produced no bytes" });
  });

  it("names storage-write-failed on a render the store refused, and counts no attempt for it", async () => {
    const { images, db, media } = await open({ blobs: memoryBlobstore(true) });
    media.add({ id: "m1", contentType: "image/jpeg", data: await jpeg(), filename: "a.jpg", createdAt: 1000 });
    expectOk(await images.plan(["m1"]));
    for (let attempt = 0; attempt < 3; attempt += 1) expectErr(await images.generate("m1"), "TRANSIENT");
    expect(expectOk(await db.findOne<Variant>(VARIANTS, { mediaId: "m1" }))).toMatchObject({
      state: "error",
      errorCode: "storage-write-failed",
      error: "store down",
      attempts: 0,
    });
  });

  it("reports attempts-exhausted for a row whose attempts ran out without a finished render", async () => {
    const { images, db, media } = await open();
    media.add({ id: "m1", contentType: "image/jpeg", data: await jpeg(), filename: "a.jpg", createdAt: 1000 });
    expectOk(await images.plan(["m1"]));
    const row = expectOk(await db.findOne<Variant>(VARIANTS, { mediaId: "m1" }))!;
    expectOk(await db.updateOne<Variant>(VARIANTS, row.id, { attempts: 2 }));
    await images.generate("m1");
    expect(await onlyFailure(images)).toMatchObject({
      code: "attempts-exhausted",
      error: "no attempts left; the last render did not finish",
    });
  });

  it("reports unknown for a failed row stored without a code and clears the code when the row is retried", async () => {
    let working = false;
    const flaky: Renderer = async (_data, _size, planned) => {
      if (!working) throw new Error("vips: corrupt header");
      return {
        data: new Uint8Array([9, 9]),
        width: planned.width,
        height: planned.height,
        format: planned.format,
        ext: planned.format,
        contentType: `image/${planned.format}`,
      };
    };
    const { images, db, media } = await open({ render: flaky });
    media.add({ id: "m1", contentType: "image/jpeg", data: await jpeg(), filename: "a.jpg", createdAt: 1000 });
    expectOk(await images.plan(["m1"]));
    await images.generate("m1");
    await images.generate("m1");
    const row = expectOk(await db.findOne<Variant>(VARIANTS, { mediaId: "m1" }))!;
    expect(row.errorCode).toBe("render-failed");
    expectOk(await db.updateOne<Variant>(VARIANTS, row.id, { errorCode: null }));
    expect(await onlyFailure(images)).toMatchObject({ code: "unknown", error: "vips: corrupt header" });
    working = true;
    expectOk(await images.retryFailed("m1"));
    const retried = expectOk(await db.findOne<Variant>(VARIANTS, { mediaId: "m1" }))!;
    expect([retried.state, retried.error, retried.errorCode]).toEqual(["done", null, null]);
  });

  it("describes every code in the output schema of the status step", async () => {
    const { images } = await open();
    const output = module.describe?.(images).readStatus?.output;
    expect(output).toMatchObject({
      properties: {
        failed: {
          properties: {
            recent: {
              items: {
                properties: { code: { enum: Object.keys(IMAGE_FAILURE_CODES) } },
                required: expect.arrayContaining(["code"]) as unknown,
              },
            },
          },
        },
      },
    });
    expect(Object.values(IMAGE_FAILURE_CODES).every((situation) => situation.length > 0)).toBe(true);
    expect(Object.keys(IMAGE_FAILURE_CODES).sort()).toEqual([
      "attempts-exhausted",
      "content-mismatch",
      "empty-render",
      "render-crashed",
      "render-failed",
      "render-over-memory",
      "render-timeout",
      "storage-write-failed",
      "undecodable",
      "unknown",
    ]);
  });

  it("maps a missing or unrecognised stored code to unknown", () => {
    const codes: ImageFailureCode[] = [
      failureCodeOf(null),
      failureCodeOf(undefined),
      failureCodeOf(""),
      failureCodeOf("made-up"),
      failureCodeOf("render-failed"),
    ];
    expect(codes).toEqual(["unknown", "unknown", "unknown", "unknown", "render-failed"]);
  });
});
