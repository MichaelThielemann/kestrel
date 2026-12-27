import { readdir, rm } from "node:fs/promises";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { createFakeMedia, type FakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Introspection, Manifest } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context, type Step } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import module from "./module.ts";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_RENDER_TIMEOUT_MS,
  HIDDEN,
  RETIRED,
  VARIANTS,
  createImages,
  whenIdle,
  type Config,
  type Hidden,
  type Images,
  type Variant,
} from "./impl.ts";
import type { Renderer } from "./generate.ts";
import type { Size } from "./sizes.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type MemoryBlobs = Blobstore & { blobs: Map<string, { data: Uint8Array; contentType: string }> };

function memoryBlobs(): MemoryBlobs {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    blobs,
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

function recordingEvents(): Events & { emitted: string[] } {
  const emitted: string[] = [];
  return {
    emitted,
    async emit(name) {
      emitted.push(name);
    },
    on() {
      return () => {};
    },
  };
}

const quiet: Logger = { step() {}, info() {}, error() {} };
const THUMB: Size = { name: "thumb", width: 32, fit: "inside", format: "webp", quality: 82 };
const HERO: Size = { name: "hero", width: 48, fit: "inside", format: "original", quality: 82 };
const WIDE: Size = { name: "wide", width: 40, fit: "inside", format: "webp", quality: 82 };
const CONFIG: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  chunk: 5,
  staleAfterMs: 60000,
  maxAttempts: 2,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: DEFAULT_RENDER_CONCURRENCY,
};
const RENDERED = new Uint8Array([7, 7, 7]);
const renderer: Renderer = async (_data, _size, planned) => ({
  data: RENDERED,
  width: planned.width,
  height: planned.height,
  format: planned.format,
  ext: planned.format,
  contentType: `image/${planned.format}`,
});
const serving: Manifest = {
  core: { version: "0.0.0" },
  contracts: [],
  modules: [],
  steps: [],
  pipelines: [
    {
      name: "serveImageVariant",
      steps: [
        {
          spec: "images.serve",
          name: "images.serve",
          module: "images/default",
          description: { summary: "", reads: [], writes: [] },
        },
      ],
    },
  ],
  triggers: { http: [], events: [], crons: [] },
  warnings: [],
};
const introspection: Introspection = {
  describe: () => serving,
  observe: () => () => {},
  health: () => ({ ok: true, restartRequired: false, modules: [] }),
};

interface World {
  blobs: MemoryBlobs;
  db: FakePersistence;
  media: FakeMedia;
  events: Events & { emitted: string[] };
  original: Uint8Array;
  open(sizes?: Size[], render?: Renderer): Promise<Images>;
}

async function world(): Promise<World> {
  const blobs = memoryBlobs();
  const db = createFakePersistence();
  const media = createFakeMedia();
  const events = recordingEvents();
  const original = new Uint8Array(
    await sharp({ create: { width: 64, height: 48, channels: 3, background: "#557799" } })
      .jpeg()
      .toBuffer(),
  );
  for (const id of ["a", "b"])
    media.add({ id, contentType: "image/jpeg", data: original, filename: `${id}.jpg`, createdAt: 1000 });
  return {
    blobs,
    db,
    media,
    events,
    original,
    open: (sizes = [THUMB, HERO], render = renderer) =>
      createImages({ ...CONFIG, sizes }, { blobs, db, media, logger: quiet, render, events }, () => 1000),
  };
}

function copiesOf(blobs: MemoryBlobs, mediaId: string): string[] {
  return [...blobs.blobs.keys()].filter((key) => key.startsWith(`site/media/${mediaId}/variants/`)).sort();
}

function recordCopyPuts(blobs: MemoryBlobs, mediaId: string): { from(): void; keys: string[] } {
  const put = blobs.put.bind(blobs);
  let recording = false;
  const keys: string[] = [];
  blobs.put = async (key, data, options) => {
    if (recording && key.startsWith(`site/media/${mediaId}/variants/`)) keys.push(key);
    return put(key, data, options);
  };
  return {
    from: () => {
      recording = true;
    },
    keys,
  };
}

async function rendered(w: World, sizes?: Size[]): Promise<Images> {
  const images = await w.open(sizes);
  for (const id of ["a", "b"]) expectOk(await images.generate(id));
  return images;
}

describe("images/default hidden items", () => {
  it("hiding an item removes the public copies of its variants, keeps its rows and private variants, and stops serving them", async () => {
    const w = await world();
    const images = await rendered(w);
    expect(copiesOf(w.blobs, "a")).toEqual(["site/media/a/variants/hero.jpg", "site/media/a/variants/thumb.webp"]);

    expectOk(await images.hide(["a"]));

    expect(copiesOf(w.blobs, "a")).toEqual([]);
    expect(copiesOf(w.blobs, "b")).toHaveLength(2);
    const rows = expectOk(await w.db.findMany<Variant>(VARIANTS, { mediaId: "a" })).items;
    expect(rows.map((row) => row.state)).toEqual(["done", "done"]);
    for (const row of rows) expect(w.blobs.blobs.has(row.key)).toBe(true);
    expect(expectOk(await images.read("a", "thumb.webp"))).toBeNull();
    expect(expectOk(await images.read("b", "thumb.webp"))).toMatchObject({ variant: "done" });
    await images.close();
  });

  it("says what was not done when other calls change the mark of the item at every attempt", async () => {
    const w = await world();
    const images = await rendered(w);
    expectOk(await images.hide(["b"]));
    const updateMany = w.db.updateMany.bind(w.db);
    w.db.updateMany = async (collection, filter, patch) =>
      collection === HIDDEN ? ok(0) : updateMany(collection, filter, patch);
    expect(expectErr(await images.show(["b"]), "TRANSIENT").message).toBe(
      "images: media/b could not be marked as shown, because other calls changed its mark at the same time",
    );
    await images.close();
  });

  it("says that a copy was removed when the item is hidden at every attempt to write it", async () => {
    const w = await world();
    w.media.remove("b");
    const images = await w.open([THUMB]);
    expectOk(await images.generate("a"));
    w.blobs.blobs.delete("site/media/a/variants/thumb.webp");
    const count = w.db.count.bind(w.db);
    let asked = 0;
    w.db.count = async (collection, filter) =>
      collection === HIDDEN ? ok((asked += 1) % 2 === 0 ? 1 : 0) : count(collection, filter);
    const failed = expectErr(await images.syncPublic(), "TRANSIENT");
    expect(failed.message).toBe(
      "images: media/a was hidden during each of 3 attempts to write its copy thumb.webp, so the copy was removed",
    );
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    await images.close();
  });

  it("showing a hidden item writes its public copies again from the stored variants and serves them", async () => {
    const w = await world();
    const images = await rendered(w);
    expectOk(await images.hide(["a"]));

    expectOk(await images.show(["a"]));

    expect(copiesOf(w.blobs, "a")).toEqual(["site/media/a/variants/hero.jpg", "site/media/a/variants/thumb.webp"]);
    expect(w.blobs.blobs.get("site/media/a/variants/thumb.webp")?.data).toEqual(RENDERED);
    expect(expectOk(await images.read("a", "thumb.webp"))).toMatchObject({ variant: "done", fallback: false });
    expect(expectOk(await w.db.count(HIDDEN, { hidden: true }))).toBe(0);
    await images.close();
  });

  it("a copy withdrawn because a hide landed during its write is written again when a show followed", async () => {
    const w = await world();
    const writer = await rendered(w);
    const other = await w.open();
    const key = "site/media/a/variants/thumb.webp";
    w.blobs.blobs.delete(key);
    const put = w.blobs.put.bind(w.blobs);
    const remove = w.blobs.remove.bind(w.blobs);
    let phase: "write" | "hiding" | "withdraw" | "done" = "write";
    w.blobs.put = async (written, data, options) => {
      const stored = await put(written, data, options);
      if (phase === "write" && written === key) {
        phase = "hiding";
        expectOk(await other.hide(["a"]));
        phase = "withdraw";
      }
      return stored;
    };
    w.blobs.remove = async (removed) => {
      if (phase === "withdraw" && removed === key) {
        phase = "done";
        expectOk(await other.show(["a"]));
      }
      return remove(removed);
    };

    expectOk(await writer.syncPublic());
    await whenIdle(writer);
    await whenIdle(other);

    expect(phase).toBe("done");
    expect(expectOk(await writer.hidden(["a"])).has("a")).toBe(false);
    expect(w.blobs.blobs.get(key)?.data).toEqual(RENDERED);
    await writer.close();
    await other.close();
  });

  it("hide and show are idempotent and raise no images.variantsChanged", async () => {
    const w = await world();
    const images = await rendered(w);
    w.events.emitted.length = 0;

    expectOk(await images.hide(["a", "a"]));
    expectOk(await images.hide(["a"]));
    expect(expectOk(await w.db.count(HIDDEN, { mediaId: "a" }))).toBe(1);
    expectOk(await images.show(["a"]));
    expectOk(await images.show(["a"]));

    expect(copiesOf(w.blobs, "a")).toHaveLength(2);
    expect(w.events.emitted).toEqual([]);
    await images.close();
  });

  it("a render that ends after the item was hidden writes no public copy", async () => {
    const w = await world();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const slow: Renderer = async (data, size, planned, options) => {
      started();
      await gate;
      return renderer(data, size, planned, options);
    };
    const images = await w.open([THUMB, HERO], slow);
    expectOk(await images.plan(["a"]));
    const puts = recordCopyPuts(w.blobs, "a");
    const generating = images.generate("a");
    await running;
    const hiding = images.hide(["a"]);
    while (!expectOk(await images.hidden(["a"])).has("a")) await Promise.resolve();
    puts.from();
    release();
    expectOk(await generating);
    expectOk(await hiding);
    await whenIdle(images);

    expect(puts.keys).toEqual([]);
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    expect(expectOk(await w.db.findMany<Variant>(VARIANTS, { mediaId: "a" })).items.map((row) => row.state)).toEqual([
      "done",
      "done",
    ]);
    await images.close();
  });

  it("rendering a hidden item stores its variants without public copies", async () => {
    const w = await world();
    const images = await w.open();
    expectOk(await images.hide(["a"]));
    const puts = recordCopyPuts(w.blobs, "a");
    puts.from();

    expectOk(await images.generate("a"));
    await whenIdle(images);

    expect(puts.keys).toEqual([]);
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    expect(expectOk(await w.db.findMany<Variant>(VARIANTS, { mediaId: "a" })).items.map((row) => row.state)).toEqual([
      "done",
      "done",
    ]);
    expectOk(await images.show(["a"]));
    expect(copiesOf(w.blobs, "a")).toHaveLength(2);
    await images.close();
  });

  it("placing a hidden item writes no placeholder copy, also for a size registered later", async () => {
    const w = await world();
    const first = await w.open([THUMB]);
    expectOk(await first.hide(["a"]));
    expectOk(await first.plan(["a"]));
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    await first.close();

    const wider = await w.open([THUMB, WIDE]);
    expectOk(await wider.plan(["a"]));
    const rows = expectOk(await w.db.findMany<Variant>(VARIANTS, { mediaId: "a" })).items;
    expect(rows.map((row) => [row.size, row.state]).sort()).toEqual([
      ["thumb", "pending"],
      ["wide", "pending"],
    ]);
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    expect(copiesOf(w.blobs, "b")).toEqual([]);

    expectOk(await wider.show(["a"]));
    expect(copiesOf(w.blobs, "a")).toEqual(["site/media/a/variants/thumb.webp", "site/media/a/variants/wide.webp"]);
    expect(w.blobs.blobs.get("site/media/a/variants/wide.webp")?.data).toEqual(w.original);
    await wider.close();
  });

  it("pruning a size of a hidden item leaves no copy and no path of it, also after the item is shown", async () => {
    const w = await world();
    const before = await rendered(w);
    expectOk(await before.hide(["a"]));
    await before.close();

    const narrowed = await w.open([THUMB]);
    expectOk(await narrowed.prune(["hero"]));
    expect(expectOk(await w.db.count(RETIRED, { mediaId: "a" }))).toBe(0);
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    expect(w.blobs.blobs.has("site/media/b/variants/hero.jpg")).toBe(false);
    expect(expectOk(await narrowed.read("a", "hero.jpg"))).toBeNull();

    expectOk(await narrowed.show(["a"]));
    expect(w.blobs.blobs.has("site/media/a/variants/hero.jpg")).toBe(false);
    expect(expectOk(await narrowed.read("a", "hero.jpg"))).toBeNull();
    await narrowed.close();
  });

  it("placing a hidden item again with a size whose format changed writes no copy at the retired path until the item is shown", async () => {
    const w = await world();
    const before = await rendered(w);
    expectOk(await before.hide(["a"]));
    await before.close();

    const reformatted = await w.open([THUMB, { ...HERO, format: "webp" }]);
    const puts = recordCopyPuts(w.blobs, "a");
    puts.from();
    expectOk(await reformatted.plan(["a"]));
    expectOk(await reformatted.generate("a"));
    await whenIdle(reformatted);
    expect(expectOk(await w.db.count(RETIRED, { mediaId: "a", file: "hero.jpg" }))).toBe(1);
    expect(puts.keys).toEqual([]);
    expect(copiesOf(w.blobs, "a")).toEqual([]);

    expectOk(await reformatted.show(["a"]));
    expect(w.blobs.blobs.get("site/media/a/variants/hero.jpg")?.data).toEqual(w.original);
    expect(copiesOf(w.blobs, "a")).toEqual([
      "site/media/a/variants/hero.jpg",
      "site/media/a/variants/hero.webp",
      "site/media/a/variants/thumb.webp",
    ]);
    await reformatted.close();
  });

  it("images.syncPublic writes no copy of a hidden item and removes one it finds, also at a retired path", async () => {
    const w = await world();
    const before = await rendered(w);
    expectOk(await before.hide(["a"]));
    await before.close();
    const images = await w.open([THUMB, { ...HERO, format: "webp" }]);
    expectOk(await images.plan(["a"]));
    expectOk(await images.generate("a"));
    await whenIdle(images);
    expect(expectOk(await w.db.count(RETIRED, { mediaId: "a", file: "hero.jpg" }))).toBe(1);
    await w.blobs.put("site/media/a/variants/thumb.webp", RENDERED, { contentType: "image/webp" });
    await w.blobs.put("site/media/a/variants/hero.jpg", w.original, { contentType: "image/jpeg" });

    const synced = expectOk(await images.syncPublic());
    await whenIdle(images);

    expect(synced.removed).toBe(2);
    expect(synced.written).toBe(0);
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    expect(copiesOf(w.blobs, "b")).toEqual(["site/media/b/variants/hero.jpg", "site/media/b/variants/thumb.webp"]);
    expect(expectOk(await w.db.count(VARIANTS, { mediaId: "a" }))).toBe(2);
    await images.close();
  });

  it("export leaves out the variants of a hidden item", async () => {
    const w = await world();
    const images = await rendered(w);
    expectOk(await images.hide(["a"]));
    const dir = tempDir("images-hidden-export-");
    try {
      const exported = expectOk(await images.exportTo(dir));
      expect(exported).toEqual({ written: 2, skipped: 2 });
      expect((await readdir(dir)).sort()).toEqual(["b.jpg.hero.jpg", "b.jpg.thumb.webp"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await images.close();
    }
  });

  it("stays hidden across a restart", async () => {
    const w = await world();
    const before = await rendered(w);
    expectOk(await before.hide(["a"]));
    await before.close();

    const restarted = await w.open();
    restarted.attach(introspection);
    await whenIdle(restarted);
    expectOk(await restarted.syncPublic());
    await whenIdle(restarted);

    expect(expectOk(await restarted.read("a", "thumb.webp"))).toBeNull();
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    expect(expectOk(await w.db.count(VARIANTS, { mediaId: "a" }))).toBe(2);
    await restarted.close();
  });

  it("records nothing for an id media@1 does not know and drops the mark with the item's variants", async () => {
    const w = await world();
    const images = await rendered(w);
    expectOk(await images.hide(["ghost"]));
    expect(expectOk(await w.db.count(HIDDEN, {}))).toBe(0);

    expectOk(await images.hide(["a", "b"]));
    expectOk(await images.remove("a"));
    expect(expectOk(await w.db.findMany<Hidden>(HIDDEN, {})).items.map((row) => row.mediaId)).toEqual(["b"]);
    await images.close();

    w.media.remove("b");
    const restarted = await w.open();
    restarted.attach(introspection);
    await whenIdle(restarted);
    expect(expectOk(await w.db.count(HIDDEN, {}))).toBe(0);
    await restarted.close();
  });
});

describe("images/default hideMany, showMany and attach steps", () => {
  interface Steps {
    hideMany: Step;
    showMany: Step;
    attach: Step;
  }

  function ctxWith(result: unknown): Context {
    return { ...createContext({ trigger: { kind: "http", name: "t" } }), result };
  }

  it("hideMany and showMany act on result.ids and pass the result on unchanged", async () => {
    const w = await world();
    const images = await rendered(w);
    const steps = boundaryCast<Steps>(module.steps!(images), "host");
    const result = { ids: ["a"], skipped: [{ id: "x", reason: "not_found" }] };

    const hidden = expectOk(await steps.hideMany(ctxWith(result)));
    expect(hidden.result).toEqual(result);
    expect(copiesOf(w.blobs, "a")).toEqual([]);

    const shown = expectOk(await steps.showMany(ctxWith(result)));
    expect(shown.result).toEqual(result);
    expect(copiesOf(w.blobs, "a")).toHaveLength(2);
    await images.close();
  });

  it("hideMany and showMany leave an id alone whose result.trashVersions entry a later move overtook", async () => {
    const w = await world();
    const images = await rendered(w);
    const steps = boundaryCast<Steps>(module.steps!(images), "host");

    expectOk(await steps.hideMany(ctxWith({ ids: ["a"], trashVersions: { a: 3 } })));
    expectOk(await steps.showMany(ctxWith({ ids: ["a"], trashVersions: { a: 2 } })));
    expect(copiesOf(w.blobs, "a")).toEqual([]);
    expect(expectOk(await images.hidden(["a"])).has("a")).toBe(true);

    expectOk(await steps.showMany(ctxWith({ ids: ["a"], trashVersions: { a: 4 } })));
    expectOk(await steps.hideMany(ctxWith({ ids: ["a"], trashVersions: { a: 3 } })));
    expect(copiesOf(w.blobs, "a")).toHaveLength(2);
    expect(expectOk(await images.hidden(["a"])).has("a")).toBe(false);
    await images.close();
  });

  it("hideMany and showMany apply an id whose result.trashVersions entry is not a whole number of at least zero as if it had none", async () => {
    const w = await world();
    const images = await rendered(w);
    const steps = boundaryCast<Steps>(module.steps!(images), "host");
    expectOk(await steps.hideMany(ctxWith({ ids: ["a", "b"], trashVersions: { a: 3, b: 3 } })));

    expectOk(await steps.showMany(ctxWith({ ids: ["a", "b"], trashVersions: { a: 1.5, b: -1 } })));
    expect(expectOk(await images.hidden(["a", "b"])).size).toBe(0);
    expectOk(await steps.hideMany(ctxWith({ ids: ["a"], trashVersions: { a: "9" } })));
    expectOk(await steps.showMany(ctxWith({ ids: ["a"], trashVersions: { a: Number.MAX_SAFE_INTEGER + 2 } })));
    expect(expectOk(await images.hidden(["a"])).has("a")).toBe(false);
    await images.close();
  });

  it("hideMany and showMany throw when the pipeline put no ids in result", async () => {
    const w = await world();
    const images = await w.open();
    const steps = boundaryCast<Steps>(module.steps!(images), "host");
    await expect(steps.hideMany(ctxWith({}))).rejects.toThrow(/no ids in result/);
    await expect(steps.showMany(ctxWith(undefined))).rejects.toThrow(/no ids in result/);
    await images.close();
  });

  it("attach lists no variant paths for a hidden item", async () => {
    const w = await world();
    const images = await rendered(w);
    expectOk(await images.hide(["a"]));
    const steps = boundaryCast<Steps>(module.steps!(images), "host");

    const single = expectOk(await steps.attach(ctxWith({ id: "a", contentType: "image/jpeg" })));
    expect(single.result).toMatchObject({ id: "a", available: false, variants: [], variantCounts: { done: 2 } });

    const list = expectOk(
      await steps.attach(
        ctxWith({
          items: [
            { id: "a", contentType: "image/jpeg" },
            { id: "b", contentType: "image/jpeg" },
          ],
        }),
      ),
    );
    const items = boundaryCast<{ items: Array<{ id: string; available: boolean; variants: unknown[] }> }>(
      list.result,
      "host",
    ).items;
    expect(items.map((item) => [item.id, item.available, item.variants.length])).toEqual([
      ["a", false, 0],
      ["b", true, 2],
    ]);
    await images.close();
  });
});
