import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createMediaDefault, type Config as MediaConfig } from "@michaelthielemann/kestrel-media-default/impl";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { VARIANTS } from "./collections.ts";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_RENDER_TIMEOUT_MS,
  createImages,
  type Config,
} from "./impl.ts";
import type { Renderer } from "./generate.ts";

const VARIANT_INDEX = declaredIndexName(VARIANTS, ["mediaId"]);
const quiet: Logger = { step() {}, info() {}, error() {} };
const MEDIA_CONFIG: MediaConfig = {
  allowedTypes: ["image/*"],
  deniedTypes: [],
  maxBytes: 1_000_000,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
  trashRetentionDays: 30,
};
const IMAGES_CONFIG: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  chunk: 2,
  staleAfterMs: 60000,
  maxAttempts: 1,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
  sizes: [{ name: "thumb", width: 32, fit: "inside", format: "webp", quality: 82 }],
};
const renderer: Renderer = async (_data, size, planned) => ({
  data: new Uint8Array([7, size.name.length, planned.width]),
  width: planned.width,
  height: planned.height,
  format: planned.format,
  ext: planned.format,
  contentType: `image/${planned.format}`,
});

function memoryBlobs(): Blobstore {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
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

let probe: PlanProbe;
afterEach(() => probe.stop());

async function renderedImage() {
  probe = probePlans();
  const blobs = memoryBlobs();
  const media = await createMediaDefault(MEDIA_CONFIG, blobs, probe.db, quiet);
  const images = await createImages(IMAGES_CONFIG, { blobs, db: probe.db, media, logger: quiet, render: renderer });
  const photo = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#446688" } })
    .jpeg()
    .toBuffer();
  const item = expectOk(await media.upload({ filename: "photo.jpg", contentType: "image/jpeg", data: photo })).item;
  expect(expectOk(await images.generate(item.id)).map((row) => row.state)).toEqual(["done"]);
  probe.reset();
  return { images, item };
}

describe("images/default indexes", () => {
  it("lists the variants of a medium through the media index", async () => {
    const { images, item } = await renderedImage();
    expect(expectOk(await images.variantsOf([item.id])).get(item.id)).toHaveLength(1);
    for (const statement of probe.serving(VARIANTS, '"mediaId" IN')) expect(statement.indexes).toContain(VARIANT_INDEX);
  });

  it("finds the variants to delete through the media index when a medium is removed", async () => {
    const { images, item } = await renderedImage();
    expect(expectOk(await images.remove(item.id))).toBe(1);
    for (const statement of probe.serving(VARIANTS, '"mediaId" = ?'))
      expect(statement.indexes).toContain(VARIANT_INDEX);
  });
});
