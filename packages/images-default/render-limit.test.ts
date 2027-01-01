import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { AttachContext, Manifest, ModuleWarningInput } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Step, type TriggerKind } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import {
  createEventsQueue,
  QUEUE,
  type Config as QueueConfig,
  type QueueRow,
} from "@michaelthielemann/kestrel-events-queue/impl";
import type { Runner } from "@michaelthielemann/kestrel/runner";
import module from "./module.ts";
import {
  DEFAULT_DECODE_ONCE_MAX_BYTES,
  DEFAULT_LIMIT_INPUT_PIXELS,
  DEFAULT_RENDER_TIMEOUT_MS,
  ITEMS,
  JOBS,
  VARIANTS,
  createImages,
  whenIdle,
  type Config,
  type Images,
  type ItemLease,
  type Job,
  type Variant,
} from "./impl.ts";
import type { Renderer } from "./generate.ts";
import { RENDER_WAIT_WARNING_MS } from "./runs.ts";
import type { Size } from "./sizes.ts";

type MemoryBlobs = Blobstore & { blobs: Map<string, Uint8Array> };

function memoryBlobs(): MemoryBlobs {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(key, data) {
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
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
}

const THUMB: Size = { name: "thumb", width: 64, fit: "inside", format: "webp", quality: 82 };
const SQUARE: Size = { name: "square", width: 100, height: 100, fit: "cover", format: "webp", quality: 82 };
const STALE = 60_000;
const CONFIG: Config = {
  prefix: "media-variants/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  chunk: 5,
  staleAfterMs: STALE,
  maxAttempts: 2,
  renderTimeoutMs: DEFAULT_RENDER_TIMEOUT_MS,
  limitInputPixels: DEFAULT_LIMIT_INPUT_PIXELS,
  decodeOnceMaxBytes: DEFAULT_DECODE_ONCE_MAX_BYTES,
  renderConcurrency: 1,
  sizes: [THUMB, SQUARE],
};
const CORNER = { focus: { x: 0, y: 0, w: 0.1, h: 0.1 } };
const OTHER_CORNER = { focus: { x: 0.9, y: 0.9, w: 0.1, h: 0.1 } };
const FROM_REQUEST = { fromRequest: true };

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function until(what: string, reached: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (let i = 0; Date.now() < deadline; i += 1) {
    if (await reached()) return;
    if (i < 200) await tick();
    else await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`never reached: ${what}`);
}

function countingRenderer(pictures: Map<Uint8Array, string>) {
  const started: string[] = [];
  const held: Array<() => void> = [];
  const state = { active: 0, most: 0, hold: false };
  const render: Renderer = async (data, size, planned) => {
    state.active += 1;
    state.most = Math.max(state.most, state.active);
    started.push(`${pictures.get(data) ?? "?"}/${size.name}`);
    const call = started.length;
    try {
      if (state.hold) await new Promise<void>((resolve) => held.push(resolve));
      else await tick();
    } finally {
      state.active -= 1;
    }
    return {
      data: new TextEncoder().encode(`${size.name}|${call}|${"x".repeat(call)}`),
      width: planned.width,
      height: planned.height,
      format: planned.format,
      ext: planned.format,
      contentType: `image/${planned.format}`,
    };
  };
  return {
    render,
    started,
    state,
    letOneGo: () => held.shift()?.(),
    letGo: () => {
      state.hold = false;
      for (const go of held.splice(0)) go();
    },
  };
}

interface OpenOptions {
  config?: Partial<Config>;
  render?: Renderer;
  db?: Persistence;
  blobs?: Blobstore;
}

async function world(ids: string[] = ["a", "b", "c"]) {
  const blobs = memoryBlobs();
  const db = createFakePersistence();
  const media = createFakeMedia();
  const clock = { now: 1_000_000 };
  const emitted: string[][] = [];
  const errors: Array<{ message: string; fields: unknown }> = [];
  const warnings: Array<{ message: string; fields: unknown }> = [];
  const logger: Logger = {
    step() {},
    info() {},
    warn: (message, fields) => {
      warnings.push({ message, fields });
    },
    error: (message, fields) => {
      errors.push({ message, fields });
    },
  };
  const events: Events = {
    async emit(_name, data) {
      emitted.push(boundaryCast<string[]>(data.ids, "host"));
    },
    on() {
      return () => {};
    },
  };
  const original = await sharp({ create: { width: 1000, height: 600, channels: 3, background: "#557799" } })
    .jpeg()
    .toBuffer();
  const pictures = new Map<Uint8Array, string>();
  for (const id of ids) {
    const data = new Uint8Array(original);
    pictures.set(data, id);
    media.add({ id, contentType: "image/jpeg", data, filename: `${id}.jpg`, createdAt: clock.now });
  }
  const load = media.load.bind(media);
  media.load = async (id) => {
    const loaded = await load(id);
    if (!loaded.ok || loaded.value === null) return loaded;
    const same = [...pictures].find(([, picture]) => picture === id)?.[0];
    return ok({ ...loaded.value, data: same ?? loaded.value.data });
  };
  const renders = countingRenderer(pictures);
  const open = ({ config, render, ...deps }: OpenOptions = {}): Promise<Images> =>
    createImages(
      { ...CONFIG, ...config },
      { blobs, db, media, logger, events, render: render ?? renders.render, ...deps },
      () => clock.now,
    );
  const rows = async (id: string): Promise<Variant[]> =>
    expectOk(await db.findMany<Variant>(VARIANTS, { mediaId: id }, { sort: { size: "desc" } })).items;
  const states = async (id: string): Promise<string[]> => (await rows(id)).map((row) => row.state);
  const item = async (id: string): Promise<ItemLease | null> =>
    expectOk(await db.findOne<ItemLease>(ITEMS, { mediaId: id }));
  const asked = async (id: string): Promise<boolean> => ((await item(id))?.request ?? "") !== "";
  return { blobs, db, media, clock, emitted, errors, warnings, renders, open, rows, states, item, asked };
}

type World = Awaited<ReturnType<typeof world>>;

async function rendered(w: World, images: Images, ids: string[]): Promise<void> {
  for (const id of ids) {
    expectOk(await images.plan([id]));
    expectOk(await images.generate(id));
  }
  w.renders.started.length = 0;
  w.renders.state.most = 0;
  w.emitted.length = 0;
}

async function busyWith(w: World, images: Images, id: string): Promise<{ run: Promise<unknown> }> {
  expectOk(await images.plan([id]));
  w.renders.state.hold = true;
  const run = images.generate(id);
  await until(`${id} renders`, () => w.renders.started.length === 1);
  return { run };
}

describe("images/default: the limit for pictures rendered at the same time", () => {
  it.each([
    [1, 1],
    [2, 2],
    [5, 3],
  ])(
    "with renderConcurrency %i never runs more than %i renders over the queue, saved crops, the sync job and the repair pass",
    async (renderConcurrency, most) => {
      const ids = ["a", "b", "c", "d", "e", "f"];
      const w = await world(ids);
      const images = await w.open({ config: { renderConcurrency } });
      await rendered(w, images, ["a", "b"]);
      const crop = async (id: string, framing: unknown): Promise<void> => {
        expectOk(await images.setFraming(id, framing));
        expectOk(await images.generate(id, FROM_REQUEST));
      };
      w.renders.state.hold = true;
      const work = Promise.all([
        crop("a", CORNER),
        crop("b", CORNER),
        images.generate("c"),
        images.generate("d"),
        images.sync(),
        images.resume(),
      ]);
      await until("the renders fill the slots", () => w.renders.state.active >= Math.min(most, 2));
      w.renders.letGo();
      await work;
      await crop("a", OTHER_CORNER);
      await whenIdle(images);
      expect(w.renders.state.most).toBeGreaterThanOrEqual(Math.min(most, 2));
      expect(w.renders.state.most).toBeLessThanOrEqual(renderConcurrency);
      for (const id of ids) {
        expect(await w.states(id), id).toEqual(["done", "done"]);
        expect(await w.asked(id), id).toBe(false);
      }
      await images.close();
    },
  );

  it("uses every slot the limit allows, one picture per slot", async () => {
    const w = await world();
    const images = await w.open({ config: { renderConcurrency: 2 } });
    w.renders.state.hold = true;
    const runs = ["a", "a", "b", "c"].map((id) => images.generate(id));
    await until("two pictures render", () => w.renders.state.active === 2);
    for (let i = 0; i < 20; i += 1) await tick();
    expect([...w.renders.started].sort()).toEqual(["a/thumb", "b/thumb"]);
    w.renders.letGo();
    for (const run of runs) expectOk(await run);
    expect(w.renders.state.most).toBe(2);
    await images.close();
  });

  it("renders the sizes of a picture asked for twice once", async () => {
    const w = await world();
    const images = await w.open();
    const [first, second, third] = await Promise.all([
      images.generate("a"),
      images.generate("a"),
      images.generate("a"),
    ]);
    for (const answer of [first, second, third])
      expect(expectOk(answer).map((row) => row.state)).toEqual(["done", "done"]);
    expect(w.renders.started).toEqual(["a/thumb", "a/square"]);
    await images.close();
  });

  it("answers a picture with nothing to render at once while another one renders", async () => {
    const w = await world();
    const images = await w.open();
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    expect(expectOk(await images.generate("a")).map((row) => row.state)).toEqual(["done", "done"]);
    expect(w.renders.started).toEqual(["b/thumb"]);
    w.renders.letGo();
    await run;
    await images.close();
  });
});

describe("images/default: a run that waits for a slot", () => {
  async function busy(options: OpenOptions = {}) {
    const w = await world();
    const images = await w.open(options);
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    return { w, images, run };
  }

  it("of a saved crop answers pending at once, with its request stored, and renders when its turn comes", async () => {
    const { w, images, run } = await busy();
    expectOk(await images.setFraming("a", CORNER));
    const answer = expectOk(await images.generate("a", FROM_REQUEST));
    expect(answer.map((row) => [row.size, row.state])).toEqual([
      ["thumb", "done"],
      ["square", "pending"],
    ]);
    expect(await w.asked("a")).toBe(true);
    expect(w.renders.started).toEqual(["b/thumb"]);
    w.renders.letGo();
    await run;
    await whenIdle(images);
    expect(w.renders.started).toEqual(["b/thumb", "b/square", "a/square"]);
    expect(await w.states("a")).toEqual(["done", "done"]);
    expect(await w.asked("a")).toBe(false);
    expect(w.emitted).toContainEqual(["a"]);
    await images.close();
  });

  it("holds neither the lock nor the lease, so a longer wait than staleAfterMs and renderTimeoutMs costs nothing and other work on the picture goes through", async () => {
    const { w, images, run } = await busy({ config: { renderTimeoutMs: 200 } });
    const waiting = images.generate("c");
    await until("c waits", () => w.asked("c"));
    expect(await w.item("c")).toMatchObject({ writer: "", writerUntil: 0 });
    expectOk(await images.setFraming("c", CORNER));
    expectOk(await images.hide(["c"]));
    expectOk(await images.show(["c"]));
    w.clock.now += STALE * 10;
    w.renders.letGo();
    await run;
    expect(expectOk(await waiting).map((row) => [row.state, row.attempts])).toEqual([
      ["done", 1],
      ["done", 1],
    ]);
    await images.close();
  });

  it("does not count its wait into the time limit of the render", async () => {
    const w = await world();
    let release = (): void => {};
    let first = true;
    const slow: Renderer = async (data, size, planned, options) => {
      if (first) {
        first = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw new Error("no picture");
      }
      return w.renders.render(data, size, planned, options);
    };
    const images = await w.open({ render: slow, config: { renderTimeoutMs: 60 } });
    expectOk(await images.plan(["a", "b"]));
    const running = images.generate("a");
    const waiting = images.generate("b");
    await new Promise((resolve) => setTimeout(resolve, 90));
    release();
    await running;
    expect(expectOk(await waiting).map((row) => row.state)).toEqual(["done", "done"]);
    await images.close();
  });

  it("is moved ahead by a crop of the same picture, and both share one run", async () => {
    const { w, images, run } = await busy();
    expectOk(await images.setFraming("a", CORNER));
    const earlier = images.generate("a");
    await until("a waits", () => w.asked("a"));
    expectOk(await images.plan(["c"]));
    const queued = images.generate("c");
    await until("c waits", () => w.asked("c"));
    expectOk(await images.setFraming("c", CORNER));
    expect(expectOk(await images.generate("c", FROM_REQUEST)).map((row) => row.state)).toEqual(["pending", "pending"]);
    w.renders.letGo();
    await run;
    for (const done of await Promise.all([queued, earlier])) expectOk(done);
    await whenIdle(images);
    expect(w.renders.started).toEqual(["b/thumb", "b/square", "c/thumb", "c/square", "a/square"]);
    expect((await w.rows("c")).find((row) => row.size === "square")).toMatchObject({
      state: "done",
      renderedCrop: "0,0,600,600",
    });
    await images.close();
  });

  it("of a crop waits for the running picture only when the picture before it was a queued one, and then the queue goes on", async () => {
    const ids = ["a", "b", "q1", "q2", "q3"];
    const w = await world(ids);
    const images = await w.open({ config: { sizes: [SQUARE] } });
    await rendered(w, images, ["a", "b"]);
    const { run } = await busyWith(w, images, "q1");
    const queued = [images.generate("q2"), images.generate("q3")];
    await until("the queue waits", async () => (await w.asked("q2")) && (await w.asked("q3")));
    for (const id of ["a", "b"]) {
      expectOk(await images.setFraming(id, CORNER));
      expectOk(await images.generate(id, FROM_REQUEST));
    }
    w.renders.letGo();
    await Promise.all([run, ...queued]);
    await whenIdle(images);
    expect(w.renders.started).toEqual(["q1/square", "a/square", "q2/square", "b/square", "q3/square"]);
    await images.close();
  });

  it("of a crop saved while that very picture renders is rendered after it", async () => {
    const w = await world();
    const images = await w.open();
    const { run } = await busyWith(w, images, "a");
    const saving = images.setFraming("a", CORNER).then(async (framed) => {
      expectOk(framed);
      return images.generate("a", FROM_REQUEST);
    });
    w.renders.letGo();
    await run;
    expectOk(await saving);
    await whenIdle(images);
    expect((await w.rows("a")).find((row) => row.size === "square")).toMatchObject({
      state: "done",
      renderedCrop: "0,0,600,600",
    });
    await images.close();
  });

  it("finds nothing to do when its picture was deleted meanwhile", async () => {
    const { w, images, run } = await busy();
    expectOk(await images.setFraming("a", CORNER));
    expectOk(await images.generate("a", FROM_REQUEST));
    w.media.remove("a");
    expectOk(await images.remove("a"));
    w.renders.letGo();
    await run;
    await whenIdle(images);
    expect(w.renders.started).toEqual(["b/thumb", "b/square"]);
    expect(await w.rows("a")).toEqual([]);
    expect([...w.blobs.blobs.keys()].filter((key) => key.includes("/a/"))).toEqual([]);
    await images.close();
  });

  it("gives its slot back when the store throws", async () => {
    const w = await world();
    let broken = true;
    const put = w.blobs.put.bind(w.blobs);
    const images = await w.open({
      blobs: {
        ...w.blobs,
        put: async (key, data, options) => {
          if (broken && key.startsWith("media-variants/a/")) throw new Error("disk gone");
          return put(key, data, options);
        },
      },
    });
    const [first, second] = await Promise.allSettled([images.generate("a"), images.generate("b")]);
    broken = false;
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("fulfilled");
    expect(await w.states("b")).toEqual(["done", "done"]);
    await images.close();
  });

  it("of a replaced original keeps the order to plan again, also when a queued run of the picture waits already", async () => {
    const { w, images, run } = await busy();
    expectOk(await w.db.updateMany(VARIANTS, { mediaId: "a" }, { originalHash: "of an earlier original" }));
    expectOk(await images.setFraming("a", CORNER));
    const queued = images.generate("a");
    await until("a waits", () => w.asked("a"));
    expectOk(await images.refresh("a", FROM_REQUEST));
    expect(await w.item("a")).toMatchObject({ redo: true, writer: "" });
    w.renders.letGo();
    await run;
    expectOk(await queued);
    await whenIdle(images);
    expect(w.renders.started).toEqual(["b/thumb", "b/square", "a/thumb", "a/square"]);
    expect(await w.item("a")).toMatchObject({ redo: false, request: "" });
    await images.close();
  });

  it("places an item without variants before it answers a request", async () => {
    const { w, images, run } = await busy();
    expect(expectOk(await images.generate("c", FROM_REQUEST)).map((row) => row.state)).toEqual(["pending", "pending"]);
    w.renders.letGo();
    await run;
    await whenIdle(images);
    expect(await w.states("c")).toEqual(["done", "done"]);
    await images.close();
  });

  it("answers the error when its request cannot be stored, and still renders", async () => {
    const w = await world();
    let failing = false;
    const updateMany = w.db.updateMany.bind(w.db);
    w.db.updateMany = async (collection, filter, patch) =>
      failing && collection === ITEMS
        ? err(failure("TRANSIENT", "database is locked"))
        : updateMany(collection, filter, patch);
    const images = await w.open();
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    expectOk(await images.setFraming("a", CORNER));
    failing = true;
    expectErr(await images.generate("a", FROM_REQUEST), "TRANSIENT");
    failing = false;
    w.renders.letGo();
    await run;
    await whenIdle(images);
    expect(await w.states("a")).toEqual(["done", "done"]);
    await images.close();
  });
});

describe("images/default: a waiting run and other instances", () => {
  it("is rendered by another instance after a crash, once staleAfterMs has passed", async () => {
    const w = await world();
    const crashed = await w.open();
    await rendered(w, crashed, ["a"]);
    await busyWith(w, crashed, "b");
    expectOk(await crashed.setFraming("a", CORNER));
    expectOk(await crashed.generate("a", FROM_REQUEST));

    w.clock.now += STALE + 1;
    w.renders.state.hold = false;
    const next = await w.open();
    expectOk(await next.resume());
    expect((await w.rows("a")).find((row) => row.size === "square")).toMatchObject({
      state: "done",
      renderedCrop: "0,0,600,600",
    });
    expect(await w.states("b")).toEqual(["done", "done"]);

    w.renders.started.length = 0;
    w.renders.letGo();
    await whenIdle(crashed);
    expect(w.renders.started.filter((call) => call.startsWith("a/"))).toEqual([]);
    await Promise.all([crashed.close(), next.close()]);
  });

  it("serves in full what another instance relied on its request for", async () => {
    const w = await world();
    const images = await w.open();
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    expectOk(await images.setFraming("a", CORNER));
    expectOk(await images.generate("a", FROM_REQUEST));
    const other = await w.open({
      blobs: {
        ...w.blobs,
        list: async (prefix) =>
          prefix === "site/media/a/variants/" ? err(failure("TRANSIENT", "store gone")) : w.blobs.list(prefix),
      },
    });
    expectErr(await other.hide(["a"]), "TRANSIENT");
    w.renders.letGo();
    await run;
    await whenIdle(images);
    expect([...w.blobs.blobs.keys()].filter((key) => key.startsWith("site/media/a/"))).toEqual([]);
    expect(await w.asked("a")).toBe(false);
    await Promise.all([images.close(), other.close()]);
  });
});

describe("images/default: a run that finds a request of somebody else when it starts to wait", () => {
  it("serves it in full", async () => {
    const w = await world();
    const images = await w.open();
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    expectOk(await images.setFraming("a", CORNER));
    const failing = await w.open({
      blobs: {
        ...w.blobs,
        list: async (prefix) =>
          prefix === "site/media/a/variants/" ? err(failure("TRANSIENT", "store gone")) : w.blobs.list(prefix),
      },
    });
    expectErr(await failing.hide(["a"]), "TRANSIENT");
    expectOk(await images.generate("a", FROM_REQUEST));
    w.renders.letGo();
    await run;
    await whenIdle(images);
    expect([...w.blobs.blobs.keys()].filter((key) => key.startsWith("site/media/a/"))).toEqual([]);
    expect(await w.asked("a")).toBe(false);
    await Promise.all([images.close(), failing.close()]);
  });
});

describe("images/default: another instance relies on a picture whose holder has no slot", () => {
  async function holding() {
    const w = await world();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hold = { on: false, reached: false };
    const db: Persistence = {
      ...w.db,
      updateMany: async (...args: Parameters<Persistence["updateMany"]>) => {
        const [collection, filter, patch] = args;
        if (
          hold.on &&
          !hold.reached &&
          collection === ITEMS &&
          filter.mediaId === "a" &&
          "writer" in patch &&
          patch.writer === ""
        ) {
          hold.reached = true;
          await gate;
        }
        return w.db.updateMany(...args);
      },
    };
    const images = await w.open({ db });
    const other = await w.open();
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    const files = (): string[] =>
      [...w.blobs.blobs.keys()].filter((key) => key.startsWith("site/media/a/variants/")).sort();
    const during = async (work: () => Promise<unknown>, meanwhile: () => Promise<unknown>): Promise<void> => {
      hold.on = true;
      const working = work();
      await until("the picture is held", () => hold.reached);
      await meanwhile();
      release();
      await working;
    };
    const finish = async (): Promise<void> => {
      expect(w.renders.started).toEqual(["b/thumb"]);
      w.renders.letGo();
      await run;
      for (const instance of [images, other]) await whenIdle(instance);
      expect(await w.item("a")).toMatchObject({ writer: "", request: "" });
      expect(await w.states("a")).toEqual(["done", "done"]);
      await Promise.all([images.close(), other.close()]);
    };
    return { w, images, other, files, during, finish };
  }

  const FILES = ["site/media/a/variants/square.webp", "site/media/a/variants/thumb.webp"];

  it.each<[string, (images: Images, w: World) => Promise<unknown>]>([
    ["images.hide", (images) => images.hide(["a"])],
    ["images.plan", (images) => images.plan(["a"])],
    ["images.setFraming", (images) => images.setFraming("a", CORNER)],
    [
      "images.syncPublic",
      (images, w) => {
        w.blobs.blobs.delete("site/media/a/variants/thumb.webp");
        return images.syncPublic();
      },
    ],
  ])("%s leaves the public files in place that a show meanwhile promised, before any render", async (_step, work) => {
    const { w, images, other, files, during, finish } = await holding();
    await during(
      () => work(images, w),
      async () => {
        expectOk(await other.hide(["a"]));
        expectOk(await other.show(["a"]));
      },
    );
    expect(files()).toEqual(FILES);
    await finish();
    expect(files()).toEqual(FILES);
  });

  it("images.show leaves no public file of a picture another instance hid meanwhile", async () => {
    const { images, other, files, during, finish } = await holding();
    await during(
      () => images.show(["a"]),
      async () => expectOk(await other.hide(["a"])),
    );
    expect(files()).toEqual([]);
    await finish();
    expect(files()).toEqual([]);
  });

  it("a framing another instance saved meanwhile is planned at once and rendered in its turn", async () => {
    const { w, images, other, during, finish } = await holding();
    await during(
      () => images.plan(["a"]),
      async () => expectOk(await other.setFraming("a", CORNER)),
    );
    expect((await w.rows("a")).find((row) => row.size === "square")).toMatchObject({
      state: "pending",
      crop: "0,0,600,600",
    });
    await finish();
  });

  it("the public files are in place also when the holder's own work fails", async () => {
    const { w, images, other, files, during, finish } = await holding();
    const list = w.blobs.list.bind(w.blobs);
    let failing = true;
    w.blobs.list = async (prefix) => {
      if (!failing) return list(prefix);
      failing = false;
      return err(failure("TRANSIENT", "store gone"));
    };
    await during(
      async () => expectErr(await images.hide(["a"]), "TRANSIENT"),
      async () => {
        for (const file of FILES) w.blobs.blobs.delete(file);
        expectOk(await other.show(["a"]));
      },
    );
    expect(files()).toEqual(FILES);
    await finish();
  });
});

describe("images/default: a holder that is asked again each time it lets a picture go", () => {
  it("lets go after a few rounds, and a run in the background renders what was asked last", async () => {
    const w = await world();
    const other = await w.open();
    let asked = 0;
    let holding = false;
    const db: Persistence = {
      ...w.db,
      updateMany: async (...args: Parameters<Persistence["updateMany"]>) => {
        const [collection, filter, patch] = args;
        if (
          holding &&
          asked < 6 &&
          collection === ITEMS &&
          filter.mediaId === "a" &&
          "writer" in patch &&
          patch.writer === ""
        ) {
          asked += 1;
          expectOk(await other.setFraming("a", { focus: { x: asked / 10, y: 0, w: 0.1, h: 0.1 } }));
        }
        return w.db.updateMany(...args);
      },
    };
    const images = await w.open({ db });
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    holding = true;
    expectOk(await images.plan(["a"]));
    holding = false;
    expect(asked).toBe(6);
    expect(await w.item("a")).toMatchObject({ writer: "" });
    expect(await w.asked("a")).toBe(true);
    expect(w.renders.started).toEqual(["b/thumb"]);
    w.renders.letGo();
    await run;
    for (const instance of [images, other]) await whenIdle(instance);
    expect(await w.item("a")).toMatchObject({ writer: "", request: "" });
    expect((await w.rows("a")).find((row) => row.size === "square")).toMatchObject({
      state: "done",
      renderedCrop: "350,0,600,600",
    });
    await Promise.all([images.close(), other.close()]);
  });
});

describe("images/default: crops that arrive faster than their picture renders", () => {
  it("do not keep the slot from the other pictures", async () => {
    const w = await world();
    const other = await w.open();
    let crops = 0;
    const images = await w.open({
      render: async (...args) => {
        const rendering = w.renders.render(...args);
        if (w.renders.started.at(-1)!.startsWith("a/") && crops < 20) {
          crops += 1;
          expectOk(await other.setFraming("a", { focus: { x: (crops % 9) / 10, y: 0, w: 0.1, h: 0.1 } }));
        }
        return rendering;
      },
    });
    expectOk(await images.plan(["a", "b"]));
    const cropped = images.generate("a");
    const waiting = images.generate("b");
    expectOk(await waiting);
    expect(w.renders.started.filter((call) => call.startsWith("a/")).length).toBeLessThanOrEqual(2);
    expectOk(await cropped);
    await whenIdle(images);
    expect(crops).toBe(20);
    expect(await w.states("a")).toEqual(["done", "done"]);
    expect(await w.item("a")).toMatchObject({ writer: "", request: "" });
    await Promise.all([images.close(), other.close()]);
  });
});

describe("images/default: stopping while runs wait", () => {
  it("answers what is stored then to a further call for a picture whose wait ended", async () => {
    const w = await world();
    const images = await w.open();
    const { run } = await busyWith(w, images, "b");
    const waiting = images.generate("c");
    await until("c waits", () => w.asked("c"));
    images.quiesce();
    expect(expectOk(await waiting)).toEqual([]);
    expectOk(await images.plan(["c"]));
    expect(expectOk(await images.generate("c")).map((row) => row.state)).toEqual(["pending", "pending"]);
    w.renders.letGo();
    await run;
    await images.close();
  });

  it("renders no crop another instance saved during the last render, and leaves its request", async () => {
    const w = await world();
    const images = await w.open();
    const other = await w.open();
    const { run } = await busyWith(w, images, "a");
    expectOk(await other.setFraming("a", CORNER));
    images.quiesce();
    w.renders.letGo();
    await run;
    await images.close();
    expect(w.renders.started).toEqual(["a/thumb"]);
    expect(await w.asked("a")).toBe(true);
    w.clock.now += STALE + 1;
    expectOk(await other.resume());
    expect(await w.states("a")).toEqual(["done", "done"]);
    expect((await w.rows("a")).find((row) => row.size === "square")).toMatchObject({ renderedCrop: "0,0,600,600" });
    await other.close();
  });

  it("lets the running render finish, ends the waiting ones without an attempt, and images.resume renders them", async () => {
    const w = await world();
    const images = await w.open();
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    expectOk(await images.setFraming("a", CORNER));
    expectOk(await images.generate("a", FROM_REQUEST));
    const queued = images.generate("c");
    await until("c waits", () => w.asked("c"));

    module.quiesce!(images);
    expect(expectOk(await queued)).toEqual([]);
    expect(expectOk(await images.generate("a")).map((row) => [row.state, row.attempts])).toEqual([
      ["done", 1],
      ["pending", 0],
    ]);
    expectErr(await images.resume(), "CONFLICT");
    expectErr(await images.sync(), "CONFLICT");
    w.renders.letGo();
    await run;
    await images.close();
    expect(w.renders.started).toEqual(["b/thumb", "b/square"]);
    expect([await w.asked("a"), await w.asked("b"), await w.asked("c")]).toEqual([true, false, true]);

    w.clock.now += STALE + 1;
    const next = await w.open();
    expectOk(await next.resume());
    await whenIdle(next);
    expect(await w.states("a")).toEqual(["done", "done"]);
    expect(await w.states("c")).toEqual(["done", "done"]);
    expect((await w.rows("a")).map((row) => row.attempts)).toEqual([1, 1]);
    await next.close();
  });

  it("leaves the request of a call that comes while the running requests drain", async () => {
    const w = await world();
    const images = await w.open();
    images.quiesce();
    expect(expectOk(await images.generate("a"))).toEqual([]);
    expect(await w.asked("a")).toBe(true);
    await images.close();
  });

  it("pauses the sync job at the picture that waits, and its counts are right when it goes on", async () => {
    const ids = ["a", "b", "c", "d"];
    const w = await world(ids);
    const images = await w.open();
    w.renders.state.hold = true;
    expectOk(await images.sync());
    for (const count of [1, 2, 3]) {
      if (count > 1) w.renders.letOneGo();
      await until(`render ${count} runs`, () => w.renders.started.length === count);
    }
    images.quiesce();
    w.renders.letGo();
    await images.close();
    expect(new Set(w.renders.started.map((call) => call.split("/")[0])).size).toBe(2);
    expect(expectOk(await w.db.findMany<Job>(JOBS, {})).items).toMatchObject([{ state: "paused", done: 0, failed: 0 }]);

    const next = await w.open();
    expectOk(await next.resume());
    await whenIdle(next);
    expect(expectOk(await w.db.findMany<Job>(JOBS, {})).items).toMatchObject([
      { state: "done", total: 4, done: 4, failed: 0 },
    ]);
    await next.close();
  });
});

describe("images/default: the sync job while it waits for a slot", () => {
  it.each(["a", "c"])("does not count as abandoned while media/%s renders, so nobody takes it over", async (busy) => {
    const w = await world();
    const images = await w.open({
      config: { staleAfterMs: 300, renderTimeoutMs: 299, sizes: [THUMB] },
      render: async (...args) => {
        if (w.renders.started.length === 0) await new Promise((resolve) => setTimeout(resolve, 200));
        return w.renders.render(...args);
      },
    });
    const run = images.generate(busy);
    expectOk(await images.sync());
    w.clock.now += 1000;
    await until(
      "the job is marked as running",
      async () => expectOk(await w.db.count(JOBS, { state: "running", updatedAt: w.clock.now })) === 1,
    );
    expect(w.renders.started).toEqual([]);
    expectErr(await images.sync(), "CONFLICT");
    expectOk(await run);
    await whenIdle(images);
    expect(expectOk(await w.db.findMany<Job>(JOBS, {})).items).toMatchObject([{ state: "done", done: 3 }]);
    await images.close();
  });
});

describe("images/default: a render that does not stop after its time limit", () => {
  const LIMIT = 80;

  function stuck(
    w: World,
    calls: number,
  ): { render: Renderer; signals: AbortSignal[]; free: () => void; active: () => number; most: () => number } {
    const signals: AbortSignal[] = [];
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let most = 0;
    const render: Renderer = async (data, size, planned, options) => {
      active += 1;
      most = Math.max(most, active);
      signals.push(options!.signal!);
      try {
        if (signals.length <= calls) await released;
        return await w.renders.render(data, size, planned, options);
      } finally {
        active -= 1;
      }
    };
    return { render, signals, free: release, active: () => active, most: () => most };
  }

  it("keeps its slot until it has stopped, and its signal is aborted", async () => {
    const w = await world();
    const hanging = stuck(w, 1);
    const images = await w.open({ render: hanging.render, config: { renderTimeoutMs: LIMIT } });
    expectOk(await images.plan(["a", "b"]));
    expect(expectOk(await images.generate("a")).map((row) => row.errorCode)).toEqual(["render-timeout", null]);
    expect(hanging.signals[0]!.aborted).toBe(true);
    const waiting = images.generate("b");
    await until("b waits", () => w.asked("b"));
    expect(hanging.signals).toHaveLength(1);
    hanging.free();
    expect(expectOk(await waiting).map((row) => row.state)).toEqual(["done", "done"]);
    expect(hanging.most()).toBe(1);
    expect(hanging.signals.slice(1).every((signal) => !signal.aborted)).toBe(true);
    expect(w.errors.filter((entry) => entry.message.includes("still runs"))).toEqual([]);
    await images.close();
  });

  it("gives its slot back after another renderTimeoutMs, and the log names the picture", async () => {
    const w = await world();
    const hanging = stuck(w, 1);
    const images = await w.open({ render: hanging.render, config: { renderTimeoutMs: LIMIT } });
    expectOk(await images.plan(["a", "b"]));
    expectOk(await images.generate("a"));
    const since = performance.now();
    expect(expectOk(await images.generate("b")).map((row) => row.state)).toEqual(["done", "done"]);
    expect(performance.now() - since).toBeGreaterThan(LIMIT / 2);
    expect(w.errors.filter((entry) => entry.message.includes("still runs"))).toEqual([
      {
        message: `images: a render of media/a still runs ${LIMIT}ms after it was given up; its slot is free again, so one more picture than renderConcurrency allows can be in memory`,
        fields: { mediaId: "a" },
      },
    ]);
    await images.close();
  });

  it("holds back the next size of its own picture too, without losing the lease", async () => {
    const w = await world();
    const hanging = stuck(w, 1);
    const images = await w.open({ render: hanging.render, config: { renderTimeoutMs: LIMIT, maxAttempts: 1 } });
    expectOk(await images.plan(["a"]));
    const running = images.generate("a");
    await until("the first size gave up", async () => (await w.states("a")).includes("failed"));
    w.clock.now += STALE - 1;
    for (let i = 0; i < 20; i += 1) await tick();
    expect(hanging.signals).toHaveLength(1);
    expect((await w.item("a"))!.writerUntil).toBeGreaterThan(w.clock.now);
    hanging.free();
    expect(expectOk(await running).map((row) => row.state)).toEqual(["failed", "done"]);
    expect(hanging.most()).toBe(1);
    await images.close();
  });
});

describe("images/default: a page delivered while a render waits", () => {
  interface Listed {
    size: string;
    state: string;
    path: string;
  }

  async function delivered(images: Images, id: string): Promise<Listed[]> {
    const attach = boundaryCast<{ attach: Step }>(module.steps!(images), "host").attach;
    const ctx = expectOk(
      await attach({
        ...createContext({ trigger: { kind: "event", name: "deliver" } }),
        result: { id, contentType: "image/jpeg" },
      }),
    );
    return boundaryCast<{ variants: Listed[] }>(ctx.result, "host").variants.sort((left, right) =>
      right.size.localeCompare(left.size),
    );
  }

  function expectFiles(w: World, page: Listed[]): void {
    for (const variant of page)
      expect(w.blobs.blobs.has(`site${variant.path.split("?")[0]!}`), variant.path).toBe(true);
  }

  async function waitingCrop() {
    const w = await world();
    const images = await w.open();
    await rendered(w, images, ["a"]);
    const { run } = await busyWith(w, images, "b");
    expectOk(await images.setFraming("a", CORNER));
    expectOk(await images.generate("a", FROM_REQUEST));
    w.emitted.length = 0;
    return { w, images, run };
  }

  async function expectDeliveredAgain(
    w: World,
    images: Images,
    run: Promise<unknown>,
    before: Listed[],
  ): Promise<void> {
    expect(w.renders.started).toEqual(["b/thumb"]);
    w.renders.letGo();
    await run;
    await whenIdle(images);
    expect(w.emitted).toContainEqual(["a"]);
    const after = await delivered(images, "a");
    expect(after.map((variant) => variant.state)).toEqual(["done", "done"]);
    expect(after.find((variant) => variant.size === "square")!.path).not.toBe(
      before.find((variant) => variant.size === "square")?.path,
    );
    expectFiles(w, after);
    await images.close();
  }

  it("after images.show lists only files that exist, and is marked again once the render is done", async () => {
    const { w, images, run } = await waitingCrop();
    expectOk(await images.hide(["a"]));
    expectOk(await images.show(["a"]));
    const page = await delivered(images, "a");
    expect(page.map((variant) => variant.state)).toEqual(["done", "pending"]);
    expectFiles(w, page);
    await expectDeliveredAgain(w, images, run, page);
  });

  it("after images.show lists only files that exist also when another process let the picture go while it was asked for it", async () => {
    const { w, images, run } = await waitingCrop();
    expectOk(await images.hide(["a"]));
    expectOk(
      await w.db.updateMany<ItemLease>(
        ITEMS,
        { mediaId: "a" },
        { writer: "another", writerUntil: w.clock.now + STALE },
      ),
    );
    const updateMany = w.db.updateMany.bind(w.db);
    w.db.updateMany = async (collection, filter, patch) => {
      if (collection === ITEMS && Object.keys(filter).join() === "mediaId" && "request" in patch)
        expectOk(await updateMany(ITEMS, { mediaId: "a", writer: "another" }, { writer: "", writerUntil: 0 }));
      return updateMany(collection, filter, patch);
    };
    expectOk(await images.show(["a"]));
    const page = await delivered(images, "a");
    expect(page).toHaveLength(2);
    expectFiles(w, page);
    await expectDeliveredAgain(w, images, run, page);
  });

  it("after images.hide lists no file, and the render of the hidden picture publishes none", async () => {
    const { w, images, run } = await waitingCrop();
    expectOk(await images.hide(["a"]));
    expect(await delivered(images, "a")).toEqual([]);
    w.renders.letGo();
    await run;
    await whenIdle(images);
    expect(w.emitted).toContainEqual(["a"]);
    expect([...w.blobs.blobs.keys()].filter((key) => key.startsWith("site/media/a/"))).toEqual([]);
    expectOk(await images.show(["a"]));
    const page = await delivered(images, "a");
    expect(page.map((variant) => variant.state)).toEqual(["done", "done"]);
    expectFiles(w, page);
    await images.close();
  });

  it("after images.syncPublic lists only files that exist, and is marked again once the render is done", async () => {
    const { w, images, run } = await waitingCrop();
    for (const key of [...w.blobs.blobs.keys()])
      if (key.startsWith("site/media/a/") || key === "media-variants/a/thumb.webp") w.blobs.blobs.delete(key);
    w.clock.now += 1;
    expectOk(await images.syncPublic());
    const page = await delivered(images, "a");
    expect(page.map((variant) => variant.state)).toEqual(["pending", "pending"]);
    expectFiles(w, page);
    await expectDeliveredAgain(w, images, run, page);
  });
});

describe("images/default: a run of events-queue that waits longer than its lock", () => {
  const LOCK_SECONDS = 300;
  const QUEUE_CONFIG: QueueConfig = {
    pollMs: 5,
    batch: 5,
    maxAttempts: 5,
    backoffSeconds: [10],
    lockTtlSeconds: LOCK_SECONDS,
    retentionDays: 1,
    relayMs: 5,
    relayPipelines: "all",
    lanes: {},
    delayMs: {},
  };

  async function queued(config: Partial<QueueConfig> = {}) {
    const w = await world();
    const node = async (name: string) => {
      const images = await w.open();
      const generate = boundaryCast<{ generate: Step }>(module.steps!(images), "host").generate;
      const run: Runner = async (_pipeline, input) => {
        const done = await generate(createContext(input));
        return done.ok ? { runId: "r", status: 200 } : { runId: "r", status: 500, error: done.error.message };
      };
      const queue = await createEventsQueue(
        { ...QUEUE_CONFIG, ...config },
        { db: w.db, logger: { step() {}, info() {}, error() {} }, now: () => w.clock.now, instanceId: name },
      );
      queue.setDelivery([{ event: "images.planned", pipeline: "generateImageVariants" }], run);
      return { images, queue };
    };
    const row = async (): Promise<QueueRow> => {
      const { items } = expectOk(await w.db.findMany<QueueRow>(QUEUE, {}));
      expect(items).toHaveLength(1);
      return items[0]!;
    };
    const one = await node("one");
    const two = await node("two");
    expectOk(await one.images.plan(["a"]));
    const { run } = await busyWith(w, one.images, "b");
    await one.queue.enqueue("images.planned", { id: "a", runId: "upload" });
    w.clock.now += QUEUE_CONFIG.relayMs;
    const settled = async (): Promise<void> => {
      w.renders.letGo();
      await run;
      for (const { images } of [one, two]) await whenIdle(images);
    };
    const expectRenderedOnce = async (): Promise<void> => {
      expect(w.renders.started.filter((call) => call.startsWith("a/")).sort()).toEqual(["a/square", "a/thumb"]);
      expect((await w.rows("a")).map((variant) => [variant.state, variant.attempts])).toEqual([
        ["done", 1],
        ["done", 1],
      ]);
      expect(await w.item("a")).toMatchObject({ writer: "", request: "" });
      for (const { images, queue } of [one, two]) {
        await queue.stopWorker();
        await images.close();
      }
    };
    return { w, one, two, row, settled, expectRenderedOnce };
  }

  it("is delivered again to another process, which renders the picture; the row ends done with the wait counted as one attempt", async () => {
    const { w, one, two, row, settled, expectRenderedOnce } = await queued();
    const waiting = one.queue.tick();
    await until("the run waits", () => w.asked("a"));
    w.clock.now += LOCK_SECONDS * 1000 + 1;
    expect(await two.queue.tick()).toBe(0);
    expect(await row()).toMatchObject({ state: "pending", attempts: 1, error: "process ended while the handler ran" });
    w.clock.now += 10_000;
    w.renders.state.hold = false;
    expect(await two.queue.tick()).toBe(1);
    expect(await row()).toMatchObject({ state: "done", attempts: 1, error: null });
    await settled();
    await waiting;
    expect(await row()).toMatchObject({ state: "done", attempts: 1, error: null });
    await expectRenderedOnce();
  });

  it("ends dead when the wait used up the last attempt, and its picture renders all the same", async () => {
    const { w, one, two, row, settled, expectRenderedOnce } = await queued({ maxAttempts: 1 });
    const waiting = one.queue.tick();
    await until("the run waits", () => w.asked("a"));
    w.clock.now += LOCK_SECONDS * 1000 + 1;
    expect(await two.queue.tick()).toBe(0);
    expect(await row()).toMatchObject({ state: "dead", attempts: 1 });
    expect(await w.asked("a")).toBe(true);
    await settled();
    await waiting;
    expect(await row()).toMatchObject({ state: "dead", attempts: 1, error: "process ended while the handler ran" });
    await expectRenderedOnce();
  });

  it("is delivered again in its own process without counting, and both runs share one render; the row ends done", async () => {
    const { w, one, row, settled, expectRenderedOnce } = await queued();
    const relayed = one.queue.relay("upload");
    await until("the run waits", () => w.asked("a"));
    w.clock.now += LOCK_SECONDS * 1000 + 1;
    const again = one.queue.tick();
    await until("the row runs again", async () => (await row()).lockedAt === w.clock.now);
    await settled();
    await relayed;
    expect(await again).toBe(1);
    expect(await row()).toMatchObject({ state: "done", attempts: 0, error: null });
    await expectRenderedOnce();
  });
});

describe("images/default: the warning about runs that wait long for a slot", () => {
  it("comes once a minute at most while one waits longer than a minute, with the time waited and the ways out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const w = await world();
      const images = await w.open({ config: { renderTimeoutMs: 1_000_000, staleAfterMs: 1_000_001 } });
      expectOk(await images.plan(["a", "b", "c"]));
      w.renders.state.hold = true;
      const running = images.generate("b");
      await until("b renders", () => w.renders.started.length === 1);
      const waiting = [images.generate("a"), images.generate("c")];
      await until("both wait", async () => (await w.asked("a")) && (await w.asked("c")));
      vi.advanceTimersByTime(RENDER_WAIT_WARNING_MS - 1);
      expect(w.warnings).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(w.warnings).toMatchObject([{ fields: { mediaId: "a", waitedSeconds: 60, waiting: 2 } }]);
      expect(w.warnings[0]!.message).toBe(
        "images: the render of media/a has waited 60 s for its turn, 2 pictures wait; events-queue counts the wait as run time",
      );
      expect(w.warnings[0]!.fields).toMatchObject({
        hint: "put the pipelines that run images.generate or images.refresh into one lane, or raise lockTtlSeconds and runTimeoutSeconds above the wait",
      });
      vi.advanceTimersByTime(RENDER_WAIT_WARNING_MS - 1);
      expect(w.warnings).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(w.warnings.slice(1)).toMatchObject([{ fields: { mediaId: "a", waitedSeconds: 120 } }]);
      w.renders.letGo();
      await running;
      for (const done of await Promise.all(waiting)) expectOk(done);
      vi.advanceTimersByTime(RENDER_WAIT_WARNING_MS * 5);
      expect(w.warnings).toHaveLength(2);
      await images.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not come for a wait that ended in time, and not again within a minute for the next long one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const w = await world(["a", "b", "c", "d"]);
      const images = await w.open({ config: { renderTimeoutMs: 1_000_000, staleAfterMs: 1_000_001, sizes: [THUMB] } });
      expectOk(await images.plan(["a", "b", "c", "d"]));
      w.renders.state.hold = true;
      const runs = ["a", "b"].map((id) => images.generate(id));
      await until("b waits", () => w.asked("b"));
      vi.advanceTimersByTime(40_000);
      runs.push(images.generate("c"));
      await until("c waits", () => w.asked("c"));
      w.renders.letOneGo();
      await until("b renders", () => w.renders.started.length === 2);
      vi.advanceTimersByTime(20_000);
      expect(w.warnings).toEqual([]);
      runs.push(images.generate("d"));
      await until("d waits", () => w.asked("d"));
      vi.advanceTimersByTime(40_000);
      expect(w.warnings).toMatchObject([{ fields: { mediaId: "c", waitedSeconds: 60 } }]);
      w.renders.letOneGo();
      await until("c renders", () => w.renders.started.length === 3);
      vi.advanceTimersByTime(59_999);
      expect(w.warnings).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(w.warnings.slice(1)).toMatchObject([{ fields: { mediaId: "d", waitedSeconds: 100 } }]);
      w.renders.letGo();
      for (const done of await Promise.all(runs)) expectOk(done);
      await images.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("images/default: steps and the limit", () => {
  function ctx(kind: TriggerKind, id: string) {
    return createContext({ trigger: { kind, name: "t" }, params: { id } });
  }

  it.each(["generate", "refresh", "retryFailed"] as const)(
    "images.%s from an HTTP trigger does not wait, from an event or cron trigger it does",
    async (name) => {
      const w = await world(["a", "b", "c", "d"]);
      const images = await w.open();
      await rendered(w, images, ["a", "c", "d"]);
      for (const id of ["a", "c", "d"])
        for (const row of await w.rows(id))
          expectOk(
            await w.db.updateOne<Variant>(VARIANTS, row.id, { state: name === "generate" ? "pending" : "failed" }),
          );
      const { run } = await busyWith(w, images, "b");
      const step = boundaryCast<Record<string, Step>>(module.steps!(images), "host")[name]!;
      const answered: string[] = [];
      const waiting = (["event", "cron"] as const).map((kind, i) =>
        step(ctx(kind, ["c", "d"][i]!)).then((done) => {
          answered.push(kind);
          return done;
        }),
      );
      expectOk(await step(ctx("http", "a")));
      expect(answered).toEqual([]);
      expect(w.renders.started).toEqual(["b/thumb"]);
      w.renders.letGo();
      await run;
      for (const done of await Promise.all(waiting)) expectOk(done);
      await whenIdle(images);
      for (const id of ["a", "c", "d"]) expect(await w.states(id), id).toEqual(["done", "done"]);
      await images.close();
    },
  );

  function manifest(triggers: Manifest["triggers"]): Manifest {
    const step = (name: string) => ({
      spec: name,
      name,
      module: "images/default",
      description: { summary: "", reads: [], writes: [] },
    });
    return {
      core: { version: "0.0.0" },
      contracts: [],
      modules: [],
      steps: [],
      pipelines: [
        { name: "serveImageVariant", steps: [step("images.serve")] },
        { name: "resumeImages", steps: [step("images.resume")] },
      ],
      triggers,
      warnings: [],
    };
  }

  async function warningsWith(triggers: Manifest["triggers"]): Promise<ModuleWarningInput[]> {
    const w = await world([]);
    const images = await w.open();
    const warnings: ModuleWarningInput[] = [];
    const kestrel: AttachContext = {
      describe: () => manifest(triggers),
      observe: () => () => {},
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
      warn: (warning) => warnings.push(warning),
    };
    images.attach(kestrel);
    await images.close();
    return warnings;
  }

  it("the start warns when no trigger runs images.resume, and only then", async () => {
    const none = { http: [], events: [], crons: [] };
    expect(await warningsWith(none)).toEqual([
      {
        check: "resume-without-trigger",
        message:
          "no trigger runs images.resume; a render left waiting when the process stops, such as that of a saved crop, is not made up for until images.generate runs for its item again",
        hint: "run images.resume on a cron, such as */5 * * * *",
      },
    ]);
    expect(
      await warningsWith({
        ...none,
        crons: boundaryCast<Manifest["triggers"]["crons"]>([{ cron: "*/5 * * * *", pipeline: "resumeImages" }], "host"),
      }),
    ).toEqual([]);
  });
});

describe("images/default: many operations at once under the limit", () => {
  function random(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
  }

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "end without a deadlock, a lost crop or a render too many (seed %i)",
    async (seed) => {
      const next = random(seed);
      const ids = ["a", "b", "c", "d"];
      const w = await world(ids);
      const renderConcurrency = 1 + (seed % 2);
      const active = [0, 0];
      const most = [0, 0];
      const instances = await Promise.all(
        [0, 1].map((n) =>
          w.open({
            config: { renderConcurrency },
            render: async (...args) => {
              active[n]! += 1;
              most[n] = Math.max(most[n]!, active[n]!);
              try {
                return await w.renders.render(...args);
              } finally {
                active[n]! -= 1;
              }
            },
          }),
        ),
      );
      const operate = async (): Promise<void> => {
        const images = instances[Math.floor(next() * 2)]!;
        const id = ids[Math.floor(next() * ids.length)]!;
        const framing = { focus: { x: Math.floor(next() * 9) / 10, y: 0, w: 0.1, h: 0.1 } };
        const which = Math.floor(next() * 8);
        if (which === 0) expectOk(await images.generate(id));
        else if (which === 1) expectOk(await images.refresh(id));
        else if (which === 2) expectOk(await images.hide([id]));
        else if (which === 3) expectOk(await images.show([id]));
        else if (which === 4) expectOk(await images.syncPublic());
        else if (which === 5) expectOk(await images.resume());
        else {
          const framed = await images.setFraming(id, framing);
          if (framed.ok) expectOk(await images.generate(id, FROM_REQUEST));
        }
      };
      await Promise.all(
        Array.from({ length: 40 }, async () => {
          for (let i = Math.floor(next() * 30); i > 0; i -= 1) await tick();
          await operate();
        }),
      );
      for (const images of instances) await whenIdle(images);
      for (let pass = 0; pass < 3; pass += 1) {
        w.clock.now += STALE + 1;
        expectOk(await instances[0]!.resume());
        for (const images of instances) await whenIdle(images);
      }
      expect(Math.max(...most)).toBeLessThanOrEqual(renderConcurrency);
      for (const id of ids) {
        expectOk(await instances[0]!.show([id]));
        const counts = expectOk(await instances[0]!.variantCounts([id])).get(id);
        expect(counts, id).toEqual({ done: 2, pending: 0, error: 0, failed: 0 });
        expect(await w.item(id), id).toMatchObject({ writer: "", request: "" });
        for (const row of await w.rows(id))
          expect(w.blobs.blobs.get(`site/media/${id}/variants/${row.size}.webp`), `${id}/${row.size}`).toEqual(
            w.blobs.blobs.get(row.key),
          );
      }
      for (const images of instances) await images.close();
    },
  );
});
