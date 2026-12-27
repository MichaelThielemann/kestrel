import sharp, { type Sharp } from "sharp";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RENDER_TIMEOUT_MS,
  ITEMS,
  VARIANTS,
  createImages,
} from "./impl.ts";
import type { Config, Variant } from "./impl.ts";
import { createSessions, decodePixels, type Decoder, type Pixels, type SessionRequest, type Watch } from "./session.ts";
import { render as renderOriginal, type Renderer } from "./generate.ts";
import type { Size } from "./sizes.ts";

type MemoryBlobstore = Blobstore & {
  blobs: Map<string, { data: Uint8Array; contentType: string }>;
  onPut: { current: (key: string) => void };
};

function memoryBlobstore(): MemoryBlobstore {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  const onPut: { current: (key: string) => void } = { current: () => {} };
  return {
    blobs,
    onPut,
    async put(key, data, options) {
      onPut.current(key);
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
  chunk: 20,
  staleAfterMs: 60000,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: 5,
};

const THUMB: Size = { name: "thumb", width: 320, fit: "inside", format: "webp", quality: 82 };
const SMALL: Size = { name: "small", width: 640, fit: "inside", format: "webp", quality: 82 };
const TWIN: Size = { ...THUMB, name: "twin" };

const WIDTH = 1000;
const HEIGHT = 600;
const PICTURE = WIDTH * HEIGHT * 3;

function solid(): Sharp {
  return sharp({ create: { width: WIDTH, height: HEIGHT, channels: 3, background: "#336699" } });
}

function jpeg(): Promise<Uint8Array> {
  return solid().jpeg().toBuffer();
}

function counting(wrapped: Decoder = decodePixels): { decode: Decoder; count: () => number } {
  let count = 0;
  return {
    decode: (data, options) => {
      count += 1;
      return wrapped(data, options);
    },
    count: () => count,
  };
}

function gate(): { open: () => void; passed: Promise<void> } {
  let open = (): void => {};
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, passed };
}

interface Options {
  config?: Partial<Config>;
  sizes?: Size[];
  decode?: Decoder;
  render?: Renderer;
  contentType?: string;
}

async function setup(pictures: Record<string, Uint8Array>, options: Options = {}) {
  const blobs = memoryBlobstore();
  const db = createFakePersistence();
  const media = createFakeMedia();
  const clock = { now: 1000 };
  for (const [id, data] of Object.entries(pictures))
    media.add({ id, contentType: options.contentType ?? "image/jpeg", data, filename: "photo.jpg", createdAt: 1000 });
  const images = await createImages(
    { ...baseConfig, sizes: options.sizes ?? [THUMB, SMALL], ...options.config },
    {
      blobs,
      db,
      media,
      logger: noLogger,
      ...(options.decode ? { decode: options.decode } : {}),
      ...(options.render ? { render: options.render } : {}),
    },
    () => clock.now,
  );
  const rows = async (id = "m1"): Promise<Map<string, Variant>> =>
    new Map(expectOk(await db.findMany<Variant>(VARIANTS, { mediaId: id })).items.map((row) => [row.size, row]));
  const states = async (id = "m1"): Promise<string[]> => [...(await rows(id)).values()].map((row) => row.state);
  return { blobs, db, clock, images, rows, states };
}

describe("images/default: the original is decoded once per run", () => {
  it("decodes once for a run with two or more different renders open", async () => {
    const { decode, count } = counting();
    const w = await setup({ m1: await jpeg() }, { decode });
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(1);
    expect(await w.states()).toEqual(["done", "done"]);
  });

  it("reads the original per render when only one different render is open", async () => {
    const { decode, count } = counting();
    const w = await setup({ m1: await jpeg() }, { decode, sizes: [THUMB, TWIN] });
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(0);
    expect(await w.states()).toEqual(["done", "done"]);
  });

  it.each([
    ["the decoded picture is larger than the budget", { decodeOnceMaxBytes: PICTURE - 1 }],
    ["decodeOnceMaxBytes is 0", { decodeOnceMaxBytes: 0 }],
  ])("reads the original per render when %s", async (_why, config) => {
    const { decode, count } = counting();
    const w = await setup({ m1: await jpeg() }, { decode, config });
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(0);
    expect(await w.states()).toEqual(["done", "done"]);
  });

  it.each([
    ["a 16 bit picture", "image/png", () => solid().toColourspace("rgb16").png().toBuffer()],
    ["a CMYK picture", "image/jpeg", () => solid().toColourspace("cmyk").jpeg().toBuffer()],
  ])("reads the original per render for %s", async (_what, contentType, make) => {
    const { decode, count } = counting();
    const w = await setup({ m1: await make() }, { decode, contentType });
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(0);
    expect(await w.states()).toEqual(["done", "done"]);
  });

  it.each([
    [
      "a grey picture, which decodes to three channels",
      "image/jpeg",
      3,
      () => solid().toColourspace("b-w").jpeg().toBuffer(),
    ],
    [
      "a grey picture with transparency, which decodes to four",
      "image/png",
      4,
      () => solid().toColourspace("b-w").ensureAlpha(0.5).png().toBuffer(),
    ],
    ["a picture with transparency", "image/png", 4, () => solid().ensureAlpha(0.5).png().toBuffer()],
  ])("counts the decoded bytes of %s", async (_what, contentType, channels, make) => {
    const data = await make();
    for (const [decodeOnceMaxBytes, decodes] of [
      [WIDTH * HEIGHT * channels - 1, 0],
      [WIDTH * HEIGHT * channels, 1],
    ] as const) {
      const { decode, count } = counting();
      const w = await setup({ m1: data }, { decode, contentType, config: { decodeOnceMaxBytes } });
      expectOk(await w.images.generate("m1"));
      expect(count(), `budget ${decodeOnceMaxBytes}`).toBe(decodes);
      expect(await w.states()).toEqual(["done", "done"]);
    }
  });

  it.each([
    ["a progressive jpeg", "image/jpeg", () => solid().jpeg({ progressive: true }).toBuffer()],
    ["an interlaced png", "image/png", () => solid().png({ progressive: true }).toBuffer()],
    [
      "a jpeg turned by its EXIF orientation",
      "image/jpeg",
      () => solid().withMetadata({ orientation: 6 }).jpeg().toBuffer(),
    ],
  ])("reserves twice the decoded bytes for %s", async (_what, contentType, make) => {
    const data = await make();
    for (const [decodeOnceMaxBytes, decodes] of [
      [PICTURE * 2 - 1, 0],
      [PICTURE * 2, 1],
    ] as const) {
      const { decode, count } = counting();
      const w = await setup({ m1: data }, { decode, contentType, config: { decodeOnceMaxBytes } });
      expectOk(await w.images.generate("m1"));
      expect(count(), `budget ${decodeOnceMaxBytes}`).toBe(decodes);
    }
  });

  it("has the default budget when the option is missing", async () => {
    const data = await sharp({ create: { width: 6000, height: 4500, channels: 3, background: "#336699" } })
      .jpeg({ progressive: true })
      .toBuffer();
    const { decode, count } = counting();
    const w = await setup(
      { m1: data },
      { decode, config: boundaryCast<Partial<Config>>({ decodeOnceMaxBytes: undefined }, "host") },
    );
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(0);
    expect(await w.states()).toEqual(["done", "done"]);
  });

  it("leaves a custom renderer as it is and decodes nothing", async () => {
    const { decode, count } = counting();
    const inputs: number[] = [];
    const data = await jpeg();
    const render: Renderer = async (input, _size, planned) => {
      inputs.push(input.byteLength);
      return {
        data: new Uint8Array([1]),
        width: planned.width,
        height: planned.height,
        format: planned.format,
        ext: planned.format,
        contentType: `image/${planned.format}`,
      };
    };
    const w = await setup({ m1: data }, { decode, render });
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(0);
    expect(inputs).toEqual([data.byteLength, data.byteLength]);
  });
});

describe("images/default: the budget for decoded pictures", () => {
  it("holds over overlapping runs, and a run that does not fit renders from the original without waiting", async () => {
    const started = gate();
    const release = gate();
    let held = true;
    const { decode, count } = counting(async (data, options) => {
      if (held) {
        held = false;
        started.open();
        await release.passed;
      }
      return decodePixels(data, options);
    });
    const data = await jpeg();
    const w = await setup({ m1: data, m2: data, m3: data }, { decode, config: { decodeOnceMaxBytes: PICTURE * 1.5 } });
    const first = w.images.generate("m1");
    await started.passed;
    expectOk(await w.images.generate("m2"));
    expect(count()).toBe(1);
    expect(await w.states("m2")).toEqual(["done", "done"]);
    release.open();
    expectOk(await first);
    expectOk(await w.images.generate("m3"));
    expect(count()).toBe(2);
  });

  it("lets two overlapping runs decode when both fit", async () => {
    const release = gate();
    const both = gate();
    let waiting = 0;
    const { decode, count } = counting(async (data, options) => {
      waiting += 1;
      if (waiting === 2) both.open();
      await release.passed;
      return decodePixels(data, options);
    });
    const data = await jpeg();
    const w = await setup({ m1: data, m2: data }, { decode, config: { decodeOnceMaxBytes: PICTURE * 2 } });
    const runs = [w.images.generate("m1"), w.images.generate("m2")];
    await both.passed;
    release.open();
    for (const run of runs) expectOk(await run);
    expect(count()).toBe(2);
  });

  const progressive = (): Promise<Uint8Array> => solid().jpeg({ progressive: true }).toBuffer();
  const rotated = (): Promise<Uint8Array> => solid().withMetadata({ orientation: 6 }).jpeg().toBuffer();

  it.each([
    ["a progressive picture", progressive, rotated],
    ["a picture turned by its EXIF orientation", rotated, progressive],
  ])("counts %s twice while its run overlaps others", async (_what, holder, other) => {
    const started = gate();
    const release = gate();
    let held = true;
    const { decode, count } = counting(async (data, options) => {
      if (held) {
        held = false;
        started.open();
        await release.passed;
      }
      return decodePixels(data, options);
    });
    const w = await setup(
      { m1: await holder(), m2: await other(), m3: await jpeg(), m4: await other() },
      { decode, config: { decodeOnceMaxBytes: PICTURE * 3 } },
    );
    const first = w.images.generate("m1");
    await started.passed;
    expectOk(await w.images.generate("m2"));
    expect(count()).toBe(1);
    expect(await w.states("m2")).toEqual(["done", "done"]);
    expectOk(await w.images.generate("m3"));
    expect(count()).toBe(2);
    release.open();
    expectOk(await first);
    expectOk(await w.images.generate("m4"));
    expect(count()).toBe(3);
  });

  const failingOnce = (first: Decoder): Decoder => {
    let calls = 0;
    return (data, options) => {
      calls += 1;
      return calls === 1 ? first(data, options) : decodePixels(data, options);
    };
  };

  it.each<[string, Decoder, Partial<Config>]>([
    [
      "the decode failed",
      async () => {
        throw new Error("broken pixels");
      },
      {},
    ],
    [
      "the decode handed over no usable pixels",
      async () => ({ data: new Uint8Array(1), width: WIDTH, height: HEIGHT, channels: 3 }),
      {},
    ],
  ])("is free again after %s", async (_why, first, config) => {
    const { decode, count } = counting(failingOnce(first));
    const data = await jpeg();
    const w = await setup({ m1: data, m2: data }, { decode, config: { decodeOnceMaxBytes: PICTURE, ...config } });
    expectOk(await w.images.generate("m1"));
    expectOk(await w.images.generate("m2"));
    expect(count()).toBe(2);
    expect(await w.states("m2")).toEqual(["done", "done"]);
  });

  it("keeps the share of a decode that timed out until that decode settles", async () => {
    const release = gate();
    const settled = gate();
    const { decode, count } = counting(
      failingOnce(async (data, options) => {
        await release.passed;
        const pixels = await decodePixels(data, options);
        settled.open();
        return pixels;
      }),
    );
    const data = await jpeg();
    const w = await setup(
      { m1: data, m2: data, m3: data },
      { decode, config: { decodeOnceMaxBytes: PICTURE, renderTimeoutMs: 100 } },
    );
    expectOk(await w.images.generate("m1"));
    expectOk(await w.images.generate("m2"));
    expect(count()).toBe(1);
    expect(await w.states("m2")).toEqual(["done", "done"]);
    release.open();
    await settled.passed;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expectOk(await w.images.generate("m3"));
    expect(count()).toBe(2);
  });

  it("is free again after a write failed", async () => {
    const { decode, count } = counting();
    const data = await jpeg();
    const w = await setup({ m1: data, m2: data }, { decode, config: { decodeOnceMaxBytes: PICTURE } });
    w.blobs.onPut.current = (key) => {
      if (key.includes("/m1/")) throw new Error("disk gone");
    };
    await w.images.generate("m1").catch(() => {});
    expectOk(await w.images.generate("m2"));
    expect(count()).toBe(2);
  });

  it("is given no more than the decoded picture takes when the header promised less", async () => {
    const bigger: Decoder = (data, options) =>
      decodePixels(data, options).then(async () => {
        const side = 2000;
        return {
          data: new Uint8Array(
            await sharp({ create: { width: side, height: side, channels: 3, background: "#000000" } })
              .raw()
              .toBuffer(),
          ),
          width: side,
          height: side,
          channels: 3,
        };
      });
    const { decode, count } = counting(bigger);
    const data = await jpeg();
    const w = await setup({ m1: data, m2: data }, { decode, config: { decodeOnceMaxBytes: PICTURE } });
    expectOk(await w.images.generate("m1"));
    const thumb = (await w.rows()).get("thumb")!;
    const stats = await sharp(w.blobs.blobs.get(thumb.key)!.data).stats();
    expect(Math.round(stats.channels[2]!.mean)).toBeGreaterThan(100);
    expectOk(await w.images.generate("m2"));
    expect(count()).toBe(2);
  });
});

describe("images/default: a decode that fails", () => {
  const throws: Decoder = async () => {
    throw new Error("broken pixels");
  };

  it("renders every size from the original in the same run", async () => {
    const { decode, count } = counting(throws);
    const w = await setup({ m1: await jpeg() }, { decode });
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(1);
    for (const row of (await w.rows()).values()) expect(row).toMatchObject({ state: "done", attempts: 1, error: null });
  });

  it("records an attempt and the own error at every size of a picture that cannot be decoded", async () => {
    const data = (await jpeg()).slice(0, 400);
    const { decode, count } = counting();
    const w = await setup({ m1: data }, { decode });
    expectOk(await w.images.plan(["m1"]));
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(1);
    for (const row of (await w.rows()).values())
      expect(row).toMatchObject({ state: "error", attempts: 1, errorCode: "render-failed" });
  });

  it("has given the budget back before it renders from the original", async () => {
    const data = await jpeg();
    const { decode, count } = counting(async (input, options) => {
      if (count() === 1) throw new Error("broken pixels");
      return decodePixels(input, options);
    });
    const w = await setup({ m1: data, m2: data }, { decode, config: { decodeOnceMaxBytes: PICTURE } });
    const others: Array<Promise<unknown>> = [];
    w.blobs.onPut.current = (key) => {
      if (key.includes("/m1/") && others.length === 0) others.push(w.images.generate("m2"));
    };
    expectOk(await w.images.generate("m1"));
    await Promise.all(others);
    expect(count()).toBe(2);
  });

  it("records the attempt at the first open size and ends the run when it hangs", async () => {
    const { decode, count } = counting(() => new Promise(() => {}));
    const w = await setup({ m1: await jpeg() }, { decode, config: { renderTimeoutMs: 100 } });
    expectOk(await w.images.plan(["m1"]));
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(1);
    const rows = await w.rows();
    expect(rows.get("thumb")).toMatchObject({
      state: "error",
      attempts: 1,
      errorCode: "render-timeout",
      error: "render timed out after 100ms",
    });
    expect(rows.get("small")).toMatchObject({ state: "pending", attempts: 0 });
    expect(w.blobs.blobs.size).toBe(0);
  });

  it("goes on to the next size when the timed-out attempt was the size's last", async () => {
    const { decode, count } = counting(() => new Promise(() => {}));
    const w = await setup({ m1: await jpeg() }, { decode, config: { maxAttempts: 1, renderTimeoutMs: 100 } });
    expectOk(await w.images.plan(["m1"]));
    expectOk(await w.images.generate("m1"));
    expect(count()).toBe(2);
    expect(await w.states()).toEqual(["failed", "failed"]);
  });

  it("renews the lease after the decode, and drops the run without an attempt when another holder took it", async () => {
    let takeOver: () => Promise<void> = async () => {};
    const { decode } = counting(async (data, options) => {
      await takeOver();
      return decodePixels(data, options);
    });
    const w = await setup({ m1: await jpeg() }, { decode });
    expectOk(await w.images.plan(["m1"]));
    let taken = false;
    takeOver = async () => {
      if (taken) return;
      taken = true;
      expectOk(
        await w.db.updateMany(ITEMS, { mediaId: "m1" }, { writer: "someone-else", writerUntil: w.clock.now + 60000 }),
      );
    };
    let written = 0;
    w.blobs.onPut.current = () => {
      written += 1;
    };
    expectOk(await w.images.generate("m1"));
    expect(written).toBe(0);
    for (const row of (await w.rows()).values()) expect(row).toMatchObject({ state: "pending", attempts: 0 });
  });

  it("lets close() wait for a run that is decoding", async () => {
    const started = gate();
    const release = gate();
    const { decode } = counting(async (data, options) => {
      started.open();
      await release.passed;
      return decodePixels(data, options);
    });
    const w = await setup({ m1: await jpeg() }, { decode });
    const run = w.images.generate("m1");
    await started.passed;
    let closed = false;
    const closing = w.images.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    release.open();
    await closing;
    expectOk(await run);
  });
});

describe("images/default: the decoded pixels are freed", () => {
  const PLANNED = { width: 320, height: 192, format: "webp" };

  function keeping(wrapped: Decoder = decodePixels): { decode: Decoder; kept: Pixels[] } {
    const kept: Pixels[] = [];
    return {
      decode: async (data, options) => {
        const pixels = await wrapped(data, options);
        kept.push(pixels);
        return pixels;
      },
      kept,
    };
  }

  const watch = (signal: AbortSignal = new AbortController().signal): Watch => ({ signal, started: () => {} });
  const request = (signal: AbortSignal = new AbortController().signal): SessionRequest => ({
    decodeOnce: true,
    ...watch(signal),
  });

  it("frees them when the run ends", async () => {
    const { decode, kept } = keeping();
    const w = await setup({ m1: await jpeg() }, { decode });
    expectOk(await w.images.generate("m1"));
    expect(kept.map((pixels) => pixels.data.byteLength)).toEqual([0]);
    expect(await w.states()).toEqual(["done", "done"]);
  });

  it("keeps them and their share of the budget until a render that is still running has settled", async () => {
    const { decode, kept } = keeping();
    const open = createSessions(renderOriginal, decode, PICTURE);
    const data = await jpeg();
    const session = await open(data, request());
    const running = session.render(THUMB, PLANNED, watch());
    session.close();
    expect(kept[0]!.data.byteLength).toBe(PICTURE);
    const meanwhile = await open(data, request());
    expect(meanwhile.decoded).toBe(false);
    const rendered = await running;
    expect([rendered.width, rendered.height]).toEqual([320, 192]);
    const stats = await sharp(rendered.data).stats();
    expect(Math.round(stats.channels[2]!.mean)).toBeGreaterThan(140);
    expect(kept[0]!.data.byteLength).toBe(0);
    const after = await open(data, request());
    expect(after.decoded).toBe(true);
    after.close();
    await expect(session.render(THUMB, PLANNED, watch())).rejects.toThrow(/closed/);
  });

  it("frees the pixels of a decode nobody waits for any more", async () => {
    const abandoned = new AbortController();
    const { decode, kept } = keeping(async (data, options) => {
      abandoned.abort();
      return decodePixels(data, options);
    });
    const open = createSessions(renderOriginal, decode, PICTURE);
    const session = await open(await jpeg(), request(abandoned.signal));
    expect(session.decoded).toBe(false);
    expect(kept.map((pixels) => pixels.data.byteLength)).toEqual([0]);
  });

  it("leaves pixels alone that are only a part of a larger buffer", async () => {
    const shared = new Uint8Array(PICTURE + 8);
    const open = createSessions(
      renderOriginal,
      async () => ({ data: shared.subarray(8), width: WIDTH, height: HEIGHT, channels: 3 }),
      PICTURE,
    );
    (await open(await jpeg(), request())).close();
    expect(shared.byteLength).toBe(PICTURE + 8);
  });
});

async function difference(a: Uint8Array, b: Uint8Array): Promise<number> {
  const [left, right] = await Promise.all([a, b].map((data) => sharp(data).ensureAlpha().raw().toBuffer()));
  expect(left!.length).toBe(right!.length);
  let sum = 0;
  for (let i = 0; i < left!.length; i += 1) sum += Math.abs(left![i]! - right![i]!);
  return sum / left!.length;
}

function gradient(): Sharp {
  const data = Buffer.alloc(PICTURE);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const i = (y * WIDTH + x) * 3;
      data[i] = Math.round((x * 255) / WIDTH);
      data[i + 1] = Math.round((y * 255) / HEIGHT);
      data[i + 2] = x < WIDTH / 4 && y < HEIGHT / 4 ? 255 : 40;
    }
  }
  return sharp(data, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } });
}

describe("images/default: the picture decoded once looks as read per render", () => {
  const sizes: Size[] = [
    THUMB,
    { name: "square", width: 200, height: 200, fit: "cover", format: "webp", quality: 82 },
    { name: "huge", width: 4000, fit: "inside", format: "webp", quality: 82 },
    { name: "same", width: 500, fit: "inside", format: "original", quality: 90 },
  ];

  it.each([
    [
      "a jpeg turned by its EXIF orientation",
      "image/jpeg",
      () => gradient().withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer(),
    ],
    ["a png with transparency", "image/png", () => gradient().ensureAlpha(0.4).png().toBuffer()],
    [
      "a jpeg with a P3 colour profile",
      "image/jpeg",
      () => gradient().withIccProfile("p3").jpeg({ quality: 95 }).toBuffer(),
    ],
    ["a grey jpeg", "image/jpeg", () => gradient().toColourspace("b-w").jpeg().toBuffer()],
    ["a progressive jpeg", "image/jpeg", () => gradient().jpeg({ progressive: true }).toBuffer()],
  ])("for %s", async (_what, contentType, make) => {
    const data = await make();
    const variants = async (decodeOnceMaxBytes: number) => {
      const { decode, count } = counting();
      const w = await setup({ m1: data }, { decode, contentType, sizes, config: { decodeOnceMaxBytes } });
      expectOk(await w.images.setFraming("m1", { focus: { x: 0, y: 0, w: 0.2, h: 0.2 } }));
      expectOk(await w.images.generate("m1"));
      const rows = await w.rows();
      return { count: count(), rows, bytes: (name: string) => w.blobs.blobs.get(rows.get(name)!.key)!.data };
    };
    const once = await variants(DEFAULT_DECODE_ONCE_MAX_BYTES);
    const each = await variants(0);
    expect(once.count).toBeGreaterThan(0);
    for (const size of sizes) {
      const row = once.rows.get(size.name)!;
      expect(row.state, size.name).toBe("done");
      const [a, b] = await Promise.all([
        sharp(once.bytes(size.name)).metadata(),
        sharp(each.bytes(size.name)).metadata(),
      ]);
      expect([a.width, a.height, a.format, a.channels, a.space, a.hasProfile, a.orientation], size.name).toEqual([
        b.width,
        b.height,
        b.format,
        b.channels,
        b.space,
        b.hasProfile,
        b.orientation,
      ]);
      expect([a.width, a.height], size.name).toEqual([row.width, row.height]);
      expect(await difference(once.bytes(size.name), each.bytes(size.name)), size.name).toBeLessThan(5);
    }
  });
});
