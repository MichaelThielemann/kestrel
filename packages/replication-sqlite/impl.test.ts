import { rmSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, expect } from "vitest";
import { BLOBSTORE, type Blobstore, type BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import {
  checksumDocument,
  checksumKey,
  createReplicationSqlite,
  listReplica,
  listSealedReplica,
  restoreFromBlobs,
  restoreMarker,
  type Replication,
} from "./impl.ts";
import module from "./module.ts";
import { applyModuleRestore } from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import { tempDir } from "../../test-fixtures/tempDir.ts";

function fakeBlobs(): Blobstore & {
  blobs: Map<string, { data: Uint8Array; contentType: string }>;
  failNext(code: "TRANSIENT"): void;
} {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  let pending: "TRANSIENT" | null = null;
  const injected = (): BlobstoreError | null => {
    if (pending === null) return null;
    pending = null;
    return failure("TRANSIENT", "fakeBlobs: injected TRANSIENT");
  };
  return {
    blobs,
    failNext(code) {
      pending = code;
    },
    async put(k, data, options) {
      const e = injected();
      if (e) return err(e);
      blobs.set(k, { data: new Uint8Array(data), contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(k) {
      const e = injected();
      if (e) return err(e);
      const blob = blobs.get(k)?.data;
      return ok(blob ? new Uint8Array(blob) : null);
    },
    async remove(k) {
      const e = injected();
      if (e) return err(e);
      blobs.delete(k);
      return ok();
    },
    async move(from, to) {
      const e = injected();
      if (e) return err(e);
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(p) {
      const e = injected();
      if (e) return err(e);
      return ok([...blobs].filter(([k]) => k.startsWith(p)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
}

function moduleDeps(blobs: Blobstore, root: string): Deps {
  return {
    get<T>(contract: Contract<T>): T {
      if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(blobs, "host");
    },
    find: <T>(): T | undefined => undefined,
    logger: silentLogger,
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

type Clock = { now: () => number; advance: (ms: number) => void };

function manualClock(start = Date.UTC(2026, 0, 1)): Clock {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function setup(
  overrides: Partial<Parameters<typeof createReplicationSqlite>[0]> = {},
  shared: { blobs?: ReturnType<typeof fakeBlobs>; clock?: Clock; logger?: Logger } = {},
) {
  const dir = tempDir("kestrel-repl-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const clock = shared.clock ?? manualClock();
  const blobs = shared.blobs ?? fakeBlobs();
  const config = {
    file,
    prefix: "replica/",
    checkpointBytes: 4 * 1024 * 1024,
    checkpointSeconds: 300,
    snapshotSeconds: 24 * 3600,
    retentionSeconds: 48 * 3600,
    restoreOnStart: true,
    ...overrides,
  };
  const repl = createReplicationSqlite(config, blobs, clock.now, shared.logger ? { logger: shared.logger } : {});
  open.push(repl);
  const insert = (n: number) => {
    for (let i = 0; i < n; i++) app.prepare("INSERT INTO t (v) VALUES (?)").run(`row-${i}`);
  };
  const count = () => boundaryCast<{ n: number }>(app.prepare("SELECT count(*) AS n FROM t").get(), "host").n;
  const restoreResult = (target: { generation?: string; at?: number }) =>
    restoreFromBlobs(blobs, "replica/", target, join(dir, `restore-${Math.random().toString(36).slice(2)}.db`));
  const restoredCount = async (target: { generation?: string; at?: number }) => {
    const out = join(dir, `restore-${Math.random().toString(36).slice(2)}.db`);
    const result = expectOk(await restoreFromBlobs(blobs, "replica/", target, out));
    const db = new DatabaseSync(out);
    const n = boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n;
    const ok = boundaryCast<{ integrity_check: string }>(
      db.prepare("PRAGMA integrity_check").get(),
      "host",
    ).integrity_check;
    db.close();
    return { n, ok, ...result };
  };
  return { dir, file, app, blobs, repl, insert, count, restoredCount, restoreResult, clock, config };
}

describe("replication/sqlite", () => {
  it("first sync takes a snapshot, later syncs ship only committed WAL frames", async () => {
    const { repl, blobs, insert, count, restoredCount, clock } = setup();
    insert(5);
    const first = expectOk(await repl.sync());
    expect(first.generation).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{44}$/);
    expect([...blobs.blobs.keys()].some((k) => k.endsWith("/snapshot.db"))).toBe(true);
    expect((await restoredCount({})).n).toBe(5);

    clock.advance(30_000);
    insert(7);
    const second = expectOk(await repl.sync());
    expect(second.frames).toBeGreaterThan(0);
    expect(count()).toBe(12);
    expect(await restoredCount({})).toMatchObject({ n: 12, ok: "ok" });

    clock.advance(30_000);
    expect(expectOk(await repl.sync()).frames).toBe(0);
  });

  it("names every generation with a random part, so a snapshot key cannot be derived from the time it was taken", async () => {
    const { repl, blobs, insert } = setup();
    insert(1);
    const first = expectOk(await repl.snapshot()).generation;
    const second = expectOk(await repl.snapshot()).generation;
    expect(first.slice(0, 16)).toBe(second.slice(0, 16));
    expect(first).not.toBe(second);
    expect([...blobs.blobs.keys()].sort()).toEqual(
      [
        `replica/gen/${first}/snapshot.db`,
        `replica/gen/${first}/snapshot.db.sha256`,
        `replica/gen/${second}/snapshot.db`,
        `replica/gen/${second}/snapshot.db.sha256`,
      ].sort(),
    );
    const points = expectOk(await repl.points());
    expect(points).toHaveLength(2);
    expect(points.every((point) => Number.isFinite(point.at))).toBe(true);
  });

  it("orders generations taken within the same second by when they were taken, so a restore picks the newest", async () => {
    const { repl, insert, restoreResult } = setup();
    insert(1);
    const generations: string[] = [];
    for (let i = 0; i < 20; i++) generations.push(expectOk(await repl.snapshot()).generation);
    expect(expectOk(await repl.points()).map((point) => point.generation)).toEqual(generations);
    expect(expectOk(await restoreResult({})).generation).toBe(generations.at(-1));
  });

  it("still lists and restores a generation named by its time alone", async () => {
    const { repl, blobs, insert, restoredCount } = setup();
    insert(4);
    const current = expectOk(await repl.snapshot()).generation;
    const snapshot = blobs.blobs.get(`replica/gen/${current}/snapshot.db`);
    if (!snapshot) throw new Error("snapshot missing");
    blobs.blobs.delete(`replica/gen/${current}/snapshot.db`);
    blobs.blobs.set("replica/gen/20260101T000000Z/snapshot.db", snapshot);
    blobs.blobs.set(checksumKey("replica/gen/20260101T000000Z/snapshot.db"), {
      data: checksumDocument(snapshot.data),
      contentType: "application/json",
    });
    const points = expectOk(await repl.points());
    expect(points).toEqual([
      {
        generation: "20260101T000000Z",
        at: Date.parse("2026-01-01T00:00:00Z"),
        kind: "snapshot",
        key: "replica/gen/20260101T000000Z/snapshot.db",
      },
    ]);
    expect(await restoredCount({ generation: "20260101T000000Z" })).toMatchObject({ n: 4, ok: "ok" });
  });

  it("restores a snapshot of a fragmented database with later frames layered on top", async () => {
    const { app, repl, count, restoredCount, clock } = setup();
    const wide = app.prepare("INSERT INTO t (v) VALUES (?)");
    for (let i = 0; i < 500; i++) wide.run("x".repeat(300) + i);
    app.exec("DELETE FROM t WHERE id % 3 <> 0; PRAGMA wal_checkpoint(TRUNCATE)");
    expectOk(await repl.sync());
    const snapshotOnly = await restoredCount({});
    expect(snapshotOnly).toMatchObject({ n: count(), ok: "ok" });

    clock.advance(30_000);
    for (let i = 0; i < 40; i++) wide.run("z".repeat(300) + i);
    expect(expectOk(await repl.sync()).frames).toBeGreaterThan(0);
    expect(await restoredCount({})).toMatchObject({ n: count(), ok: "ok" });
  });

  it("a restore whose rebuilt image fails quick_check is refused and leaves no file behind", async () => {
    const { repl, blobs, insert, restoreResult, dir } = setup();
    insert(3);
    const gen = expectOk(await repl.sync()).generation;
    const key = `replica/gen/${gen}/snapshot.db`;
    const snapshot = blobs.blobs.get(key);
    if (!snapshot) throw new Error("snapshot missing");
    snapshot.data.fill(0xff, 100);
    blobs.blobs.set(checksumKey(key), { data: checksumDocument(snapshot.data), contentType: "application/json" });
    const error = expectErr(await restoreResult({}), "TRANSIENT");
    expect(error.message).toMatch(
      new RegExp(
        `^replication/sqlite: the database rebuilt from generation ${gen} up to \\S+ fails SQLite's quick_check, so nothing was restored: the replica holds a change the database rolled back, as 6\\.x shipped it after a full disk, or damaged pages$`,
      ),
    );
    expect(error).toMatchObject({
      retryable: false,
      details: { reason: "restored-image-damaged" },
      cause: { message: expect.stringMatching(/^quick_check: ./) as unknown },
      hint: expect.stringContaining("kestrel restore --at <time>") as unknown,
    });
    expect(readdirSync(dir).filter((f) => f.startsWith("restore-"))).toEqual([]);
  });

  it("a snapshot or restore before the first sync never ships segments into a null generation", async () => {
    const { repl, blobs, insert, clock, restoreResult } = setup();
    insert(3);
    expectErr(await repl.prepareRestore({}), "NOT_FOUND");
    const snap = expectOk(await repl.snapshot());
    expect(snap.generation).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{44}$/);
    expect([...blobs.blobs.keys()].filter((k) => k.includes("/gen/null/"))).toEqual([]);
    expect([...blobs.blobs.keys()]).toEqual([
      `replica/gen/${snap.generation}/snapshot.db.sha256`,
      `replica/gen/${snap.generation}/snapshot.db`,
    ]);
    clock.advance(30_000);
    insert(2);
    expectOk(await repl.sync());
    expect(
      [...blobs.blobs.keys()]
        .filter((k) => k.endsWith(".wal"))
        .every((k) => k.startsWith(`replica/gen/${snap.generation}/wal/`)),
    ).toBe(true);
    expect((await restoreResult({})).ok).toBe(true);

    blobs.blobs.set("replica/gen/null/wal/000001-000000-20260101T000000Z.wal", {
      data: new Uint8Array([1]),
      contentType: "application/octet-stream",
    });
    expect(expectOk(await repl.points()).some((p) => p.generation === "null")).toBe(false);
  });

  it("restores to a point in time between segments", async () => {
    const { repl, insert, restoredCount, restoreResult, clock } = setup();
    insert(1);
    expectOk(await repl.sync());
    const t1 = clock.now();
    clock.advance(60_000);
    insert(2);
    expectOk(await repl.sync());
    const t2 = clock.now();
    clock.advance(60_000);
    insert(3);
    expectOk(await repl.sync());
    expect((await restoredCount({ at: t1 })).n).toBe(1);
    expect((await restoredCount({ at: t2 })).n).toBe(3);
    expect((await restoredCount({ at: t2 + 1 })).n).toBe(3);
    expect((await restoredCount({})).n).toBe(6);
    const error = expectErr(await restoreResult({ at: t1 - 1 }), "NOT_FOUND");
    expect(error.message).toMatch(/no snapshot/);
  });

  it("survives checkpoints: frames after a WAL reset land in a new lineage", async () => {
    const { repl, insert, restoredCount, clock, file, blobs } = setup({ checkpointSeconds: 1 });
    insert(10);
    expectOk(await repl.sync());
    clock.advance(2_000);
    insert(10);
    const r = expectOk(await repl.sync());
    expect(r.checkpointed).toBe(true);
    const walAfterCheckpoint = readFileSync(`${file}-wal`).byteLength;
    clock.advance(2_000);
    insert(10);
    expectOk(await repl.sync());
    expect(readFileSync(`${file}-wal`).byteLength).toBeLessThanOrEqual(walAfterCheckpoint);
    const segments = [...blobs.blobs.keys()].filter((k) => k.endsWith(".wal")).sort();
    expect(segments.length).toBeGreaterThanOrEqual(2);
    expect(new Set(segments.map((k) => /wal\/(\d+)-/.exec(k)?.[1])).size).toBeGreaterThanOrEqual(2);
    expect(await restoredCount({})).toMatchObject({ n: 30, ok: "ok" });
  });

  it("new generations and retention", async () => {
    const { repl, insert, restoredCount, clock, blobs } = setup({ snapshotSeconds: 3600, retentionSeconds: 7200 });
    insert(1);
    expectOk(await repl.sync());
    const snapshot1 = expectOk(await repl.points())[0];
    if (!snapshot1) throw new Error("expected a point after the first sync");
    clock.advance(3600_000 + 1);
    insert(1);
    expectOk(await repl.sync());
    const gens = [...new Set(expectOk(await repl.points()).map((p) => p.generation))];
    expect(gens).toHaveLength(2);
    expect((await restoredCount({ generation: snapshot1.generation, at: snapshot1.at })).n).toBe(1);
    expect((await restoredCount({ generation: snapshot1.generation })).n).toBe(2);
    expect((await restoredCount({})).n).toBe(2);
    clock.advance(4 * 3600_000);
    insert(1);
    const r = expectOk(await repl.sync());
    expect(r.pruned).toBeGreaterThan(0);
    expect([...blobs.blobs.keys()].some((k) => k.includes(`/${snapshot1.generation}/`))).toBe(false);
    expect((await restoredCount({})).n).toBe(3);
  });

  it("shipping pending frames via sync before close persists them, as the module's teardown does", async () => {
    const { repl, insert, restoredCount, app } = setup();
    insert(3);
    expectOk(await repl.sync());
    insert(2);
    expectOk(await repl.sync());
    repl.close();
    open.splice(0);
    app.close();
    expect((await restoredCount({})).n).toBe(5);
  });

  it("a sync that is still shipping frames when the replication closes ends with a TRANSIENT error instead of rejecting", async () => {
    const blobs = fakeBlobs();
    const { repl, insert, app } = setup({}, { blobs });
    insert(3);
    expectOk(await repl.sync());
    insert(2);
    const put = blobs.put.bind(blobs);
    let reached!: () => void;
    let proceed!: () => void;
    const atSegment = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    blobs.put = async (key, data, options) => {
      if (key.endsWith(".wal")) {
        reached();
        await gate;
      }
      return put(key, data, options);
    };
    const running = repl.sync();
    await atSegment;
    repl.close();
    open.splice(0);
    proceed();
    const failed = expectErr(await running, "TRANSIENT");
    expect(failed.message).toContain("closed while a sync was running");
    app.close();
  });

  it("a sync that is listing the replica for a due snapshot when the replication closes ends with a TRANSIENT error and records no success", async () => {
    const blobs = fakeBlobs();
    const { repl, insert, app, clock } = setup({}, { blobs });
    insert(3);
    expectOk(await repl.sync());
    const before = (await repl.status()).lastSyncAt;
    clock.advance(25 * 3600 * 1000);
    const list = blobs.list.bind(blobs);
    let reached!: () => void;
    let proceed!: () => void;
    const atListing = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    blobs.list = async (prefix) => {
      reached();
      await gate;
      return list(prefix);
    };
    const running = repl.sync();
    await atListing;
    repl.close();
    open.splice(0);
    proceed();
    expect(expectErr(await running, "TRANSIENT").message).toContain("closed while a sync was running");
    expect((await repl.status()).lastSyncAt).toBe(before);
    app.close();
  });

  it("prepareRestore writes the marker file that the next start swaps in", async () => {
    const { repl, insert, file, app } = setup();
    insert(4);
    expectOk(await repl.sync());
    insert(100);
    const prepared = expectOk(await repl.prepareRestore({}));
    expect(prepared.restartRequired).toBe(true);
    expect(existsSync(restoreMarker(file))).toBe(true);
    expect((await repl.status()).pendingRestore).toBe(restoreMarker(file));
    repl.close();
    open.splice(0);
    app.close();
    expect((await applyModuleRestore(file, "replication")).outcome).toBe("applied");
    const db = new DatabaseSync(file);
    expect(boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n).toBe(104);
    db.close();
    expect((await applyModuleRestore(file, "replication")).outcome).toBe("none");
  });

  it("health() reports a prepared restore informationally: the instance still serves", async () => {
    const { repl, insert } = setup();
    insert(4);
    expectOk(await repl.sync());
    expect(repl.health()).toEqual({ ok: true });
    expectOk(await repl.prepareRestore({}));
    expect(repl.health()).toEqual({ ok: true, note: expect.stringContaining("restart") as unknown });
  });

  it("two boots keep their own logger; teardown on the first instance never touches a later boot's logger", async () => {
    const dir1 = tempDir("kestrel-repl-mod-");
    const dir2 = tempDir("kestrel-repl-mod-");
    dirs.push(dir1, dir2);
    const file1 = join(dir1, "live.db");
    const file2 = join(dir2, "live.db");
    const app1 = new DatabaseSync(file1);
    app1.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    app1.prepare("INSERT INTO t (v) VALUES ('x')").run();
    const app2 = new DatabaseSync(file2);
    app2.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    const errors1: string[] = [];
    const errors2: string[] = [];
    const logger1 = { step() {}, info() {}, error: (m: string) => errors1.push(m) };
    const logger2 = { step() {}, info() {}, error: (m: string) => errors2.push(m) };
    const failingBlobs: Blobstore = {
      async put() {
        return err(failure("TRANSIENT", "no blobstore"));
      },
      async get(key) {
        return ok(
          key.endsWith("replica.json") ? new TextEncoder().encode(JSON.stringify({ siteId: "test-site" })) : null,
        );
      },
      async remove() {
        return ok();
      },
      async move() {
        return ok();
      },
      async list() {
        return ok([]);
      },
    };
    const cfgBase = {
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: false,
    };
    const first = await module.setup(module.configSchema.parse({ siteId: "test-site", ...cfgBase, file: file1 }), {
      ...moduleDeps(failingBlobs, dir1),
      logger: logger1,
    });
    const second = await module.setup(module.configSchema.parse({ siteId: "test-site", ...cfgBase, file: file2 }), {
      ...moduleDeps(fakeBlobs(), dir2),
      logger: logger2,
    });
    await module.teardown!(first);
    await module.teardown!(second);
    app1.close();
    app2.close();
    expect(errors1).toHaveLength(1);
    expect(errors2).toHaveLength(0);
  });

  it("a transient blobstore failure surfaces as a retryable 503 from replication.sync", async () => {
    const dir = tempDir("kestrel-repl-mod-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const blobs = fakeBlobs();
    const cfg = {
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: false,
      file,
      siteId: "test-site",
    };
    const instance = await module.setup(module.configSchema.parse(cfg), moduleDeps(blobs, dir));
    const sync = module.steps!(instance).sync;
    blobs.failNext("TRANSIENT");
    const error = expectErr(
      await sync(createContext({ trigger: { kind: "http", name: "t" }, payload: {} })),
      "TRANSIENT",
    );
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
    await module.teardown!(instance);
  });

  it("prepareRestore step rejects an unparsable at parameter as VALIDATION", async () => {
    const dir = tempDir("kestrel-repl-mod-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const blobs = fakeBlobs();
    const cfg = {
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: false,
      file,
      siteId: "test-site",
    };
    const instance = await module.setup(module.configSchema.parse(cfg), moduleDeps(blobs, dir));
    const prepareRestore = module.steps!(instance).prepareRestore;
    const error = expectErr(
      await prepareRestore(createContext({ trigger: { kind: "http", name: "t" }, payload: { at: "not-a-date" } })),
      "VALIDATION",
    );
    expect(error.message).toMatch(/invalid "at" value/);
    await module.teardown!(instance);
  });

  it("prepareRestore step answers NOT_FOUND when no snapshot exists yet", async () => {
    const dir = tempDir("kestrel-repl-mod-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const blobs = fakeBlobs();
    const cfg = {
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: false,
      file,
      siteId: "test-site",
    };
    const instance = await module.setup(module.configSchema.parse(cfg), moduleDeps(blobs, dir));
    const prepareRestore = module.steps!(instance).prepareRestore;
    const error = expectErr(
      await prepareRestore(createContext({ trigger: { kind: "http", name: "t" }, payload: {} })),
      "NOT_FOUND",
    );
    expect(error.message).toMatch(/no snapshot/);
    await module.teardown!(instance);
  });
});

describe("replication/sqlite generation order, seal and other writers", () => {
  const stampOf = (ms: number): string =>
    new Date(ms)
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}Z$/, "Z");
  const orderKey = (ms: number): string => ms.toString(16).padStart(12, "0");

  function image(rows: number): Uint8Array {
    const dir = tempDir("kestrel-repl-image-");
    dirs.push(dir);
    const file = join(dir, "image.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    for (let i = 0; i < rows; i++) db.prepare("INSERT INTO t (v) VALUES (?)").run(`placed-${i}`);
    db.close();
    return new Uint8Array(readFileSync(file));
  }

  function place(blobs: ReturnType<typeof fakeBlobs>, generation: string, data: Uint8Array, origin: boolean): void {
    blobs.blobs.set(`replica/gen/${generation}/snapshot.db`, { data, contentType: "application/vnd.sqlite3" });
    if (origin)
      blobs.blobs.set(`replica/gen/${generation}/origin.json`, {
        data: new TextEncoder().encode(JSON.stringify({ kind: "restore", source: "backup-1", nonce: "nonce-1" })),
        contentType: "application/json",
      });
  }

  function readJson(blobs: ReturnType<typeof fakeBlobs>, key: string): unknown {
    const blob = blobs.blobs.get(key);
    if (!blob) throw new Error(`${key} is missing`);
    return JSON.parse(new TextDecoder().decode(blob.data));
  }

  function warningLogger(): { warnings: Array<{ message: string; data?: Record<string, unknown> }>; logger: Logger } {
    const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
    return {
      warnings,
      logger: {
        ...silentLogger,
        warn: (message, data) => warnings.push(data === undefined ? { message } : { message, data }),
      },
    };
  }

  it("names its first generation after a generation placed with a stamp ten minutes ahead, so the next restore picks this process's data", async () => {
    const { repl, blobs, insert, clock, restoredCount } = setup();
    const placed = stampOf(clock.now() + 10 * 60_000);
    place(blobs, placed, image(1), true);
    insert(3);
    const own = expectOk(await repl.sync()).generation;
    expect(own > placed).toBe(true);
    expect(own.slice(0, 16)).toBe(placed);
    expect(await restoredCount({})).toMatchObject({ generation: own, n: 3, ok: "ok" });
  });

  it("lists the snapshot of a generation named after one placed ahead of its clock at the time it was taken, so a restore to a time before that name finds it", async () => {
    const { repl, blobs, insert, clock, restoredCount } = setup();
    place(blobs, stampOf(clock.now() - 24 * 3600_000), image(1), false);
    place(blobs, stampOf(clock.now() + 10 * 60_000), image(2), true);
    const takenAt = clock.now();
    insert(3);
    const own = expectOk(await repl.sync()).generation;
    clock.advance(60_000);
    insert(4);
    expectOk(await repl.sync());
    const points = expectOk(await repl.points()).filter((point) => point.generation === own);
    expect(points.map((point) => [point.kind, point.at])).toEqual([
      ["snapshot", takenAt],
      ["wal", clock.now()],
    ]);
    expect(await restoredCount({ at: takenAt + 30_000 })).toMatchObject({ generation: own, n: 3, ok: "ok" });
    expect(await restoredCount({ at: clock.now() })).toMatchObject({ generation: own, n: 7, ok: "ok" });
  });

  it("names a later snapshot after a newer generation listed meanwhile", async () => {
    const { repl, blobs, insert, clock } = setup();
    insert(1);
    expectOk(await repl.sync());
    const placed = stampOf(clock.now() + 10 * 60_000);
    place(blobs, placed, image(1), true);
    clock.advance(1_000);
    expect(expectOk(await repl.snapshot()).generation > placed).toBe(true);
  });

  it("names its generation after a listed one of the same second whose order key is ahead of this process's clock", async () => {
    const { repl, blobs, insert, clock } = setup();
    const ahead = `${stampOf(clock.now())}-${orderKey(clock.now() + 500)}${"f".repeat(32)}`;
    place(blobs, ahead, image(1), false);
    clock.advance(100);
    insert(1);
    const own = expectOk(await repl.sync()).generation;
    expect(own > ahead).toBe(true);
    expect(own.slice(0, 16)).toBe(ahead.slice(0, 16));
  });

  it("seal ships the frames committed since the last sync, then writes sealed.json, and neither checkpoints, snapshots nor prunes although all three are due", async () => {
    const { repl, blobs, insert, clock, restoredCount } = setup({
      checkpointSeconds: 1,
      snapshotSeconds: 60,
      retentionSeconds: 60,
    });
    insert(2);
    const generation = expectOk(await repl.sync()).generation;
    const checkpointedAt = (await repl.status()).lastCheckpointAt;
    place(blobs, "20251201T000000Z", image(1), false);
    place(blobs, "20251202T000000Z", image(1), false);
    insert(3);
    clock.advance(5 * 60_000);
    const puts: string[] = [];
    const put = blobs.put.bind(blobs);
    blobs.put = async (key, data, options) => {
      puts.push(key);
      return put(key, data, options);
    };

    const sealed = expectOk(await repl.seal());

    const segments = [...blobs.blobs.keys()].filter(
      (key) => key.startsWith(`replica/gen/${generation}/wal/`) && key.endsWith(".wal"),
    );
    const seal = {
      lineage: expect.any(Number) as unknown,
      lastFrame: (await repl.status()).shippedFrames,
      segments: segments.length,
      at: clock.now(),
    };
    expect(readJson(blobs, `replica/gen/${generation}/sealed.json`)).toEqual(seal);
    expect(sealed).toEqual({ generation, ...seal });
    expect(puts.length).toBeGreaterThan(1);
    expect(puts.at(-1)).toBe(`replica/gen/${generation}/sealed.json`);
    expect(puts.slice(0, -1).every((key) => key.startsWith(`replica/gen/${generation}/wal/`))).toBe(true);
    expect([...blobs.blobs.keys()].filter((key) => key.endsWith("/snapshot.db"))).toHaveLength(3);
    expect((await repl.status()).lastCheckpointAt).toBe(checkpointedAt);
    expect(await restoredCount({ generation })).toMatchObject({ n: 5, ok: "ok" });
  });

  it("prunes the marker files of an expired generation with its snapshot and segments, and a generation of marker files alone", async () => {
    const { repl, blobs, insert, clock } = setup({ snapshotSeconds: 3600, retentionSeconds: 7200 });
    const placed = stampOf(clock.now() - 1000);
    place(blobs, placed, image(1), true);
    blobs.blobs.set(`replica/gen/${placed}/applied.json`, {
      data: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    blobs.blobs.set(`replica/gen/${placed}/sealed.json`, {
      data: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    const markersOnly = stampOf(clock.now() - 60_000);
    blobs.blobs.set(`replica/gen/${markersOnly}/sealed.json`, {
      data: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    insert(1);
    expectOk(await repl.sync());
    clock.advance(3 * 3600_000);
    insert(1);
    const second = expectOk(await repl.sync()).generation;
    clock.advance(3 * 3600_000);
    insert(1);
    const third = expectOk(await repl.sync());
    expect(third.pruned).toBeGreaterThan(0);
    expect([...new Set([...blobs.blobs.keys()].map((key) => key.split("/")[2]))].sort()).toEqual(
      [second, third.generation].sort(),
    );
  });

  it("seal before any sync takes the first snapshot when frames were committed, and seals it", async () => {
    const { repl, blobs, insert, restoredCount } = setup();
    insert(2);
    const sealed = expectOk(await repl.seal());
    if (sealed === null) throw new Error("expected a seal");
    expect([...blobs.blobs.keys()].sort()).toEqual([
      `replica/gen/${sealed.generation}/sealed.json`,
      `replica/gen/${sealed.generation}/snapshot.db`,
      `replica/gen/${sealed.generation}/snapshot.db.sha256`,
    ]);
    expect(sealed).toMatchObject({ segments: 0 });
    expect(await restoredCount({})).toMatchObject({ generation: sealed.generation, n: 2, ok: "ok" });
  });

  it("seal before any sync writes nothing when no frame was committed since the file was opened", async () => {
    const dir = tempDir("kestrel-repl-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const app = new DatabaseSync(file);
    app.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); PRAGMA wal_checkpoint(TRUNCATE)",
    );
    app.close();
    const blobs = fakeBlobs();
    const repl = createReplicationSqlite(
      {
        file,
        prefix: "replica/",
        checkpointBytes: 4 * 1024 * 1024,
        checkpointSeconds: 300,
        snapshotSeconds: 24 * 3600,
        retentionSeconds: 48 * 3600,
        restoreOnStart: true,
      },
      blobs,
      manualClock().now,
    );
    open.push(repl);
    expect(expectOk(await repl.seal())).toBeNull();
    expect(blobs.blobs.size).toBe(0);
  });

  it("notes another process writing into the same replica in health, staying ok, and logs one warning", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const firstLog = warningLogger();
    const first = setup({}, { blobs, clock, logger: firstLog.logger });
    first.insert(1);
    expectOk(await first.repl.sync());
    clock.advance(5 * 60_000);
    const secondLog = warningLogger();
    const second = setup({}, { blobs, clock, logger: secondLog.logger });
    second.insert(1);
    expectOk(await second.repl.sync());
    expect(second.repl.health()).toEqual({ ok: true });

    clock.advance(5 * 60_000);
    first.insert(1);
    expectOk(await first.repl.sync());
    expect(first.repl.health()).toEqual({
      ok: true,
      note: expect.stringContaining("another process writes to this replica") as unknown,
    });
    expect(first.repl.notes()).toEqual([
      { code: "other-writer", text: expect.stringContaining("another process writes to this replica") as unknown },
    ]);
    expect(second.repl.notes()).toEqual([]);
    expect(firstLog.warnings).toEqual([
      {
        message: expect.stringContaining("another process writes to this replica") as unknown,
        data: expect.objectContaining({ key: expect.stringContaining("/snapshot.db") as unknown }) as unknown,
      },
    ]);

    clock.advance(5 * 60_000);
    second.insert(1);
    expectOk(await second.repl.sync());
    expect(second.repl.health()).toEqual({
      ok: true,
      note: expect.stringContaining("another process writes to this replica") as unknown,
    });
    expect(secondLog.warnings).toEqual([
      {
        message: expect.stringContaining("another process writes to this replica") as unknown,
        data: expect.objectContaining({ key: expect.stringContaining("/wal/") as unknown }) as unknown,
      },
    ]);

    clock.advance(5 * 60_000);
    first.insert(1);
    expectOk(await first.repl.sync());
    expect(firstLog.warnings).toHaveLength(1);
  });

  it("notes a segment another process shipped after this one started and before its first sync", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const first = setup({}, { blobs, clock });
    first.insert(1);
    expectOk(await first.repl.sync());
    clock.advance(5_000);
    const log = warningLogger();
    const second = setup({}, { blobs, clock, logger: log.logger });
    clock.advance(5_000);
    first.insert(1);
    expect(expectOk(await first.repl.seal())?.segments).toBe(1);
    second.insert(1);
    expectOk(await second.repl.sync());
    expect(second.repl.health()).toEqual({
      ok: true,
      note: expect.stringContaining("another process writes to this replica") as unknown,
    });
    expect(log.warnings).toEqual([
      {
        message: expect.stringContaining("another process writes to this replica") as unknown,
        data: expect.objectContaining({ key: expect.stringContaining("/wal/") as unknown }) as unknown,
      },
    ]);
  });

  it("notes a snapshot that turns up after a listing made before the instance was created, and nothing that listing showed", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const earlier = stampOf(clock.now() - 60_000);
    place(blobs, earlier, image(1), false);
    const listedAt = clock.now();
    const keys = [...blobs.blobs.keys()];
    clock.advance(5_000);
    const other = `${stampOf(clock.now())}-${orderKey(clock.now())}${orderKey(clock.now())}${"0".repeat(20)}`;
    place(blobs, other, image(1), false);
    const log = warningLogger();
    const dir = tempDir("kestrel-repl-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const app = new DatabaseSync(file);
    app.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('x')",
    );
    const repl = createReplicationSqlite(
      {
        file,
        prefix: "replica/",
        checkpointBytes: 4 * 1024 * 1024,
        checkpointSeconds: 300,
        snapshotSeconds: 24 * 3600,
        retentionSeconds: 48 * 3600,
        restoreOnStart: true,
      },
      blobs,
      clock.now,
      { logger: log.logger, listedBefore: { keys, at: listedAt } },
    );
    open.push(repl);
    expectOk(await repl.sync());
    expect(repl.health()).toEqual({ ok: true, note: expect.stringContaining(`${other}/snapshot.db`) as unknown });
    expect(log.warnings).toHaveLength(1);
    app.close();
  });

  it("counts neither a generation placed with origin.json while it runs, nor one listed when it first looked, nor a segment stamped before it started", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const earlier = stampOf(clock.now() - 60_000);
    place(blobs, earlier, image(1), false);
    const log = warningLogger();
    const { repl, insert } = setup({}, { blobs, clock, logger: log.logger });
    insert(1);
    expectOk(await repl.sync());
    blobs.blobs.set(`replica/gen/${earlier}/wal/000001-000000-${stampOf(clock.now() - 30_000)}.wal`, {
      data: new Uint8Array([1]),
      contentType: "application/octet-stream",
    });
    clock.advance(60_000);
    place(blobs, stampOf(clock.now() + 10 * 60_000), image(1), true);
    insert(1);
    expectOk(await repl.sync());
    clock.advance(60_000);
    insert(1);
    expectOk(await repl.sync());
    expect(repl.health()).toEqual({ ok: true });
    expect(log.warnings).toEqual([]);
  });
});

describe("replication/sqlite acknowledgement of a placed restore", () => {
  const placedRestore = {
    applied: { generation: "20260101T000000Z", nonce: "nonce-1", restoredAt: 7 },
    origin: JSON.stringify({
      kind: "restore",
      source: "backup-1",
      requestedAt: "2026-01-01T00:00:00Z",
      nonce: "nonce-1",
    }),
  };

  function start(
    blobs: ReturnType<typeof fakeBlobs>,
    clock: Clock,
    extra: { onAcknowledged?: () => void; logger?: Logger; kestrelVersion?: () => string | undefined } = {},
  ): ReturnType<typeof setup> & { replication: Replication } {
    const base = setup({}, { blobs, clock });
    base.repl.close();
    open.splice(open.indexOf(base.repl), 1);
    const replication = createReplicationSqlite(base.config, blobs, clock.now, { placedRestore, ...extra });
    open.push(replication);
    return { ...base, replication };
  }

  const jsonAt = (blobs: ReturnType<typeof fakeBlobs>, key: string): unknown =>
    JSON.parse(new TextDecoder().decode(blobs.blobs.get(key)?.data));
  const keysOf = (blobs: ReturnType<typeof fakeBlobs>, name: string): string[] =>
    [...blobs.blobs.keys()].filter((key) => key.endsWith(`/${name}`)).sort();

  it("copies origin.json into every generation it starts before the acknowledgement, writes applied.json into those and the placed generation, and copies nothing after it", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    let acknowledged = 0;
    const { replication, insert } = start(blobs, clock, {
      onAcknowledged: () => {
        acknowledged += 1;
      },
    });
    insert(1);
    const first = expectOk(await replication.sync()).generation;
    clock.advance(1_000);
    const second = expectOk(await replication.snapshot()).generation;
    expect(keysOf(blobs, "origin.json")).toEqual([
      `replica/gen/${first}/origin.json`,
      `replica/gen/${second}/origin.json`,
    ]);
    expect(new TextDecoder().decode(blobs.blobs.get(`replica/gen/${first}/origin.json`)?.data)).toBe(
      placedRestore.origin,
    );
    expect(keysOf(blobs, "applied.json")).toEqual([]);

    replication.restoreHandled();
    clock.advance(1_000);
    expectOk(await replication.sync());
    expect(keysOf(blobs, "applied.json")).toEqual(
      [
        `replica/gen/${first}/applied.json`,
        `replica/gen/${second}/applied.json`,
        "replica/gen/20260101T000000Z/applied.json",
      ].sort(),
    );
    expect(
      JSON.parse(new TextDecoder().decode(blobs.blobs.get("replica/gen/20260101T000000Z/applied.json")?.data)),
    ).toEqual(placedRestore.applied);
    expect(acknowledged).toBe(1);

    clock.advance(1_000);
    const third = expectOk(await replication.snapshot()).generation;
    expectOk(await replication.sync());
    expect(blobs.blobs.has(`replica/gen/${third}/origin.json`)).toBe(false);
    expect(acknowledged).toBe(1);
  });

  it("names the version the kestrelVersion option answers at the time it writes sealed.json and applied.json", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const app: { version?: string } = {};
    const { replication, insert } = start(blobs, clock, { kestrelVersion: () => app.version });
    insert(1);
    expectOk(await replication.sync());
    app.version = "6.4.2";
    replication.restoreHandled();
    const sealed = expectOk(await replication.seal());
    if (sealed === null) throw new Error("expected a seal");
    expect(sealed.kestrelVersion).toBe("6.4.2");
    expect(jsonAt(blobs, `replica/gen/${sealed.generation}/sealed.json`)).toMatchObject({
      segments: sealed.segments,
      kestrelVersion: "6.4.2",
    });
    expect(jsonAt(blobs, "replica/gen/20260101T000000Z/applied.json")).toEqual({
      ...placedRestore.applied,
      kestrelVersion: "6.4.2",
    });
  });

  it("leaves kestrelVersion out of sealed.json and applied.json while the option answers no version", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const { replication, insert } = start(blobs, clock, { kestrelVersion: () => undefined });
    insert(1);
    replication.restoreHandled();
    const sealed = expectOk(await replication.seal());
    if (sealed === null) throw new Error("expected a seal");
    expect(jsonAt(blobs, `replica/gen/${sealed.generation}/sealed.json`)).not.toHaveProperty("kestrelVersion");
    expect(jsonAt(blobs, "replica/gen/20260101T000000Z/applied.json")).toEqual(placedRestore.applied);
  });

  it("acknowledges at the seal when the report was handled before it, and not when it was not", async () => {
    for (const handled of [true, false]) {
      const blobs = fakeBlobs();
      const clock = manualClock();
      const { replication, insert } = start(blobs, clock);
      insert(1);
      if (handled) replication.restoreHandled();
      const sealed = expectOk(await replication.seal());
      if (sealed === null) throw new Error("expected a seal");
      expect(keysOf(blobs, "applied.json")).toEqual(
        handled
          ? [`replica/gen/${sealed.generation}/applied.json`, "replica/gen/20260101T000000Z/applied.json"].sort()
          : [],
      );
    }
  });

  it("writes at the next sync only the applied.json files that a failed sync could not write", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const { replication, insert } = start(blobs, clock);
    insert(1);
    const own = expectOk(await replication.sync()).generation;
    replication.restoreHandled();
    const written: string[] = [];
    const put = blobs.put.bind(blobs);
    let failing = true;
    blobs.put = async (key, data, options) => {
      if (key.endsWith("/applied.json") && key.includes(own) && failing) {
        failing = false;
        return err(failure("TRANSIENT", "fakeBlobs: injected TRANSIENT"));
      }
      if (key.endsWith("/applied.json")) written.push(key);
      return put(key, data, options);
    };
    expectOk(await replication.sync());
    expect(written).toEqual(["replica/gen/20260101T000000Z/applied.json"]);
    expectOk(await replication.sync());
    expect(written).toEqual(["replica/gen/20260101T000000Z/applied.json", `replica/gen/${own}/applied.json`]);
    expectOk(await replication.sync());
    expect(written).toHaveLength(2);
  });

  it("writes no snapshot of a generation whose copy of origin.json could not be written, and fails the sync", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const { replication, insert } = start(blobs, clock);
    insert(1);
    const put = blobs.put.bind(blobs);
    blobs.put = async (key, data, options) =>
      key.endsWith("/origin.json")
        ? err(failure("TRANSIENT", "fakeBlobs: injected TRANSIENT"))
        : put(key, data, options);
    expectErr(await replication.sync(), "TRANSIENT");
    expect(keysOf(blobs, "snapshot.db")).toEqual([]);
    expect((await replication.status()).generation).toBeNull();
  });

  it("writes the copy of origin.json before the snapshot of a generation it starts, and removes the copy when the snapshot could not be written", async () => {
    const blobs = fakeBlobs();
    expectOk(await blobs.put("replica/gen/20260101T000000Z/snapshot.db", new Uint8Array([1])));
    const clock = manualClock();
    const { replication, insert } = start(blobs, clock);
    insert(1);
    const put = blobs.put.bind(blobs);
    const written: string[] = [];
    let failing = true;
    blobs.put = async (key, data, options) => {
      written.push(key.slice(key.lastIndexOf("/") + 1));
      if (key.endsWith("/snapshot.db") && failing) {
        failing = false;
        return err(failure("TRANSIENT", "fakeBlobs: injected TRANSIENT"));
      }
      return put(key, data, options);
    };
    expectErr(await replication.sync(), "TRANSIENT");
    expect(written).toEqual(["origin.json", "snapshot.db.sha256", "snapshot.db", "abandoned.json"]);
    expect(keysOf(blobs, "snapshot.db.sha256")).toEqual([]);
    expect(keysOf(blobs, "origin.json")).toEqual([]);
    expect((await replication.status()).generation).toBeNull();

    const generation = expectOk(await replication.sync()).generation;
    expect(written.slice(4, 7)).toEqual(["origin.json", "snapshot.db.sha256", "snapshot.db"]);
    expect(keysOf(blobs, "origin.json")).toEqual([`replica/gen/${generation}/origin.json`]);
  });

  it("notes another process that writes into a generation carrying a copy of origin.json", async () => {
    const blobs = fakeBlobs();
    const clock = manualClock();
    const log: string[] = [];
    const first = setup({}, { blobs, clock, logger: { ...silentLogger, warn: (message) => log.push(message) } });
    first.insert(1);
    expectOk(await first.repl.sync());
    clock.advance(5 * 60_000);
    const second = start(blobs, clock);
    second.insert(1);
    expectOk(await second.replication.sync());
    clock.advance(5 * 60_000);
    first.insert(1);
    expectOk(await first.repl.sync());
    expect(first.repl.health()).toEqual({
      ok: true,
      note: expect.stringContaining("another process writes to this replica") as unknown,
    });
    expect(first.repl.notes().map((note) => note.code)).toEqual(["restore-elsewhere"]);
    expect(log).toHaveLength(1);
  });
});

describe("replication/sqlite listing against the seal", () => {
  function sealedReplica(): { blobs: ReturnType<typeof fakeBlobs>; generation: string } {
    const blobs = fakeBlobs();
    const generation = "20260101T000000Z";
    blobs.blobs.set(`replica/gen/${generation}/snapshot.db`, {
      data: new Uint8Array([1]),
      contentType: "application/vnd.sqlite3",
    });
    for (let seq = 0; seq < 3; seq++)
      blobs.blobs.set(`replica/gen/${generation}/wal/000001-${String(seq).padStart(6, "0")}-20260101T000001Z.wal`, {
        data: new Uint8Array([1]),
        contentType: "application/octet-stream",
      });
    blobs.blobs.set(`replica/gen/${generation}/sealed.json`, {
      data: new TextEncoder().encode(JSON.stringify({ lineage: 1, lastFrame: 9, segments: 3, at: 0 })),
      contentType: "application/json",
    });
    return { blobs, generation };
  }

  it("lists again until the newest generation shows every segment its seal names", async () => {
    const { blobs, generation } = sealedReplica();
    const last = `replica/gen/${generation}/wal/000001-000002-20260101T000001Z.wal`;
    const lagging = blobs.blobs.get(last);
    blobs.blobs.delete(last);
    const waits: number[] = [];
    const listed = expectOk(
      await listSealedReplica(blobs, "replica/", {
        attempts: 5,
        delayMs: 100,
        sleep: async (ms) => {
          waits.push(ms);
          if (lagging && waits.length === 2) blobs.blobs.set(last, lagging);
        },
      }),
    );
    expect(waits).toEqual([100, 100]);
    expect(listed.missing).toBe(0);
    expect(listed.listing.points.filter((p) => p.kind === "wal")).toHaveLength(3);
  });

  it("answers how many sealed segments the last listing still lacks once the attempts are used up", async () => {
    const { blobs, generation } = sealedReplica();
    blobs.blobs.delete(`replica/gen/${generation}/wal/000001-000001-20260101T000001Z.wal`);
    const waits: number[] = [];
    const listed = expectOk(
      await listSealedReplica(blobs, "replica/", {
        attempts: 3,
        delayMs: 50,
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
    );
    expect(waits).toEqual([50, 50]);
    expect(listed).toMatchObject({ generation, segments: 3, missing: 1 });
  });

  it("counts a sequence number the listing lacks as missing although a segment uploaded twice under another time fills the count", async () => {
    const { blobs, generation } = sealedReplica();
    blobs.blobs.delete(`replica/gen/${generation}/wal/000001-000002-20260101T000001Z.wal`);
    blobs.blobs.set(`replica/gen/${generation}/wal/000001-000001-20260101T000003Z.wal`, {
      data: new Uint8Array([1]),
      contentType: "application/octet-stream",
    });
    const listed = expectOk(
      await listSealedReplica(blobs, "replica/", { attempts: 2, delayMs: 1, sleep: async () => {} }),
    );
    expect(listed).toMatchObject({ generation, segments: 3, missing: 1 });
  });

  it("lists once although a generation named with an order key after the newest snapshot shows origin.json alone", async () => {
    const { blobs } = sealedReplica();
    const orderKey = Date.UTC(2026, 0, 2).toString(16).padStart(12, "0");
    blobs.blobs.set(`replica/gen/20260102T000000Z-${orderKey}${orderKey}${"5a".repeat(10)}/origin.json`, {
      data: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    const waits: number[] = [];
    const listed = expectOk(
      await listSealedReplica(blobs, "replica/", {
        attempts: 3,
        delayMs: 50,
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
    );
    expect(waits).toEqual([]);
    expect(listed).toMatchObject({ generation: "20260101T000000Z", missing: 0, withoutSnapshot: [] });
  });

  it("lists again while a generation named by its time alone after the newest snapshot shows origin.json alone, and names it once the attempts are used up", async () => {
    const { blobs } = sealedReplica();
    blobs.blobs.set("replica/gen/20260102T000000Z/origin.json", {
      data: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    blobs.blobs.set("replica/gen/20251231T000000Z/origin.json", {
      data: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    const waits: number[] = [];
    const listed = expectOk(
      await listSealedReplica(blobs, "replica/", {
        attempts: 3,
        delayMs: 50,
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
    );
    expect(waits).toEqual([50, 50]);
    expect(listed).toMatchObject({ generation: "20260101T000000Z", missing: 0, withoutSnapshot: ["20260102T000000Z"] });
  });

  it("reads the seal of the newest generation although the listing shows neither it nor the last segment", async () => {
    const { blobs, generation } = sealedReplica();
    const hidden = [
      `replica/gen/${generation}/sealed.json`,
      `replica/gen/${generation}/wal/000001-000002-20260101T000001Z.wal`,
    ];
    const late: Blobstore = {
      ...blobs,
      async list(prefix) {
        const listed = await blobs.list(prefix);
        return listed.ok ? ok(listed.value.filter((info) => !hidden.includes(info.key))) : listed;
      },
    };
    const waits: number[] = [];
    const listed = expectOk(
      await listSealedReplica(late, "replica/", {
        attempts: 3,
        delayMs: 50,
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
    );
    expect(waits).toEqual([50, 50]);
    expect(listed).toMatchObject({ generation, segments: 3, missing: 1 });
  });

  it("reads the seal again once the listing shows it after a read found none", async () => {
    const { blobs, generation } = sealedReplica();
    const sealKey = `replica/gen/${generation}/sealed.json`;
    const lastKey = `replica/gen/${generation}/wal/000001-000002-20260101T000001Z.wal`;
    const seal = blobs.blobs.get(sealKey);
    let reads = 0;
    const stale: Blobstore = {
      ...blobs,
      async get(key) {
        if (key === sealKey) reads += 1;
        return blobs.get(key);
      },
      async list(prefix) {
        const listed = await blobs.list(prefix);
        return listed.ok ? ok(listed.value.filter((info) => info.key !== lastKey)) : listed;
      },
    };
    blobs.blobs.delete(sealKey);
    blobs.blobs.set(`replica/gen/20260102T000000Z/origin.json`, {
      data: new TextEncoder().encode("{}"),
      contentType: "application/json",
    });
    const listed = expectOk(
      await listSealedReplica(stale, "replica/", {
        attempts: 3,
        delayMs: 50,
        sleep: async () => {
          if (seal) blobs.blobs.set(sealKey, seal);
        },
      }),
    );
    expect(reads).toBe(2);
    expect(listed).toMatchObject({ generation, segments: 3, missing: 1 });
  });

  it("lists once when the newest generation has no seal and its listing lacks no number below the highest it shows", async () => {
    const { blobs, generation } = sealedReplica();
    blobs.blobs.delete(`replica/gen/${generation}/sealed.json`);
    blobs.blobs.delete(`replica/gen/${generation}/wal/000001-000002-20260101T000001Z.wal`);
    const waits: number[] = [];
    const listed = expectOk(
      await listSealedReplica(blobs, "replica/", {
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
    );
    expect(waits).toEqual([]);
    expect(listed).toMatchObject({ generation, segments: null, missing: 0, gaps: [] });
  });

  it("lists again while the newest generation has no seal and its listing lacks a number below the highest it shows, and names the numbers once the attempts are used up", async () => {
    const { blobs, generation } = sealedReplica();
    blobs.blobs.delete(`replica/gen/${generation}/sealed.json`);
    blobs.blobs.delete(`replica/gen/${generation}/wal/000001-000001-20260101T000001Z.wal`);
    const waits: number[] = [];
    const listed = expectOk(
      await listSealedReplica(blobs, "replica/", {
        attempts: 3,
        delayMs: 50,
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
    );
    expect(waits).toEqual([50, 50]);
    expect(listed).toMatchObject({ generation, segments: null, missing: 0, gaps: [1] });
  });

  it("names no gap for a sealed generation, whose seal counts the segments it lacks", async () => {
    const { blobs, generation } = sealedReplica();
    blobs.blobs.delete(`replica/gen/${generation}/wal/000001-000001-20260101T000001Z.wal`);
    const listed = expectOk(
      await listSealedReplica(blobs, "replica/", { attempts: 2, delayMs: 1, sleep: async () => {} }),
    );
    expect(listed).toMatchObject({ generation, segments: 3, missing: 1, gaps: [] });
  });
});

const MB = 1024 * 1024;

type Fault = "result" | "throw" | "missing";

interface Observation {
  inFlight: number;
  maxInFlight: number;
  maxOutstandingBytes: number;
  outstandingWhenStarted: Map<string, number>;
  startsAfterFailure: number;
  started: string[];
}

function observedBlobs(
  inner: ReturnType<typeof fakeBlobs>,
  options: {
    latency?: (index: number) => number;
    size?: (key: string, actual: number) => number;
    faults?: Map<number, Fault>;
  } = {},
): Blobstore & { seen: Observation } {
  const seen: Observation = {
    inFlight: 0,
    maxInFlight: 0,
    maxOutstandingBytes: 0,
    outstandingWhenStarted: new Map(),
    startsAfterFailure: 0,
    started: [],
  };
  const segmentKeys = (): string[] => [...inner.blobs.keys()].filter((k) => k.endsWith(".wal")).sort();
  const sizeOf = (key: string): number =>
    options.size?.(key, inner.blobs.get(key)?.data.byteLength ?? 0) ?? inner.blobs.get(key)?.data.byteLength ?? 0;
  const delivered = new Set<string>();
  let failed = false;
  const outstanding = (): number => {
    const keys = segmentKeys();
    const firstUndelivered = keys.findIndex((k) => !delivered.has(k));
    return seen.started
      .filter((k) => keys.indexOf(k) >= firstUndelivered)
      .reduce((sum, k) => sum + (delivered.has(k) ? (inner.blobs.get(k)?.data.byteLength ?? 0) : sizeOf(k)), 0);
  };
  return {
    seen,
    put: (k, data, o) => inner.put(k, data, o),
    remove: (k) => inner.remove(k),
    move: (a, b) => inner.move(a, b),
    async list(prefix) {
      const listed = await inner.list(prefix);
      return listed.ok ? ok(listed.value.map((info) => ({ key: info.key, size: sizeOf(info.key) }))) : listed;
    },
    async get(key) {
      const index = segmentKeys().indexOf(key);
      if (index < 0) return inner.get(key);
      if (failed) seen.startsAfterFailure += 1;
      seen.started.push(key);
      seen.inFlight += 1;
      seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
      const held = outstanding();
      seen.outstandingWhenStarted.set(key, held);
      seen.maxOutstandingBytes = Math.max(seen.maxOutstandingBytes, held);
      try {
        await new Promise((resolve) => setTimeout(resolve, options.latency?.(index) ?? 1));
        const fault = options.faults?.get(index);
        if (fault !== undefined) failed = true;
        if (fault === "throw") throw new Error(`read of segment ${index} interrupted`);
        if (fault === "result") return err(failure("TRANSIENT", `read of segment ${index} failed`));
        if (fault === "missing") return ok(null);
        delivered.add(key);
        return await inner.get(key);
      } finally {
        seen.inFlight -= 1;
      }
    },
  };
}

async function replicaWithSegments(count: number, rows = 1) {
  const s = setup();
  s.insert(3);
  expectOk(await s.repl.sync());
  for (let i = 0; i < count; i++) {
    s.clock.advance(30_000);
    s.insert(rows);
    expectOk(await s.repl.sync());
  }
  const keys = [...s.blobs.blobs.keys()].filter((k) => k.endsWith(".wal")).sort();
  const rowsOf = (file: string): string[] => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return boundaryCast<{ v: string }[]>(db.prepare("SELECT v FROM t ORDER BY id").all(), "host").map((r) => r.v);
    } finally {
      db.close();
    }
  };
  const restoreTo = (
    blobs: Blobstore,
    listed?: Parameters<typeof restoreFromBlobs>[4],
    sizes?: Parameters<typeof restoreFromBlobs>[5],
  ) => {
    const out = join(s.dir, `preload-${Math.random().toString(36).slice(2)}.db`);
    return { out, run: () => restoreFromBlobs(blobs, "replica/", {}, out, listed, sizes) };
  };
  return { ...s, keys, rowsOf, restoreTo };
}

describe("restoreFromBlobs with many segments", () => {
  it("reads segments in parallel, applies them in key order and rebuilds every row", async () => {
    const s = await replicaWithSegments(40);
    expect(s.keys.length).toBeGreaterThanOrEqual(40);
    const store = observedBlobs(s.blobs, { latency: (index) => 2 + (s.keys.length - index) });
    const { out, run } = s.restoreTo(store);
    const restored = expectOk(await run());
    expect(store.seen.maxInFlight).toBe(8);
    expect(store.seen.inFlight).toBe(0);
    expect(s.rowsOf(out)).toEqual(s.rowsOf(s.file));
    expect(restored.segments).toBe(s.keys.length);
  });

  it("reports the segments it applied and the bytes it read", async () => {
    const s = await replicaWithSegments(5);
    const { run } = s.restoreTo(s.blobs);
    const restored = expectOk(await run());
    const all = [...s.blobs.blobs].filter(([k]) => /\/gen\/[^/]+\/(snapshot\.db|wal\/[^/]+\.wal)$/.test(k));
    expect(restored.segments).toBe(s.keys.length);
    expect(restored.bytes).toBe(all.reduce((sum, [, b]) => sum + b.data.byteLength, 0));
  });

  it("keeps the segments it holds that are not applied yet under 64 MiB by their listed sizes", async () => {
    const s = await replicaWithSegments(24);
    const store = observedBlobs(s.blobs, {
      size: (key) => (key.endsWith(".wal") ? 20 * MB : 1024),
      latency: (index) => 2 + ((index * 7) % 5),
    });
    const { out, run } = s.restoreTo(store);
    expectOk(await run());
    expect(store.seen.maxOutstandingBytes).toBeLessThanOrEqual(64 * MB);
    expect(store.seen.maxInFlight).toBeGreaterThanOrEqual(2);
    expect(store.seen.maxInFlight).toBeLessThanOrEqual(3);
    expect(s.rowsOf(out)).toEqual(s.rowsOf(s.file));
  });

  it("lets a segment above the limit through when nothing else is held, and starts nothing beside it", async () => {
    const s = await replicaWithSegments(12);
    const big = s.keys[5] ?? "";
    const store = observedBlobs(s.blobs, {
      size: (key) => (key === big ? 100 * MB : key.endsWith(".wal") ? 1024 : 4096),
      latency: (index) => (index === 5 ? 20 : 2),
    });
    const { out, run } = s.restoreTo(store);
    expectOk(await run());
    expect(store.seen.outstandingWhenStarted.get(big)).toBe(100 * MB);
    expect(store.seen.started.indexOf(big)).toBe(5);
    expect([...store.seen.outstandingWhenStarted].filter(([k]) => k !== big).every(([, held]) => held <= 64 * MB)).toBe(
      true,
    );
    expect(s.rowsOf(out)).toEqual(s.rowsOf(s.file));
  });

  it("rebuilds from a segment of more than 4 MiB", async () => {
    const s = setup();
    s.insert(3);
    expectOk(await s.repl.sync());
    s.clock.advance(30_000);
    s.app.prepare("INSERT INTO t (v) VALUES (?)").run("x".repeat(6 * MB));
    s.insert(2);
    expectOk(await s.repl.sync());
    const segments = [...s.blobs.blobs].filter(([k]) => k.endsWith(".wal"));
    expect(Math.max(...segments.map(([, b]) => b.data.byteLength))).toBeGreaterThan(4 * MB);
    const store = observedBlobs(s.blobs);
    const out = join(s.dir, "big.db");
    expectOk(await restoreFromBlobs(store, "replica/", {}, out));
    const db = new DatabaseSync(out, { readOnly: true });
    expect(boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n).toBe(6);
    db.close();
  });

  it("reserves a segment of a listing that carries no sizes at the 4 MiB a segment targets", async () => {
    const s = await replicaWithSegments(30);
    const listing = expectOk(await listReplica(s.blobs, "replica/"));
    const store = observedBlobs(s.blobs, { size: () => 4 * MB, latency: () => 3 });
    const { out, run } = s.restoreTo(store, listing.points);
    expectOk(await run());
    expect(store.seen.maxOutstandingBytes).toBeLessThanOrEqual(64 * MB);
    expect(s.rowsOf(out)).toEqual(s.rowsOf(s.file));
  });

  it("starts no read after the first failure, waits for the reads under way and answers the first failed segment in key order", async () => {
    const s = await replicaWithSegments(30);
    const store = observedBlobs(s.blobs, {
      latency: (index) => (index === 3 ? 30 : 4),
      faults: new Map<number, Fault>([
        [3, "result"],
        [6, "result"],
      ]),
    });
    const { out, run } = s.restoreTo(store);
    const failed = expectErr(await run(), "TRANSIENT");
    expect(failed.message).toContain("read of segment 3 failed");
    expect(store.seen.inFlight).toBe(0);
    expect(store.seen.startsAfterFailure).toBe(0);
    expect(store.seen.started.length).toBeLessThan(s.keys.length);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(`${out}.part`)).toBe(false);
  });

  it("answers a segment that reads as missing with NOT_FOUND naming it", async () => {
    const s = await replicaWithSegments(12);
    const store = observedBlobs(s.blobs, { faults: new Map<number, Fault>([[4, "missing"]]) });
    const { run } = s.restoreTo(store);
    const failed = expectErr(await run(), "NOT_FOUND");
    expect(failed.message).toContain(s.keys[4] ?? "");
    expect(store.seen.inFlight).toBe(0);
  });

  it("rethrows what a read throws after the reads under way ended", async () => {
    const s = await replicaWithSegments(20);
    const store = observedBlobs(s.blobs, {
      latency: (index) => (index === 2 ? 10 : 3),
      faults: new Map<number, Fault>([[2, "throw"]]),
    });
    const { run } = s.restoreTo(store);
    await expect(run()).rejects.toThrow("read of segment 2 interrupted");
    expect(store.seen.inFlight).toBe(0);
    expect(store.seen.startsAfterFailure).toBe(0);
  });

  it("answers the same restore as before with a listing handed in", async () => {
    const s = await replicaWithSegments(10);
    const listing = expectOk(await listReplica(s.blobs, "replica/"));
    const { out, run } = s.restoreTo(s.blobs, listing.points, listing.sizes);
    expectOk(await run());
    expect(s.rowsOf(out)).toEqual(s.rowsOf(s.file));
  });
});

describe("replica listing", () => {
  it("keeps the size the store lists for every snapshot and segment next to the points", async () => {
    const s = await replicaWithSegments(3);
    const listing = expectOk(await listReplica(s.blobs, "replica/"));
    expect(listing.sizes?.size).toBe(listing.points.length);
    for (const point of listing.points)
      expect(listing.sizes?.get(point.key)).toBe(s.blobs.blobs.get(point.key)?.data.byteLength);
    expect(Object.keys(listing.points[0] ?? {}).sort()).toEqual(["at", "generation", "key", "kind"]);
  });
});

describe("prepareRestore answer", () => {
  it("carries generation, at, file and restartRequired and nothing more", async () => {
    const s = await replicaWithSegments(4);
    const prepared = expectOk(await s.repl.prepareRestore({}));
    expect(Object.keys(prepared).sort()).toEqual(["at", "file", "generation", "restartRequired"]);
  });
});

describe("status segmentsSinceSnapshot", () => {
  const shipped = (blobs: ReturnType<typeof fakeBlobs>, generation: string): number =>
    [...blobs.blobs.keys()].filter((k) => k.includes(`/${generation}/wal/`) && k.endsWith(".wal")).length;

  it("counts the segments of the current generation and starts over with every snapshot", async () => {
    const s = setup();
    expect((await s.repl.status()).segmentsSinceSnapshot).toBe(0);
    s.insert(2);
    expectOk(await s.repl.sync());
    for (let i = 0; i < 4; i++) {
      s.clock.advance(30_000);
      s.insert(1);
      expectOk(await s.repl.sync());
    }
    const status = await s.repl.status();
    expect(status.generation).not.toBeNull();
    expect(status.segmentsSinceSnapshot).toBeGreaterThanOrEqual(4);
    expect(status.segmentsSinceSnapshot).toBe(shipped(s.blobs, status.generation ?? ""));
    expectOk(await s.repl.snapshot());
    expect((await s.repl.status()).segmentsSinceSnapshot).toBe(0);
  });
});

describe("restoreFromBlobs to a point in time", () => {
  async function timedReplica(steps: readonly number[]) {
    const s = setup();
    s.insert(1);
    expectOk(await s.repl.sync());
    const times: number[] = [];
    for (const step of steps) {
      s.clock.advance(step);
      s.insert(1);
      expectOk(await s.repl.sync());
      times.push(s.clock.now());
    }
    const segments = [...s.blobs.blobs.keys()].filter((key) => key.endsWith(".wal")).sort();
    expect(segments).toHaveLength(steps.length);
    const generation = segments[0]?.split("/")[2] ?? "";
    return { ...s, times, segments, generation };
  }

  it("refuses a gap in the segment numbers before the time with NOT_FOUND naming the generation and the missing numbers", async () => {
    const s = await timedReplica([10_000, 10_000, 10_000, 10_000]);
    s.blobs.blobs.delete(s.segments[1] ?? "");
    s.blobs.blobs.delete(s.segments[2] ?? "");
    const error = expectErr(await s.restoreResult({ at: s.times[3] ?? 0 }), "NOT_FOUND");
    expect(error.message).toContain(s.generation);
    expect(error.message).toMatch(/segments 1, 2\b/);
    expect(expectErr(await s.restoreResult({ at: s.times[0] ?? 0 }), "NOT_FOUND").message).toMatch(/segments 1, 2\b/);
  });

  it("applies the segments before a gap that lies after the first segment stamped after the time", async () => {
    const s = await timedReplica([10_000, 10_000, 10_000, 10_000]);
    s.blobs.blobs.delete(s.segments[3] ?? "");
    expect(await s.restoredCount({ at: s.times[1] ?? 0 })).toMatchObject({
      n: 3,
      ok: "ok",
      segments: 2,
      at: s.times[1],
    });
  });

  it("stops at the first segment after the time, so a segment stamped earlier after the clock jumped back is not applied", async () => {
    const s = await timedReplica([10_000, 10_000, -15_000]);
    expect(s.times[2]).toBeLessThan(s.times[0] ?? 0);
    expect(await s.restoredCount({ at: (s.times[0] ?? 0) + 1_000 })).toMatchObject({
      n: 2,
      ok: "ok",
      segments: 1,
      at: s.times[0],
    });
  });

  it("applies the segments of a listing handed in out of order by their keys", async () => {
    const s = await timedReplica([10_000, 10_000, 10_000]);
    const listing = expectOk(await listReplica(s.blobs, "replica/"));
    const out = join(s.dir, "shuffled.db");
    const restored = expectOk(
      await restoreFromBlobs(
        s.blobs,
        "replica/",
        { at: s.times[1] ?? 0 },
        out,
        [...listing.points].reverse(),
        listing.sizes,
      ),
    );
    expect(restored).toMatchObject({ segments: 2, at: s.times[1] });
    const db = new DatabaseSync(out, { readOnly: true });
    expect(boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n).toBe(3);
    db.close();
  });

  it("prepareRestore to a time across a gap answers NOT_FOUND and writes no restore file", async () => {
    const s = await timedReplica([10_000, 10_000, 10_000]);
    s.blobs.blobs.delete(s.segments[1] ?? "");
    const error = expectErr(await s.repl.prepareRestore({ at: s.times[2] ?? 0 }), "NOT_FOUND");
    expect(error.message).toContain(s.generation);
    expect(expectErr(await s.repl.prepareRestore({ at: s.times[1] ?? 0 }), "NOT_FOUND").message).toMatch(/segment 1\b/);
    expect(existsSync(restoreMarker(s.file))).toBe(false);
    expect((await s.repl.status()).pendingRestore).toBeNull();
  });
});
