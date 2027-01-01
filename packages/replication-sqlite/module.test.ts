import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { acquireInstanceLock } from "@michaelthielemann/kestrel-contracts/helpers/instance-lock";
import { endForeignLocks, holdForeignLock } from "@michaelthielemann/kestrel-contracts/testing/foreignLock";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Step } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Manifest, RunEndEvent, RunObserver } from "@michaelthielemann/kestrel";
import type { Deps, Introspection } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { failure, isKestrelBootError } from "@michaelthielemann/kestrel/errors";
import { instanceLockFile, type InstanceLock } from "@michaelthielemann/kestrel/instanceLock";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import {
  checksumDocument,
  checksumKey,
  REPLICATION_NOTE_SCHEMA,
  restoreFromBlobs,
  snapshotTime,
  type Replication,
} from "./impl.ts";
import module, { configSchema, REPLICATION_NOTE_CODES } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

function fakeBlobs(): Blobstore & { blobs: Map<string, { data: Uint8Array; contentType: string }> } {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    blobs,
    async put(k, data, options) {
      blobs.set(k, { data: new Uint8Array(data), contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(k) {
      return ok(blobs.get(k)?.data ?? null);
    },
    async remove(k) {
      blobs.delete(k);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(p) {
      return ok([...blobs].filter(([k]) => k.startsWith(p)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
}

function moduleDeps(blobs: Blobstore, root: string, bootStartedAt?: number, logger: Logger = silentLogger): Deps {
  return {
    ...(bootStartedAt === undefined ? {} : { bootStartedAt }),
    get<T>(contract: Contract<T>): T {
      if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(blobs, "host");
    },
    find: <T>(): T | undefined => undefined,
    logger,
    root,
    eventTriggers: [],
  };
}

const dirs: string[] = [];
const open: Replication[] = [];
afterEach(() => {
  for (const r of open.splice(0)) r.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function boot(): Promise<{ instance: Replication; blobs: ReturnType<typeof fakeBlobs> }> {
  const dir = tempDir("kestrel-repl-mod-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  app.prepare("INSERT INTO t (v) VALUES ('x')").run();
  app.close();
  const blobs = fakeBlobs();
  const config = configSchema.parse({ siteId: "test-site", file, restoreOnStart: false });
  const instance = boundaryCast<Replication>(await module.setup(config, moduleDeps(blobs, dir)), "host");
  open.push(instance);
  return { instance, blobs };
}

describe("replication/sqlite module via runPipeline", () => {
  it("sync ships the current state as a first snapshot", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "sync", steps: ["replication.sync"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toMatchObject({ generation: expect.any(String) as unknown });
  });

  it("snapshot starts a new generation", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "snapshot", steps: ["replication.snapshot"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toMatchObject({ generation: expect.any(String) as unknown });
  });

  it("listPoints reports the restore points written by snapshot", async () => {
    const { instance } = await boot();
    const snapshot = definePipeline({ name: "snapshot", steps: ["replication.snapshot"] });
    await runPipeline(snapshot, {}, { modules: [{ module, instance }] });
    const pipeline = definePipeline({ name: "listPoints", steps: ["replication.listPoints"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(boundaryCast<unknown[]>(result.result, "host").length).toBeGreaterThan(0);
  });

  it("readStatus reports replication status", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "readStatus", steps: ["replication.readStatus"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toMatchObject({ walBytes: expect.any(Number) as unknown, note: null });
  });

  it("readStatus carries the health note, here a prepared restore", async () => {
    const { instance } = await boot();
    const snapshot = definePipeline({ name: "snapshot", steps: ["replication.snapshot"] });
    await runPipeline(snapshot, {}, { modules: [{ module, instance }] });
    const prepare = definePipeline({ name: "prepareRestore", steps: ["replication.prepareRestore"] });
    await runPipeline(prepare, { body: {} }, { modules: [{ module, instance }] });
    const pipeline = definePipeline({ name: "readStatus", steps: ["replication.readStatus"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    const health = module.health?.(instance);
    expect(health?.ok === true ? health.note : undefined).toEqual(expect.stringContaining("a restore is prepared"));
    expect(result.result).toMatchObject({ note: health?.ok === true ? health.note : undefined });
  });

  it("prepareRestore rebuilds the database at the latest point after a snapshot", async () => {
    const { instance } = await boot();
    const snapshot = definePipeline({ name: "snapshot", steps: ["replication.snapshot"] });
    await runPipeline(snapshot, {}, { modules: [{ module, instance }] });
    const pipeline = definePipeline({ name: "prepareRestore", steps: ["replication.prepareRestore"] });
    const result = await runPipeline(pipeline, { body: {} }, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toMatchObject({ restartRequired: true });
  });

  it("prepareRestore rejects a non-string generation as VALIDATION before the step runs", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "prepareRestore-invalid", steps: ["replication.prepareRestore"] });
    const result = await runPipeline(pipeline, { body: { generation: 42 } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });

  it("prepareRestore rejects an unknown body key as VALIDATION", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "prepareRestore-extra-key", steps: ["replication.prepareRestore"] });
    const result = await runPipeline(pipeline, { body: { nope: true } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });
});

function writeResult(result: unknown): Step {
  return async (ctx) => ok({ ...ctx, result });
}

describe("replication/sqlite checkRestored", () => {
  async function start(
    file: string,
    dir: string,
    blobs: Blobstore,
  ): Promise<{ instance: Replication; bootStartedAt: number }> {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const bootStartedAt = Date.now();
    const instance = boundaryCast<Replication>(
      await module.setup(
        configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }),
        moduleDeps(blobs, dir, bootStartedAt),
      ),
      "host",
    );
    return { instance, bootStartedAt };
  }

  async function restoredAt(instance: Replication): Promise<unknown> {
    const run = await runPipeline(
      definePipeline({ name: "checkRestored", steps: ["replication.checkRestored"] }),
      {},
      { modules: [{ module, instance }] },
    );
    expect(run.status).toBe(200);
    return boundaryCast<Record<string, unknown>>(run.result, "host")._databaseRestoredAt;
  }

  it("answers the start of the boot that applied a prepared restore, in that boot and every later one, and null for a rebuild of a missing file", async () => {
    const dir = tempDir("kestrel-repl-restored-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const app = new DatabaseSync(file);
    app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    app.close();
    const blobs = fakeBlobs();
    const first = await start(file, dir, blobs);
    expect(await restoredAt(first.instance)).toBeNull();
    expect((await first.instance.snapshot()).ok).toBe(true);
    expect((await first.instance.prepareRestore({})).ok).toBe(true);
    first.instance.close();

    const restoring = await start(file, dir, blobs);
    expect(await restoredAt(restoring.instance)).toBe(restoring.bootStartedAt);
    restoring.instance.close();
    const later = await start(file, dir, blobs);
    expect(await restoredAt(later.instance)).toBe(restoring.bootStartedAt);
    later.instance.close();

    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
    const rebuilt = await start(file, dir, blobs);
    expect(await restoredAt(rebuilt.instance)).toBeNull();
    rebuilt.instance.close();
  });

  it("leaves a prepared restore whose record could not be written to the next start", async () => {
    const dir = tempDir("kestrel-repl-unrecorded-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const app = new DatabaseSync(file);
    app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    app.close();
    const blobs = fakeBlobs();
    const first = await start(file, dir, blobs);
    expect((await first.instance.snapshot()).ok).toBe(true);
    expect((await first.instance.prepareRestore({})).ok).toBe(true);
    first.instance.close();

    mkdirSync(join(`${file}.restored-at`, "blocked"), { recursive: true });
    await expect(start(file, dir, blobs)).rejects.toThrow();
    expect(existsSync(`${file}.restore`)).toBe(true);
    rmSync(`${file}.restored-at`, { recursive: true, force: true });
    const applied = await start(file, dir, blobs);
    expect(await restoredAt(applied.instance)).toBe(applied.bootStartedAt);
    applied.instance.close();
  });

  it("keeps the other members of the result", async () => {
    const { instance } = await boot();
    const run = await runPipeline(
      definePipeline({ name: "checkRestored", steps: ["test.earlier", "replication.checkRestored"] }),
      {},
      {
        modules: [{ module, instance }],
        steps: { "test.earlier": writeResult({ kept: 1 }) },
        writes: { "test.earlier": ["result"] },
      },
    );
    expect(run.result).toEqual({ kept: 1, _databaseRestoredAt: null });
  });
});

function freshDir(): string {
  const dir = tempDir("kestrel-repl-layout-");
  dirs.push(dir);
  return dir;
}

function image(rows: number): Uint8Array {
  const file = join(freshDir(), "image.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  for (let i = 0; i < rows; i++) db.prepare("INSERT INTO t (v) VALUES (?)").run(`placed-${i}`);
  db.close();
  return new Uint8Array(readFileSync(file));
}

function place(
  blobs: ReturnType<typeof fakeBlobs>,
  generation: string,
  rows: number,
  origin: { nonce?: string } | null,
): void {
  const data = image(rows);
  blobs.blobs.set(`replica/gen/${generation}/snapshot.db`, { data, contentType: "application/vnd.sqlite3" });
  blobs.blobs.set(checksumKey(`replica/gen/${generation}/snapshot.db`), {
    data: checksumDocument(data),
    contentType: "application/json",
  });
  if (origin)
    blobs.blobs.set(`replica/gen/${generation}/origin.json`, {
      data: new TextEncoder().encode(
        JSON.stringify({ kind: "restore", source: "backup-1", requestedAt: "2026-01-01T00:00:00Z", ...origin }),
      ),
      contentType: "application/json",
    });
}

function withMarker(blobs: ReturnType<typeof fakeBlobs>, siteId = "test-site"): void {
  blobs.blobs.set("replica/replica.json", {
    data: new TextEncoder().encode(JSON.stringify({ siteId })),
    contentType: "application/json",
  });
}

function readJson(blobs: ReturnType<typeof fakeBlobs>, key: string): unknown {
  const blob = blobs.blobs.get(key);
  if (!blob) throw new Error(`${key} is missing`);
  return JSON.parse(new TextDecoder().decode(blob.data));
}

function rowsIn(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n;
  } finally {
    db.close();
  }
}

function removeDatabase(file: string): void {
  for (const suffix of ["", "-wal", "-shm", ".restored-at"]) rmSync(`${file}${suffix}`, { force: true });
}

async function startOn(
  file: string,
  blobs: Blobstore,
  logger: Logger = silentLogger,
  extra: { siteId?: string } = {},
): Promise<{ instance: Replication; bootStartedAt: number }> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  const bootStartedAt = Date.now();
  const instance = boundaryCast<Replication>(
    await module.setup(
      configSchema.parse({ siteId: "test-site", file, restoreOnStart: true, ...extra }),
      moduleDeps(blobs, freshDir(), bootStartedAt, logger),
    ),
    "host",
  );
  return { instance, bootStartedAt };
}

async function databaseRestoredAt(instance: Replication): Promise<unknown> {
  const run = await runPipeline(
    definePipeline({ name: "checkRestored", steps: ["replication.checkRestored"] }),
    {},
    { modules: [{ module, instance }] },
  );
  expect(run.status).toBe(200);
  return boundaryCast<Record<string, unknown>>(run.result, "host")._databaseRestoredAt;
}

const sixGeneration = (stamp: string, order: number): string =>
  `${stamp}-${order.toString(16).padStart(12, "0")}${"5a".repeat(16)}`;

const stepModules: Record<string, string> = { replication: "replication/sqlite", backup: "backup/blobstore" };

const CORE_VERSION = "6.4.2";

function introspection(pipelines: readonly (readonly string[])[]): Introspection & {
  stepStart(runId: string, pipeline: string, step: string): void;
  runEnd(runId: string, outcome: RunEndEvent["outcome"]): void;
} {
  const observers = new Set<RunObserver>();
  const manifest: Pick<Manifest, "core" | "pipelines"> = {
    core: { version: CORE_VERSION },
    pipelines: pipelines.map((steps, i) => ({
      name: `pipeline-${i}`,
      steps: steps.map((name) => ({
        spec: name,
        name,
        module: stepModules[name.slice(0, name.indexOf("."))] ?? "test",
        description: {
          summary: name,
          reads: [],
          writes: name.endsWith(".checkRestored") ? ["result._databaseRestoredAt"] : [],
        },
      })),
    })),
  };
  return {
    describe: () => boundaryCast<Manifest>(manifest, "host"),
    observe(observer) {
      observers.add(observer);
      return () => observers.delete(observer);
    },
    health: () => ({ ok: true, restartRequired: false, modules: [] }),
    stepStart(runId, pipeline, step) {
      for (const observer of observers) observer.stepStart?.({ runId, pipeline, step, at: Date.now() });
    },
    runEnd(runId, outcome) {
      for (const observer of observers)
        observer.runEnd?.({
          runId,
          pipeline: "pipeline-0",
          trigger: { kind: "http", name: "test" },
          at: Date.now(),
          ms: 1,
          status: outcome === "ok" ? 200 : 500,
          outcome,
        });
    },
  };
}

async function checkRestoredRun(instance: Replication): Promise<{ runId: string; restoredAt: unknown }> {
  const run = await runPipeline(
    definePipeline({ name: "checkRestored", steps: ["replication.checkRestored"] }),
    {},
    { modules: [{ module, instance }] },
  );
  expect(run.status).toBe(200);
  return {
    runId: run.runId,
    restoredAt: boundaryCast<Record<string, unknown>>(run.result, "host")._databaseRestoredAt,
  };
}

function listingLate(
  blobs: ReturnType<typeof fakeBlobs>,
  hidden: readonly string[],
  listings: number,
): ReturnType<typeof fakeBlobs> & { lists: () => number } {
  let lists = 0;
  return {
    ...blobs,
    lists: () => lists,
    async list(prefix) {
      lists += 1;
      const listed = await blobs.list(prefix);
      if (!listed.ok || lists > listings) return listed;
      return ok(listed.value.filter((info) => !hidden.includes(info.key)));
    },
  };
}

function readsOf<B extends Blobstore>(blobs: B): B & { keys: string[] } {
  const keys: string[] = [];
  return {
    ...blobs,
    keys,
    async get(key) {
      keys.push(key);
      return blobs.get(key);
    },
  };
}

describe("replication/sqlite teardown seal", () => {
  it("ships the frames committed since the last sync and then seals the generation, with no prune or snapshot although both are due", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 0, 1));
    try {
      const dir = freshDir();
      const file = join(dir, "live.db");
      const app = new DatabaseSync(file);
      app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
      app.prepare("INSERT INTO t (v) VALUES ('x')").run();
      const blobs = fakeBlobs();
      const instance = boundaryCast<Replication>(
        await module.setup(
          configSchema.parse({
            siteId: "test-site",
            file,
            restoreOnStart: false,
            snapshotSeconds: 60,
            retentionSeconds: 60,
          }),
          moduleDeps(blobs, dir),
        ),
        "host",
      );
      const generation = (await instance.sync()).ok ? (await instance.status()).generation : null;
      if (generation === null) throw new Error("expected a generation after the first sync");
      place(blobs, "20251201T000000Z", 1, null);
      place(blobs, "20251202T000000Z", 1, null);
      for (let i = 0; i < 3; i++) app.prepare("INSERT INTO t (v) VALUES ('y')").run();
      app.close();
      vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 5));
      const before = new Set(blobs.blobs.keys());
      const written: string[] = [];
      const put = blobs.put.bind(blobs);
      blobs.put = async (key, data, options) => {
        written.push(key);
        return put(key, data, options);
      };

      await module.teardown!(instance);

      expect([...before].every((key) => blobs.blobs.has(key))).toBe(true);
      expect(written.filter((key) => key.endsWith("/snapshot.db"))).toEqual([]);
      expect(written.at(-1)).toBe(`replica/gen/${generation}/sealed.json`);
      expect(written.slice(0, -1).length).toBeGreaterThan(0);
      expect(written.slice(0, -1).every((key) => key.startsWith(`replica/gen/${generation}/wal/`))).toBe(true);
      const segments = [...blobs.blobs.keys()].filter(
        (key) => key.startsWith(`replica/gen/${generation}/wal/`) && key.endsWith(".wal"),
      ).length;
      expect(readJson(blobs, `replica/gen/${generation}/sealed.json`)).toEqual({
        lineage: expect.any(Number) as unknown,
        lastFrame: expect.any(Number) as unknown,
        segments,
        at: Date.UTC(2026, 0, 1, 0, 5),
      });
      const out = join(dir, "restored.db");
      expect((await restoreFromBlobs(blobs, "replica/", { generation }, out)).ok).toBe(true);
      expect(rowsIn(out)).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the core version of the app it is attached to in sealed.json, and none when teardown comes before attach", async () => {
    for (const attached of [true, false]) {
      const { instance, blobs } = await boot();
      if (attached) module.attach!(instance, introspection([]));
      const synced = await instance.sync();
      if (!synced.ok) throw new Error("expected a sync");
      const generation = synced.value.generation;
      await module.teardown!(instance);
      open.splice(open.indexOf(instance), 1);
      const seal = readJson(blobs, `replica/gen/${generation}/sealed.json`);
      if (attached) expect(seal).toMatchObject({ kestrelVersion: CORE_VERSION });
      else expect(seal).not.toHaveProperty("kestrelVersion");
    }
  });

  it("leaves no sealed.json behind when the process ends without teardown", async () => {
    const { instance, blobs } = await boot();
    expect((await instance.sync()).ok).toBe(true);
    instance.close();
    open.splice(0);
    expect([...blobs.blobs.keys()].filter((key) => key.endsWith("/sealed.json"))).toEqual([]);
  });
});

describe("replication/sqlite restore from a placed generation", () => {
  it("reports a restore from a generation placed with origin.json and acknowledges it with applied.json naming the generation and nonce once a sync followed the run that read the report", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 1, null);
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const { instance, bootStartedAt } = await startOn(file, blobs);
    open.push(instance);
    const kestrel = introspection([["replication.checkRestored", "test.render"]]);
    module.attach!(instance, kestrel);
    expect(rowsIn(file)).toBe(2);
    const run = await checkRestoredRun(instance);
    expect(run.restoredAt).toBe(bootStartedAt);
    expect((await instance.sync()).ok).toBe(true);
    expect(blobs.blobs.has("replica/gen/20260102T000000Z/applied.json")).toBe(false);

    kestrel.runEnd(run.runId, "ok");
    const synced = await instance.sync();
    if (!synced.ok) throw new Error("expected a sync");
    const applied = {
      generation: "20260102T000000Z",
      nonce: "nonce-1",
      restoredAt: bootStartedAt,
      kestrelVersion: CORE_VERSION,
    };
    expect(readJson(blobs, "replica/gen/20260102T000000Z/applied.json")).toEqual(applied);
    expect(readJson(blobs, `replica/gen/${synced.value.generation}/origin.json`)).toMatchObject({ nonce: "nonce-1" });
    expect(readJson(blobs, `replica/gen/${synced.value.generation}/applied.json`)).toEqual(applied);
    expect(JSON.parse(readFileSync(`${file}.restored-at`, "utf8"))).toEqual({
      restoredAtBootStartedAt: bootStartedAt,
      reported: true,
    });
  });

  it("leaves the restore from a placed generation reported to the next start when the process stops before a run handled the report", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const first = await startOn(file, blobs);
    module.attach!(first.instance, introspection([["replication.checkRestored"]]));
    expect((await first.instance.sync()).ok).toBe(true);
    first.instance.close();
    expect([...blobs.blobs.keys()].filter((key) => key.endsWith("/applied.json"))).toEqual([]);

    removeDatabase(file);
    const second = await startOn(file, blobs);
    open.push(second.instance);
    expect(rowsIn(file)).toBe(2);
    expect(await databaseRestoredAt(second.instance)).toBe(second.bootStartedAt);
  });

  it("leaves the restore from a placed generation reported to the next start on an empty disk when the process stops while its first sync writes a generation", async () => {
    for (const stopsAt of ["origin.json", "snapshot.db"]) {
      const file = join(freshDir(), "live.db");
      const blobs = fakeBlobs();
      place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
      const stopping: Blobstore = {
        ...blobs,
        async put(key, data, options) {
          if (key.endsWith(`/${stopsAt}`)) throw new Error("process stopped");
          return blobs.put(key, data, options);
        },
      };
      const first = await startOn(file, stopping);
      await expect(first.instance.sync()).rejects.toThrow("process stopped");
      first.instance.close();

      removeDatabase(file);
      const second = await startOn(file, blobs);
      open.push(second.instance);
      expect(rowsIn(file)).toBe(2);
      expect(await databaseRestoredAt(second.instance)).toBe(second.bootStartedAt);
    }
  });

  it("leaves the restore from a placed generation reported to the next start when teardown seals a first snapshot of what the process committed before the report was handled", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const first = await startOn(file, blobs);
    const app = new DatabaseSync(file);
    app.prepare("INSERT INTO t (v) VALUES ('migrated')").run();
    app.close();
    await module.teardown!(first.instance);
    expect([...blobs.blobs.keys()].filter((key) => key.endsWith("/sealed.json"))).toHaveLength(1);

    removeDatabase(file);
    const second = await startOn(file, blobs);
    open.push(second.instance);
    expect(rowsIn(file)).toBe(3);
    expect(await databaseRestoredAt(second.instance)).toBe(second.bootStartedAt);
  });

  it("does not acknowledge the restore while the run that read the report failed", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const first = await startOn(file, blobs);
    const kestrel = introspection([["replication.checkRestored", "test.render"]]);
    module.attach!(first.instance, kestrel);
    kestrel.runEnd((await checkRestoredRun(first.instance)).runId, "fail");
    expect((await first.instance.sync()).ok).toBe(true);
    first.instance.close();
    expect([...blobs.blobs.keys()].filter((key) => key.endsWith("/applied.json"))).toEqual([]);

    removeDatabase(file);
    const second = await startOn(file, blobs);
    open.push(second.instance);
    expect(await databaseRestoredAt(second.instance)).toBe(second.bootStartedAt);
  });

  it("acknowledges the restore only after a run through backup.checkRestored when that step reads the report instead", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const { instance, bootStartedAt } = await startOn(file, blobs);
    open.push(instance);
    const kestrel = introspection([["backup.checkRestored", "delivery.checkBuild"], ["test.other"]]);
    module.attach!(instance, kestrel);
    kestrel.stepStart("other-run", "pipeline-1", "test.other");
    kestrel.runEnd("other-run", "ok");
    expect((await instance.sync()).ok).toBe(true);
    expect(blobs.blobs.has("replica/gen/20260102T000000Z/applied.json")).toBe(false);

    kestrel.stepStart("boot-run", "pipeline-0", "backup.checkRestored");
    kestrel.runEnd("boot-run", "ok");
    expect((await instance.sync()).ok).toBe(true);
    expect(readJson(blobs, "replica/gen/20260102T000000Z/applied.json")).toEqual({
      generation: "20260102T000000Z",
      nonce: "nonce-1",
      restoredAt: bootStartedAt,
      kestrelVersion: CORE_VERSION,
    });
  });

  it("acknowledges the restore at the first sync when no pipeline reads the report", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const { instance, bootStartedAt } = await startOn(file, blobs);
    open.push(instance);
    module.attach!(instance, introspection([["replication.sync"]]));
    expect((await instance.sync()).ok).toBe(true);
    expect(readJson(blobs, "replica/gen/20260102T000000Z/applied.json")).toEqual({
      generation: "20260102T000000Z",
      nonce: "nonce-1",
      restoredAt: bootStartedAt,
      kestrelVersion: CORE_VERSION,
    });
  });

  it("acknowledges the restore in a later start on the same file when the start that restored it stopped first", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const first = await startOn(file, blobs);
    first.instance.close();

    const second = await startOn(file, blobs);
    open.push(second.instance);
    expect(await databaseRestoredAt(second.instance)).toBe(first.bootStartedAt);
    module.attach!(second.instance, introspection([]));
    expect((await second.instance.sync()).ok).toBe(true);
    expect(readJson(blobs, "replica/gen/20260102T000000Z/applied.json")).toEqual({
      generation: "20260102T000000Z",
      nonce: "nonce-1",
      restoredAt: first.bootStartedAt,
      kestrelVersion: CORE_VERSION,
    });
    expect(JSON.parse(readFileSync(`${file}.restored-at`, "utf8"))).toEqual({
      restoredAtBootStartedAt: first.bootStartedAt,
      reported: true,
    });
  });

  it("reports the placed generation again only while no applied.json acknowledges it", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const first = await startOn(file, blobs);
    module.attach!(first.instance, introspection([]));
    const synced = await first.instance.sync();
    if (!synced.ok) throw new Error("expected a sync");
    first.instance.close();
    for (const key of [...blobs.blobs.keys()]) if (key.includes(synced.value.generation)) blobs.blobs.delete(key);

    removeDatabase(file);
    const acknowledged = await startOn(file, blobs);
    expect(await databaseRestoredAt(acknowledged.instance)).toBeNull();
    acknowledged.instance.close();

    removeDatabase(file);
    blobs.blobs.delete("replica/gen/20260102T000000Z/applied.json");
    const unacknowledged = await startOn(file, blobs);
    open.push(unacknowledged.instance);
    expect(await databaseRestoredAt(unacknowledged.instance)).toBe(unacknowledged.bootStartedAt);
  });

  it("reports a restore from a placed generation whose origin.json the listing does not show yet", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 1, null);
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const late = listingLate(blobs, ["replica/gen/20260102T000000Z/origin.json"], 1);
    const { instance, bootStartedAt } = await startOn(file, late);
    open.push(instance);
    expect(rowsIn(file)).toBe(2);
    expect(await databaseRestoredAt(instance)).toBe(bootStartedAt);
  });

  it("starts from a placed generation after one named with an order key while the listing does not show its origin.json yet", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1)), 1, null);
    place(blobs, "20260102T000000Z", 3, { nonce: "nonce-1" });
    const late = listingLate(blobs, ["replica/gen/20260102T000000Z/origin.json"], 1);
    const { instance, bootStartedAt } = await startOn(file, late);
    open.push(instance);
    expect(rowsIn(file)).toBe(3);
    expect(await databaseRestoredAt(instance)).toBe(bootStartedAt);
  });

  it("never reads an applied.json while it restores from a placed generation and acknowledges the restore", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const reads = readsOf(blobs);
    const { instance, bootStartedAt } = await startOn(file, reads);
    open.push(instance);
    module.attach!(instance, introspection([]));
    expect((await instance.sync()).ok).toBe(true);
    expect(readJson(blobs, "replica/gen/20260102T000000Z/applied.json")).toEqual({
      generation: "20260102T000000Z",
      nonce: "nonce-1",
      restoredAt: bootStartedAt,
      kestrelVersion: CORE_VERSION,
    });
    expect(reads.keys.filter((key) => key.endsWith("/applied.json"))).toEqual([]);
  });

  it("reports the restore once more while the listing does not show the applied.json that acknowledges it", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    withMarker(blobs);
    blobs.blobs.set("replica/gen/20260102T000000Z/applied.json", {
      data: new TextEncoder().encode(
        JSON.stringify({ generation: "20260102T000000Z", nonce: "nonce-1", restoredAt: 1 }),
      ),
      contentType: "application/json",
    });
    const late = readsOf(listingLate(blobs, ["replica/gen/20260102T000000Z/applied.json"], 1));
    const { instance, bootStartedAt } = await startOn(file, late);
    open.push(instance);
    expect(await databaseRestoredAt(instance)).toBe(bootStartedAt);
    expect(late.keys.filter((key) => key.endsWith("/applied.json"))).toEqual([]);
  });

  it("neither reports the restore again nor writes applied.json when the listing shows it, whatever a read of it would answer", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    withMarker(blobs);
    const applied = { generation: "20260102T000000Z", nonce: "nonce-1", restoredAt: 1 };
    blobs.blobs.set("replica/gen/20260102T000000Z/applied.json", {
      data: new TextEncoder().encode(JSON.stringify(applied)),
      contentType: "application/json",
    });
    const written: string[] = [];
    const unreadable: Blobstore = {
      ...blobs,
      async get(key) {
        return key.endsWith("/applied.json") ? err(failure("TRANSIENT", "applied.json unreadable")) : blobs.get(key);
      },
      async put(key, data, options) {
        written.push(key);
        return blobs.put(key, data, options);
      },
    };
    const { instance } = await startOn(file, unreadable);
    open.push(instance);
    expect(await databaseRestoredAt(instance)).toBeNull();
    module.attach!(instance, introspection([]));
    instance.restoreHandled();
    expect((await instance.sync()).ok).toBe(true);
    expect(written.filter((key) => key.endsWith(".json"))).toEqual([]);
    expect(readJson(blobs, "replica/gen/20260102T000000Z/applied.json")).toEqual(applied);
  });

  it("lists again while a generation with origin.json after the newest snapshot shows no snapshot.db yet, then restores from it", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 1, null);
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const late = listingLate(blobs, ["replica/gen/20260102T000000Z/snapshot.db"], 1);
    const { instance, bootStartedAt } = await startOn(file, late);
    open.push(instance);
    expect(late.lists()).toBe(2);
    expect(rowsIn(file)).toBe(2);
    expect(await databaseRestoredAt(instance)).toBe(bootStartedAt);
  });

  it("refuses to start while repeated listings show origin.json of a generation after the newest snapshot but no snapshot.db in it", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 1, null);
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const late = listingLate(blobs, ["replica/gen/20260102T000000Z/snapshot.db"], 100);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const started = module
        .setup(
          configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }),
          moduleDeps(late, freshDir(), Date.now()),
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      await vi.runAllTimersAsync();
      expect(String(await started)).toMatch(/origin\.json in generation 20260102T000000Z [^]*no snapshot\.db/);
    } finally {
      vi.useRealTimers();
    }
    expect(existsSync(file)).toBe(false);
  });

  it("reports the restore from a placed generation in the next start on the same disk when the start that rebuilt the file stopped while it read origin.json", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const stopping: Blobstore = {
      ...blobs,
      async get(key) {
        if (key.endsWith("/origin.json")) throw new Error("process stopped");
        return blobs.get(key);
      },
    };
    await expect(
      module.setup(
        configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }),
        moduleDeps(stopping, freshDir(), Date.now()),
      ),
    ).rejects.toThrow("process stopped");

    const second = await startOn(file, blobs);
    open.push(second.instance);
    expect(rowsIn(file)).toBe(2);
    expect(await databaseRestoredAt(second.instance)).toBe(second.bootStartedAt);
  });

  it("leaves no WAL of an earlier database next to the file it rebuilds", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, null);
    const otherFile = join(freshDir(), "other.db");
    const other = new DatabaseSync(otherFile);
    other.exec(
      "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)",
    );
    for (let i = 0; i < 5; i++) other.prepare("INSERT INTO t (v) VALUES ('stale')").run();
    copyFileSync(`${otherFile}-wal`, `${file}-wal`);
    other.close();

    const { instance } = await startOn(file, blobs);
    open.push(instance);
    expect(rowsIn(file)).toBe(2);
  });

  it("names a null nonce in applied.json when origin.json holds none", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 1, {});
    const { instance, bootStartedAt } = await startOn(file, blobs);
    open.push(instance);
    module.attach!(instance, introspection([]));
    expect((await instance.sync()).ok).toBe(true);
    expect(readJson(blobs, "replica/gen/20260102T000000Z/applied.json")).toEqual({
      generation: "20260102T000000Z",
      nonce: null,
      restoredAt: bootStartedAt,
      kestrelVersion: CORE_VERSION,
    });
  });
});

describe("replication/sqlite start with a generation of unknown origin", () => {
  it("refuses to start when a generation named by its time alone, without origin.json, sorts after the newest generation named with an order key", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    const own = sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1));
    place(blobs, own, 2, null);
    place(blobs, "20260102T000000Z", 0, null);
    await expect(startOn(file, blobs)).rejects.toThrow(new RegExp(`20260102T000000Z[^]*origin\\.json[^]*${own}`));
    expect(existsSync(file)).toBe(false);
  });

  it("refuses to start when such a generation sorts after one placed with origin.json", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 2, { nonce: "nonce-1" });
    place(blobs, "20260102T000000Z", 0, null);
    await expect(startOn(file, blobs)).rejects.toThrow(/refusing to restore/);
    expect(existsSync(file)).toBe(false);
  });

  it("starts from a newer generation named by its time alone when it carries origin.json", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1)), 2, null);
    place(blobs, "20260102T000000Z", 3, { nonce: "nonce-1" });
    const { instance } = await startOn(file, blobs);
    open.push(instance);
    expect(rowsIn(file)).toBe(3);
  });

  it("starts from the newest generation of a replica that holds only generations named by their time alone", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 1, null);
    place(blobs, "20260102T000000Z", 2, null);
    const { instance } = await startOn(file, blobs);
    open.push(instance);
    expect(rowsIn(file)).toBe(2);
    expect(await databaseRestoredAt(instance)).toBeNull();
  });
});

describe("replication/sqlite another writer after the start", () => {
  it("notes a segment that another process ships into the restored generation after the start listed the replica, before the first sync", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    const previous = sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1));
    place(blobs, previous, 1, null);
    const { instance } = await startOn(file, blobs);
    open.push(instance);
    const late = new Date(Date.now() + 2000)
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}Z$/, "Z");
    blobs.blobs.set(`replica/gen/${previous}/wal/000001-000000-${late}.wal`, {
      data: new Uint8Array([1]),
      contentType: "application/octet-stream",
    });
    expect((await instance.sync()).ok).toBe(true);
    expect(instance.health()).toEqual({ ok: true, note: expect.stringContaining(`${previous}/wal/`) as unknown });
  });

  it("notes a generation that another process starts after the start listed the replica, before the first sync", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    place(blobs, sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1)), 1, null);
    const { instance } = await startOn(file, blobs);
    open.push(instance);
    const other = sixGeneration("20260101T000001Z", Date.UTC(2026, 0, 1, 0, 0, 1));
    place(blobs, other, 1, null);
    expect((await instance.sync()).ok).toBe(true);
    expect(instance.health()).toEqual({ ok: true, note: expect.stringContaining(`${other}/snapshot.db`) as unknown });
  });
});

describe("replication/sqlite restore of a sealed generation", () => {
  it("restores every row a process committed before its teardown sealed the generation", async () => {
    const dir = freshDir();
    const file = join(dir, "live.db");
    const blobs = fakeBlobs();
    const first = await startOn(file, blobs);
    const app = new DatabaseSync(file);
    app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    app.prepare("INSERT INTO t (v) VALUES ('synced')").run();
    expect((await first.instance.sync()).ok).toBe(true);
    for (let i = 0; i < 4; i++) app.prepare("INSERT INTO t (v) VALUES ('after the last sync')").run();
    app.close();
    await module.teardown!(first.instance);
    expect([...blobs.blobs.keys()].filter((key) => key.endsWith("/sealed.json"))).toHaveLength(1);

    removeDatabase(file);
    const second = await startOn(file, blobs);
    open.push(second.instance);
    expect(rowsIn(file)).toBe(5);
  });

  async function teardownAfterUnsyncedRows(): Promise<{
    file: string;
    blobs: ReturnType<typeof fakeBlobs>;
    written: string[];
  }> {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    const first = await startOn(file, blobs);
    const app = new DatabaseSync(file);
    app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    app.prepare("INSERT INTO t (v) VALUES ('synced')").run();
    expect((await first.instance.sync()).ok).toBe(true);
    for (let i = 0; i < 4; i++) app.prepare("INSERT INTO t (v) VALUES ('after the last sync')").run();
    app.close();
    const before = new Set(blobs.blobs.keys());
    await module.teardown!(first.instance);
    removeDatabase(file);
    const written = [...blobs.blobs.keys()].filter((key) => !before.has(key));
    expect(written).toEqual([
      expect.stringMatching(/\/wal\/000001-000000-\d{8}T\d{6}Z\.wal\.sha256$/),
      expect.stringMatching(/\/wal\/000001-000000-\d{8}T\d{6}Z\.wal$/),
      expect.stringMatching(/\/sealed\.json$/),
    ]);
    return { file, blobs, written };
  }

  it("lists again while the listing shows neither the last WAL segment nor the seal of the newest generation, then restores every row", async () => {
    const { file, blobs, written } = await teardownAfterUnsyncedRows();
    const late = listingLate(blobs, written, 1);
    const second = await startOn(file, late);
    open.push(second.instance);
    expect(late.lists()).toBe(2);
    expect(rowsIn(file)).toBe(5);
  });

  it("refuses to restore while repeated listings show neither the last WAL segment nor the seal of the newest generation", async () => {
    const { file, blobs, written } = await teardownAfterUnsyncedRows();
    const late = listingLate(blobs, written, 100);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const started = module
        .setup(
          configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }),
          moduleDeps(late, freshDir(), Date.now()),
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      await vi.runAllTimersAsync();
      expect(String(await started)).toMatch(
        /sealed\.json names 1 WAL segments, but repeated listings of replica\/gen\/[^/]+\/wal\/ show only 0/,
      );
    } finally {
      vi.useRealTimers();
    }
    expect(existsSync(file)).toBe(false);
  });

  it("refuses to restore while the listing lacks a WAL segment that the newest generation's seal names", async () => {
    const file = join(freshDir(), "live.db");
    const blobs = fakeBlobs();
    const generation = sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1));
    place(blobs, generation, 1, null);
    blobs.blobs.set(`replica/gen/${generation}/sealed.json`, {
      data: new TextEncoder().encode(JSON.stringify({ lineage: 1, lastFrame: 4, segments: 2, at: 0 })),
      contentType: "application/json",
    });
    blobs.blobs.set(`replica/gen/${generation}/wal/000001-000000-20260101T000001Z.wal`, {
      data: new Uint8Array([1]),
      contentType: "application/octet-stream",
    });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const started = module
        .setup(
          configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }),
          moduleDeps(blobs, freshDir(), Date.now()),
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      await vi.runAllTimersAsync();
      const error = await started;
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toMatch(
        new RegExp(
          `sealed\\.json names 2 WAL segments, but repeated listings of replica/gen/${generation}/wal/ show only 1`,
        ),
      );
    } finally {
      vi.useRealTimers();
    }
    expect(existsSync(file)).toBe(false);
  });
});

describe("replication/sqlite restore of an unsealed generation whose listing lacks a WAL segment", () => {
  const generation = sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1));

  function gapped(segments: ReadonlyArray<readonly [number, string]>): ReturnType<typeof fakeBlobs> {
    const blobs = fakeBlobs();
    place(blobs, generation, 1, null);
    withMarker(blobs);
    for (const [seq, stamp] of segments)
      blobs.blobs.set(`replica/gen/${generation}/wal/000001-${String(seq).padStart(6, "0")}-${stamp}.wal`, {
        data: new Uint8Array([1]),
        contentType: "application/octet-stream",
      });
    return blobs;
  }

  async function refusal(blobs: Blobstore): Promise<{ error: unknown; file: string; lists: number }> {
    const file = join(freshDir(), "live.db");
    let lists = 0;
    const counted: Blobstore = {
      ...blobs,
      async list(prefix) {
        lists += 1;
        return blobs.list(prefix);
      },
    };
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const started = module
        .setup(
          configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }),
          moduleDeps(counted, freshDir(), Date.now()),
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      await vi.runAllTimersAsync();
      return { error: await started, file, lists };
    } finally {
      vi.useRealTimers();
    }
  }

  it("refuses to start after repeated listings, naming the generation, the missing numbers and the one command that restores the newest complete state", async () => {
    const { error, file, lists } = await refusal(
      gapped([
        [0, "20260101T000001Z"],
        [1, "20260101T000002Z"],
        [3, "20260101T000004Z"],
        [4, "20260101T000005Z"],
      ]),
    );
    expect(lists).toBe(10);
    expect(isKestrelBootError(error) ? { module: error.module, code: error.code } : error).toEqual({
      module: "replication/sqlite",
      code: "setup-failed",
    });
    const message = String(error);
    expect(message).toContain(
      `from generation ${generation}: it has no sealed.json, and repeated listings of replica/gen/${generation}/wal/ lack WAL segment 2 below later ones`,
    );
    expect(message).toContain(
      "its segments up to number 1, run `kestrel restore --at 2026-01-01T00:00:02.000Z` of kestrel-ops",
    );
    expect(message.match(/kestrel restore/g)).toHaveLength(1);
    expect(existsSync(file)).toBe(false);
  });

  it("names every missing number and a time before the second in which the last segment before the gap shares its stamp with one after it", async () => {
    const { error } = await refusal(
      gapped([
        [0, "20260101T000001Z"],
        [1, "20260101T000002Z"],
        [4, "20260101T000002Z"],
      ]),
    );
    const message = String(error);
    expect(message).toContain("lack WAL segments 2, 3 below later ones");
    expect(message).toContain("its segments up to number 0, run `kestrel restore --at 2026-01-01T00:00:01.000Z`");
  });

  it("names the snapshot time when the first segment is the one missing", async () => {
    const { error } = await refusal(gapped([[1, "20260101T000003Z"]]));
    const message = String(error);
    expect(message).toContain("lack WAL segment 0 below later ones");
    expect(message).toContain("its snapshot alone, run `kestrel restore --at 2026-01-01T00:00:00.000Z`");
  });

  it("names the segments to move aside when no time rebuilds the generation without a segment after the gap", async () => {
    const { error } = await refusal(gapped([[1, "20251231T235959Z"]]));
    const message = String(error);
    expect(message).toContain(`move the WAL segments from number 0 on out of replica/gen/${generation}/wal/`);
    expect(message).not.toContain("kestrel restore");
  });

  it("lists again while a segment below a later one is missing from the listing, then restores every row", async () => {
    const blobs = fakeBlobs();
    await ownReplica(blobs, 3, false);
    const first = [...blobs.blobs.keys()].filter((key) => key.endsWith(".wal")).sort()[0] ?? "";
    const late = listingLate(blobs, [first], 2);
    const file = join(freshDir(), "live.db");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let instance: Replication;
    try {
      const started = startOn(file, late);
      await vi.runAllTimersAsync();
      instance = (await started).instance;
    } finally {
      vi.useRealTimers();
    }
    open.push(instance);
    expect(late.lists()).toBe(3);
    expect(rowsIn(file)).toBe(4);
  });
});

function lockFileOf(file: string): string {
  const path = instanceLockFile(file);
  if (path === undefined) throw new Error(`${file} names no lock file`);
  return path;
}

function checksums(paths: readonly string[]): Record<string, string | null> {
  return Object.fromEntries(
    paths.map((path) => [
      path,
      existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null,
    ]),
  );
}

function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected setup to fail");
    },
    (error: unknown) => error,
  );
}

describe("replication/sqlite instance lock", () => {
  const shares: InstanceLock[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    await endForeignLocks();
    for (const share of shares.splice(0)) share.release();
  });

  it("refuses a file another process holds before it applies a pending restore, leaving every file next to the database unchanged", async () => {
    const dir = freshDir();
    const file = join(dir, "live.db");
    const app = new DatabaseSync(file);
    app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    app.prepare("INSERT INTO t (v) VALUES ('live')").run();
    writeFileSync(`${file}.restore`, image(2));
    writeFileSync(`${file}.restored-at`, JSON.stringify({ at: 1 }));
    const holder = await holdForeignLock(file);
    const files = [file, `${file}-wal`, `${file}-shm`, `${file}.restore`, `${file}.restored-at`];
    const before = checksums(files);
    const blobs = readsOf(fakeBlobs());
    place(blobs, "20260101T000000Z", 3, null);

    const error = await failureOf(
      module.setup(configSchema.parse({ siteId: "test-site", file }), moduleDeps(blobs, dir, Date.now())),
    );

    expect(error).toMatchObject({ code: "instance-locked", module: "replication/sqlite" });
    expect(String(error)).toContain(`host "${holder.host}", pid ${holder.pid}`);
    expect(checksums(files)).toEqual(before);
    expect(Object.values(before).every((sum) => sum !== null)).toBe(true);
    expect(blobs.keys).toEqual([]);
    app.close();

    await holder.release();
    const instance = boundaryCast<Replication>(
      await module.setup(configSchema.parse({ siteId: "test-site", file }), moduleDeps(blobs, dir, Date.now())),
      "host",
    );
    open.push(instance);
    expect(existsSync(`${file}.restore`)).toBe(false);
    expect(rowsIn(file)).toBe(2);
  });

  it("refuses a file another process holds before it rebuilds the missing file from the replica, creating no file", async () => {
    const dir = freshDir();
    const file = join(dir, "live.db");
    await holdForeignLock(file);
    const blobs = readsOf(fakeBlobs());
    place(blobs, "20260101T000000Z", 3, null);

    expect(
      await failureOf(
        module.setup(
          configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }),
          moduleDeps(blobs, freshDir(), Date.now()),
        ),
      ),
    ).toMatchObject({ code: "instance-locked" });

    expect(readdirSync(dir).sort()).toEqual(["live.db.instance-lock", "live.db.instance-lock.info"]);
    expect(blobs.keys).toEqual([]);
  });

  it("starts beside another process's lock with allowConcurrentProcesses and leaves that lock as it is", async () => {
    const dir = freshDir();
    const file = join(dir, "live.db");
    await holdForeignLock(file);
    const held = readFileSync(`${lockFileOf(file)}.info`, "utf8");
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 3, null);

    const instance = boundaryCast<Replication>(
      await module.setup(
        configSchema.parse({ siteId: "test-site", file, allowConcurrentProcesses: true }),
        moduleDeps(blobs, dir, Date.now()),
      ),
      "host",
    );
    expect(rowsIn(file)).toBe(3);
    await module.teardown!(instance);

    expect(readFileSync(`${lockFileOf(file)}.info`, "utf8")).toBe(held);
  });

  it("gives the lock up when it refuses to start for another reason", async () => {
    const dir = freshDir();
    const file = join(dir, "live.db");
    const blobs = fakeBlobs();
    const generation = sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1));
    place(blobs, generation, 1, null);
    place(blobs, "20260102T000000Z", 1, null);

    expect(
      await failureOf(
        module.setup(
          configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }),
          moduleDeps(blobs, dir, Date.now()),
        ),
      ),
    ).toBeInstanceOf(Error);

    expect(existsSync(lockFileOf(file))).toBe(false);
  });

  it("holds its share of the lock until the teardown seal has shipped the last frames", async () => {
    const dir = freshDir();
    const file = join(dir, "live.db");
    const seed = new DatabaseSync(file);
    seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    seed.close();
    const blobs = fakeBlobs();
    const instance = boundaryCast<Replication>(
      await module.setup(
        configSchema.parse({ siteId: "test-site", file, restoreOnStart: false }),
        moduleDeps(blobs, dir, Date.now()),
      ),
      "host",
    );
    expect(existsSync(lockFileOf(file))).toBe(true);
    expect((await instance.sync()).ok).toBe(true);
    const lockedDuringPut: boolean[] = [];
    const put = blobs.put.bind(blobs);
    blobs.put = async (key, data, options) => {
      lockedDuringPut.push(existsSync(lockFileOf(file)));
      return put(key, data, options);
    };
    const app = new DatabaseSync(file);
    app.prepare("INSERT INTO t (v) VALUES ('late')").run();
    app.close();

    await module.teardown!(instance);

    expect(lockedDuringPut.length).toBeGreaterThan(0);
    expect(lockedDuringPut.every(Boolean)).toBe(true);
    expect(existsSync(lockFileOf(file))).toBe(false);
  });

  it("keeps the lock file while another holder in the process still holds the database", async () => {
    const dir = freshDir();
    const file = join(dir, "live.db");
    shares.push(acquireInstanceLock(file, { module: "persistence/sqlite" }));
    const instance = boundaryCast<Replication>(
      await module.setup(
        configSchema.parse({ siteId: "test-site", file, restoreOnStart: false }),
        moduleDeps(fakeBlobs(), dir, Date.now()),
      ),
      "host",
    );

    await module.teardown!(instance);

    expect(existsSync(lockFileOf(file))).toBe(true);
  });

  it("reports a lock file that was deleted as needing a restart", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const dir = freshDir();
    const file = join(dir, "live.db");
    shares.push(acquireInstanceLock(file, { module: "test" }));
    const instance = boundaryCast<Replication>(
      await module.setup(
        configSchema.parse({ siteId: "test-site", file, restoreOnStart: false }),
        moduleDeps(fakeBlobs(), dir, Date.now()),
      ),
      "host",
    );
    open.push(instance);
    expect(module.health!(instance)).toMatchObject({ ok: true });

    rmSync(lockFileOf(file));
    vi.advanceTimersByTime(5_000);

    expect(module.health!(instance)).toMatchObject({ ok: false, restartRequired: true });
  });
});

type Line = { level: "info" | "warn" | "error"; message: string; data: Record<string, unknown> | undefined };

function recordingLogger(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = [];
  return {
    lines,
    logger: {
      step() {},
      info: (message, data) => lines.push({ level: "info", message, data }),
      warn: (message, data) => lines.push({ level: "warn", message, data }),
      error: (message, data) => lines.push({ level: "error", message, data }),
    },
  };
}

async function ownReplica(blobs: ReturnType<typeof fakeBlobs>, writes: number, sealed = true): Promise<void> {
  const dir = freshDir();
  const file = join(dir, "origin.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  app.prepare("INSERT INTO t (v) VALUES ('first')").run();
  const instance = boundaryCast<Replication>(
    await module.setup(
      configSchema.parse({ siteId: "test-site", file, restoreOnStart: false }),
      moduleDeps(blobs, dir),
    ),
    "host",
  );
  expect((await instance.sync()).ok).toBe(true);
  for (let i = 0; i < writes; i++) {
    app.prepare("INSERT INTO t (v) VALUES (?)").run(`row-${i}`);
    expect((await instance.sync()).ok).toBe(true);
  }
  if (sealed) expect((await instance.seal()).ok).toBe(true);
  instance.close();
  app.close();
}

describe("replication/sqlite start restore log line", () => {
  const measured = {
    durationMs: expect.any(Number) as unknown,
    segments: expect.any(Number) as unknown,
    bytes: expect.any(Number) as unknown,
  };

  it("logs one line with the duration, the segments applied and the bytes read when the start restores its own generation", async () => {
    const blobs = fakeBlobs();
    await ownReplica(blobs, 3);
    const file = join(freshDir(), "live.db");
    const { logger, lines } = recordingLogger();
    const { instance } = await startOn(file, blobs, logger);
    open.push(instance);
    const generation = [...blobs.blobs.keys()]
      .map((k) => /gen\/([^/]+)\/snapshot\.db$/.exec(k)?.[1])
      .find((g) => g !== undefined);
    const restored = lines.filter((l) => l.message.includes("restored"));
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ level: "info", data: { file, generation, ...measured } });
    const data = restored[0]?.data ?? {};
    expect(data.segments).toBeGreaterThanOrEqual(3);
    const sizes = [...blobs.blobs]
      .filter(([k]) => k.includes(`/gen/${generation}/`) && (k.endsWith("snapshot.db") || k.endsWith(".wal")))
      .map(([, b]) => b.data.byteLength);
    expect(data.bytes).toBe(sizes.reduce((a, b) => a + b, 0));
  });

  it("logs no restore line when the file exists", async () => {
    const blobs = fakeBlobs();
    await ownReplica(blobs, 1);
    const file = join(freshDir(), "live.db");
    const first = await startOn(file, blobs);
    first.instance.close();
    const { logger, lines } = recordingLogger();
    const { instance } = await startOn(file, blobs, logger);
    open.push(instance);
    expect(lines.filter((l) => l.message.includes("restored"))).toEqual([]);
  });

  it("adds the same three values to the one line of a restore from a placed generation, reported and already reported", async () => {
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const reported = recordingLogger();
    const first = await startOn(join(freshDir(), "live.db"), blobs, reported.logger);
    open.push(first.instance);
    expect(reported.lines.filter((l) => l.message.includes("restored"))).toHaveLength(1);
    expect(reported.lines.find((l) => l.message.includes("restored"))).toMatchObject({
      level: "info",
      data: { generation: "20260102T000000Z", nonce: "nonce-1", ...measured },
    });

    blobs.blobs.set("replica/gen/20260102T000000Z/applied.json", {
      data: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    const acknowledged = recordingLogger();
    const second = await startOn(join(freshDir(), "live.db"), blobs, acknowledged.logger);
    open.push(second.instance);
    expect(acknowledged.lines.filter((l) => l.message.includes("restored"))).toHaveLength(1);
    expect(acknowledged.lines[0]).toMatchObject({
      level: "info",
      data: { generation: "20260102T000000Z", ...measured },
    });
  });
});

describe("replication/sqlite start restore log line when origin.json cannot be read", () => {
  it("adds the three values to the one warning", async () => {
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const unreadable: Blobstore = {
      ...blobs,
      async get(key) {
        return key.endsWith("/origin.json") ? err(failure("TRANSIENT", "origin.json unreadable")) : blobs.get(key);
      },
    };
    const { logger, lines } = recordingLogger();
    const { instance } = await startOn(join(freshDir(), "live.db"), unreadable, logger);
    open.push(instance);
    const restored = lines.filter((l) => l.message.includes("restored"));
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      level: "warn",
      data: {
        generation: "20260102T000000Z",
        durationMs: expect.any(Number) as unknown,
        segments: 0,
        bytes: expect.any(Number) as unknown,
      },
    });
  });
});

describe("replication/sqlite readStatus segmentsSinceSnapshot", () => {
  it("names the segments of the current generation in the answer and in the output schema", async () => {
    const { instance } = await boot();
    const sync = definePipeline({ name: "sync", steps: ["replication.sync"] });
    await runPipeline(sync, {}, { modules: [{ module, instance }] });
    const pipeline = definePipeline({ name: "readStatus", steps: ["replication.readStatus"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.result).toMatchObject({ segmentsSinceSnapshot: expect.any(Number) as unknown });
    const output = module.describe?.(instance).readStatus?.output;
    expect(output).toMatchObject({
      properties: { segmentsSinceSnapshot: { type: "number" } },
      required: expect.arrayContaining(["segmentsSinceSnapshot"]) as unknown,
    });
  });
});

describe("replication/sqlite readStatus newerGeneration", () => {
  it("answers what the listing showed next to the fields of the status, and names it in the output schema", async () => {
    const { instance } = await boot();
    const sync = definePipeline({ name: "sync", steps: ["replication.sync"] });
    await runPipeline(sync, {}, { modules: [{ module, instance }] });
    const pipeline = definePipeline({ name: "readStatus", steps: ["replication.readStatus"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.result).toMatchObject({
      generation: expect.any(String) as unknown,
      newerGeneration: { replicaChecked: true, listedAt: expect.any(Number) as unknown, generation: null },
      note: null,
    });
    const output = module.describe?.(instance).readStatus?.output;
    expect(output).toMatchObject({
      properties: {
        newerGeneration: {
          oneOf: [
            { required: ["replicaChecked", "listedAt", "generation", "at", "origin"] },
            { required: ["replicaChecked", "listedAt", "generation"] },
            { required: ["replicaChecked", "reason"] },
          ],
        },
      },
      required: expect.arrayContaining(["newerGeneration"]) as unknown,
    });
  });
});

describe("replication/sqlite snapshot with expectedNewerGeneration", () => {
  const snapshot = definePipeline({ name: "snapshot", steps: ["replication.snapshot"] });

  it("answers 409 with its own code and the generation, and is taken when that one is named or nothing is", async () => {
    const { instance, blobs } = await boot();
    const run = (body: Record<string, unknown>) => runPipeline(snapshot, { body }, { modules: [{ module, instance }] });
    expect((await run({})).status).toBe(200);
    const placed = `${new Date(Date.now() + 2000).toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
    for (const file of ["snapshot.db", "origin.json"])
      await blobs.put(`replica/gen/${placed}/${file}`, new Uint8Array());
    expect(await run({ expectedNewerGeneration: null })).toMatchObject({
      status: 409,
      code: "NEWER_GENERATION",
      retryable: false,
      details: { generation: placed, at: snapshotTime(placed), origin: "placed-restore" },
    });
    expect(await run({ expectedNewerGeneration: "20260101T000000Z" })).toMatchObject({
      status: 409,
      details: { generation: placed },
    });
    expect((await run({ expectedNewerGeneration: placed })).status).toBe(200);
    for (const file of ["snapshot.db", "origin.json"])
      await blobs.put(`replica/gen/29990101T000000Z/${file}`, new Uint8Array());
    expect((await run({})).status).toBe(200);
  });

  it("refuses a name that is neither text nor null, and ignores members it does not know", async () => {
    const { instance } = await boot();
    const run = (body: Record<string, unknown>) => runPipeline(snapshot, { body }, { modules: [{ module, instance }] });
    expect(await run({ expectedNewerGeneration: { generation: null } })).toMatchObject({
      status: 400,
      code: "VALIDATION",
    });
    expect((await run({ comment: "before the release" })).status).toBe(200);
  });
});

describe("replication/sqlite start restore log lines by the state of the replica", () => {
  const restoredLines = (lines: Line[]): Line[] => lines.filter((l) => l.message.includes("restored"));

  it("logs one info line and no warning, and carries a note until the process ends, when the replica holds no snapshot", async () => {
    const blobs = fakeBlobs();
    const file = join(freshDir(), "live.db");
    const { logger, lines } = recordingLogger();
    const { instance } = await startOn(file, blobs, logger);
    open.push(instance);
    expect(lines.filter((l) => l.level !== "info")).toEqual([]);
    const empty = lines.filter((l) => l.message.includes("no snapshot"));
    expect(empty).toHaveLength(1);
    expect(empty[0]).toMatchObject({ level: "info", data: { file, prefix: "replica/" } });
    const health = module.health?.(instance);
    expect(health?.ok === true ? health.note : undefined).toEqual(expect.stringContaining("expected on a first start"));
    expect((await instance.sync()).ok).toBe(true);
    const after = module.health?.(instance);
    expect(after?.ok === true ? after.note : undefined).toEqual(expect.stringContaining("expected on a first start"));
  });

  it("carries no such note after a restore", async () => {
    const blobs = fakeBlobs();
    await ownReplica(blobs, 1);
    const { instance } = await startOn(join(freshDir(), "live.db"), blobs);
    open.push(instance);
    expect(module.health?.(instance)).toEqual({ ok: true });
  });

  it("adds the time of the restore to the info line and warns once when the restored generation is unsealed", async () => {
    const blobs = fakeBlobs();
    await ownReplica(blobs, 2, false);
    const { logger, lines } = recordingLogger();
    const { instance } = await startOn(join(freshDir(), "live.db"), blobs, logger);
    open.push(instance);
    const restored = restoredLines(lines);
    expect(restored.filter((l) => l.level === "info")).toHaveLength(1);
    expect(restored.find((l) => l.level === "info")?.data).toMatchObject({
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as unknown,
    });
    const warnings = lines.filter((l) => l.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("no sealed.json");
    expect(warnings[0]?.message).toContain("can be missing");
    expect(warnings[0]?.data).toMatchObject({ generation: restored.find((l) => l.level === "info")?.data?.generation });
  });

  it("does not warn when the restored generation is sealed", async () => {
    const blobs = fakeBlobs();
    await ownReplica(blobs, 2);
    const { logger, lines } = recordingLogger();
    const { instance } = await startOn(join(freshDir(), "live.db"), blobs, logger);
    open.push(instance);
    expect(lines.filter((l) => l.level === "warn")).toEqual([]);
    expect(restoredLines(lines)).toHaveLength(1);
  });

  it("does not warn when the restored generation is named by its time alone", async () => {
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 2, null);
    const { logger, lines } = recordingLogger();
    const { instance } = await startOn(join(freshDir(), "live.db"), blobs, logger);
    open.push(instance);
    expect(lines.filter((l) => l.level === "warn")).toEqual([]);
    expect(restoredLines(lines)).toHaveLength(1);
  });

  it("does not warn for a restore from a placed generation", async () => {
    const blobs = fakeBlobs();
    place(blobs, "20260102T000000Z", 2, { nonce: "nonce-1" });
    const { logger, lines } = recordingLogger();
    const { instance } = await startOn(join(freshDir(), "live.db"), blobs, logger);
    open.push(instance);
    expect(lines.filter((l) => l.level === "warn")).toEqual([]);
  });
});

describe("replication/sqlite siteId", () => {
  const markerKey = "replica/replica.json";
  const marker = (siteId: string) => ({
    data: new TextEncoder().encode(JSON.stringify({ siteId })),
    contentType: "application/json",
  });
  const puts = (blobs: ReturnType<typeof fakeBlobs>): { store: Blobstore; keys: string[] } => {
    const keys: string[] = [];
    return {
      keys,
      store: {
        ...blobs,
        async put(key, data, options) {
          keys.push(key);
          return blobs.put(key, data, options);
        },
      },
    };
  };

  it("requires siteId as a non-empty string", () => {
    expect(() => configSchema.parse({ file: "a.db" })).toThrow(/siteId/);
    expect(configSchema.parse({ file: "a.db", siteId: "https://example.org" }).siteId).toBe("https://example.org");
    expect(() => configSchema.parse({ file: "a.db", siteId: "" })).toThrow();
  });

  it("refuses to start with a siteId that differs from the marker, before it restores anything", async () => {
    const blobs = fakeBlobs();
    place(blobs, sixGeneration("20260101T000000Z", Date.UTC(2026, 0, 1)), 2, null);
    blobs.blobs.set(markerKey, marker("https://a.example"));
    const file = join(freshDir(), "live.db");
    const started = startOn(file, blobs, silentLogger, { siteId: "https://b.example" });
    await expect(started).rejects.toThrow(/https:\/\/a\.example[^]*https:\/\/b\.example/);
    await expect(started).rejects.toSatisfy(isKestrelBootError);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.rebuilding`)).toBe(false);
  });

  it("starts with the siteId the marker holds and writes nothing", async () => {
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 2, null);
    blobs.blobs.set(markerKey, marker("https://a.example"));
    const written = puts(blobs);
    const file = join(freshDir(), "live.db");
    const { instance } = await startOn(file, written.store, silentLogger, { siteId: "https://a.example" });
    open.push(instance);
    expect(rowsIn(file)).toBe(2);
    expect(written.keys).toEqual([]);
  });

  it("takes over a replica that holds generations but no marker, writes the marker and says so", async () => {
    const blobs = fakeBlobs();
    place(blobs, "20260101T000000Z", 2, null);
    const { logger, lines } = recordingLogger();
    const file = join(freshDir(), "live.db");
    const { instance } = await startOn(file, blobs, logger, { siteId: "https://a.example" });
    open.push(instance);
    expect(rowsIn(file)).toBe(2);
    expect(readJson(blobs, markerKey)).toEqual({ siteId: "https://a.example" });
    const taken = lines.filter((l) => l.message.includes("replica.json") && l.level === "info");
    expect(taken).toHaveLength(1);
    expect(taken[0]?.data).toMatchObject({ siteId: "https://a.example", newestGeneration: "20260101T000000Z" });
  });

  it("writes the marker into an empty replica", async () => {
    const blobs = fakeBlobs();
    const { instance } = await startOn(join(freshDir(), "live.db"), blobs, silentLogger, {
      siteId: "https://a.example",
    });
    open.push(instance);
    expect(readJson(blobs, markerKey)).toEqual({ siteId: "https://a.example" });
  });

  it("refuses a marker it cannot read as a siteId", async () => {
    const blobs = fakeBlobs();
    blobs.blobs.set(markerKey, { data: new TextEncoder().encode("{not json"), contentType: "application/json" });
    await expect(
      startOn(join(freshDir(), "live.db"), blobs, silentLogger, { siteId: "https://a.example" }),
    ).rejects.toThrow(/replica\.json/);
    blobs.blobs.set(markerKey, {
      data: new TextEncoder().encode(JSON.stringify({ other: 1 })),
      contentType: "application/json",
    });
    await expect(
      startOn(join(freshDir(), "live.db"), blobs, silentLogger, { siteId: "https://a.example" }),
    ).rejects.toSatisfy(isKestrelBootError);
  });

  it("keeps the marker out of the listing of generations", async () => {
    const blobs = fakeBlobs();
    const { instance } = await startOn(join(freshDir(), "live.db"), blobs, silentLogger, {
      siteId: "https://a.example",
    });
    open.push(instance);
    expect((await instance.sync()).ok).toBe(true);
    const points = await instance.points();
    expect(points.ok && points.value.every((p) => p.key.includes("/gen/"))).toBe(true);
  });
});

describe("replication/sqlite readStatus notes", () => {
  type Notes = Array<{ code: string; text: string }>;

  async function statusOf(instance: Replication): Promise<{ note: string | null; notes: Notes }> {
    const pipeline = definePipeline({ name: "readStatus", steps: ["replication.readStatus"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    return boundaryCast<{ note: string | null; notes: Notes }>(result.result, "host");
  }

  function lockHealth(instance: Replication, health: ReturnType<InstanceLock["health"]>): void {
    Object.assign(instance, { lock: { release() {}, health: () => health } });
  }

  it("lists no notes and a null note when there is nothing to report", async () => {
    const { instance } = await boot();
    expect(await statusOf(instance)).toMatchObject({ note: null, notes: [] });
  });

  it("codes a prepared restore as restore-prepared and keeps note the joined text", async () => {
    const { instance } = await boot();
    await runPipeline(
      definePipeline({ name: "snapshot", steps: ["replication.snapshot"] }),
      {},
      { modules: [{ module, instance }] },
    );
    await runPipeline(
      definePipeline({ name: "prepareRestore", steps: ["replication.prepareRestore"] }),
      { body: {} },
      { modules: [{ module, instance }] },
    );
    const status = await statusOf(instance);
    expect(status.notes).toEqual([
      expect.objectContaining({
        code: "restore-prepared",
        text: expect.stringContaining("a restore is prepared") as unknown,
      }),
    ]);
    expect(status.note).toBe(status.notes.map((note) => note.text).join("; "));
  });

  it("codes the start on a replica without a snapshot as empty-start", async () => {
    const file = join(freshDir(), "live.db");
    const { instance } = await startOn(file, fakeBlobs());
    open.push(instance);
    const status = await statusOf(instance);
    expect(status.notes).toEqual([
      { code: "empty-start", text: expect.stringContaining("expected on a first start") as unknown },
    ]);
    expect(status.note).toBe(status.notes[0]?.text);
  });

  it("codes a failed lock check as lock-check-failed after the notes of the replication", async () => {
    const { instance } = await boot();
    await runPipeline(
      definePipeline({ name: "snapshot", steps: ["replication.snapshot"] }),
      {},
      { modules: [{ module, instance }] },
    );
    await runPipeline(
      definePipeline({ name: "prepareRestore", steps: ["replication.prepareRestore"] }),
      { body: {} },
      { modules: [{ module, instance }] },
    );
    lockHealth(instance, { ok: true, note: "the instance lock could not be checked: disk full" });
    const status = await statusOf(instance);
    expect(status.notes.map((note) => note.code)).toEqual(["restore-prepared", "lock-check-failed"]);
    expect(status.note).toBe(status.notes.map((note) => note.text).join("; "));
  });

  it("answers a lost lock with the single note lock-lost and the reason as note", async () => {
    const { instance } = await boot();
    lockHealth(instance, { ok: false, restartRequired: true, reason: "the instance lock is gone" });
    expect(await statusOf(instance)).toMatchObject({
      note: "the instance lock is gone",
      notes: [{ code: "lock-lost", text: "the instance lock is gone" }],
    });
  });

  it("reports note as the module health does for every lock state", async () => {
    const { instance } = await boot();
    const healthNote = (): string | null => {
      const health = module.health?.(instance);
      if (health === undefined) throw new Error("module has no health");
      return health.ok ? (health.note ?? null) : health.reason;
    };
    for (const prepared of [false, true]) {
      if (prepared) {
        await runPipeline(
          definePipeline({ name: "snapshot", steps: ["replication.snapshot"] }),
          {},
          { modules: [{ module, instance }] },
        );
        await runPipeline(
          definePipeline({ name: "prepareRestore", steps: ["replication.prepareRestore"] }),
          { body: {} },
          { modules: [{ module, instance }] },
        );
      }
      for (const health of [
        { ok: true },
        { ok: true, note: "the lock could not be checked" },
        { ok: false, restartRequired: true, reason: "the lock is gone" },
      ] as const) {
        lockHealth(instance, health);
        expect((await statusOf(instance)).note).toBe(healthNote());
      }
    }
  });

  it("names every code in the output schema and describes each one", async () => {
    const { instance } = await boot();
    const output = module.describe?.(instance).readStatus?.output;
    expect(output).toMatchObject({
      properties: { notes: { type: "array", items: { oneOf: expect.any(Array) as unknown } } },
      required: expect.arrayContaining(["notes"]) as unknown,
    });
    const variants = REPLICATION_NOTE_SCHEMA.oneOf.map(
      (variant) => boundaryCast<{ properties: { code: { enum: string[] } } }>(variant, "host").properties.code.enum,
    );
    expect([...new Set(variants.flat())].sort()).toEqual(Object.keys(REPLICATION_NOTE_CODES).sort());
    expect(Object.values(REPLICATION_NOTE_CODES).every((situation) => situation.length > 0)).toBe(true);
    expect(Object.keys(REPLICATION_NOTE_CODES).sort()).toEqual([
      "database-size",
      "earlier-loss",
      "empty-start",
      "files-check-failed",
      "local-start",
      "lock-check-failed",
      "lock-lost",
      "other-writer",
      "replica-unused",
      "restore-applied",
      "restore-elsewhere",
      "restore-prepared",
      "restore-rejected",
      "restore-superseded",
      "snapshot-failed",
      "superseded-generation",
      "sync-behind",
      "wal-lost",
      "write-back-failed",
    ]);
  });
});
