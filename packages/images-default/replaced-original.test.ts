import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createMediaDefault, type Config as MediaConfig } from "@michaelthielemann/kestrel-media-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_RENDER_TIMEOUT_MS,
  VARIANTS,
  createImages,
  whenIdle,
  type Config,
  type Variant,
} from "./impl.ts";
import type { Renderer } from "./generate.ts";

const MEDIA_CONFIG: MediaConfig = {
  allowedTypes: ["image/*"],
  deniedTypes: [],
  maxBytes: 1_000_000,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  uploadStaleAfterMs: 900_000,
  anonymousList: "ids",
  replaceOriginals: true,
};
const CONFIG: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  chunk: 1,
  staleAfterMs: 60_000,
  maxAttempts: 1,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
  sizes: [
    { name: "thumb", width: 32, fit: "inside", format: "webp", quality: 82 },
    { name: "wide", width: 48, fit: "inside", format: "webp", quality: 82 },
  ],
};
const ID = "00000000-0000-4000-8000-000000000001";

const picture = async (background: string, height = 48) => ({
  filename: "photo.jpg",
  contentType: "image/jpeg",
  data: new Uint8Array(
    await sharp({ create: { width: 64, height, channels: 3, background } })
      .jpeg()
      .toBuffer(),
  ),
});

async function world(viewsOf: (media: MediaView) => MediaView | undefined = (media) => media) {
  const blobs = createFakeBlobstore();
  const db = createFakePersistence();
  const clock = { at: 1_000_000 };
  const now = () => (clock.at += 1);
  const media = await createMediaDefault(MEDIA_CONFIG, blobs, db, silentLogger, now);
  const seen = { renders: 0 };
  const render: Renderer = async (data, _size, { width, height, format }) => {
    seen.renders += 1;
    return { data: data.slice(), width, height, format, ext: format, contentType: `image/${format}` };
  };
  const views = viewsOf(media);
  const images = await createImages(
    CONFIG,
    { blobs, db, media, ...(views === undefined ? {} : { views }), logger: silentLogger, render },
    now,
  );
  const [before, after] = [await picture("#112233"), await picture("#ccbbaa", 24)];
  expectOk(await media.uploadWithId(ID, before, ""));
  expectOk(await images.generate(ID));
  const resume = async () => {
    clock.at += 10 * CONFIG.staleAfterMs;
    expectOk(await images.resume());
    await whenIdle(images);
  };
  const sync = async () => {
    expectOk(await images.sync());
    await whenIdle(images);
  };
  const rows = async () =>
    expectOk(await db.findMany<Variant>(VARIANTS, { mediaId: ID }, { sort: { size: "asc" } })).items;
  const shows = async () => {
    const shown: string[] = [];
    for (const size of ["thumb", "wide"]) {
      const data = expectOk(await blobs.get(`site/media/${ID}/variants/${size}.webp`));
      const is = (file: { data: Uint8Array }) => data !== null && Buffer.compare(data, file.data) === 0;
      shown.push(is(before) ? "before" : is(after) ? "after" : "neither");
    }
    return shown;
  };
  return { db, media, images, after, before, seen, resume, sync, rows, shows };
}

describe("images/default: the sizes of a picture whose original was replaced without images.refresh", () => {
  for (const by of ["resume", "sync"] as const)
    it(`are planned and rendered again by images.${by}, once`, async () => {
      const w = await world();
      expectOk(await w.media.replace(ID, w.after));
      expect(await w.shows()).toEqual(["before", "before"]);
      await w[by]();
      expect(await w.shows()).toEqual(["after", "after"]);
      expect((await w.rows()).map((row) => [row.state, row.height, row.originalHeight])).toEqual([
        ["done", 12, 24],
        ["done", 18, 24],
      ]);
      const { renders } = w.seen;
      await w.resume();
      await w.sync();
      expect(w.seen.renders).toBe(renders);
    });

  it("are not rendered by images.resume or images.sync while the original is the noted one", async () => {
    const w = await world();
    const { renders } = w.seen;
    await w.resume();
    await w.sync();
    expect(w.seen.renders).toBe(renders);
  });

  it("stay as they are without a noted checksum until images.refresh notes one", async () => {
    const w = await world();
    expectOk(await w.db.updateMany(VARIANTS, {}, { originalHash: null }));
    expectOk(await w.media.replace(ID, w.after));
    await w.resume();
    await w.sync();
    expect(await w.shows()).toEqual(["before", "before"]);
    expectOk(await w.images.refresh(ID));
    expect(await w.shows()).toEqual(["after", "after"]);
    expectOk(await w.media.replace(ID, w.before));
    await w.resume();
    expect(await w.shows()).toEqual(["before", "before"]);
  });

  it("stay as they are while the provider does not vouch for the bytes, and without a provider that knows them", async () => {
    for (const views of [
      (media: MediaView): MediaView => ({
        viewsOf: (ids, options) => media.viewsOf(ids, options),
        checksumsOf: async () => ({ ok: true, value: [] }),
      }),
      () => undefined,
    ]) {
      const w = await world(views);
      const { renders } = w.seen;
      expectOk(await w.media.replace(ID, w.after));
      await w.resume();
      await w.sync();
      expect(w.seen.renders).toBe(renders);
    }
  });

  it("are not rendered again when the new bytes show the same as the ones they were made from", async () => {
    const w = await world((media) => ({
      viewsOf: (ids, options) => media.viewsOf(ids, options),
      checksumsOf: async (ids) => {
        const known = expectOk(await media.checksumsOf(ids));
        const [row] = await w.rows();
        return {
          ok: true,
          value: known.map(({ id, checksums }) => ({ id, checksums: [...checksums, row?.originalHash ?? ""] })),
        };
      },
    }));
    const { renders } = w.seen;
    expectOk(await w.media.replace(ID, w.after));
    await w.resume();
    await w.sync();
    expect(w.seen.renders).toBe(renders);
  });

  it("are planned again when a size was rendered from other bytes than it was planned from", async () => {
    const w = await world(() => undefined);
    expectOk(await w.media.replace(ID, w.after));
    expectOk(await w.db.updateMany(VARIANTS, { size: "wide" }, { state: "pending", attempts: 0 }));
    expectOk(await w.images.generate(ID));
    expect(await w.shows()).toEqual(["before", "after"]);
    expect((await w.rows()).map((row) => row.originalHash === "")).toEqual([false, true]);
    await w.resume();
    expect(await w.shows()).toEqual(["after", "after"]);
    expect((await w.rows()).map((row) => row.height)).toEqual([12, 18]);
  });
});
