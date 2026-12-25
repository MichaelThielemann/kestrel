import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context, type Step } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok } from "@michaelthielemann/kestrel/result";
import { validateSchema } from "@michaelthielemann/kestrel/schema";
import module from "./module.ts";
import { DEFAULT_DECODE_ONCE_MAX_BYTES, DEFAULT_LIMIT_INPUT_PIXELS, DEFAULT_RENDER_CONCURRENCY, DEFAULT_RENDER_TIMEOUT_MS, createImages, type Config, type Images } from "./impl.ts";
import type { Renderer } from "./generate.ts";
import type { Size } from "./sizes.ts";

function memoryBlobs(): Blobstore {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    async put(key, data, options) { blobs.set(key, { data, contentType: options?.contentType ?? "application/octet-stream" }); return ok(); },
    async get(key) { return ok(blobs.get(key)?.data ?? null); },
    async remove(key) { blobs.delete(key); return ok(); },
    async move(from, to) { const b = blobs.get(from); if (!b) return err(failure("NOT_FOUND", `${from} not found`)); blobs.set(to, b); blobs.delete(from); return ok(); },
    async list(prefix) { return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.data.byteLength }))); },
  };
}

const quiet: Logger = { step() {}, info() {}, error() {} };
const SQUARE: Size = { name: "square", width: 100, height: 100, fit: "cover", format: "webp", quality: 82 };
const WIDE: Size = { name: "wide", width: 160, height: 90, fit: "cover", format: "webp", quality: 82 };
const CONFIG: Config = { prefix: "media-variants/", publicPath: "/media", publicCopy: { prefix: "site/" }, chunk: 5, staleAfterMs: 60000, maxAttempts: 2, renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS, limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS, decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES, renderConcurrency: DEFAULT_RENDER_CONCURRENCY, sizes: [SQUARE, WIDE] };

const jpeg = async (width: number, height: number): Promise<Uint8Array> => new Uint8Array(await sharp({ create: { width, height, channels: 3, background: "#557799" } }).jpeg().toBuffer());

const LEFT = { crops: { "1:1": { x: 0, y: 0, w: 0.6, h: 1 } } };
const RIGHT = { crops: { "1:1": { x: 0.4, y: 0, w: 0.6, h: 1 } } };
const FOCUS = { focus: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 } };
const NOW = 5000;

async function world() {
  const blobs = memoryBlobs();
  const db = createFakePersistence();
  const fake = createFakeMedia();
  fake.add({ id: "m1", contentType: "image/jpeg", data: await jpeg(1000, 600), filename: "photo.jpg", createdAt: 1000 });
  let replaced: Uint8Array | undefined;
  const media: MediaFiles = {
    ...fake,
    async load(id) {
      const loaded = await fake.load(id);
      return isErr(loaded) || loaded.value === null || replaced === undefined ? loaded : ok({ ...loaded.value, data: replaced });
    },
  };
  let renders = 0;
  const render: Renderer = async (_data, _size, planned) => {
    renders += 1;
    return { data: new TextEncoder().encode(`${renders}`), width: planned.width, height: planned.height, format: planned.format, ext: planned.format, contentType: `image/${planned.format}` };
  };
  const open = (): Promise<Images> => createImages(CONFIG, { blobs, db, media, logger: quiet, render }, () => NOW);
  const images = await open();
  const stamp = async (): Promise<number | null> => expectOk(await images.framingsOf(["m1"])).get("m1")!.updatedAt;
  const view = async () => expectOk(await images.framingsOf(["m1"])).get("m1")!;
  return { images, open, db, stamp, view, renders: () => renders, replaceOriginal: async (width: number, height: number) => { replaced = await jpeg(width, height); } };
}

const stale = (result: Parameters<typeof expectErr>[0], updatedAt: number) => {
  const error = expectErr(result, "CONFLICT");
  expect(error.details).toEqual({ reason: "stale", updatedAt });
};

describe("images/default setFraming against the version that was read", () => {
  it("answers the stamp of what it stores, and null where nothing is stored", async () => {
    const w = await world();
    expect(await w.stamp()).toBeNull();
    const saved = expectOk(await w.images.setFraming("m1", LEFT, { expectedUpdatedAt: 0 }));
    expect(saved.framing.updatedAt).toBe(NOW);
    expect(await w.stamp()).toBe(NOW);
    await w.images.close();
  });

  it("refuses a stale stamp, writes nothing and renders nothing", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", LEFT));
    expectOk(await w.images.generate("m1"));
    const read = await w.stamp();
    expectOk(await w.images.setFraming("m1", RIGHT, { expectedUpdatedAt: read! }));
    expectOk(await w.images.generate("m1"));
    const before = w.renders();
    stale(await w.images.setFraming("m1", FOCUS, { expectedUpdatedAt: read! }), (await w.stamp())!);
    expect((await w.view()).crops).toEqual(RIGHT.crops);
    expect((await w.view()).focus).toBeNull();
    expect(w.renders()).toBe(before);
    await w.images.close();
  });

  it("refuses 0 while something is stored, also for a reset", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", LEFT));
    stale(await w.images.setFraming("m1", RIGHT, { expectedUpdatedAt: 0 }), NOW);
    stale(await w.images.setFraming("m1", {}, { expectedUpdatedAt: 0 }), NOW);
    expect((await w.view()).crops).toEqual(LEFT.crops);
    await w.images.close();
  });

  it("raises the stamp with every change within one millisecond, also across a reset", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", LEFT));
    const first = (await w.stamp())!;
    expectOk(await w.images.setFraming("m1", {}, { expectedUpdatedAt: first }));
    expect(await w.stamp()).toBeNull();
    stale(await w.images.setFraming("m1", FOCUS, { expectedUpdatedAt: first }), 0);
    expectOk(await w.images.setFraming("m1", RIGHT, { expectedUpdatedAt: 0 }));
    expect((await w.stamp())!).toBeGreaterThan(first);
    stale(await w.images.setFraming("m1", FOCUS, { expectedUpdatedAt: first }), (await w.stamp())!);
    await w.images.close();
  });

  it("accepts a save whose content is already stored and keeps the stamp", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", LEFT));
    expect(expectOk(await w.images.setFraming("m1", LEFT, { expectedUpdatedAt: 0 })).framing.updatedAt).toBe(NOW);
    expectOk(await w.images.setFraming("m1", {}, { expectedUpdatedAt: NOW }));
    expect(expectOk(await w.images.setFraming("m1", {}, { expectedUpdatedAt: NOW })).framing.updatedAt).toBeNull();
    await w.images.close();
  });

  it("lets one of two processes that read the same version write", async () => {
    const w = await world();
    const other = await w.open();
    expectOk(await w.images.setFraming("m1", FOCUS));
    const read = (await w.stamp())!;
    const results = await Promise.all([w.images.setFraming("m1", LEFT, { expectedUpdatedAt: read }), other.setFraming("m1", RIGHT, { expectedUpdatedAt: read })]);
    expect(results.filter(isErr).map((result) => result.error.code)).toEqual(["CONFLICT"]);
    await w.images.close();
    await other.close();
  });
});

describe("images/default refresh of a replaced original and a stored framing", () => {
  it("fits the crops to the new picture, names them and changes the stamp", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", { ...LEFT, ...FOCUS }));
    const read = (await w.stamp())!;
    await w.replaceOriginal(400, 800);
    const reported: unknown[] = [];
    expectOk(await w.images.refresh("m1", { reframed: (refit) => reported.push(refit) }));
    expect(reported).toEqual([{ limited: ["1:1"], removed: [] }]);
    const view = await w.view();
    expect([view.width, view.height]).toEqual([400, 800]);
    expect(view.focus).toEqual(FOCUS.focus);
    const crop = view.crops["1:1"]!;
    expect((crop.w * 400) / (crop.h * 800)).toBeCloseTo(1, 6);
    expect(crop.x + crop.w).toBeLessThanOrEqual(1);
    expect(crop.y + crop.h).toBeLessThanOrEqual(1);
    expect(view.updatedAt!).toBeGreaterThan(read);
    stale(await w.images.setFraming("m1", FOCUS, { expectedUpdatedAt: read }), view.updatedAt!);
    await w.images.close();
  });

  it("changes the stamp and names nothing when every crop still fits", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", LEFT));
    const read = (await w.stamp())!;
    await w.replaceOriginal(500, 300);
    const reported: unknown[] = [];
    expectOk(await w.images.refresh("m1", { reframed: (refit) => reported.push(refit) }));
    expect(reported).toEqual([]);
    expect((await w.view()).crops).toEqual(LEFT.crops);
    expect([(await w.view()).width, (await w.view()).height]).toEqual([500, 300]);
    expect((await w.stamp())!).toBeGreaterThan(read);
    await w.images.close();
  });

  it("removes a crop the new picture has no room for", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", { crops: { "16:9": { x: 0, y: 0, w: 1, h: 0.9375 } } }));
    await w.replaceOriginal(1, 400);
    expect(expectOk(await w.images.reframe("m1"))).toEqual({ limited: [], removed: ["16:9"] });
    expect((await w.view()).crops).toEqual({});
    expect(await w.stamp()).toBeNull();
    await w.images.close();
  });
});

describe("images/default framing steps and the version", () => {
  interface Steps {
    setFraming: Step;
    expectFraming: Step;
    attach: Step;
    refresh: Step;
    reframe: Step;
  }
  const ctx = (patch: Partial<Context>): Context => ({ ...createContext({ trigger: { kind: "http", name: "t" } }), ...patch });
  const stepsOf = (images: Images): Steps => boundaryCast<Steps>(module.steps!(images), "host");

  it("setFraming takes expectedUpdatedAt from the query and refuses one that is no whole number", async () => {
    const w = await world();
    const steps = stepsOf(w.images);
    const description = boundaryCast<{ output: Record<string, unknown> }>(module.describe!(w.images).setFraming, "host");
    const call = (expected: string) => steps.setFraming(ctx({ params: { id: "m1" }, payload: LEFT, query: { expectedUpdatedAt: expected } }));
    expectErr(await call("yesterday"), "VALIDATION");
    const done = expectOk(await call("0"));
    expect(done.result).toEqual({ id: "m1", framing: { ...LEFT, focus: null, updatedAt: NOW } });
    expect(validateSchema(description.output, done.result)).toEqual([]);
    stale(await steps.setFraming(ctx({ params: { id: "m1" }, payload: RIGHT, query: { expectedUpdatedAt: "0" } })), NOW);
    await w.images.close();
  });

  it("expectFraming refuses a request without expectedUpdatedAt, also an empty one", async () => {
    const w = await world();
    const steps = stepsOf(w.images);
    expectErr(await steps.expectFraming(ctx({ params: { id: "m1" }, payload: {} })), "VALIDATION");
    expectOk(await steps.expectFraming(ctx({ params: { id: "m1" }, payload: {}, query: { expectedUpdatedAt: "0" } })));
    await w.images.close();
  });

  it("attach gives the stamp to a signed-in reader only", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", LEFT));
    const steps = stepsOf(w.images);
    const description = boundaryCast<{ extendsItems: Record<string, unknown> }>(module.describe!(w.images).attach, "host");
    const framingOf = async (patch: Partial<Context>) => boundaryCast<{ framing: Record<string, unknown> }>(expectOk(await steps.attach(ctx({ ...patch, result: { id: "m1", contentType: "image/jpeg" } }))).result, "host").framing;
    expect(await framingOf({ identity: { id: "u1", claims: {} } })).toMatchObject({ updatedAt: NOW });
    expect(await framingOf({})).not.toHaveProperty("updatedAt");
    const signedIn = expectOk(await steps.attach(ctx({ identity: { id: "u1", claims: {} }, result: { id: "m1", contentType: "image/jpeg" } })));
    expect(validateSchema(description.extendsItems, signedIn.result)).toEqual([]);
    await w.images.close();
  });

  it("refresh and reframe name the refitted crops in their result", async () => {
    const w = await world();
    expectOk(await w.images.setFraming("m1", LEFT));
    const steps = stepsOf(w.images);
    await w.replaceOriginal(400, 800);
    const framed = expectOk(await steps.reframe(ctx({ params: { id: "m1" }, result: { id: "m1" } })));
    expect(framed.result).toEqual({ id: "m1", framingRefit: { limited: ["1:1"], removed: [] } });
    await w.replaceOriginal(1000, 600);
    const refreshed = expectOk(await steps.refresh(ctx({ params: { id: "m1" } })));
    expect(refreshed.result).toMatchObject({ id: "m1", framingRefit: { limited: ["1:1"], removed: [] } });
    await w.images.close();
  });
});
