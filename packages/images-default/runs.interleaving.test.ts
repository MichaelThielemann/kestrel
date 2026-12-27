import { readdir } from "node:fs/promises";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { changedMeanwhile } from "../../test-fixtures/changedMeanwhile.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_RENDER_TIMEOUT_MS,
  VARIANTS,
  createImages,
  whenIdle,
} from "./impl.ts";
import type { Config, Variant } from "./impl.ts";
import type { Renderer } from "./generate.ts";

const CONFIG: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  chunk: 20,
  staleAfterMs: 60_000,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
  sizes: [{ name: "thumb", width: 320, fit: "inside", format: "webp", quality: 82 }],
};
const KEY = "media-variants/photo/bytes.webp";
const render: Renderer = async (_data, _size, { width, height, format }) => ({
  data: new Uint8Array([9]),
  width,
  height,
  format,
  ext: format,
  contentType: `image/${format}`,
});

async function many(state: "failed" | "done") {
  const blobs = createFakeBlobstore();
  const media = createFakeMedia();
  const store = changedMeanwhile(createFakePersistence(), VARIANTS);
  const images = await createImages(CONFIG, { blobs, db: store.db, media, logger: silentLogger, render }, () => 1000);
  const data = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#336699" } })
    .jpeg()
    .toBuffer();
  media.add({ id: "photo", contentType: "image/jpeg", data, filename: "photo.jpg", createdAt: 1000 });
  expectOk(await blobs.put(KEY, new Uint8Array([1, 2, 3]), { contentType: "image/webp" }));
  const spec = {
    width: 1,
    height: 1,
    format: "webp",
    spec: "",
    crop: null,
    renderedCrop: null,
    renders: 1,
    originalWidth: 40,
    originalHeight: 30,
  };
  const result = {
    bytes: 3,
    state,
    error: state === "failed" ? "render failed" : null,
    errorCode: null,
    attempts: DEFAULT_MAX_ATTEMPTS,
    updatedAt: 1000,
  };
  for (let n = 0; n < 510; n++)
    expectOk(
      await store.db.createOne(VARIANTS, {
        mediaId: "photo",
        size: `s${n}`,
        slot: `photo/s${n}`,
        key: KEY,
        ...result,
        ...spec,
      }),
    );
  return { images, store };
}

describe("images/default: a run over every variant while others are deleted", () => {
  it("retryFailed retries every failed variant that is still there", async () => {
    const { images, store } = await many("failed");
    store.start();
    expect(expectOk(await images.retryFailed())).toMatchObject({ variants: 508, media: 1 });
    await whenIdle(images);
    expect(store.gone).toHaveLength(2);
  });

  it("exportTo writes every variant that is still there", async () => {
    const { images, store } = await many("done");
    const dir = tempDir("images-export-");
    store.start();
    expect(expectOk(await images.exportTo(dir))).toEqual({ written: 510, skipped: 0 });
    expect(store.gone).toHaveLength(2);
    const left = expectOk(await store.db.findMany<Variant>(VARIANTS, {})).items.map(
      ({ size }) => `photo.jpg.${size}.webp`,
    );
    const written = await readdir(dir);
    expect(left.filter((file) => !written.includes(file))).toEqual([]);
  });
});
