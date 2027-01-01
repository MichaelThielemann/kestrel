import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createMediaDefault, type Config as MediaConfig } from "@michaelthielemann/kestrel-media-default/impl";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_RENDER_TIMEOUT_MS,
  ITEMS,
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
  const seen = { renders: 0, loads: 0 };
  const render: Renderer = async (data, _size, { width, height, format }) => {
    seen.renders += 1;
    return { data: data.slice(), width, height, format, ext: format, contentType: `image/${format}` };
  };
  const views = viewsOf(media);
  const emitted: string[] = [];
  const events: Events = { emit: async (name) => void emitted.push(name), on: () => () => undefined };
  const warnings: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const logger: Logger = { ...silentLogger, warn: (message, data) => void warnings.push({ message, data }) };
  const images = await createImages(
    CONFIG,
    { blobs, db, media, ...(views === undefined ? {} : { views }), logger, render, events },
    now,
  );
  const [before, after] = [await picture("#112233"), await picture("#ccbbaa", 24)];
  expectOk(await media.uploadWithId(ID, before, ""));
  expectOk(await images.generate(ID));
  const get = blobs.get.bind(blobs);
  blobs.get = (key) => {
    if (key === `media/${ID}/photo.jpg`) seen.loads += 1;
    return get(key);
  };
  const resume = async (after = 10 * CONFIG.staleAfterMs) => {
    clock.at += after;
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
  return { blobs, warnings, emitted, db, media, images, after, before, seen, resume, sync, rows, shows };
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

  for (const by of ["resume", "sync"] as const)
    it(`are rendered again by images.${by}, once, also when they were stored without a checksum`, async () => {
      const w = await world();
      expectOk(await w.db.updateMany(VARIANTS, {}, { originalHash: null }));
      expectOk(await w.media.replace(ID, w.after));
      await w[by]();
      expect(await w.shows()).toEqual(["after", "after"]);
      const { renders } = w.seen;
      await w.resume();
      await w.sync();
      expect(w.seen.renders).toBe(renders);
    });

  it("are rendered by the next images.resume when a size shows another original than it was planned from, however many pictures come before it", async () => {
    const w = await world();
    const [row] = await w.rows();
    for (let i = 0; i < 600; i++) {
      const mediaId = `00000000-0000-3000-8000-${String(i).padStart(12, "0")}`;
      expectOk(await w.db.createOne(VARIANTS, { ...row!, id: mediaId, mediaId, slot: `${mediaId}/thumb` }));
    }
    expectOk(await w.db.updateMany(VARIANTS, { mediaId: ID, size: "wide" }, { originalHash: "" }));
    await w.resume();
    expect((await w.rows()).map(({ originalHash }) => originalHash)).toEqual([row?.originalHash, row?.originalHash]);
  });

  it("are neither rendered nor written without a checksum while the file was never replaced", async () => {
    const w = await world();
    expectOk(await w.db.updateMany(VARIANTS, {}, { originalHash: null }));
    const [rows, { renders }] = [await w.rows(), w.seen];
    await w.resume();
    await w.sync();
    expect(w.seen.renders).toBe(renders);
    expect(await w.rows()).toEqual(rows);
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
          value: known.map((entry) => ({ ...entry, checksums: [...entry.checksums, row?.originalHash ?? ""] })),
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

  describe("when the stored original is not the one the item records", () => {
    const KEY = `media/${ID}/photo.jpg`;
    const diverged = async () => {
      const w = await world();
      expectOk(await w.media.replace(ID, w.after));
      expectOk(await w.blobs.put(KEY, w.before.data, { contentType: "image/jpeg" }));
      return { ...w, rendered: w.seen.renders };
    };

    it("are not rendered by images.resume, images.sync or images.refresh, and the log names it once", async () => {
      const w = await diverged();
      for (let run = 0; run < 3; run++) await w.resume();
      await w.sync();
      expectOk(await w.images.refresh(ID));
      await w.resume();
      expect(w.seen.renders).toBe(w.rendered);
      expect(w.warnings).toHaveLength(1);
      expect(w.warnings[0]?.message).toContain(`the stored original of media/${ID} is not the one its item records`);
      expect(w.warnings[0]?.data).toMatchObject({ mediaId: ID, reason: "original-not-as-recorded" });
      expect(w.warnings[0]?.data?.hint).toContain("media.replace");
    });

    it("are not written by images.resume before it looks at the original again", async () => {
      const w = await diverged();
      expectOk(await w.db.updateMany(VARIANTS, { mediaId: ID }, { originalHash: "" }));
      await w.resume();
      const rows = await w.rows();
      await w.resume();
      await w.resume();
      expect(await w.rows()).toEqual(rows);
    });

    it("do not keep another picture waiting when they fill everything images.resume reads at once", async () => {
      const w = await diverged();
      const other = "00000000-0000-4000-8000-000000000002";
      expectOk(await w.media.uploadWithId(other, w.before, "others"));
      expectOk(await w.images.generate(other));
      await w.resume();
      const [row] = await w.rows();
      const add = async (id: string, change: Partial<Variant>) =>
        expectOk(await w.db.createOne(VARIANTS, { ...row!, ...change, id, slot: id }));
      for (let i = 0; i < 200; i++) await add(`full-${i}`, { originalHash: "", updatedAt: 1 });
      for (let i = 0; i < 1000; i++)
        await add(`filler-${i}`, { mediaId: `00000000-0000-3000-8000-${String(i).padStart(12, "0")}` });
      expectOk(await w.db.updateMany(VARIANTS, { mediaId: other }, { originalHash: "" }));
      await w.resume();
      await w.resume();
      expect(expectOk(await w.db.count(VARIANTS, { mediaId: other, originalHash: "" }))).toBe(0);
    });

    it("are loaded again by images.resume only after an hour, and count as failed in the job of images.sync", async () => {
      const w = await diverged();
      await w.resume();
      const { loads } = w.seen;
      for (let run = 0; run < 3; run++) await w.resume();
      expect(w.seen.loads).toBe(loads);
      await w.resume(3_600_000);
      expect(w.seen.loads).toBe(loads + 1);
      await w.sync();
      expect(expectOk(await w.images.status()).job).toMatchObject({ state: "done", done: 0, failed: 1 });
    });

    for (const by of ["resume", "sync", "refresh"] as const)
      it(`are rendered again by images.${by} once the recorded original is back, and the next difference is logged again`, async () => {
        const w = await diverged();
        await w.resume();
        expectOk(await w.blobs.put(KEY, w.after.data, { contentType: "image/jpeg" }));
        if (by === "resume") await w.resume(3_600_000);
        else if (by === "sync") await w.sync();
        else expectOk(await w.images.refresh(ID));
        expect(await w.shows()).toEqual(["after", "after"]);
        expectOk(await w.blobs.put(KEY, w.before.data, { contentType: "image/jpeg" }));
        expectOk(await w.images.refresh(ID));
        expect(await w.shows()).toEqual(["after", "after"]);
        expect(w.warnings).toHaveLength(2);
      });

    it("are looked at again at once when the item records another original", async () => {
      const w = await diverged();
      await w.resume();
      expectOk(await w.media.replace(ID, await picture("#336699", 32)));
      await w.resume();
      expect(await w.shows()).toEqual(["neither", "neither"]);
    });

    it("are rendered in full once the recorded original is back, when a late write asked for that meanwhile", async () => {
      const w = await world();
      expectOk(await w.blobs.put(KEY, w.after.data, { contentType: "image/jpeg" }));
      expectOk(await w.db.updateMany(ITEMS, { mediaId: ID }, { request: "late-write", redo: true }));
      const { renders } = w.seen;
      await w.resume();
      expect(w.seen.renders).toBe(renders);
      expectOk(await w.blobs.put(KEY, w.before.data, { contentType: "image/jpeg" }));
      await w.resume(3_600_000);
      expect(w.seen.renders).toBe(renders + 2);
    });

    it("still get a size that waits for its render", async () => {
      const w = await diverged();
      await w.resume();
      expectOk(await w.db.updateMany(VARIANTS, { size: "wide" }, { state: "pending", attempts: 0 }));
      await w.resume();
      expect(w.seen.renders).toBe(w.rendered + 1);
      expect((await w.rows()).map((row) => row.state)).toEqual(["done", "done"]);
    });
  });
});

describe("images/default: images.refresh for the original the sizes were made from", () => {
  const again = async (change: (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>) => {
    const w = await world();
    await change(w);
    w.emitted.length = 0;
    const [rows, { renders }] = [await w.rows(), w.seen];
    const answered = expectOk(await w.images.refresh(ID));
    await whenIdle(w.images);
    return { rows, now: await w.rows(), rendered: w.seen.renders - renders, emitted: w.emitted, answered };
  };

  it("renders no size again, writes no row and raises no variantsChanged when the stored file is sent again", async () => {
    const { rows, now, rendered, emitted, answered } = await again(async ({ media, images, after }) => {
      expectOk(await media.replace(ID, after));
      expectOk(await images.refresh(ID));
      expect(expectOk(await media.replace(ID, after))?.replaced).toBe(false);
    });
    expect({ rendered, emitted, now }).toEqual({ rendered: 0, emitted: [], now: rows });
    expect(answered.map((variant) => variant.state)).toEqual(["done", "done"]);
  });

  it("renders a size whose stored file or public copy is missing or has another length", async () => {
    for (const key of [`media-variants/${ID}/thumb.webp`, `site/media/${ID}/variants/thumb.webp`])
      for (const broken of [
        (w: Awaited<ReturnType<typeof world>>) => w.blobs.remove(key),
        (w: Awaited<ReturnType<typeof world>>) => w.blobs.put(key, new Uint8Array([1]), { contentType: "image/webp" }),
      ])
        expect((await again(async (w) => expectOk(await broken(w)))).rendered, key).toBe(1);
  });

  it("renders a size that failed, has another specification or has no noted checksum", async () => {
    for (const patch of [
      { state: "error" },
      { spec: "other" },
      { originalHash: null },
      { renderedCrop: "1,1,2,2" },
    ] as const)
      expect(
        (await again((w) => w.db.updateMany(VARIANTS, { size: "thumb" }, patch))).rendered,
        JSON.stringify(patch),
      ).toBe(1);
  });
});
