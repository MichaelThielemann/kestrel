import { describe, expect, it } from "vitest";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err } from "@michaelthielemann/kestrel/result";
import sharp from "sharp";
import type { Renderer } from "./generate.ts";
import type { Size } from "./sizes.ts";
import { type Config, createImages, type Job, JOBS, type Variant, VARIANTS, whenIdle } from "./impl.ts";

const PICTURES = 30;
const SIZES: Size[] = [
  ...[100, 200, 300, 400].map((width): Size => ({
    name: `w${width}`,
    width,
    height: width,
    fit: "inside",
    format: "webp",
    quality: 82,
  })),
  { name: "square", width: 100, height: 100, fit: "cover", format: "webp", quality: 82 },
];
const STALE_MS = 60_000;

const renderer: Renderer = async (_data, _size, planned) => ({
  data: new Uint8Array([9]),
  width: planned.width,
  height: planned.height,
  format: planned.format,
  ext: planned.format,
  contentType: `image/${planned.format}`,
});
const refusal = (fields: Record<string, unknown>) =>
  storageFailure("store: could not write", Object.assign(new Error("refused"), fields));

async function world(options: { publicCopy?: boolean; recent?: boolean; pictures?: number; chunk?: number } = {}) {
  let at = 40 * 24 * 3600_000;
  const state: { refused: KestrelError<"TRANSIENT"> | null; only: string; from: string; puts: number } = {
    refused: null,
    only: "",
    from: "",
    puts: 0,
  };
  const lines: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const store = createFakeBlobstore();
  const blobs: Blobstore = {
    ...store,
    put: async (key, data, putOptions) => {
      if (
        state.refused === null ||
        !key.includes(state.only) ||
        (key.split("/").find((part) => /^m\d\d$/.test(part)) ?? "") < state.from
      )
        return store.put(key, data, putOptions);
      state.puts += 1;
      return err(state.refused);
    },
  };
  const db = createFakePersistence();
  const media = createFakeMedia();
  const data = await sharp({ create: { width: 800, height: 400, channels: 3, background: "#336699" } })
    .jpeg()
    .toBuffer();
  const add = (id: string) =>
    media.add({ id, contentType: "image/jpeg", data, filename: "a.jpg", createdAt: options.recent ? at - 1000 : 1000 });
  for (let i = 0; i < (options.pictures ?? PICTURES); i += 1) add(`m${String(i).padStart(2, "0")}`);
  const config: Config = {
    sizes: SIZES,
    prefix: "media-variants/",
    publicPath: "/media",
    chunk: options.chunk ?? 10,
    staleAfterMs: STALE_MS,
    maxAttempts: 3,
    renderTimeoutMs: 30_000,
    limitInputPixels: 1e8,
    decodeOnceMaxBytes: 0,
    renderConcurrency: 1,
    ...(options.publicCopy ? { publicCopy: { prefix: "site/" } } : {}),
  };
  const logger = {
    step: () => {},
    info: () => {},
    error: (message: string, data?: Record<string, unknown>) => {
      lines.push({ message, data });
    },
  };
  const images = await createImages(config, { blobs, db, media, logger, render: renderer }, () => at);
  const resume = async () => {
    at += STALE_MS + 10_000;
    const resumed = await images.resume();
    await whenIdle(images);
    return resumed;
  };
  const job = async () => expectOk(await db.findOne<Job>(JOBS, {}));
  const rows = async () => expectOk(await db.findMany<Variant>(VARIANTS, {}, { limit: 500 })).items;
  return { images, store, db, state, lines, add, resume, job, rows };
}

async function resumeUntilDone(w: Awaited<ReturnType<typeof world>>, total: number): Promise<void> {
  for (let run = 0; run < 12 && (await w.rows()).filter((row) => row.state === "done").length < total; run += 1)
    expectOk(await w.resume());
  expect((await w.rows()).map((row) => row.state)).toEqual(Array.from({ length: total }, () => "done"));
}

const REASONS: Array<[string, KestrelError<"TRANSIENT">, string | null]> = [
  ["a folder it may not write to", refusal({ code: "EACCES" }), "storage-access-denied"],
  ["a full disk", refusal({ code: "ENOSPC" }), "storage-full"],
  [
    "a bucket policy that refuses the key",
    refusal({ name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
    "storage-access-denied",
  ],
  ["a store that cannot be reached", refusal({ code: "ECONNREFUSED" }), "storage-unreachable"],
  ["a provider that names no reason", failure("TRANSIENT", "store down"), null],
];

describe("images/default while the store refuses to write", () => {
  it.each(
    REASONS.flatMap(([what, refused, reason]) =>
      [false, true].flatMap((publicCopy) =>
        [false, true].map((recent) => ({ what, refused, reason, publicCopy, recent })),
      ),
    ),
  )(
    "$what (public copy $publicCopy, new pictures $recent): the sync job keeps its place, no size loses an attempt, and images.resume finishes the library after the fix",
    async ({ refused, reason, publicCopy, recent }) => {
      const w = await world({ publicCopy, recent });
      w.state.refused = refused;
      expectOk(await w.images.sync());
      await whenIdle(w.images);
      for (let run = 0; run < 6; run += 1) expect(expectErr(await w.resume(), "TRANSIENT")).toEqual(refused);

      expect(await w.job()).toMatchObject({
        state: "error",
        done: 0,
        failed: 0,
        cursor: "",
        error: refused.message,
        reason,
      });
      expect((await w.rows()).filter((row) => row.state === "failed" || row.attempts > 0)).toEqual([]);
      const putsPerTry = publicCopy ? 4 : 1;
      const entries = refused.retryable ? 1 : 2;
      expect(w.state.puts).toBeLessThanOrEqual((1 + 6 * 3) * putsPerTry * entries);
      expect(w.lines.length).toBeLessThanOrEqual(1 + 6 * (entries + 1));

      w.state.refused = null;
      await resumeUntilDone(w, PICTURES * SIZES.length);
      expect(await w.job()).toMatchObject({ state: "done", done: PICTURES, failed: 0, error: null, reason: null });
    },
  );

  it("renders uploads and a saved crop that were refused at the next images.resume after the fix", async () => {
    const w = await world({ pictures: 4, recent: true });
    expectOk(await w.images.plan(["m00", "m01", "m02", "m03"]));
    expectOk(await w.images.generate("m00"));
    w.state.refused = refusal({ code: "EACCES" });
    expectOk(await w.images.setFraming("m00", { focus: { x: 0, y: 0, w: 0.5, h: 0.5 } }));
    for (const id of ["m00", "m01", "m02", "m03"])
      for (let delivery = 0; delivery < 5; delivery += 1)
        expect(expectErr(await w.images.generate(id), "TRANSIENT").details?.reason).toBe("storage-access-denied");
    await whenIdle(w.images);
    expect((await w.rows()).filter((row) => row.state === "failed")).toEqual([]);
    w.state.refused = null;
    await resumeUntilDone(w, 4 * SIZES.length);
    expect((await w.rows()).find((row) => row.mediaId === "m00" && row.size === "square")).toMatchObject({
      crop: "0,0,400,400",
      renderedCrop: "0,0,400,400",
    });
  });

  it("stops the repair pass at the second picture that is refused for good, whatever the number of pictures that wait", async () => {
    const w = await world({ recent: true });
    w.state.refused = refusal({ code: "ENOSPC" });
    const refused = expectErr(await w.resume(), "TRANSIENT");
    expect(refused).toMatchObject({ retryable: false, details: { reason: "storage-full" } });
    expect(w.state.puts).toBe(2);
  });

  it("stops the repair pass at the first picture when the store can answer later", async () => {
    const w = await world({ recent: true });
    w.state.refused = refusal({ code: "ECONNREFUSED" });
    expect(expectErr(await w.resume(), "TRANSIENT").retryable).toBe(true);
    expect(w.state.puts).toBe(1);
  });

  it("goes on past one picture the repair pass may not write, and gives its size up after its attempts", async () => {
    const w = await world({ recent: true, pictures: 4 });
    w.state.refused = refusal({ code: "EACCES" });
    w.state.only = "m01";
    for (let run = 0; run < 8; run += 1) expectOk(await w.resume());
    const rows = await w.rows();
    expect(rows.filter((row) => row.mediaId !== "m01" && row.state !== "done")).toEqual([]);
    expect(
      rows
        .filter((row) => row.mediaId === "m01" && row.state === "failed")
        .map((row) => [row.size, row.attempts, row.errorCode, row.error]),
    ).toEqual(expect.arrayContaining([["w100", 3, "storage-write-failed", "store: could not write: access denied"]]));
  });

  it("resumes the stalled job also when one picture is refused for good", async () => {
    const w = await world({ pictures: 6, chunk: 1 });
    w.state.refused = refusal({ code: "ECONNREFUSED" });
    w.state.only = "m03";
    expectOk(await w.images.sync());
    await whenIdle(w.images);
    expect(await w.job()).toMatchObject({ state: "error", done: 3, cursor: "m02" });
    w.state.only = "m00";
    expectOk(await w.db.updateMany(VARIANTS, { mediaId: "m00" }, { originalHash: "of an earlier original" }));
    expectErr(await w.images.refresh("m00"), "TRANSIENT");
    for (let run = 0; run < 2; run += 1) expectErr(await w.resume(), "TRANSIENT");
    expect(await w.job()).toMatchObject({ state: "done", done: 6 });
    expect((await w.rows()).filter((row) => row.mediaId !== "m00" && row.state !== "done")).toEqual([]);
  });

  it.each([1, 2, 5, 12, 50])(
    "finishes eleven of twelve pictures when the third may not be written, and the third carries the reason (chunk %i)",
    async (chunk) => {
      const w = await world({ pictures: 12, chunk });
      w.state.refused = refusal({ code: "EACCES" });
      w.state.only = "m02";
      expectOk(await w.images.sync());
      await whenIdle(w.images);
      expect(await w.job()).toMatchObject({ state: "done", total: 12, done: 11, failed: 1, error: null, reason: null });
      const rows = await w.rows();
      expect(rows.filter((row) => row.mediaId !== "m02" && row.state !== "done")).toEqual([]);
      expect(rows.find((row) => row.mediaId === "m02" && row.size === "w100")).toMatchObject({
        state: "error",
        attempts: 1,
        errorCode: "storage-write-failed",
        error: "store: could not write: access denied",
      });
      const refusals = w.lines.filter((line) => line.data?.reason === "storage-access-denied");
      expect(refusals).toHaveLength(1);
      expect(refusals[0]).toMatchObject({
        message: "images: sync job skipped media/m02, it could not be rendered",
        data: { mediaId: "m02", error: "store: could not write: access denied" },
      });
    },
  );

  it.each([1, 7, 50])(
    "halts after two of a hundred pictures without write permission, and loses nothing until the fix (chunk %i)",
    async (chunk) => {
      const w = await world({ pictures: 100, chunk, publicCopy: false });
      w.state.refused = refusal({ code: "EACCES" });
      expectOk(await w.images.sync());
      await whenIdle(w.images);
      expect(w.state.puts).toBe(2);
      expect(await w.job()).toMatchObject({
        state: "error",
        done: 0,
        failed: 0,
        cursor: "",
        reason: "storage-access-denied",
      });
      expect((await w.rows()).filter((row) => row.state === "failed" || row.attempts > 0)).toEqual([]);
      w.state.refused = null;
      await resumeUntilDone(w, 100 * SIZES.length);
      expect(await w.job()).toMatchObject({ state: "done", done: 100, failed: 0 });
    },
  );

  it.each([1, 4, 10])(
    "keeps its place and its counts at the first of two refused pictures in the middle of the library (chunk %i)",
    async (chunk) => {
      const w = await world({ pictures: 12, chunk });
      w.state.refused = refusal({ code: "EACCES" });
      w.state.only = "";
      w.state.from = "m05";
      expectOk(await w.images.sync());
      await whenIdle(w.images);
      expect(await w.job()).toMatchObject({ state: "error", reason: "storage-access-denied" });
      const halted = await w.job();
      expect((halted?.done ?? 0) + (halted?.failed ?? 0)).toBe(Math.floor(5 / chunk) * chunk);
      expect((await w.rows()).filter((row) => row.attempts > 0 && row.state !== "done")).toEqual([]);
      w.state.refused = null;
      await resumeUntilDone(w, 12 * SIZES.length);
      expect(await w.job()).toMatchObject({ state: "done", done: 12, failed: 0 });
    },
  );

  it("counts a refused last picture as failed and ends", async () => {
    const w = await world({ pictures: 3 });
    w.state.refused = refusal({ code: "EACCES" });
    w.state.only = "m02";
    expectOk(await w.images.sync());
    await whenIdle(w.images);
    expect(await w.job()).toMatchObject({ state: "done", done: 2, failed: 1 });
  });

  it("writes the public copies of the other pictures when one is refused for good, and halts when all are", async () => {
    const w = await world({ pictures: 6, publicCopy: true });
    expectOk(await w.images.sync());
    await whenIdle(w.images);
    const copies = async () => expectOk(await w.store.list("site/")).map((info) => info.key);
    const all = await copies();
    expect(all).toHaveLength(6 * SIZES.length);
    for (const key of all) expectOk(await w.store.remove(key));
    w.state.refused = refusal({ code: "EACCES" });
    w.state.only = "m02";
    expect(expectOk(await w.images.syncPublic())).toEqual({
      written: 5 * SIZES.length,
      removed: 0,
      planned: 0,
      missing: 1,
    });
    expect(await copies()).toEqual(all.filter((key) => !key.includes("m02")));
    expect(w.lines.find((line) => line.data?.reason === "storage-access-denied")).toMatchObject({
      data: { mediaId: "m02", error: "store: could not write: access denied" },
    });

    for (const key of await copies()) expectOk(await w.store.remove(key));
    w.state.only = "";
    w.state.puts = 0;
    expect(expectErr(await w.images.syncPublic(), "TRANSIENT")).toEqual(w.state.refused);
    expect(w.state.puts).toBeLessThanOrEqual(1 + SIZES.length);
    w.state.refused = null;
    expectOk(await w.images.syncPublic());
    expect(await copies()).toEqual(all);
  });
});
