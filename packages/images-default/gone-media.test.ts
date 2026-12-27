import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import {
  createEventsQueue,
  QUEUE,
  type Config as QueueConfig,
  type QueueRow,
} from "@michaelthielemann/kestrel-events-queue/impl";
import { createMediaDefault, type Config as MediaConfig } from "@michaelthielemann/kestrel-media-default/impl";
import { definePipeline } from "@michaelthielemann/kestrel";
import { createContext, type ContextInput, type Step, type TriggerKind } from "@michaelthielemann/kestrel/context";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import type { Runner } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module from "./module.ts";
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

const quiet: Logger = { step() {}, info() {}, error() {} };
const MEDIA_CONFIG: MediaConfig = {
  allowedTypes: ["image/*"],
  deniedTypes: [],
  maxBytes: 1_000_000,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
  trashRetentionDays: 30,
};
const IMAGES_CONFIG: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  chunk: 2,
  staleAfterMs: 60000,
  maxAttempts: 1,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
  sizes: [{ name: "thumb", width: 32, fit: "inside", format: "webp", quality: 82 }],
};
const QUEUE_CONFIG: QueueConfig = {
  pollMs: 5,
  batch: 5,
  maxAttempts: 4,
  backoffSeconds: [1],
  lockTtlSeconds: 300,
  retentionDays: 1,
  relayMs: 0,
  relayPipelines: "all",
  lanes: {},
  delayMs: {},
};

interface Hooks {
  onGet?: (key: string) => Promise<void>;
  onRender?: () => Promise<void>;
}

async function world(steps: "images.generate" | "images.refresh" = "images.generate") {
  const store = createFakePersistence();
  const hooks: Hooks = {};
  const blobs = new Map<string, Uint8Array>();
  const blobstore: Blobstore = {
    async put(key, data) {
      blobs.set(key, data);
      return ok();
    },
    async get(key) {
      await hooks.onGet?.(key);
      return ok(blobs.get(key) ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const data = blobs.get(from);
      if (!data) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, data);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
  const renderer: Renderer = async (_data, size, planned) => {
    await hooks.onRender?.();
    return {
      data: new Uint8Array([7, size.name.length]),
      width: planned.width,
      height: planned.height,
      format: planned.format,
      ext: planned.format,
      contentType: `image/${planned.format}`,
    };
  };
  const media = await createMediaDefault(MEDIA_CONFIG, blobstore, store, quiet);
  const images = await createImages(IMAGES_CONFIG, {
    blobs: blobstore,
    db: store,
    media,
    logger: quiet,
    render: renderer,
  });
  let now = 1_000_000;
  const queue = await createEventsQueue(QUEUE_CONFIG, { db: store, logger: quiet, now: () => now });
  const pipeline = definePipeline({ name: "generateImageVariants", steps: [steps] });
  const run: Runner = async (_name, input) => runPipeline(pipeline, input, { modules: [{ module, instance: images }] });
  queue.setDelivery([{ event: "media.uploaded", pipeline: pipeline.name }], run);

  const data = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#446688" } })
    .jpeg()
    .toBuffer();
  const item = expectOk(await media.upload({ filename: "photo.jpg", contentType: "image/jpeg", data })).item;
  await queue.enqueue("media.uploaded", { id: item.id });

  return {
    store,
    hooks,
    blobs,
    media,
    images,
    item,
    async deliver(): Promise<QueueRow> {
      for (let attempt = 0; attempt < QUEUE_CONFIG.maxAttempts; attempt += 1) {
        await queue.tick();
        now += 10_000;
      }
      await whenIdle(images);
      const { items } = expectOk(await store.findMany<QueueRow>(QUEUE, {}));
      expect(items).toHaveLength(1);
      return items[0]!;
    },
    async remove(): Promise<void> {
      expectOk(await media.remove(item.id));
    },
    async expectNothingLeft(): Promise<void> {
      expect(expectOk(await store.findMany<Variant>(VARIANTS, { mediaId: item.id })).items).toEqual([]);
      expect([...blobs.keys()]).toEqual([]);
    },
  };
}

async function runStep(
  w: Awaited<ReturnType<typeof world>>,
  step: "generate" | "refresh" | "retryFailed",
  kind: TriggerKind,
) {
  const input: ContextInput = { trigger: { kind, name: "media.uploaded" }, payload: { id: w.item.id } };
  return boundaryCast<Record<typeof step, Step>>(module.steps!(w.images), "host")[step](createContext(input));
}

describe("images/default: a run of events-queue for a file that is gone", () => {
  it("is done when the file was removed before the run, and writes nothing", async () => {
    const w = await world();
    await w.remove();
    expect(expectOk(await w.images.exists(w.item.id))).toBe(false);
    expect(await w.deliver()).toMatchObject({ state: "done", error: null });
    await w.expectNothingLeft();
  });

  it("is done for a file in the trash, which keeps its sizes for a restore and publishes none", async () => {
    const w = await world();
    const trashed = expectOk(await w.media.trash([w.item.id]));
    expectOk(await w.images.hide(trashed.ids));
    expect(expectOk(await w.images.exists(w.item.id))).toBe(true);
    expect(await w.deliver()).toMatchObject({ state: "done", error: null });
    expect([...w.blobs.keys()].filter((key) => key.startsWith("site/"))).toEqual([]);
    expect(w.blobs.has(`media-variants/${w.item.id}/thumb.webp`)).toBe(true);
  });

  it("is done when the file is removed after the run found it and before the original is read", async () => {
    const w = await world();
    let removed = false;
    w.hooks.onGet = async (key) => {
      if (removed || key !== w.item.key) return;
      removed = true;
      await w.remove();
    };
    expect(await w.deliver()).toMatchObject({ state: "done", error: null });
    expect(removed).toBe(true);
    await w.expectNothingLeft();
  });

  it("is done when the file is removed while a size renders, and leaves nothing behind", async () => {
    const w = await world();
    let removed = false;
    w.hooks.onRender = async () => {
      removed = true;
      await w.remove();
    };
    expect(await w.deliver()).toMatchObject({ state: "done", error: null });
    expect(removed).toBe(true);
    await w.expectNothingLeft();
  });

  it("of images.refresh is done when the file was removed before the run", async () => {
    const w = await world("images.refresh");
    await w.remove();
    expect(await w.deliver()).toMatchObject({ state: "done", error: null });
    await w.expectNothingLeft();
  });
});

describe("images/default: the steps for one id of a removed file", () => {
  it.each(["generate", "refresh"] as const)("images.%s leaves the id out of an event run", async (step) => {
    const w = await world();
    await w.remove();
    const done = await runStep(w, step, "event");
    expect(done.ok && done.value.result).toEqual({ items: [] });
  });

  it("images.retryFailed answers that nothing was retried in an event run", async () => {
    const w = await world();
    await w.remove();
    const done = await runStep(w, "retryFailed", "event");
    expect(done.ok && done.value.result).toEqual({ variants: 0, media: 0, job: null });
  });

  it.each(["generate", "refresh", "retryFailed"] as const)(
    "images.%s answers NOT_FOUND to an HTTP or cron run",
    async (step) => {
      const w = await world();
      await w.remove();
      for (const kind of ["http", "cron"] as const) {
        const done = await runStep(w, step, kind);
        expect(done.ok ? "ok" : done.error.code).toBe("NOT_FOUND");
      }
    },
  );
});
