import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, rmSync, statSync } from "node:fs";
import type * as FsPromisesModule from "node:fs/promises";
import { endianness } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, restoreFromBlobs, type Replication, type ReplicationOptions } from "./impl.ts";
import replication from "./module.ts";
import { referenceRestore, referenceSnapshot } from "./reference.fixture.ts";
import { WAL_HEADER_SIZE } from "./wal.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const io = vi.hoisted(() => ({ beforeRead: null as null | ((path: string) => Promise<void> | void) }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const path = String(args[0]);
      const read = handle.read.bind(handle);
      Object.defineProperty(handle, "read", {
        value: async (buffer: Uint8Array, offset: number, length: number, position: number) => {
          await io.beforeRead?.(path);
          return read(buffer, offset, length, position);
        },
      });
      return handle;
    },
  };
});

function memoryBlobs(): Blobstore & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(key, data) {
      blobs.set(key, data);
      return ok();
    },
    async get(key) {
      const blob = blobs.get(key);
      return ok(blob ? new Uint8Array(blob) : null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const blob = blobs.get(from);
      if (blob) blobs.set(to, blob);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, blob]) => ({ key, size: blob.byteLength })),
      );
    },
  };
}

const dirs: string[] = [];
const open: Replication[] = [];
const apps: DatabaseSync[] = [];
const workers: Worker[] = [];

beforeEach(() => {
  io.beforeRead = null;
});

afterEach(async () => {
  io.beforeRead = null;
  for (const w of workers.splice(0)) await w.terminate();
  for (const r of open.splice(0)) r.close();
  for (const release of hung.splice(0)) release();
  await sleep(20);
  for (const a of apps.splice(0)) a.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const hung: Array<() => void> = [];
const hang = <T>(value: T) => new Promise<T>((resolve) => hung.push(() => resolve(value)));

type Overrides = {
  checkpointBytes?: number;
  checkpointSeconds?: number;
  snapshotSeconds?: number;
  retentionSeconds?: number;
};

function live(overrides: { autoVacuum?: boolean } = {}) {
  const dir = tempDir("kestrel-repl-snap-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  apps.push(app);
  if (overrides.autoVacuum) app.exec("PRAGMA auto_vacuum = INCREMENTAL");
  app.exec(
    "PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE counter (k TEXT PRIMARY KEY, n INTEGER); INSERT INTO counter VALUES ('main', 0), ('other', 0)",
  );
  let t = Date.UTC(2026, 0, 1);
  const clock = {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
  const stmt = app.prepare("INSERT INTO t (v) VALUES (?)");
  const insert = (n: number, width = 100) => {
    app.exec("BEGIN");
    for (let i = 0; i < n; i++) stmt.run(`${i}-`.padEnd(width, "x"));
    app.exec("COMMIT");
  };
  const bump = app.prepare("UPDATE counter SET n = n + 1 WHERE k = 'main'");
  const counted = (width = 600) => {
    app.exec("BEGIN");
    stmt.run("main-".padEnd(width, "c"));
    bump.run();
    app.exec("COMMIT");
  };
  const blobs = memoryBlobs();
  const start = (
    config: Overrides = {},
    options: Pick<ReplicationOptions, "checkIntervalMs" | "copyBackBytes"> = {},
  ) => {
    const repl = createReplicationSqlite(
      {
        file,
        prefix: "replica/",
        checkpointBytes: 1024 * 1024 * 1024,
        checkpointSeconds: 100_000,
        snapshotSeconds: 24 * 3600,
        retentionSeconds: 48 * 3600,
        restoreOnStart: true,
        ...config,
      },
      blobs,
      clock.now,
      { checkIntervalMs: 3_600_000, ...options },
    );
    open.push(repl);
    return repl;
  };
  const walSize = () => {
    try {
      return statSync(`${file}-wal`).size;
    } catch {
      return 0;
    }
  };
  return { dir, file, app, blobs, clock, insert, counted, start, walSize };
}

function fingerprint(db: DatabaseSync): {
  n: number;
  s: number | null;
  main: number;
  other: number;
  mainRows: number;
  otherRows: number;
} {
  const rows = boundaryCast<{ n: number; s: number | null }>(
    db.prepare("SELECT count(*) AS n, sum(length(v) * id) AS s FROM t").get(),
    "host",
  );
  const counters = boundaryCast<Array<{ k: string; n: number }>>(db.prepare("SELECT k, n FROM counter").all(), "host");
  const by = (k: string) => counters.find((c) => c.k === k)?.n ?? -1;
  const tagged = (tag: string) =>
    boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t WHERE v LIKE ?").get(`${tag}-%`), "host").n;
  return { ...rows, main: by("main"), other: by("other"), mainRows: tagged("main"), otherRows: tagged("other") };
}

async function restored(blobs: Blobstore, dir: string, target: { generation?: string; at?: number } = {}) {
  const out = join(dir, `restore-${Math.random().toString(36).slice(2)}.db`);
  const result = expectOk(await restoreFromBlobs(blobs, "replica/", target, out));
  const db = new DatabaseSync(out);
  try {
    return {
      ...result,
      ...fingerprint(db),
      check: boundaryCast<{ integrity_check: string }>(db.prepare("PRAGMA integrity_check").get(), "host")
        .integrity_check,
      bytes: new Uint8Array(readFileSync(out)),
    };
  } finally {
    db.close();
  }
}

function snapshotOf(blobs: ReturnType<typeof memoryBlobs>, generation: string): Uint8Array {
  const snapshot = blobs.blobs.get(`replica/gen/${generation}/snapshot.db`);
  if (!snapshot) throw new Error(`no snapshot in ${generation}`);
  return snapshot;
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

function otherThreadWriter(file: string, ms: number): Promise<number> {
  const source = `
    const { DatabaseSync } = require("node:sqlite");
    const { workerData, parentPort } = require("node:worker_threads");
    const db = new DatabaseSync(workerData.file);
    db.exec("PRAGMA busy_timeout = 5000");
    const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
    const bump = db.prepare("UPDATE counter SET n = n + 1 WHERE k = 'other'");
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const until = Date.now() + workerData.ms;
    let i = 0;
    while (Date.now() < until) {
      db.exec("BEGIN IMMEDIATE");
      insert.run("other-".padEnd(1500, "o"));
      bump.run();
      if (workerData.holdMs) Atomics.wait(pause, 0, 0, workerData.holdMs);
      db.exec("COMMIT");
      i++;
      Atomics.wait(pause, 0, 0, 1);
    }
    db.close();
    parentPort.postMessage(i);
  `;
  const worker = new Worker(source, { eval: true, workerData: { file, ms } });
  workers.push(worker);
  return new Promise<number>((resolve, reject) => {
    worker.once("message", (n: number) => resolve(n));
    worker.once("error", reject);
  });
}

const MB = 1024 * 1024;

function killedWriter(file: string, imageMb: number, walMb: number): void {
  const source = `
    const { DatabaseSync } = require("node:sqlite");
    const { statSync } = require("node:fs");
    const [file, imageMb, walMb] = process.argv.slice(1);
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE counter (k TEXT PRIMARY KEY, n INTEGER); INSERT INTO counter VALUES ('main', 0), ('other', 0)");
    const rows = Math.ceil((Number(imageMb) * 1024 * 1024) / 4096);
    const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
    db.exec("BEGIN");
    for (let i = 0; i < rows; i++) insert.run(String(i).padEnd(3800, "s"));
    db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0");
    const update = db.prepare("UPDATE t SET v = ? WHERE id = ?");
    for (let round = 0; statSync(file + "-wal").size < Number(walMb) * 1024 * 1024; round++) {
      db.exec("BEGIN");
      for (let i = 0; i < 200; i++) update.run((round + "-" + i + "-").padEnd(3800, "u"), 1 + ((round * 200 + i) % rows));
      db.exec("COMMIT");
    }
    process.kill(process.pid, "SIGKILL");
  `;
  const run = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "-e", source, file, String(imageMb), String(walMb)],
    { encoding: "utf8" },
  );
  if (run.signal !== "SIGKILL") throw new Error(`the writer was not killed: ${run.stderr}`);
}

async function whileCheckpointLockIsHeld<T>(task: () => Promise<T>): Promise<T> {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the statement as this
  const original = StatementSync.prototype.get;
  const busy = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
    this: StatementSync,
    ...args: Parameters<typeof original>
  ) {
    return this.sourceSQL.includes("wal_checkpoint(PASSIVE)")
      ? { busy: 1, log: -1, checkpointed: -1 }
      : original.apply(this, args);
  });
  try {
    return await task();
  } finally {
    busy.mockRestore();
  }
}

function walIndex(file: string): { frames: () => number; backfilled: () => number; attempted: () => number } {
  const little = endianness() === "LE";
  const read = (offset: number): number => {
    try {
      const shm = readFileSync(`${file}-shm`);
      return shm.byteLength < 100
        ? 0
        : new DataView(shm.buffer, shm.byteOffset, shm.byteLength).getUint32(offset, little);
    } catch {
      return 0;
    }
  };
  return { frames: () => read(16), backfilled: () => read(96), attempted: () => read(128) };
}

function copiedBackOnThisThread(file: string): { frames: () => number; largest: () => number; stop: () => void } {
  const { backfilled } = walIndex(file);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the statement as this
  const original = StatementSync.prototype.get;
  let frames = 0;
  let largest = 0;
  const spy = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
    this: StatementSync,
    ...args: Parameters<typeof original>
  ) {
    if (!this.sourceSQL.includes("wal_checkpoint")) return original.apply(this, args);
    const before = backfilled();
    const row = original.apply(this, args);
    const copied = Math.max(0, backfilled() - before);
    frames += copied;
    largest = Math.max(largest, copied);
    return row;
  });
  return { frames: () => frames, largest: () => largest, stop: () => spy.mockRestore() };
}

function threadWriter(
  file: string,
  options: {
    ms: number;
    rowsPerCommit: number;
    pauseMs: number;
    holdMs?: number;
    unsynced?: boolean;
    gate?: Int32Array;
    commits?: number;
  },
): Promise<number> {
  const source = `
    const { DatabaseSync } = require("node:sqlite");
    const { workerData, parentPort } = require("node:worker_threads");
    const db = new DatabaseSync(workerData.file);
    db.exec("PRAGMA busy_timeout = 10000; PRAGMA wal_autocheckpoint = 0");
    if (workerData.unsynced) db.exec("PRAGMA synchronous = OFF");
    const insert = db.prepare("INSERT INTO t (v) VALUES (?)");
    const bump = db.prepare("UPDATE counter SET n = n + 1 WHERE k = 'other'");
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const gate = workerData.gate;
    const until = Date.now() + workerData.ms;
    let i = 0;
    while (Date.now() < until && i !== workerData.commits && !(gate && Atomics.load(gate, 3) === 1)) {
      if (gate && Atomics.load(gate, 0) === 1) {
        Atomics.store(gate, 1, 1);
        Atomics.notify(gate, 1);
        while (Atomics.load(gate, 0) === 1) Atomics.wait(gate, 0, 1, 100);
        Atomics.store(gate, 1, 0);
      }
      db.exec("BEGIN IMMEDIATE");
      for (let row = 0; row < workerData.rowsPerCommit; row++) insert.run("other-".padEnd(3800, "o"));
      bump.run();
      if (workerData.holdMs) Atomics.wait(pause, 0, 0, workerData.holdMs);
      db.exec("COMMIT");
      i++;
      Atomics.wait(pause, 0, 0, workerData.pauseMs);
    }
    if (gate) {
      Atomics.store(gate, 2, 1);
      Atomics.store(gate, 1, 1);
      Atomics.notify(gate, 1);
    }
    db.close();
    parentPort.postMessage(i);
  `;
  const worker = new Worker(source, { eval: true, workerData: { file, ...options } });
  workers.push(worker);
  return new Promise<number>((resolve, reject) => {
    worker.once("message", (n: number) => resolve(n));
    worker.once("error", reject);
  });
}

function restartsBetweenCommits(gate: Int32Array): { busy: number[]; stop: () => void } {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the statement as this
  const original = StatementSync.prototype.get;
  const busy: number[] = [];
  const spy = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
    this: StatementSync,
    ...args: Parameters<typeof original>
  ) {
    if (!this.sourceSQL.includes("wal_checkpoint(RESTART)")) return original.apply(this, args);
    if (Atomics.load(gate, 2) === 0) {
      Atomics.store(gate, 1, 0);
      Atomics.store(gate, 0, 1);
      Atomics.wait(gate, 1, 0, 10_000);
    }
    try {
      const row = original.apply(this, args);
      busy.push(boundaryCast<{ busy: number } | undefined>(row, "host")?.busy ?? -1);
      return row;
    } finally {
      Atomics.store(gate, 0, 0);
      Atomics.notify(gate, 0);
    }
  });
  return { busy, stop: () => spy.mockRestore() };
}

function checkpointWaitingOnAnotherThread(
  file: string,
  busyMs: number,
): { started: Promise<void>; done: Promise<void> } {
  const source = `
    const { DatabaseSync } = require("node:sqlite");
    const { workerData, parentPort } = require("node:worker_threads");
    const db = new DatabaseSync(workerData.file);
    db.exec("PRAGMA busy_timeout = " + workerData.busyMs);
    parentPort.postMessage("started");
    db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    db.close();
    parentPort.postMessage("done");
  `;
  const worker = new Worker(source, { eval: true, workerData: { file, busyMs } });
  workers.push(worker);
  const message = (expected: string) =>
    new Promise<void>((resolve, reject) => {
      const listen = (value: unknown): void => {
        if (value !== expected) return;
        worker.off("message", listen);
        resolve();
      };
      worker.on("message", listen);
      worker.once("error", reject);
    });
  return { started: message("started"), done: message("done") };
}

async function measured<T>(
  task: () => Promise<T>,
): Promise<{ value: T; ms: number; longestMs: number; p99Ms: number; peakBuffers: number; peakRss: number }> {
  const delay = monitorEventLoopDelay({ resolution: 5 });
  const baseline = process.memoryUsage();
  let peakBuffers = 0;
  let peakRss = 0;
  let lastTick = performance.now();
  let longestGap = 0;
  const sampler = setInterval(() => {
    const tick = performance.now();
    longestGap = Math.max(longestGap, tick - lastTick);
    lastTick = tick;
    const usage = process.memoryUsage();
    peakBuffers = Math.max(peakBuffers, usage.arrayBuffers - baseline.arrayBuffers);
    peakRss = Math.max(peakRss, usage.rss - baseline.rss);
  }, 2);
  delay.enable();
  await sleep(50);
  const started = performance.now();
  const value = await task();
  const ms = performance.now() - started;
  await sleep(20);
  delay.disable();
  clearInterval(sampler);
  return {
    value,
    ms,
    longestMs: Math.max(delay.max / 1e6, longestGap),
    p99Ms: delay.percentile(99) / 1e6,
    peakBuffers,
    peakRss,
  };
}

function reportMeasurement(name: string, values: Record<string, number>): void {
  const report = process.env.KESTREL_REPLICATION_SNAPSHOT_TEST_REPORT;
  const rounded = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Math.round(value * 10) / 10]));
  if (report) appendFileSync(report, `${JSON.stringify({ test: name, ...rounded })}\n`);
}

describe("replication/sqlite snapshot image", () => {
  const states: Array<[string, (l: ReturnType<typeof live>) => Promise<Replication>]> = [
    [
      "a WAL that holds no frames",
      async (l) => {
        l.insert(200, 900);
        l.app.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        return l.start();
      },
    ],
    [
      "a WAL written before the first snapshot, which the snapshot copies back before it reads the database file",
      async (l) => {
        l.insert(50, 900);
        l.app.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        const repl = l.start();
        for (let i = 0; i < 30; i++) l.insert(20, 1800);
        return repl;
      },
    ],
    [
      "a WAL whose frames up to the snapshot's read transaction are copied back and whose frames after it are not",
      async (l) => {
        l.app.exec("PRAGMA wal_autocheckpoint = 0");
        for (let i = 0; i < 10; i++) l.insert(20, 1800);
        const repl = l.start();
        let committed = false;
        io.beforeRead = (path) => {
          if (committed || path !== `${l.file}-wal`) return;
          committed = true;
          for (let i = 0; i < 10; i++) l.insert(20, 2600);
        };
        return repl;
      },
    ],
    [
      "a WAL none of whose frames are copied back yet",
      async (l) => {
        l.insert(50, 900);
        l.app.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        const repl = l.start();
        expectOk(await repl.sync());
        for (let i = 0; i < 30; i++) l.insert(20, 1800);
        return repl;
      },
    ],
    [
      "a WAL that started over and still holds frames of its previous lineage behind the new ones",
      async (l) => {
        l.insert(40, 900);
        const repl = l.start({ checkpointSeconds: 1 });
        for (let i = 0; i < 20; i++) l.insert(20, 2000);
        l.clock.advance(2_000);
        expect(expectOk(await repl.sync()).checkpointed).toBe(true);
        l.insert(3, 700);
        return repl;
      },
    ],
    [
      "a WAL every frame of which a checkpoint already copied back",
      async (l) => {
        l.insert(40, 900);
        const repl = l.start({ checkpointSeconds: 1 });
        for (let i = 0; i < 20; i++) l.insert(20, 2000);
        l.clock.advance(2_000);
        expect(expectOk(await repl.sync()).checkpointed).toBe(true);
        return repl;
      },
    ],
  ];

  it.each(states)(
    "is the database file with every committed frame applied, byte for byte, for %s",
    async (_name, prepare) => {
      const l = live();
      const repl = await prepare(l);
      const generation = expectOk(await repl.snapshot()).generation;
      io.beforeRead = null;
      expect(same(snapshotOf(l.blobs, generation), referenceSnapshot(l.file))).toBe(true);
      expect(await restored(l.blobs, l.dir, { generation })).toMatchObject({ ...fingerprint(l.app), check: "ok" });
    },
  );

  it.each(states)(
    "is the same image, byte for byte, when another connection holds the checkpoint lock, for %s",
    async (_name, prepare) => {
      const l = live();
      const repl = await prepare(l);
      const generation = expectOk(await whileCheckpointLockIsHeld(() => repl.snapshot())).generation;
      io.beforeRead = null;
      expect(same(snapshotOf(l.blobs, generation), referenceSnapshot(l.file))).toBe(true);
      expect(await restored(l.blobs, l.dir, { generation })).toMatchObject({ ...fingerprint(l.app), check: "ok" });
    },
  );

  it("is the database file with every committed frame applied, byte for byte, after transactions that shrink and grow the database", async () => {
    const l = live({ autoVacuum: true });
    l.insert(100, 2000);
    l.app.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const repl = l.start();
    expectOk(await repl.sync());
    for (let i = 0; i < 10; i++) l.insert(30, 3000);
    l.app.exec("DELETE FROM t WHERE id % 3 <> 0; PRAGMA incremental_vacuum");
    for (let i = 0; i < 5; i++) l.insert(10, 4000);
    l.app.exec("DELETE FROM t WHERE id > 200; PRAGMA incremental_vacuum");
    l.insert(15, 1200);
    const generation = expectOk(await repl.snapshot()).generation;
    expect(same(snapshotOf(l.blobs, generation), referenceSnapshot(l.file))).toBe(true);
    expect(await restored(l.blobs, l.dir, { generation })).toMatchObject({ ...fingerprint(l.app), check: "ok" });
    l.app.exec("DELETE FROM t WHERE id % 2 = 0; PRAGMA incremental_vacuum");
    l.insert(20, 2500);
    const busy = expectOk(await whileCheckpointLockIsHeld(() => repl.snapshot())).generation;
    expect(same(snapshotOf(l.blobs, busy), referenceSnapshot(l.file))).toBe(true);
    expect(await restored(l.blobs, l.dir, { generation: busy })).toMatchObject({ ...fingerprint(l.app), check: "ok" });
  });
});

const IMAGE_MB = Number(process.env.KESTREL_REPLICATION_SNAPSHOT_TEST_IMAGE_MB ?? "24");
const WAL_MB = Number(process.env.KESTREL_REPLICATION_SNAPSHOT_TEST_WAL_MB ?? String(IMAGE_MB * 2));

describe("replication/sqlite snapshot of a large database", () => {
  function large(l: ReturnType<typeof live>) {
    const width = 3800;
    const rows = Math.ceil((IMAGE_MB * MB) / 4096);
    const insert = l.app.prepare("INSERT INTO t (v) VALUES (?)");
    l.app.exec("BEGIN");
    for (let i = 0; i < rows; i++) insert.run(`${i}-`.padEnd(width, "s"));
    l.app.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
    const update = l.app.prepare("UPDATE t SET v = ? WHERE id = ?");
    return () => {
      for (let round = 0; l.walSize() < WAL_MB * MB; round++) {
        l.app.exec("BEGIN");
        for (let i = 0; i < 200; i++) update.run(`${round}-${i}-`.padEnd(width, "u"), 1 + ((round * 200 + i) % rows));
        for (let i = 0; i < 2; i++) insert.run(`${round}-g-`.padEnd(width, "g"));
        l.app.exec("COMMIT");
      }
    };
  }

  it(`keeps every synchronous slice of the first snapshot of a WAL its writer never checkpoints under 250 ms, copies it back off this thread and holds about one image in memory (${IMAGE_MB} MB image, ${WAL_MB} MB WAL)`, async () => {
    const l = live();
    const grow = large(l);
    l.app.exec("PRAGMA wal_autocheckpoint = 0");
    const repl = l.start({ checkpointBytes: 4 * MB });
    grow();
    const walBytes = l.walSize();
    const copied = copiedBackOnThisThread(l.file);
    let run: Awaited<ReturnType<typeof measured<Awaited<ReturnType<Replication["sync"]>>>>>;
    try {
      run = await measured(() => repl.sync());
    } finally {
      copied.stop();
    }
    const generation = expectOk(run.value).generation;
    const snapshotBytes = snapshotOf(l.blobs, generation).byteLength;
    reportMeasurement("first snapshot", {
      imageBytes: statSync(l.file).size,
      walBytes,
      snapshotBytes,
      syncMs: run.ms,
      longestSliceMs: run.longestMs,
      p99SliceMs: run.p99Ms,
      framesCopiedOnThisThread: copied.frames(),
      peakArrayBuffersMb: run.peakBuffers / MB,
      peakRssMb: run.peakRss / MB,
    });
    expect(copied.frames()).toBe(0);
    expect(run.longestMs).toBeLessThan(250);
    expect(run.peakBuffers).toBeLessThan(snapshotBytes * 1.5 + 16 * MB);
    expect(await restored(l.blobs, l.dir)).toMatchObject({
      generation,
      n: fingerprint(l.app).n,
      s: fingerprint(l.app).s,
      check: "ok",
    });
  }, 600_000);

  it(`keeps every synchronous slice of a periodic snapshot under 250 ms and holds about one image in memory while it applies the WAL frames written since the generation before it (${IMAGE_MB} MB image, ${WAL_MB} MB WAL)`, async () => {
    const l = live();
    const grow = large(l);
    const repl = l.start({ snapshotSeconds: 60 });
    const first = expectOk(await repl.sync()).generation;
    grow();
    expectOk(await repl.sync());
    l.clock.advance(61_000);
    const walBytes = l.walSize();
    const run = await measured(() => repl.sync());
    const generation = expectOk(run.value).generation;
    expect(generation > first).toBe(true);
    const snapshotBytes = snapshotOf(l.blobs, generation).byteLength;
    reportMeasurement("periodic snapshot", {
      imageBytes: statSync(l.file).size,
      walBytes,
      snapshotBytes,
      syncMs: run.ms,
      longestSliceMs: run.longestMs,
      p99SliceMs: run.p99Ms,
      peakArrayBuffersMb: run.peakBuffers / MB,
      peakRssMb: run.peakRss / MB,
    });
    expect(run.longestMs).toBeLessThan(250);
    expect(run.peakBuffers).toBeLessThan(snapshotBytes * 1.5 + 16 * MB);
    expect(same(snapshotOf(l.blobs, generation), referenceSnapshot(l.file))).toBe(true);
    expect(await restored(l.blobs, l.dir, { generation })).toMatchObject({
      n: fingerprint(l.app).n,
      s: fingerprint(l.app).s,
      check: "ok",
    });
  }, 600_000);
});

describe("replication/sqlite first sync after the process before it was killed", () => {
  it(`copies the WAL that process left behind back into the database off this thread, keeps every synchronous slice of the first sync under 250 ms and holds about one image in memory (${IMAGE_MB} MB image, ${WAL_MB} MB WAL)`, async () => {
    const dir = tempDir("kestrel-repl-snap-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    killedWriter(file, IMAGE_MB, WAL_MB);
    const walBytes = statSync(`${file}-wal`).size;
    expect(walBytes).toBeGreaterThanOrEqual(WAL_MB * MB);
    const blobs = memoryBlobs();
    const copied = copiedBackOnThisThread(file);
    const constructing = performance.now();
    const repl = createReplicationSqlite(
      {
        file,
        prefix: "replica/",
        checkpointBytes: 4 * MB,
        checkpointSeconds: 300,
        snapshotSeconds: 24 * 3600,
        retentionSeconds: 48 * 3600,
        restoreOnStart: false,
      },
      blobs,
      () => Date.UTC(2026, 0, 1),
      { checkIntervalMs: 3_600_000 },
    );
    const constructMs = performance.now() - constructing;
    open.push(repl);
    let run: Awaited<ReturnType<typeof measured<Awaited<ReturnType<Replication["sync"]>>>>>;
    try {
      run = await measured(() => repl.sync());
    } finally {
      copied.stop();
    }
    const generation = expectOk(run.value).generation;
    const snapshotBytes = snapshotOf(blobs, generation).byteLength;
    reportMeasurement("first sync after a kill", {
      imageBytes: statSync(file).size,
      walBytes,
      snapshotBytes,
      constructMs,
      syncMs: run.ms,
      longestSliceMs: run.longestMs,
      p99SliceMs: run.p99Ms,
      framesCopiedOnThisThread: copied.frames(),
      peakArrayBuffersMb: run.peakBuffers / MB,
      peakRssMb: run.peakRss / MB,
    });
    expect(copied.frames()).toBe(0);
    expect(run.longestMs).toBeLessThan(250);
    expect(run.peakBuffers).toBeLessThan(snapshotBytes * 1.5 + 16 * MB);
    const app = new DatabaseSync(file);
    apps.push(app);
    expect(await restored(blobs, dir)).toMatchObject({
      generation,
      n: fingerprint(app).n,
      s: fingerprint(app).s,
      check: "ok",
    });
  }, 600_000);

  it("copies the WAL that process left behind back into the database before setup() returns, so a commit right after it starts the WAL over instead of copying it back on this thread", async () => {
    const dir = tempDir("kestrel-repl-snap-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    killedWriter(file, 4, 24);
    const blobs = memoryBlobs();
    const deps: Deps = {
      get: <T>(contract: Contract<T>): T => {
        if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
        return boundaryCast<T>(blobs, "host");
      },
      find: <T>(): T | undefined => undefined,
      logger: silentLogger,
      root: dir,
      eventTriggers: [],
    };
    const instance = await replication.setup(
      replication.configSchema.parse({ siteId: "test-site", file, restoreOnStart: false }),
      deps,
    );
    try {
      const index = walIndex(file);
      const left = index.frames();
      expect(left).toBeGreaterThan(1000);
      expect(index.backfilled()).toBe(left);
      const app = new DatabaseSync(file);
      apps.push(app);
      app.exec("INSERT INTO t (v) VALUES ('after the start')");
      expect(index.frames()).toBeLessThan(10);
      expectOk(
        await replication.steps!(instance).sync(
          createContext({ trigger: { kind: "cron", name: "* * * * *" }, payload: {} }),
        ),
      );
      expect(await restored(blobs, dir)).toMatchObject({ ...fingerprint(app), check: "ok" });
    } finally {
      await replication.teardown!(instance);
    }
  }, 120_000);
});

describe("replication/sqlite first syncs of a process on which nothing is written", () => {
  it("reads the first snapshot in chunks with the event loop running between them, writes the segment without frames only at the next sync, after that snapshot is uploaded, and restores byte for byte to the snapshot", async () => {
    const l = live();
    l.app.exec("PRAGMA wal_autocheckpoint = 0");
    for (let i = 0; i < 8; i++) l.insert(150, 3800);
    expect(l.walSize()).toBeGreaterThan(4 * MB);
    const repl = l.start({ checkpointBytes: MB });
    await repl.settled();
    const put = l.blobs.put.bind(l.blobs);
    const uploads: string[] = [];
    l.blobs.put = async (key, data, options) => {
      const result = await put(key, data, options);
      uploads.push(key.replace(/^replica\/gen\/[^/]+\//, ""));
      return result;
    };
    let turns = 0;
    let turning = true;
    const turn = (): void => {
      turns += 1;
      if (turning) setImmediate(turn);
    };
    setImmediate(turn);
    const reads: number[] = [];
    io.beforeRead = (path) => {
      if (path === l.file) reads.push(turns);
    };
    let first: Awaited<ReturnType<Replication["sync"]>>;
    try {
      first = await repl.sync();
    } finally {
      turning = false;
      io.beforeRead = null;
    }
    const { generation } = expectOk(first);
    expect(reads.length).toBeGreaterThan(2);
    expect(reads.every((at, i) => i === 0 || at > (reads[i - 1] ?? at))).toBe(true);
    expect(uploads).toEqual(["snapshot.db.sha256", "snapshot.db"]);

    expect(expectOk(await repl.sync()).frames).toBe(0);
    expect(uploads).toHaveLength(4);
    expect(uploads[3]).toMatch(/^wal\/\d{6}-000000-\d{8}T\d{6}Z\.wal$/);
    expect(uploads[2]).toBe(`${uploads[3] ?? ""}.sha256`);
    const segment = l.blobs.blobs.get(`replica/gen/${generation}/${uploads[3] ?? ""}`) ?? new Uint8Array();
    expect(same(segment, new Uint8Array(readFileSync(`${l.file}-wal`)).subarray(0, WAL_HEADER_SIZE))).toBe(true);
    expectOk(await repl.sync());
    expect(uploads).toHaveLength(4);

    const snapshot = snapshotOf(l.blobs, generation);
    expect(same(snapshot, referenceSnapshot(l.file))).toBe(true);
    const state = await restored(l.blobs, l.dir);
    expect(state).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
    expect(same(state.bytes, snapshot)).toBe(true);
  }, 60_000);
});

describe("replication/sqlite snapshot while a checkpoint on another thread waits for the module's read transaction", () => {
  it("reads the WAL from its first frame and takes the snapshot, byte for byte, instead of failing", async () => {
    const l = live();
    l.insert(200, 900);
    const repl = l.start();
    const first = expectOk(await repl.sync()).generation;
    for (let i = 0; i < 20; i++) l.insert(10, 1800);
    const waiting = checkpointWaitingOnAnotherThread(l.file, 1_500);
    await waiting.started;
    await sleep(100);
    const generation = expectOk(await repl.snapshot()).generation;
    expect(generation > first).toBe(true);
    expect(same(snapshotOf(l.blobs, generation), referenceSnapshot(l.file))).toBe(true);
    expect(await restored(l.blobs, l.dir, { generation })).toMatchObject({ ...fingerprint(l.app), check: "ok" });
    await waiting.done;
    l.insert(5, 900);
    expectOk(await repl.sync());
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
  }, 30_000);
});

describe("replication/sqlite checkpoint after a snapshot while another thread writes", () => {
  it("copies the frames committed while a snapshot was read and uploaded back on a worker thread, so no checkpoint on this thread copies back more than copyBackBytes, after the first and after a periodic snapshot", async () => {
    const l = live();
    l.insert(2000, 3800);
    l.app.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const copyBackBytes = MB;
    const repl = l.start(
      { checkpointBytes: copyBackBytes, snapshotSeconds: 60 },
      { checkIntervalMs: 20, copyBackBytes },
    );
    const put = l.blobs.put.bind(l.blobs);
    l.blobs.put = async (key, data, options) => {
      if (key.endsWith("/snapshot.db")) await sleep(1_000);
      return put(key, data, options);
    };
    const copied = copiedBackOnThisThread(l.file);
    const writing = threadWriter(l.file, { ms: 4_000, rowsPerCommit: 10, pauseMs: 10 });
    let run: Awaited<ReturnType<typeof measured<{ first: string; second: string }>>>;
    try {
      run = await measured(async () => {
        await sleep(200);
        const first = expectOk(await repl.sync()).generation;
        await sleep(400);
        l.clock.advance(61_000);
        const second = expectOk(await repl.sync()).generation;
        await sleep(600);
        return { first, second };
      });
    } finally {
      copied.stop();
    }
    await writing;
    l.blobs.put = put;
    const { first, second } = run.value;
    reportMeasurement("checkpoint after a snapshot", {
      largestFramesCopiedOnThisThread: copied.largest(),
      framesCopiedOnThisThread: copied.frames(),
      longestSliceMs: run.longestMs,
    });
    expect(second > first).toBe(true);
    expect(copied.largest()).toBeLessThanOrEqual(Math.floor(copyBackBytes / (4096 + 24)));
    expect(run.longestMs).toBeLessThan(250);
    expectOk(await repl.sync());
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: second, ...fingerprint(l.app), check: "ok" });
  }, 60_000);
});

describe("replication/sqlite copy-back beside a writer on the event loop's thread with SQLite's own checkpoints", () => {
  function writerOnThisThread(l: ReturnType<typeof live>): {
    stop: () => Promise<{ commits: number; largestFramesCopiedBack: number; longestCommitMs: number }>;
  } {
    const { attempted } = walIndex(l.file);
    const insert = l.app.prepare("INSERT INTO t (v) VALUES (?)");
    let writing = true;
    let commits = 0;
    let largest = 0;
    let longestMs = 0;
    const loop = (async () => {
      while (writing) {
        await sleep(2);
        const before = attempted();
        const started = performance.now();
        insert.run("app-".padEnd(600, "a"));
        longestMs = Math.max(longestMs, performance.now() - started);
        largest = Math.max(largest, attempted() - before);
        commits += 1;
      }
    })();
    return {
      stop: async () => {
        writing = false;
        await loop;
        return { commits, largestFramesCopiedBack: largest, longestCommitMs: longestMs };
      },
    };
  }

  function uncopiedFrames(file: string): number {
    const index = walIndex(file);
    return index.frames() - index.backfilled();
  }

  it("copies the WAL back on the worker thread at the first snapshot, so no commit of that writer after the module's read transaction began copies it back", async () => {
    const l = live();
    const copyBackBytes = MB;
    const repl = l.start({ checkpointBytes: copyBackBytes }, { copyBackBytes });
    await repl.settled();
    l.app.exec("PRAGMA wal_autocheckpoint = 0");
    for (let i = 0; i < 40; i++) l.insert(150, 3800);
    l.app.exec("PRAGMA wal_autocheckpoint = 1000");
    expect(uncopiedFrames(l.file)).toBeGreaterThan(5000);
    const started: { writer: ReturnType<typeof writerOnThisThread> | null } = { writer: null };
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the connection as this
    const exec = DatabaseSync.prototype.exec;
    const began = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      ...args: Parameters<typeof exec>
    ) {
      exec.apply(this, args);
      if (started.writer === null && this !== l.app && args[0] === "BEGIN") started.writer = writerOnThisThread(l);
    });
    let synced: Awaited<ReturnType<Replication["sync"]>>;
    let written: Awaited<ReturnType<ReturnType<typeof writerOnThisThread>["stop"]>> | null;
    try {
      synced = await repl.sync();
      await sleep(50);
    } finally {
      began.mockRestore();
      written = (await started.writer?.stop()) ?? null;
    }
    if (written === null) throw new Error("the module never began its read transaction");
    const generation = expectOk(synced).generation;
    reportMeasurement("first snapshot beside a writer on this thread", {
      commits: written.commits,
      largestFramesCopiedBackByACommit: written.largestFramesCopiedBack,
      longestCommitMs: written.longestCommitMs,
    });
    expect(written.commits).toBeGreaterThan(5);
    expect(written.largestFramesCopiedBack).toBeLessThanOrEqual(Math.floor(copyBackBytes / (4096 + 24)));
    expectOk(await repl.sync());
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
  }, 60_000);

  it("leaves the frames committed since the generation began to worker threads, so no commit of that writer copies back more than copyBackBytes", async () => {
    const l = live();
    l.insert(200, 900);
    const copyBackBytes = MB;
    const repl = l.start({ checkpointBytes: copyBackBytes }, { copyBackBytes });
    const generation = expectOk(await repl.sync()).generation;
    for (let i = 0; i < 40; i++) l.insert(150, 3800);
    expect(uncopiedFrames(l.file)).toBeGreaterThan(5000);
    const writer = writerOnThisThread(l);
    let synced: Awaited<ReturnType<Replication["sync"]>>;
    let written: Awaited<ReturnType<typeof writer.stop>>;
    try {
      synced = await repl.sync();
      await sleep(50);
    } finally {
      written = await writer.stop();
    }
    reportMeasurement("checkpoint beside a writer on this thread", {
      commits: written.commits,
      largestFramesCopiedBackByACommit: written.largestFramesCopiedBack,
      longestCommitMs: written.longestCommitMs,
    });
    expect(expectOk(synced).checkpointed).toBe(true);
    expect(written.commits).toBeGreaterThan(5);
    expect(written.largestFramesCopiedBack).toBeLessThanOrEqual(Math.floor(copyBackBytes / (4096 + 24)));
    expectOk(await repl.sync());
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
  }, 60_000);
});

describe("replication/sqlite copyBackBytes", () => {
  function writeLocks(app: DatabaseSync): { count: () => number; stop: () => void } {
    let count = 0;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the connection as this
    const exec = DatabaseSync.prototype.exec;
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      ...args: Parameters<typeof exec>
    ) {
      exec.apply(this, args);
      if (this !== app && args[0] === "BEGIN IMMEDIATE") count += 1;
    });
    return { count: () => count, stop: () => spy.mockRestore() };
  }

  it("at 0 leaves the frames not yet copied back to one worker round, and a checkpoint with nothing to copy back takes the write lock once", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start({ checkpointSeconds: 0 }, { copyBackBytes: 0 });
    expectOk(await repl.sync());
    const locks = writeLocks(l.app);
    try {
      expect(expectOk(await repl.sync())).toMatchObject({ checkpointed: true });
      expect(locks.count()).toBe(1);
      l.insert(5, 900);
      expect(expectOk(await repl.sync())).toMatchObject({ checkpointed: true });
      expect(locks.count()).toBe(3);
    } finally {
      locks.stop();
    }
    expect(await restored(l.blobs, l.dir)).toMatchObject({ ...fingerprint(l.app), check: "ok" });
  });

  it("is refused when negative or not a number", () => {
    const l = live();
    for (const copyBackBytes of [-1, Number.NaN]) expect(() => l.start({}, { copyBackBytes })).toThrow(RangeError);
  });
});

describe("replication/sqlite snapshot while other connections commit", () => {
  it("captures a state that one transaction left behind, loses no frame committed after it, and restores the same bytes with the plain rebuild", async () => {
    const l = live();
    l.insert(400, 1000);
    const repl = l.start({ checkpointSeconds: 1, snapshotSeconds: 1 });
    io.beforeRead = (path) => (path === l.file || path === `${l.file}-wal` ? sleep(2) : undefined);
    const other = otherThreadWriter(l.file, 1500);
    let writing = true;
    const main = (async () => {
      while (writing) {
        l.counted();
        await sleep(1);
      }
    })();
    const generations: string[] = [];
    for (let round = 0; round < 4; round++) {
      generations.push(expectOk(await repl.sync()).generation);
      l.clock.advance(2_000);
      await sleep(30);
    }
    await other;
    writing = false;
    await main;
    io.beforeRead = null;
    expect(new Set(generations).size).toBe(4);
    for (const generation of generations) {
      const point = expectOk(await repl.points()).find((p) => p.generation === generation && p.kind === "snapshot");
      const state = await restored(l.blobs, l.dir, { generation, at: point?.at ?? 0 });
      expect(state.check).toBe("ok");
      expect(state.mainRows).toBe(state.main);
      expect(state.otherRows).toBe(state.other);
    }
    expectOk(await repl.sync());
    const latest = await restored(l.blobs, l.dir);
    expect(latest).toMatchObject({ ...fingerprint(l.app), check: "ok" });
    expect(same((await referenceRestore(l.blobs, "replica/")).image, latest.bytes)).toBe(true);
  }, 60_000);
});

describe("replication/sqlite snapshot interrupted by the end of the process", () => {
  async function dueForSnapshot() {
    const l = live();
    l.insert(300, 1500);
    const repl = l.start({ snapshotSeconds: 60 });
    const first = expectOk(await repl.sync()).generation;
    for (let i = 0; i < 10; i++) l.counted();
    expectOk(await repl.sync());
    for (let i = 0; i < 10; i++) l.counted();
    l.clock.advance(61_000);
    return { ...l, repl, first };
  }

  it("restores the generation before it, with every frame the sync shipped, when the process dies while the snapshot reads the database", async () => {
    const { repl, blobs, dir, file, app, first } = await dueForSnapshot();
    let reading = false;
    io.beforeRead = (path) => {
      if (path !== file) return undefined;
      reading = true;
      return hang(undefined);
    };
    void repl.sync();
    while (!reading) await sleep(1);
    expect(await restored(blobs, dir)).toMatchObject({ generation: first, ...fingerprint(app), check: "ok" });
  });

  it("restores the generation before it, with every frame the sync shipped, when the process dies while the snapshot is uploaded", async () => {
    const { repl, blobs, dir, app, first } = await dueForSnapshot();
    const put = blobs.put.bind(blobs);
    let uploading = false;
    blobs.put = async (key, data, options) => {
      if (!key.endsWith("/snapshot.db")) return put(key, data, options);
      uploading = true;
      return hang(err(failure("TRANSIENT", "the process ended")));
    };
    void repl.sync();
    while (!uploading) await sleep(1);
    expect(await restored(blobs, dir)).toMatchObject({ generation: first, ...fingerprint(app), check: "ok" });
  });

  it("restores the new generation when the process dies right after its snapshot was uploaded", async () => {
    const { repl, blobs, dir, app, first } = await dueForSnapshot();
    const put = blobs.put.bind(blobs);
    let uploaded = false;
    blobs.put = async (key, data, options) => {
      if (uploaded) return hang(err(failure("TRANSIENT", "the process ended")));
      const result = await put(key, data, options);
      if (key.endsWith("/snapshot.db")) uploaded = true;
      return result;
    };
    void repl.sync();
    while (!uploaded) await sleep(1);
    const state = await restored(blobs, dir);
    expect(state.generation > first).toBe(true);
    expect(state).toMatchObject({ ...fingerprint(app), check: "ok" });
  });
});

describe("replication/sqlite WAL before the first generation", () => {
  it("keeps the WAL near checkpointBytes before the first sync, and the first sync and every later one ship every frame", async () => {
    const l = live();
    const repl = l.start({ checkpointBytes: 256 * 1024, checkpointSeconds: 1 }, { checkIntervalMs: 5 });
    let maxWal = 0;
    for (let i = 0; i < 120; i++) {
      l.insert(10, 12_000);
      maxWal = Math.max(maxWal, l.walSize());
      await sleep(2);
    }
    expect(maxWal).toBeLessThan(2 * 1024 * 1024);
    const list = l.blobs.list.bind(l.blobs);
    let listing = true;
    l.blobs.list = async (prefix) => {
      l.blobs.list = list;
      await sleep(300);
      listing = false;
      return list(prefix);
    };
    const first = repl.sync();
    while (listing) {
      l.insert(10, 12_000);
      maxWal = Math.max(maxWal, l.walSize());
      await sleep(2);
    }
    expectOk(await first);
    expect(maxWal).toBeLessThan(2 * 1024 * 1024);
    expect(await restored(l.blobs, l.dir)).toMatchObject({ ...fingerprint(l.app), check: "ok" });
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 30; i++) {
        l.insert(10, 12_000);
        await sleep(1);
      }
      l.clock.advance(2_000);
      expectOk(await repl.sync());
      expect(await restored(l.blobs, l.dir)).toMatchObject({ ...fingerprint(l.app), check: "ok" });
    }
  }, 60_000);

  it("keeps the WAL bounded before the first generation while write transactions stay open across turns of the event loop", async () => {
    const l = live();
    const width = 3800;
    const rows = 2000;
    const insert = l.app.prepare("INSERT INTO t (v) VALUES (?)");
    l.app.exec("BEGIN");
    for (let i = 0; i < rows; i++) insert.run(`${i}-`.padEnd(width, "r"));
    l.app.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
    const repl = l.start({ checkpointBytes: 256 * 1024 }, { checkIntervalMs: 20 });
    const list = l.blobs.list.bind(l.blobs);
    let writing = true;
    l.blobs.list = async (prefix) => {
      while (writing) await sleep(5);
      return list(prefix);
    };
    const first = repl.sync();
    const update = l.app.prepare("UPDATE t SET v = ? WHERE id = ?");
    let maxWal = 0;
    for (let round = 0, written = 0; written < 48 * MB; round++, written += 20 * 4096) {
      l.app.exec("BEGIN IMMEDIATE");
      for (let i = 0; i < 10; i++) update.run(`${round}-${i}-a`.padEnd(width, "a"), 1 + ((round * 20 + i) % rows));
      await sleep(2);
      for (let i = 0; i < 10; i++) update.run(`${round}-${i}-b`.padEnd(width, "b"), 1 + ((round * 20 + 10 + i) % rows));
      l.app.exec("COMMIT");
      maxWal = Math.max(maxWal, l.walSize());
      await new Promise((resolve) => setImmediate(resolve));
    }
    writing = false;
    expectOk(await first);
    l.blobs.list = list;
    reportMeasurement("WAL before the first generation", { maxWalMb: maxWal / MB });
    expect(maxWal).toBeLessThan(8 * MB);
    expect(await restored(l.blobs, l.dir)).toMatchObject({ ...fingerprint(l.app), check: "ok" });
    for (let i = 0; i < 30; i++) l.counted();
    l.clock.advance(2_000);
    expectOk(await repl.sync());
    expect(await restored(l.blobs, l.dir)).toMatchObject({ ...fingerprint(l.app), check: "ok" });
  }, 180_000);

  it("restarts the WAL before the first generation at every check that finds another thread with its own checkpoints turned off between two commits", async () => {
    const l = live();
    const gate = new Int32Array(new SharedArrayBuffer(16));
    const restarts = restartsBetweenCommits(gate);
    const repl = l.start({ checkpointBytes: MB }, { checkIntervalMs: 200 });
    let writing = true;
    const writer = threadWriter(l.file, { ms: 60_000, rowsPerCommit: 4, pauseMs: 1, gate }).finally(() => {
      writing = false;
    });
    let maxWal = 0;
    while (writing) {
      maxWal = Math.max(maxWal, l.walSize());
      if (restarts.busy.length >= 8) Atomics.store(gate, 3, 1);
      await sleep(5);
    }
    await writer;
    restarts.stop();
    expect(restarts.busy.length).toBeGreaterThanOrEqual(5);
    expect(restarts.busy.every((busy) => busy === 0)).toBe(true);
    const page = boundaryCast<{ page_count: number; page_size: number }>(
      l.app.prepare("SELECT page_count, page_size FROM pragma_page_count(), pragma_page_size()").get(),
      "host",
    );
    const databaseBytes = page.page_count * page.page_size;
    reportMeasurement("WAL before the first generation beside a writer without checkpoints", {
      maxWalMb: maxWal / MB,
      databaseMb: databaseBytes / MB,
    });
    expect(maxWal).toBeLessThan(databaseBytes / 2);
    expect((await repl.status()).lastCheckpointAt).not.toBeNull();
    const generation = expectOk(await repl.sync()).generation;
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
  }, 180_000);

  it("keeps the WAL bounded before the first generation while another thread with its own checkpoints turned off commits more often than a checkpoint takes", async () => {
    const l = live();
    const repl = l.start({ checkpointBytes: MB }, { checkIntervalMs: 200 });
    let writing = true;
    const writer = threadWriter(l.file, {
      ms: 120_000,
      commits: 600,
      rowsPerCommit: 8,
      holdMs: 10,
      pauseMs: 0.05,
      unsynced: true,
    }).finally(() => {
      writing = false;
    });
    let maxWal = 0;
    while (writing) {
      maxWal = Math.max(maxWal, l.walSize());
      await sleep(5);
    }
    await writer;
    const page = boundaryCast<{ page_count: number; page_size: number }>(
      l.app.prepare("SELECT page_count, page_size FROM pragma_page_count(), pragma_page_size()").get(),
      "host",
    );
    const databaseBytes = page.page_count * page.page_size;
    reportMeasurement("WAL before the first generation beside a writer that holds the write lock almost all the time", {
      maxWalMb: maxWal / MB,
      databaseMb: databaseBytes / MB,
    });
    expect(databaseBytes).toBeGreaterThan(8 * MB);
    expect(maxWal).toBeLessThan(databaseBytes / 2);
    expect((await repl.status()).lastCheckpointAt).not.toBeNull();
    const generation = expectOk(await repl.sync()).generation;
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
  }, 180_000);

  it("seals a first snapshot when another connection committed and then truncated the WAL before the first sync", async () => {
    const l = live();
    const repl = l.start();
    l.insert(20, 900);
    l.app.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(l.walSize()).toBe(0);
    const sealed = expectOk(await repl.seal());
    if (sealed === null) throw new Error("expected a seal");
    expect(await restored(l.blobs, l.dir)).toMatchObject({
      generation: sealed.generation,
      ...fingerprint(l.app),
      check: "ok",
    });
  });

  it("seals a first snapshot of everything committed before the first sync after checkpoints copied it into the database file", async () => {
    const l = live();
    const repl = l.start({ checkpointBytes: 64 * 1024 }, { checkIntervalMs: 5 });
    for (let i = 0; i < 20; i++) l.insert(10, 8000);
    await sleep(100);
    const sealed = expectOk(await repl.seal());
    if (sealed === null) throw new Error("expected a seal");
    expect(await restored(l.blobs, l.dir)).toMatchObject({
      generation: sealed.generation,
      ...fingerprint(l.app),
      check: "ok",
    });
  });
});

describe("replication/sqlite after quiesce", () => {
  const keys = (blobs: ReturnType<typeof memoryBlobs>, suffix: string) =>
    [...blobs.blobs.keys()].filter((key) => key.endsWith(suffix)).sort();

  it("ships the new frames at a sync and skips the checkpoint, the periodic snapshot and the prune although all three are due", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start({ checkpointSeconds: 1, snapshotSeconds: 1, retentionSeconds: 1 });
    expectOk(await repl.sync());
    l.clock.advance(2_000);
    const second = expectOk(await repl.sync()).generation;
    expect(keys(l.blobs, "/snapshot.db")).toHaveLength(2);
    l.clock.advance(5_000);
    l.insert(20, 900);
    repl.quiesce();
    const synced = expectOk(await repl.sync());
    expect(synced).toMatchObject({ generation: second, checkpointed: false, pruned: 0 });
    expect(synced.frames).toBeGreaterThan(0);
    expect(keys(l.blobs, "/snapshot.db")).toHaveLength(2);
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: second, ...fingerprint(l.app), check: "ok" });
  });

  it("answers TRANSIENT to a snapshot asked for while a generation exists, and writes nothing", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    expectOk(await repl.sync());
    const before = [...l.blobs.blobs.keys()].sort();
    repl.quiesce();
    const refused = await repl.snapshot();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("TRANSIENT");
    expect([...l.blobs.blobs.keys()].sort()).toEqual(before);
  });

  it("still takes the first snapshot of a process without a generation", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    repl.quiesce();
    const generation = expectOk(await repl.sync()).generation;
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
  });

  it("ends a size-triggered checkpoint between syncs that is still shipping frames when the stop begins, without copying anything back, and the seal holds every frame", async () => {
    const l = live();
    l.app.exec("PRAGMA wal_autocheckpoint = 0");
    l.insert(50, 900);
    const repl = l.start({ checkpointBytes: MB }, { checkIntervalMs: 20 });
    expectOk(await repl.sync());
    const checkpointedAt = (await repl.status()).lastCheckpointAt;
    expect(checkpointedAt).not.toBeNull();
    l.clock.advance(1_000);
    const put = l.blobs.put.bind(l.blobs);
    let shipping = false;
    l.blobs.put = async (key, data, options) => {
      if (key.includes("/wal/") && !shipping) {
        shipping = true;
        await sleep(300);
      }
      return put(key, data, options);
    };
    for (let i = 0; i < 40; i++) l.insert(125, 3800);
    const index = walIndex(l.file);
    while (!shipping) await sleep(5);
    await sleep(50);
    repl.quiesce();
    const backfilled = index.backfilled();
    const sealed = expectOk(await repl.seal());
    if (sealed === null) throw new Error("expected a seal");
    expect((await repl.status()).lastCheckpointAt).toBe(checkpointedAt);
    expect(index.backfilled()).toBe(backfilled);
    expect(await restored(l.blobs, l.dir)).toMatchObject({
      generation: sealed.generation,
      ...fingerprint(l.app),
      check: "ok",
    });
  }, 30_000);

  it("ends the checkpoint of a sync after the copy-back round during which the stop begins, without the copy on this thread", async () => {
    const l = live();
    l.app.exec("PRAGMA wal_autocheckpoint = 0");
    l.insert(50, 900);
    const copyBackBytes = MB;
    const repl = l.start({ checkpointBytes: copyBackBytes }, { copyBackBytes });
    expectOk(await repl.sync());
    const checkpointedAt = (await repl.status()).lastCheckpointAt;
    l.clock.advance(1_000);
    for (let i = 0; i < 6; i++) l.insert(100, 3800);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the connection as this
    const exec = DatabaseSync.prototype.exec;
    const locked = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      ...args: Parameters<typeof exec>
    ) {
      exec.apply(this, args);
      if (this !== l.app && args[0] === "BEGIN IMMEDIATE") repl.quiesce();
    });
    let synced: Awaited<ReturnType<Replication["sync"]>>;
    try {
      synced = await repl.sync();
    } finally {
      locked.mockRestore();
    }
    expect(expectOk(synced)).toMatchObject({ checkpointed: false });
    expect((await repl.status()).lastCheckpointAt).toBe(checkpointedAt);
    const sealed = expectOk(await repl.seal());
    if (sealed === null) throw new Error("expected a seal");
    expect(await restored(l.blobs, l.dir)).toMatchObject({
      generation: sealed.generation,
      ...fingerprint(l.app),
      check: "ok",
    });
  }, 30_000);

  it("runs no copy-back worker for a snapshot once the stop begins, so the frames another reader kept from being copied back stay in the WAL", async () => {
    const l = live();
    l.app.exec("PRAGMA wal_autocheckpoint = 0");
    l.insert(50, 900);
    const repl = l.start({ checkpointBytes: 64 * 1024 });
    expectOk(await repl.sync());
    const reader = new DatabaseSync(l.file);
    apps.push(reader);
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM t").get();
    for (let i = 0; i < 4; i++) l.insert(100, 3800);
    expect(expectOk(await repl.sync())).toMatchObject({ checkpointed: false });
    reader.exec("COMMIT");
    const index = walIndex(l.file);
    const backfilled = index.backfilled();
    expect(index.frames() - backfilled).toBeGreaterThan(300);
    const list = l.blobs.list.bind(l.blobs);
    l.blobs.list = async (prefix) => {
      const listed = await list(prefix);
      setTimeout(() => repl.quiesce(), 0);
      return listed;
    };
    const refused = await repl.snapshot();
    expect(refused.ok).toBe(false);
    expect(index.backfilled()).toBe(backfilled);
  }, 30_000);
});

describe("replication/sqlite failed snapshot upload", () => {
  it("removes the snapshot key again when its upload fails after the store kept it, so a restore keeps to the generation before it", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start({ snapshotSeconds: 60 });
    const first = expectOk(await repl.sync()).generation;
    l.insert(10, 900);
    l.clock.advance(61_000);
    const put = l.blobs.put.bind(l.blobs);
    l.blobs.put = async (key, data, options) => {
      const stored = await put(key, data, options);
      return key.endsWith("/snapshot.db")
        ? err(failure("TRANSIENT", "the store kept the object but answered an error"))
        : stored;
    };
    expect((await repl.sync()).ok).toBe(false);
    l.blobs.put = put;
    expect([...l.blobs.blobs.keys()].filter((key) => key.endsWith("/snapshot.db"))).toEqual([
      `replica/gen/${first}/snapshot.db`,
    ]);
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: first, ...fingerprint(l.app), check: "ok" });
  });

  it("ships no frame and writes no seal while the key of a failed snapshot upload cannot be removed, and once it is gone ships into the generation before it and starts a later one", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    const first = expectOk(await repl.sync()).generation;
    l.insert(10, 900);
    const put = l.blobs.put.bind(l.blobs);
    const remove = l.blobs.remove.bind(l.blobs);
    let unreachable = true;
    l.blobs.put = async (key, data, options) => {
      const stored = await put(key, data, options);
      return unreachable && key.endsWith("/snapshot.db")
        ? err(failure("TRANSIENT", "the store kept the object but answered an error"))
        : stored;
    };
    l.blobs.remove = async (key) => (unreachable ? err(failure("TRANSIENT", "the store is unreachable")) : remove(key));
    const keys = (suffix: string) => [...l.blobs.blobs.keys()].filter((key) => key.endsWith(suffix)).sort();
    const segments = () =>
      [...l.blobs.blobs.keys()].filter((key) => key.startsWith(`replica/gen/${first}/wal/`)).sort();
    expect((await repl.snapshot()).ok).toBe(false);
    const atSnapshot = fingerprint(l.app);
    const orphan = keys("/snapshot.db")
      .find((key) => !key.includes(first))
      ?.split("/")[2];
    expect(orphan).toBeDefined();
    const shipped = segments();
    for (let round = 0; round < 3; round++) {
      l.insert(7, 900);
      const synced = await repl.sync();
      expect(synced.ok).toBe(false);
      if (!synced.ok) expect(synced.error.code).toBe("TRANSIENT");
    }
    expect((await repl.seal()).ok).toBe(false);
    expect(segments()).toEqual(shipped);
    expect(keys("/sealed.json")).toEqual([]);
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: first, ...atSnapshot, check: "ok" });
    unreachable = false;
    l.clock.advance(60_000);
    const next = expectOk(await repl.sync()).generation;
    expect(next > (orphan ?? "")).toBe(true);
    expect(segments().length).toBeGreaterThan(shipped.length);
    expect(keys("/snapshot.db")).toEqual([first, next].map((name) => `replica/gen/${name}/snapshot.db`));
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: next, ...fingerprint(l.app), check: "ok" });
  });

  function failingFirstUpload(l: ReturnType<typeof live>, failedRemovals: number) {
    const put = l.blobs.put.bind(l.blobs);
    const remove = l.blobs.remove.bind(l.blobs);
    let snapshots = 0;
    let removals = 0;
    l.blobs.put = async (key, data, options) => {
      const stored = await put(key, data, options);
      if (!key.endsWith("/snapshot.db")) return stored;
      snapshots += 1;
      return snapshots === 1 ? err(failure("TRANSIENT", "the store kept the object but answered an error")) : stored;
    };
    l.blobs.remove = async (key) => {
      removals += 1;
      return removals <= failedRemovals ? err(failure("TRANSIENT", "the store is unreachable")) : remove(key);
    };
    return {
      keys: (suffix: string) => [...l.blobs.blobs.keys()].filter((key) => key.endsWith(suffix)).sort(),
      removals: () => removals,
    };
  }

  it("removes the key of a failed first snapshot upload once the next sync stored the first generation", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    const store = failingFirstUpload(l, 0);
    const before = fingerprint(l.app);
    expect((await repl.sync()).ok).toBe(false);
    const [orphan] = store.keys("/snapshot.db");
    expect(orphan).toBeDefined();
    expect(await restored(l.blobs, l.dir)).toMatchObject({ ...before, check: "ok" });
    expect(store.removals()).toBe(0);
    l.insert(5, 900);
    const generation = expectOk(await repl.sync()).generation;
    expect(store.removals()).toBe(1);
    expect(store.keys("/snapshot.db")).toEqual([`replica/gen/${generation}/snapshot.db`]);
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
  });

  it("tries the removal of a failed first snapshot upload again after the next snapshot when it failed once", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    const store = failingFirstUpload(l, 1);
    expect((await repl.sync()).ok).toBe(false);
    const [orphan] = store.keys("/snapshot.db");
    l.insert(5, 900);
    const first = expectOk(await repl.sync()).generation;
    expect(store.removals()).toBe(1);
    expect(store.keys("/snapshot.db")).toEqual([orphan, `replica/gen/${first}/snapshot.db`]);
    const second = expectOk(await repl.snapshot()).generation;
    expect(store.keys("/snapshot.db")).toEqual([first, second].map((name) => `replica/gen/${name}/snapshot.db`));
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: second, ...fingerprint(l.app), check: "ok" });
  });

  it("uploads the first generation and seals it also while the key of a failed first snapshot upload cannot be removed", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    const store = failingFirstUpload(l, Number.POSITIVE_INFINITY);
    expect((await repl.sync()).ok).toBe(false);
    const orphans = store.keys("/snapshot.db");
    expect(orphans).toHaveLength(1);
    l.insert(3, 900);
    const generation = expectOk(await repl.sync()).generation;
    expect(store.keys("/snapshot.db")).toEqual([...orphans, `replica/gen/${generation}/snapshot.db`]);
    l.insert(3, 900);
    expect(expectOk(await repl.seal())?.generation).toBe(generation);
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation, ...fingerprint(l.app), check: "ok" });
  });

  it("keeps a failed first snapshot upload that the store holds at a seal that has nothing to write, since a start can restore it", async () => {
    const l = live();
    l.insert(50, 900);
    l.app.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const repl = l.start();
    const store = failingFirstUpload(l, 0);
    expect((await repl.sync()).ok).toBe(false);
    expect(store.keys("/snapshot.db")).toHaveLength(1);
    expect(expectOk(await repl.seal())).toBeNull();
    expect(await restored(l.blobs, l.dir)).toMatchObject({ ...fingerprint(l.app), check: "ok" });
  });

  function withoutDeleteRight(l: ReturnType<typeof live>, fields: Record<string, unknown>) {
    const put = l.blobs.put.bind(l.blobs);
    const state = { failing: false, removals: 0 };
    l.blobs.put = async (key, data, options) =>
      state.failing && key.endsWith("/snapshot.db")
        ? err(storageFailure(`store: could not write "${key}"`, Object.assign(new Error("refused"), fields)))
        : put(key, data, options);
    l.blobs.remove = async (key) => {
      state.removals += 1;
      return err(
        storageFailure(
          `store: could not remove "${key}"`,
          Object.assign(new Error("Access Denied"), { name: "AccessDenied" }),
        ),
      );
    };
    return state;
  }

  it.each([
    ["storage-access-denied", { name: "AccessDenied", $metadata: { attempts: 1 } }],
    ["storage-credentials-rejected", { name: "InvalidAccessKeyId", $metadata: { attempts: 1 } }],
    ["storage-read-only", { code: "EROFS", path: "/srv/replica" }],
    ["storage-missing", { name: "NoSuchBucket", $metadata: { attempts: 1 } }],
  ])(
    "goes on shipping with a key that may not delete after the store refused a snapshot with %s, since nothing was written",
    async (reason, fields) => {
      const l = live();
      l.insert(50, 900);
      const repl = l.start();
      const state = withoutDeleteRight(l, fields);
      const first = expectOk(await repl.sync()).generation;
      state.failing = true;
      expect(expectErr(await repl.snapshot(), "TRANSIENT")).toMatchObject({ retryable: false, details: { reason } });
      l.insert(7, 900);
      expect(expectOk(await repl.sync())).toMatchObject({ generation: first });
      expect(state.removals).toBe(0);
      expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: first, ...fingerprint(l.app), check: "ok" });
      state.failing = false;
      const second = expectOk(await repl.snapshot()).generation;
      expect(second).not.toBe(first);
      expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: second, ...fingerprint(l.app), check: "ok" });
    },
  );

  it.each([
    ["storage-unknown", { name: "InternalError" }],
    ["storage-full", { code: "ENOSPC" }],
    ["storage-io-failed", { code: "EIO" }],
    ["storage-unreachable", { code: "ECONNRESET" }],
    ["storage-access-denied", { name: "AccessDenied", $metadata: { attempts: 2 } }],
    ["storage-access-denied", { name: "AccessDenied" }],
  ])(
    "remembers the key of a snapshot that failed with %s and ships nothing until it can be removed, since the object may exist",
    async (reason, fields) => {
      const l = live();
      l.insert(50, 900);
      const repl = l.start();
      const state = withoutDeleteRight(l, fields);
      expectOk(await repl.sync());
      state.failing = true;
      expect(expectErr(await repl.snapshot(), "TRANSIENT")).toMatchObject({ details: { reason } });
      state.failing = false;
      l.insert(7, 900);
      expect(expectErr(await repl.sync(), "TRANSIENT").message).toContain("still to be removed");
      expect(state.removals).toBeGreaterThanOrEqual(2);
    },
  );

  it.each([
    ["a folder it may not write to", { code: "EACCES" }],
    ["a full disk", { code: "ENOSPC" }],
    ["a key the bucket policy refuses", { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }],
  ])("ships everything written during %s at the first sync after the fix", async (_what, fields) => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    const first = expectOk(await repl.sync()).generation;
    const put = l.blobs.put.bind(l.blobs);
    l.blobs.put = async (key) =>
      err(storageFailure(`store: could not write "${key}"`, Object.assign(new Error("refused"), fields)));
    for (let round = 0; round < 5; round += 1) {
      l.insert(5, 900);
      expect(expectErr(await repl.sync(), "TRANSIENT").retryable).toBe(false);
    }
    l.blobs.put = put;
    expect(expectOk(await repl.sync()).generation).toBe(first);
    expect(await restored(l.blobs, l.dir)).toMatchObject({ generation: first, ...fingerprint(l.app), check: "ok" });
  });
});

describe("replication/sqlite closed while a call runs", () => {
  const closing = (repl: Replication) => () => {
    open.splice(open.indexOf(repl), 1);
    repl.close();
  };

  it("ends a first sync whose snapshot is reading the WAL when the replication closes with a TRANSIENT error instead of rejecting", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    const close = closing(repl);
    io.beforeRead = (path) => {
      if (path !== `${l.file}-wal`) return;
      io.beforeRead = null;
      close();
    };
    const failed = expectErr(await repl.sync(), "TRANSIENT");
    expect(failed.message).toContain("closed while it read the snapshot");
  });

  it("ends a seal before the first generation that starts after the replication closed with a TRANSIENT error instead of rejecting", async () => {
    const l = live();
    l.insert(50, 900);
    const repl = l.start();
    const sealing = repl.seal();
    closing(repl)();
    expect(expectErr(await sealing, "TRANSIENT").message).toContain("closed");
    expect([...l.blobs.blobs.keys()]).toEqual([]);
  });
});
