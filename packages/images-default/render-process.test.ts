import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { ITEMS, VARIANTS, createImages, whenIdle, type Config, type Images, type ItemLease, type Variant } from "./impl.ts";
import { configSchema } from "./module.ts";
import { RENDER_ENVIRONMENT, startRenderProcesses } from "./renderProcess.ts";
import type { Size } from "./sizes.ts";

const FIXTURE = fileURLToPath(new URL("./renderChild.fixture.ts", import.meta.url));
const PARENT = fileURLToPath(new URL("./renderParent.fixture.ts", import.meta.url));
const linux = process.platform === "linux";

const size = (name: string, width = 64): Size => ({ name, width, fit: "inside", format: "webp", quality: 82 });
const THUMB = size("thumb");
const SMALL = size("small", 96);
const SQUARE: Size = { name: "square", width: 80, height: 80, fit: "cover", format: "webp", quality: 82 };

type MemoryBlobs = Blobstore & { blobs: Map<string, Uint8Array> };

function memoryBlobs(): MemoryBlobs {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(key, data) { blobs.set(key, data); return ok(); },
    async get(key) { return ok(blobs.get(key) ?? null); },
    async remove(key) { blobs.delete(key); return ok(); },
    async move(from, to) { const b = blobs.get(from); if (!b) return err(failure("NOT_FOUND", `${from} not found`)); blobs.set(to, b); blobs.delete(from); return ok(); },
    async list(prefix) { return ok([...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))); },
  };
}

function statOf(pid: number): { parent: number; state: string } | null {
  try {
    const [state, parent] = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
    return { parent: Number(parent), state: state! };
  } catch {
    return null;
  }
}

function childrenOf(parent: number): number[] {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => statOf(pid)?.parent === parent);
}

function renderChildren(parent = process.pid): number[] {
  return childrenOf(parent).filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("renderChild");
    } catch {
      return false;
    }
  });
}

async function until(what: string, reached: () => boolean | Promise<boolean>, limitMs = 10_000): Promise<void> {
  const end = performance.now() + limitMs;
  while (performance.now() < end) {
    if (await reached()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`never reached: ${what}`);
}

const marks: string[] = [];

function mark(what: string): void {
  const file = join(tmpdir(), `kestrel-render-${process.pid}-${what}`);
  writeFileSync(file, "");
  marks.push(file);
}

function picture(background: string, width = 400, height = 300): Promise<Uint8Array> {
  return sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();
}

const opened: Images[] = [];

afterEach(async () => {
  for (const images of opened.splice(0)) await images.close();
  for (const file of marks.splice(0)) rmSync(file, { force: true });
  if (linux) expect(renderChildren()).toEqual([]);
});

function configOf(input: Record<string, unknown>): Config {
  const { storageMigrations, ...config } = configSchema.parse(input);
  expect(storageMigrations).toBe("check");
  return config;
}

interface Options {
  sizes?: Size[];
  config?: Partial<Config>;
  file?: string;
  db?: Persistence;
  isolation?: Config["isolation"];
}

async function world(pictures: Record<string, Uint8Array>, { sizes = [THUMB, SMALL], config = {}, file, db = createFakePersistence(), isolation = { process: true } }: Options = {}) {
  const blobs = memoryBlobs();
  const media = createFakeMedia();
  const clock = { now: 1000 };
  const errors: string[] = [];
  const logger: Logger = { step() {}, info() {}, error: (message) => { errors.push(message); } };
  for (const [id, data] of Object.entries(pictures)) media.add({ id, contentType: "image/jpeg", data, filename: "photo.jpg", createdAt: 1000 });
  const defaults = configOf({ sizes, publicCopy: { prefix: "site/" } });
  const images = await createImages({ ...defaults, isolation, ...config }, { blobs, db, media, logger, ...(file === undefined ? {} : { renderFile: file }) }, () => clock.now);
  opened.push(images);
  const rows = async (id: string): Promise<Map<string, Variant>> => new Map(expectOk(await db.findMany<Variant>(VARIANTS, { mediaId: id })).items.map((row) => [row.size, row]));
  return { images, blobs, db, media, clock, errors, rows };
}

const isolated = (options: Options = {}): Options => ({ file: FIXTURE, ...options });

describe("images/default isolation.process: the pictures", () => {
  it("are byte for byte those rendered without it", async () => {
    const plain = sharp({ create: { width: 900, height: 700, channels: 3, background: "#aa5500" } });
    const pictures = {
      baseline: await plain.clone().jpeg().toBuffer(),
      progressive: await plain.clone().jpeg({ progressive: true }).toBuffer(),
      turned: await plain.clone().withMetadata({ orientation: 6 }).jpeg().toBuffer(),
    };
    const sizes = [THUMB, SQUARE, size("large", 700)];
    const outputs = [];
    for (const isolation of [{ process: true }, undefined]) {
      const w = await world(pictures, { sizes, config: isolation === undefined ? { isolation: undefined } : { isolation } });
      for (const id of Object.keys(pictures)) {
        expectOk(await w.images.setFraming(id, { focus: { x: 0, y: 0, w: 0.2, h: 0.2 } }));
        expectOk(await w.images.generate(id));
      }
      outputs.push([...w.blobs.blobs].sort(([a], [b]) => a.localeCompare(b)).map(([key, data]) => [key, Buffer.from(data).toString("base64")]));
    }
    expect(outputs[0]).toHaveLength(18);
    expect(outputs[0]).toEqual(outputs[1]);
  });

  it("never carry the picture of another item, also while processes end in between", async () => {
    const colours: Record<string, [number, number, number]> = { a: [250, 0, 0], b: [0, 250, 0], c: [0, 0, 250], d: [250, 250, 0], e: [0, 250, 250], f: [250, 0, 250] };
    const pictures = Object.fromEntries(await Promise.all(Object.entries(colours).map(async ([id, [r, g, b]]) => [id, await picture(`rgb(${r},${g},${b})`)] as const)));
    const w = await world(pictures, isolated({ sizes: [THUMB, SMALL, SQUARE], config: { renderConcurrency: 3, maxAttempts: 50 } }));
    for (let round = 0; round < 4; round += 1) {
      mark("render");
      await Promise.all(Object.keys(colours).map(async (id) => expectOk(await w.images.generate(id))));
      for (const id of Object.keys(colours)) expectOk(await w.images.setFraming(id, { focus: { x: round / 5, y: 0, w: 0.1, h: 0.1 } }));
    }
    for (const id of Object.keys(colours)) expectOk(await w.images.generate(id));
    for (const [id, colour] of Object.entries(colours)) {
      for (const row of (await w.rows(id)).values()) {
        expect(row.state, `${id}/${row.size}`).toBe("done");
        const { channels } = await sharp(w.blobs.blobs.get(row.key)).stats();
        colour.forEach((value, i) => expect(Math.abs(channels[i]!.mean - value), `${id}/${row.size}`).toBeLessThan(12));
      }
    }
  });
});

describe("images/default isolation.process: a process that ends during a render", () => {
  it.each([
    ["aborts", "abort", /ended by SIGABRT/],
    ["is killed", "killed", /ended by SIGKILL/],
    ["exits", "exit", /exit code 0/],
  ])("fails that variant and nothing else when it %s", async (_how, name, message) => {
    const w = await world({ a: await picture("#336699"), b: await picture("#996633") }, isolated({ sizes: [THUMB, size(name, 80), SMALL] }));
    expectOk(await w.images.plan(["a"]));
    expectOk(await w.images.generate("a"));
    const rows = await w.rows("a");
    expect([rows.get("thumb")!.state, rows.get("small")!.state]).toEqual(["done", "done"]);
    expect(rows.get(name)).toMatchObject({ state: "error", attempts: 1, errorCode: "render-crashed" });
    expect(rows.get(name)!.error).toMatch(message);
    expectOk(await w.images.plan(["b"]));
    expectOk(await w.images.generate("b"));
    expect((await w.rows("b")).get("thumb")!.state).toBe("done");
  });

  it("renders the variant at the next attempt", async () => {
    const w = await world({ a: await picture("#336699") }, isolated());
    expectOk(await w.images.plan(["a"]));
    mark("render");
    expectOk(await w.images.generate("a"));
    expect([...(await w.rows("a")).values()].map((row) => row.state).sort()).toEqual(["done", "error"]);
    expectOk(await w.images.generate("a"));
    expect([...(await w.rows("a")).values()].map((row) => row.state)).toEqual(["done", "done"]);
  });

  it("goes on per size from the original when it ends while it decodes for all sizes", async () => {
    const w = await world({ a: await picture("#336699") }, isolated());
    expectOk(await w.images.plan(["a"]));
    mark("decode");
    expectOk(await w.images.generate("a"));
    expect((await w.rows("a")).get("thumb")).toMatchObject({ state: "error", attempts: 1, errorCode: "render-crashed" });
    expect((await w.rows("a")).get("small")).toMatchObject({ state: "done", attempts: 1 });
  });

  it("gives up after maxAttempts and leaves the path to the original", async () => {
    const w = await world({ a: await picture("#336699") }, isolated({ sizes: [size("abort")], config: { maxAttempts: 2 } }));
    expectOk(await w.images.plan(["a"]));
    for (let i = 0; i < 3; i += 1) expectOk(await w.images.generate("a"));
    expect((await w.rows("a")).get("abort")).toMatchObject({ state: "failed", attempts: 2, errorCode: "render-crashed" });
    expect(expectOk(await w.images.read("a", "abort.webp"))).toMatchObject({ variant: "original" });
  });

  it("loses no crop that waits for its slot", async () => {
    const w = await world({ a: await picture("#336699"), b: await picture("#996633") }, isolated({ sizes: [SQUARE] }));
    expectOk(await w.images.generate("a"));
    expectOk(await w.images.plan(["b"]));
    mark("render");
    const running = w.images.generate("b");
    expectOk(await w.images.setFraming("a", { focus: { x: 0, y: 0, w: 0.1, h: 0.1 } }));
    expectOk(await w.images.generate("a", { fromRequest: true }));
    expectOk(await running);
    await whenIdle(w.images);
    expect((await w.rows("b")).get("square")).toMatchObject({ state: "error", errorCode: "render-crashed" });
    expect((await w.rows("a")).get("square")).toMatchObject({ state: "done", renderedCrop: "0,0,300,300" });
    expect(expectOk(await w.db.findOne<ItemLease>(ITEMS, { mediaId: "a" }))).toMatchObject({ writer: "", request: "" });
  });

  it.runIf(linux)("counts one that goes over memoryLimitMb as a failed attempt that names the limit", async () => {
    const w = await world({ a: await picture("#336699") }, isolated({ sizes: [size("greedy", 80), THUMB], isolation: { process: true, memoryLimitMb: 250 } }));
    expectOk(await w.images.plan(["a"]));
    expectOk(await w.images.generate("a"));
    expect((await w.rows("a")).get("greedy")).toMatchObject({ state: "error", attempts: 1, errorCode: "render-crashed", error: "the render process went over memoryLimitMb (250 MB)" });
    expect((await w.rows("a")).get("thumb")!.state).toBe("done");
  });
});

describe("images/default isolation.process: a render that runs past its time limit", () => {
  const LIMIT = 1500;

  it.each(["hang", "stuck"])("is ended with its process, and its slot is free at once (%s)", async (name) => {
    const w = await world({ a: await picture("#336699"), b: await picture("#996633") }, isolated({ sizes: [size(name, 80)], config: { renderTimeoutMs: LIMIT } }));
    expectOk(await w.images.plan(["a", "b"]));
    const running = w.images.generate("a");
    const waiting = w.images.generate("b");
    expectOk(await running);
    expect((await w.rows("a")).get(name)).toMatchObject({ state: "error", attempts: 1, errorCode: "render-timeout" });
    expectOk(await waiting);
    expect(w.errors.filter((message) => message.includes("still runs"))).toEqual([]);
  });

  it("is ended with its process also while it decodes for all sizes", async () => {
    const w = await world({ a: await picture("#336699"), b: await picture("#996633") }, isolated({ config: { renderTimeoutMs: LIMIT } }));
    expectOk(await w.images.plan(["a", "b"]));
    mark("decode-hangs");
    const running = w.images.generate("a");
    const waiting = w.images.generate("b");
    expectOk(await running);
    expect((await w.rows("a")).get("thumb")).toMatchObject({ state: "error", attempts: 1, errorCode: "render-timeout" });
    expect((await w.rows("a")).get("small")).toMatchObject({ state: "pending", attempts: 0 });
    expect(expectOk(await waiting).map((row) => row.state)).toEqual(["done", "done"]);
    expect(w.errors.filter((message) => message.includes("still runs"))).toEqual([]);
    if (linux) expect(renderChildren()).toHaveLength(1);
  });

  it("does not count the start of its process into the limit", async () => {
    const w = await world({ a: await picture("#336699") }, isolated({ sizes: [THUMB], config: { renderTimeoutMs: LIMIT } }));
    expectOk(await w.images.plan(["a"]));
    for (const pid of linux ? renderChildren() : []) process.kill(pid, "SIGKILL");
    mark("starts-late");
    expect(expectOk(await w.images.generate("a")).map((row) => [row.state, row.attempts])).toEqual([["done", 1]]);
  });
});

describe("images/default isolation.process: reading a header", () => {
  it("is tried again when the process ends over it", async () => {
    const w = await world({ a: await picture("#336699") }, isolated());
    mark("header");
    expectOk(await w.images.plan(["a"]));
    expect([...(await w.rows("a")).values()].map((row) => [row.state, row.originalWidth])).toEqual([["pending", 400], ["pending", 400]]);
  });

  it("answers an error the second time, and never records the picture as undecodable", async () => {
    const w = await world({ a: await picture("#336699") }, isolated());
    mark("header");
    mark("header-again");
    expect(expectErr(await w.images.plan(["a"]), "INTERNAL").message).toMatch(/header of media\/a could not be read: the render process was ended by SIGABRT/);
    expect((await w.rows("a")).size).toBe(0);
    expectOk(await w.images.plan(["a"]));
    expect((await w.rows("a")).size).toBe(2);
  });

  it("has the time limit of a render, and is tried again after it", async () => {
    const w = await world({ a: await picture("#336699") }, isolated({ config: { renderTimeoutMs: 700 } }));
    mark("header-hangs");
    expectOk(await w.images.plan(["a"]));
    expect([...(await w.rows("a")).values()].map((row) => row.state)).toEqual(["pending", "pending"]);
  });

  it("still finds a picture that cannot be decoded", async () => {
    const w = await world({ a: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]) });
    expectOk(await w.images.plan(["a"]));
    expect([...(await w.rows("a")).values()].map((row) => [row.state, row.errorCode])).toEqual([["failed", "undecodable"], ["failed", "undecodable"]]);
  });
});

describe.runIf(linux)("images/default isolation.process: what a process holds", () => {
  it("is no descriptor of the database, its -wal or its -shm, and only the listed environment variables", async () => {
    const dir = mkdtempSync(join(tmpdir(), "render-process-"));
    vi.stubEnv("SESSION_SECRET", "not for the renderer");
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");
    vi.stubEnv("MALLOC_ARENA_MAX", "2");
    const db = createPersistenceSqlite({ file: join(dir, "data.db") });
    try {
      const w = await world({ a: await picture("#336699") }, { db });
      expectOk(await w.images.generate("a"));
      const targets = (pid: number): string[] => readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
        try {
          return [readlinkSync(`/proc/${pid}/fd/${fd}`)];
        } catch {
          return [];
        }
      });
      const [pid, ...more] = renderChildren();
      expect(more).toEqual([]);
      expect(targets(process.pid).filter((target) => target.startsWith(dir)).sort()).toEqual(expect.arrayContaining([join(dir, "data.db"), join(dir, "data.db-shm"), join(dir, "data.db-wal")]));
      expect(targets(pid!).filter((target) => target.startsWith(dir))).toEqual([]);
      const names = readFileSync(`/proc/${pid!}/environ`, "utf8").split("\0").filter((entry) => entry !== "").map((entry) => entry.split("=")[0]!);
      expect(names).toContain("MALLOC_ARENA_MAX");
      expect(names.filter((name) => !(RENDER_ENVIRONMENT as readonly string[]).includes(name)).sort()).toEqual(["NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE"]);
      expect(readFileSync(`/proc/${pid!}/oom_score_adj`, "utf8").trim()).toBe("1000");
    } finally {
      vi.unstubAllEnvs();
      for (const images of opened.splice(0)) await images.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is the kernel's first choice from the moment it exists, also while it is still starting", async () => {
    mark("starts-late");
    const starting = startRenderProcesses({ decodeOnceMaxBytes: 0, headerLimitMs: 5000, file: FIXTURE });
    const [pid] = renderChildren();
    expect(readFileSync(`/proc/${pid!}/oom_score_adj`, "utf8").trim()).toBe("1000");
    expect(readFileSync("/proc/self/oom_score_adj", "utf8").trim()).not.toBe("1000");
    await (await starting).close();
  });

  it("is one picture at a time: as many processes as slots, and one more for headers", async () => {
    const ids = ["a", "b", "c", "d", "e"];
    const data = await picture("#336699");
    const w = await world(Object.fromEntries(ids.map((id) => [id, data])), { config: { renderConcurrency: 2 } });
    let most = 0;
    const watch = setInterval(() => {
      most = Math.max(most, renderChildren().length);
    }, 2);
    await Promise.all(ids.map(async (id) => {
      expectOk(await w.images.plan([id]));
      expectOk(await w.images.generate(id));
    }));
    clearInterval(watch);
    expect(most).toBeGreaterThanOrEqual(1);
    expect(most).toBeLessThanOrEqual(3);
  });
});

describe.runIf(linux)("images/default isolation.process: the end of a process", () => {
  it("comes with close(), which waits for the render under way, and leaves no zombie", async () => {
    const w = await world({ a: await picture("#336699", 3000, 2000) });
    expectOk(await w.images.plan(["a"]));
    const running = w.images.generate("a");
    await until("a process runs", () => renderChildren().length === 1);
    const [pid] = renderChildren();
    w.images.quiesce();
    await w.images.close();
    expectOk(await running);
    expect([...(await w.rows("a")).values()].map((row) => row.state)).toEqual(["done", "done"]);
    expect(statOf(pid!)).toBeNull();
  });

  it("does not come with a signal sent to the whole group", async () => {
    const w = await world({ a: await picture("#336699") });
    const [pid] = renderChildren();
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.kill(pid!, signal);
    expectOk(await w.images.generate("a"));
    expect(renderChildren()).toEqual([pid]);
  });

  it("costs no attempt while the process has no work", async () => {
    const w = await world({ a: await picture("#336699") });
    expectOk(await w.images.plan(["a"]));
    const [pid] = renderChildren();
    process.kill(pid!, "SIGKILL");
    expectOk(await w.images.generate("a"));
    expect([...(await w.rows("a")).values()].map((row) => [row.state, row.attempts])).toEqual([["done", 1], ["done", 1]]);
    expect(w.errors).toEqual([]);
    expect(statOf(pid!)).toBeNull();
  });

  it("comes after a while without work, and the next render starts another one", async () => {
    const processes = await startRenderProcesses({ decodeOnceMaxBytes: 0, headerLimitMs: 5000, idleLimitMs: 100 });
    const [pid] = renderChildren();
    await until("the process ended", () => statOf(pid!) === null);
    expect(await processes.header(await picture("#336699"), 1_000_000)).toEqual({ width: 400, height: 300 });
    expect(renderChildren()).toHaveLength(1);
    await processes.close();
    expect(renderChildren()).toEqual([]);
    await expect(processes.header(await picture("#336699"), 1_000_000)).rejects.toThrow(/shutting down/);
  });

  it("is waited for by close() also when nothing else keeps the server running, so what follows still happens", async () => {
    const server = spawn(process.execPath, [PARENT, "", "thumb", "close"], { stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    server.stdout.on("data", (data: Buffer) => { output += data.toString(); });
    const code = await new Promise((resolve) => server.on("close", resolve));
    expect([output, code]).toEqual(["closed\n", 0]);
  });

  it.each([
    ["is killed", "", "thumb", "SIGKILL"],
    ["is killed while a render hangs", FIXTURE, "hang", "SIGKILL"],
    ["crashes", FIXTURE, "hang", "throw"],
    ["exits", FIXTURE, "hang", "exit"],
  ])("comes soon after the server %s", async (_how, file, name, ending) => {
    const server = spawn(process.execPath, [PARENT, file, name, ending], { stdio: ["ignore", "pipe", "ignore"] });
    const gone = new Promise<void>((resolve) => server.on("exit", () => resolve()));
    let pids: number[] = [];
    await new Promise<void>((resolve) => server.stdout.once("data", () => {
      pids = renderChildren(server.pid);
      if (ending === "SIGKILL") server.kill("SIGKILL");
      resolve();
    }));
    await gone;
    expect(pids).toHaveLength(1);
    await until("the render process ended", () => ["Z", undefined].includes(statOf(pids[0]!)?.state), 3000);
  });
});

describe("images/default isolation.process: the decoded pixels", () => {
  it("are freed when a picture is done, so the next one in the same process is decoded once as well", async () => {
    const processes = await startRenderProcesses({ decodeOnceMaxBytes: 400 * 300 * 3, headerLimitMs: 5000 });
    try {
      const decoded: boolean[] = [];
      for (const colour of ["#336699", "#996633", "#669933"]) {
        const session = await processes.open(await picture(colour), { decodeOnce: true, signal: new AbortController().signal, started: () => {} });
        decoded.push(session.decoded);
        session.close();
      }
      expect(decoded).toEqual([true, true, true]);
      if (linux) expect(renderChildren()).toHaveLength(1);
    } finally {
      await processes.close();
    }
  });
});

describe("images/default isolation.process at the start", () => {
  it("fails with the path when the file of the process is missing", async () => {
    await expect(world({}, { file: "/nowhere/renderChild.js" })).rejects.toThrow(/isolation\.process is on, but the file of the render process is missing: \/nowhere\/renderChild\.js .*bundler/);
  });

  it("fails with the reason when the process does not start", async () => {
    mark("start");
    await expect(world({}, isolated())).rejects.toThrow(/the render process does not start: the render process ended with exit code 7; its file is .*renderChild\.fixture\.ts/);
  });

  it("refuses a renderer that is passed in", async () => {
    const config = configOf({ isolation: { process: true } });
    const render = (): never => { throw new Error("unused"); };
    await expect(createImages(config, { blobs: memoryBlobs(), db: createFakePersistence(), media: createFakeMedia(), logger: { step() {}, info() {}, error() {} }, render })).rejects.toThrow(/passed in cannot run in another process/);
  });

  it.each([[undefined], [{ process: false }]])("starts no process and does not load its code with isolation %j", async (isolation) => {
    vi.resetModules();
    const loaded: string[] = [];
    vi.doMock("./renderProcess.ts", () => {
      loaded.push("renderProcess");
      return {};
    });
    try {
      const fresh = await import("./impl.ts");
      const config = configOf({ sizes: [THUMB], ...(isolation === undefined ? {} : { isolation }) });
      const media = createFakeMedia();
      media.add({ id: "a", contentType: "image/jpeg", data: await picture("#336699"), filename: "a.jpg", createdAt: 1 });
      const images = await fresh.createImages(config, { blobs: memoryBlobs(), db: createFakePersistence(), media, logger: { step() {}, info() {}, error() {} } });
      expect(expectOk(await images.generate("a")).map((row) => row.state)).toEqual(["done"]);
      if (linux) expect(renderChildren()).toEqual([]);
      await images.close();
      expect(loaded).toEqual([]);
    } finally {
      vi.doUnmock("./renderProcess.ts");
      vi.resetModules();
    }
  });
});
