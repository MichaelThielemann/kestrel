import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { openDatabaseFile } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, restoreFromBlobs, type Replication, type ReplicationOptions } from "./impl.ts";
import { walChecksum } from "./wal.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const INDEX_COPY_BYTES = 48;
const DIVERGED = "REPLICA_DIVERGED";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function memory() {
  const stored = new Map<string, Uint8Array>();
  const state: { put: (key: string) => BlobstoreError | null } = { put: () => null };
  const blobs: Blobstore = {
    async put(key, data) {
      const refusal = state.put(key);
      if (refusal !== null) return err(refusal);
      stored.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) => ok(stored.get(key) ?? null),
    remove: async (key) => {
      stored.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) =>
      ok([...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  return { blobs, stored, state };
}

const LOG_FRAMES = 16;
const SALTS = 32;
const COPY_CHECKSUM = 40;
const salts = (index: Uint8Array) => index.subarray(SALTS, COPY_CHECKSUM);
const startedOver = (last: Uint8Array, next: Uint8Array): boolean => !Buffer.from(salts(last)).equals(salts(next));

function signed(last: Uint8Array, change: (index: Uint8Array) => void): Uint8Array {
  const index = last.slice();
  const view = new DataView(index.buffer);
  const little = endianness() === "LE";
  change(index);
  walChecksum(little ? 0 : 1, index.subarray(0, COPY_CHECKSUM), [0, 0]).forEach((sum, i) =>
    view.setUint32(COPY_CHECKSUM + 4 * i, sum, little),
  );
  index.copyWithin(INDEX_COPY_BYTES, 0, INDEX_COPY_BYTES);
  return index;
}

const emptied = (last: Uint8Array, next: Uint8Array): Uint8Array =>
  signed(last, (index) => {
    index.fill(0, LOG_FRAMES, LOG_FRAMES + 4);
    index.set(salts(next), SALTS);
  });

type Overrides = { checkpointSeconds?: number };

function withoutLog(): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through call, with the connection as this
  const original = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    original.call(this, sql.replace("PRAGMA journal_mode = WAL", ""));
  });
}

function setup({ journalMode = "WAL" }: { journalMode?: "WAL" | "DELETE" } = {}) {
  if (journalMode === "DELETE") withoutLog();
  const dir = tempDir("kestrel-repl-failed-commit-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const index = journalMode === "WAL" ? openSync(`${file}-shm`, "r+") : -1;
  if (index >= 0) cleanups.push(() => closeSync(index));
  cleanups.push(() => app.close());
  const store = memory();
  const warnings: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const logger = {
    ...silentLogger,
    warn: (message: string, data?: Record<string, unknown>) => void warnings.push({ message, data }),
  };
  let t = Date.UTC(2026, 0, 1);
  const start = (overrides: Overrides = {}, options: Pick<ReplicationOptions, "copyBackBytes"> = {}): Replication => {
    const config = {
      file,
      prefix: "replica/",
      checkpointBytes: 1024 ** 3,
      checkpointSeconds: 100_000,
      snapshotSeconds: 1_000_000,
      retentionSeconds: 10_000_000,
      restoreOnStart: false,
      ...overrides,
    };
    const repl = createReplicationSqlite(config, store.blobs, () => (t += 1000), {
      logger,
      checkIntervalMs: 3_600_000,
      ...options,
    });
    let open = true;
    const close = repl.close.bind(repl);
    repl.close = () => {
      if (open) close();
      open = false;
    };
    cleanups.push(() => repl.close());
    return repl;
  };
  const insert = app.prepare("INSERT INTO t (v) VALUES (?)");
  const add = (rows: number, text: string) => {
    app.exec("BEGIN");
    for (let i = 0; i < rows; i++) insert.run(`${text}-${i}-`.padEnd(3000, "x"));
    app.exec("COMMIT");
  };
  const readIndex = (): Uint8Array => {
    const bytes = new Uint8Array(2 * INDEX_COPY_BYTES);
    readSync(index, bytes, 0, bytes.byteLength, 0);
    return bytes;
  };
  const writeIndex = (bytes: Uint8Array): void => {
    writeSync(index, bytes, INDEX_COPY_BYTES, INDEX_COPY_BYTES, INDEX_COPY_BYTES);
    writeSync(index, bytes, 0, INDEX_COPY_BYTES, 0);
  };
  const failCommit = (rows = 5): { asCommitted: Uint8Array; before: Uint8Array } => {
    const last = readIndex();
    add(rows, "failed");
    const asCommitted = readIndex();
    const before = startedOver(last, asCommitted) ? emptied(last, asCommitted) : last;
    writeIndex(before);
    return { asCommitted, before };
  };
  const contents = (db: DatabaseSync) =>
    db.prepare("SELECT count(*) AS n, total(length(v) * id) AS s, total(v LIKE 'failed%') AS failed FROM t").get();
  const live = () => ({ ...contents(app), check: "ok" });
  const restored = async () => {
    const out = join(dir, `restored-${Math.random().toString(36).slice(2)}.db`);
    expectOk(await restoreFromBlobs(store.blobs, "replica/", {}, out));
    const db = new DatabaseSync(out);
    try {
      return { ...contents(db), check: db.prepare("PRAGMA integrity_check").get()?.["integrity_check"] };
    } finally {
      db.close();
    }
  };
  const generations = () => new Set([...store.stored.keys()].map((key) => key.split("/")[2]));
  return {
    dir,
    file,
    app,
    add,
    failCommit,
    readIndex,
    writeIndex,
    live,
    restored,
    generations,
    start,
    warnings,
    ...store,
  };
}

function checkpointLockHeld(probed: () => void = () => {}): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the statement as this
  const original = StatementSync.prototype.get;
  vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
    this: StatementSync,
    ...args: Parameters<typeof original>
  ) {
    if (!this.sourceSQL.includes("wal_checkpoint(PASSIVE)")) return original.apply(this, args);
    probed();
    return { busy: 1, log: -1, checkpointed: -1 };
  });
}

describe("replication/sqlite: a commit that failed after its frames were written", () => {
  it("is not shipped, and what is written over it is", async () => {
    const run = setup();
    const repl = run.start();
    run.add(3, "before");
    expectOk(await repl.sync());
    run.add(3, "shipped");
    run.failCommit();
    expect(run.live()).toMatchObject({ n: 6, failed: 0 });
    expect(expectOk(await repl.sync()).frames).toBeGreaterThan(0);
    expect(await run.restored()).toEqual(run.live());
    expect(expectOk(await repl.sync())).toMatchObject({ frames: 0, shippedBytes: 0 });
    run.add(1, "over");
    run.add(20, "after");
    expectOk(await repl.sync());
    expect(run.live()).toMatchObject({ n: 27, failed: 0 });
    expect(await run.restored()).toEqual(run.live());
    expect(run.generations().size).toBe(1);
    expect([repl.notes(), run.warnings]).toEqual([[], []]);
  });

  it("is not shipped after a snapshot was taken before the next write", async () => {
    const run = setup();
    const repl = run.start();
    run.add(3, "before");
    expectOk(await repl.sync());
    run.failCommit();
    expectOk(await repl.snapshot());
    expectOk(await repl.sync());
    expect(await run.restored()).toEqual(run.live());
    run.add(1, "over");
    run.add(20, "after");
    expectOk(await repl.sync());
    expect(run.live()).toMatchObject({ n: 24, failed: 0 });
    expect(await run.restored()).toEqual(run.live());
    expect([run.generations().size, run.warnings]).toEqual([2, []]);
  });

  it.each([
    ["the last checkpoint of a sync", undefined],
    ["the checkpoint on a worker", 0],
  ])("is left out of what %s keeps for the replica", async (_name, copyBackBytes) => {
    const run = setup();
    const repl = run.start({ checkpointSeconds: 1 }, copyBackBytes === undefined ? {} : { copyBackBytes });
    run.add(3, "before");
    expectOk(await repl.sync());
    for (let round = 0; round < 3; round++) {
      run.add(4, `round-${round}`);
      run.failCommit();
      expectOk(await repl.sync());
      expect(await run.restored()).toEqual(run.live());
    }
    run.add(10, "after");
    expectOk(await repl.sync());
    expect(run.live()).toMatchObject({ n: 25, failed: 0 });
    expect(await run.restored()).toEqual(run.live());
    expect(run.generations().size).toBe(1);
  });

  it.each([
    ["reads the log itself", () => checkpointLockHeld()],
    ["asks for a checkpoint", () => {}],
  ])("is not in the first snapshot of a generation that %s", async (_name, prepare) => {
    const run = setup();
    const repl = run.start();
    run.add(3, "before");
    run.failCommit();
    prepare();
    expectOk(await repl.sync());
    vi.restoreAllMocks();
    expect(await run.restored()).toEqual(run.live());
    run.add(12, "after");
    expectOk(await repl.sync());
    expect(run.live()).toMatchObject({ n: 15, failed: 0 });
    expect(await run.restored()).toEqual(run.live());
  });

  it("is not in what a stop seals", async () => {
    const run = setup();
    const repl = run.start();
    expectOk(await repl.sync());
    run.add(3, "before");
    run.failCommit();
    repl.quiesce();
    expectOk(await repl.seal());
    expect(run.live()).toMatchObject({ n: 3, failed: 0 });
    expect(await run.restored()).toEqual(run.live());
  });

  it.skipIf(process.platform === "win32")(
    "is not in what is shipped after the files of the database were removed",
    async () => {
      const run = setup();
      const repl = run.start();
      expectOk(await repl.sync());
      run.add(3, "before");
      run.failCommit();
      const live = run.live();
      rmSync(`${run.file}-wal`);
      rmSync(`${run.file}-shm`);
      await (await openDatabaseFile(run.file))?.release();
      expectErr(await repl.sync(), "TRANSIENT");
      expect(repl.health()).toMatchObject({ ok: false, restartRequired: true });
      expect(await run.restored()).toEqual(live);
    },
  );
});

describe("replication/sqlite: a replica that holds a failed commit", () => {
  async function shippedFailedCommit() {
    const run = setup();
    const repl = run.start({ checkpointSeconds: 100_000 });
    expectOk(await repl.sync());
    run.add(3, "before");
    const { asCommitted, before } = run.failCommit();
    run.writeIndex(asCommitted);
    expectOk(await repl.sync());
    run.writeIndex(before);
    expect(await run.restored()).toMatchObject({ failed: 5 });
    return { ...run, repl };
  }

  it("gets a new generation in the sync that finds the log going on differently", async () => {
    const run = await shippedFailedCommit();
    run.add(20, "after");
    expectOk(await run.repl.sync());
    expect(run.live()).toMatchObject({ n: 23, failed: 0 });
    expect(await run.restored()).toEqual(run.live());
    expect(run.generations().size).toBe(2);
    expect(run.warnings).toEqual([
      {
        message: expect.stringContaining("a change in the replica was rolled back") as unknown,
        data: expect.objectContaining({
          code: DIVERGED,
          cause: expect.stringContaining("no committed frame") as unknown,
          hint: "restore from the new generation, or to a point in time well before this line",
        }) as unknown,
      },
    ]);
    run.add(2, "later");
    expectOk(await run.repl.sync());
    expect(await run.restored()).toEqual(run.live());
    expect(run.generations().size).toBe(2);
  });

  it("gets a new generation although nothing was written since, or just as many frames", async () => {
    const short = await shippedFailedCommit();
    expectOk(await short.repl.sync());
    expect(await short.restored()).toEqual(short.live());
    const equal = await shippedFailedCommit();
    equal.add(5, "others");
    expectOk(await equal.repl.sync());
    expect(await equal.restored()).toEqual(equal.live());
  });

  it("gets a new generation when the failed commit was the first of a log that started over", async () => {
    const run = setup();
    const repl = run.start();
    run.add(3, "before");
    expect(expectOk(await repl.sync()).checkpointed).toBe(true);
    const { asCommitted, before } = run.failCommit();
    run.writeIndex(asCommitted);
    expectOk(await repl.sync());
    expect(await run.restored()).toMatchObject({ failed: 5 });
    run.writeIndex(before);
    expectOk(await repl.sync());
    expect(run.live()).toMatchObject({ n: 3, failed: 0 });
    expect(await run.restored()).toEqual(run.live());
    expect(run.generations().size).toBe(2);
  });

  it("gets a new generation in the same sync when only its checkpoint finds that", async () => {
    const run = setup();
    const repl = run.start({ checkpointSeconds: 1 });
    expectOk(await repl.sync());
    run.add(3, "before");
    const { asCommitted, before } = run.failCommit();
    run.writeIndex(asCommitted);
    run.state.put = (key) => {
      if (key.endsWith(".wal")) run.writeIndex(before);
      return null;
    };
    expectOk(await repl.sync());
    expect(run.live()).toMatchObject({ n: 3, failed: 0 });
    expect(await run.restored()).toEqual(run.live());
    expect(run.generations().size).toBe(2);
  });

  it("fails every sync until the new generation is in the replica", async () => {
    const run = await shippedFailedCommit();
    run.add(20, "after");
    const refusal = storageFailure(
      "blobstore/fs: could not write the file",
      Object.assign(new Error("full"), { code: "ENOSPC" }),
    );
    run.state.put = (key) => (key.includes("snapshot.db") ? refusal : null);
    const synced = (await run.repl.status()).lastSyncAt;
    for (let i = 0; i < 2; i++)
      expect(expectErr(await run.repl.sync(), "TRANSIENT").details).toMatchObject({ reason: "storage-full" });
    expect((await run.repl.status()).lastSyncAt).toBe(synced);
    run.state.put = () => null;
    expectOk(await run.repl.sync());
    expect(await run.restored()).toEqual(run.live());
  });

  it("gets a new generation in the next sync also while a snapshot that failed waits for its next attempt", async () => {
    const run = setup();
    const repl = run.start();
    expectOk(await repl.sync());
    run.add(3, "before");
    const refusal = storageFailure(
      "blobstore/fs: could not write the file",
      Object.assign(new Error("full"), { code: "ENOSPC" }),
    );
    run.state.put = (key) => (key.endsWith("/snapshot.db") ? refusal : null);
    expectErr(await repl.snapshot(), "TRANSIENT");
    const { asCommitted, before } = run.failCommit();
    run.writeIndex(asCommitted);
    expectErr(await repl.sync(), "TRANSIENT");
    expect(repl.notes().map((note) => note.code)).toEqual(["snapshot-failed"]);
    run.writeIndex(before);
    run.add(20, "after");
    expectErr(await repl.sync(), "TRANSIENT");
    expect(repl.notes()).toEqual([]);
    run.state.put = () => null;
    expectOk(await repl.sync());
    expect(await run.restored()).toEqual(run.live());
  });

  it("gets a new generation from a stop", async () => {
    const run = await shippedFailedCommit();
    run.add(20, "after");
    run.repl.quiesce();
    expectOk(await run.repl.seal());
    expect(await run.restored()).toEqual(run.live());
  });

  it("gets what is committed while a stop uploads the new generation", async () => {
    const run = await shippedFailedCommit();
    run.add(20, "after");
    let uploads = 0;
    run.state.put = (key) => {
      if (key.endsWith("/snapshot.db") && uploads++ === 0) run.add(3, "late");
      return null;
    };
    run.repl.quiesce();
    expectOk(await run.repl.seal());
    expect(uploads).toBe(1);
    expect(await run.restored()).toEqual(run.live());
  });

  it("gets a new generation from the first sync of the next process", async () => {
    const run = await shippedFailedCommit();
    run.add(20, "after");
    run.repl.close();
    const next = run.start();
    expectOk(await next.sync());
    expect(await run.restored()).toEqual(run.live());
    expect(run.generations().size).toBe(2);
  });
});

const UNKNOWN_END =
  "so neither changes nor snapshots reach the replica, and a start on an empty disk loses the missing changes";
const INVALID = {
  code: "TRANSIENT",
  message: `replication/sqlite: the header of the -shm file, which tells how far the write-ahead log is committed, is not valid, ${UNKNOWN_END}`,
  retryable: true,
  details: { reason: "wal-index-invalid" },
  hint: "read or save something in the app, which makes SQLite rebuild it; keep other programs away from the database files",
};

describe("replication/sqlite: an index of the log that cannot be read", () => {
  it("answers a stop and a prepared restore with the reason, the effect and the fix as well", async () => {
    const run = setup();
    const repl = run.start();
    expectOk(await repl.sync());
    run.add(3, "before");
    const index = run.readIndex();
    run.writeIndex(new Uint8Array(index.byteLength));
    const setBack = { ...INVALID, cause: { message: `${run.file}-shm: it was never set up` } };
    expect(expectErr(await repl.prepareRestore({}), "TRANSIENT")).toMatchObject(setBack);
    repl.quiesce();
    expect(expectErr(await repl.seal(), "TRANSIENT")).toMatchObject(setBack);
    expect([...run.stored.keys()].filter((key) => key.endsWith("sealed.json"))).toEqual([]);
    run.writeIndex(index);
    expectOk(await repl.seal());
    expect(await run.restored()).toEqual(run.live());
  });

  it("is valid again after the next read of the app, as the hint says", async () => {
    const run = setup();
    const repl = run.start();
    expectOk(await repl.sync());
    run.add(3, "before");
    run.writeIndex(new Uint8Array(2 * INDEX_COPY_BYTES));
    expectErr(await repl.sync(), "TRANSIENT");
    const live = run.live();
    expectOk(await repl.sync());
    expect(await run.restored()).toEqual(live);
  });

  it("names an index that belongs to another log", async () => {
    const run = setup();
    const repl = run.start();
    expectOk(await repl.sync());
    run.add(3, "before");
    const index = run.readIndex();
    run.writeIndex(signed(index, (bytes) => bytes.fill(7, SALTS, COPY_CHECKSUM)));
    expect(expectErr(await repl.sync(), "TRANSIENT")).toMatchObject({
      ...INVALID,
      cause: { message: `${run.file}-shm: it belongs to another log than the -wal file` },
    });
    run.writeIndex(index);
    expectOk(await repl.sync());
    expect(await run.restored()).toEqual(run.live());
  });

  it("names a database without one, which another attempt does not change", async () => {
    const run = setup({ journalMode: "DELETE" });
    const repl = run.start();
    expect(expectErr(await repl.sync(), "TRANSIENT")).toMatchObject({
      message: `replication/sqlite: the database has no -shm file, which tells how far the write-ahead log is committed, ${UNKNOWN_END}`,
      retryable: false,
      details: { reason: "wal-index-missing" },
      hint: "put the database on a local disk, where SQLite can keep a write-ahead log",
      cause: { message: `${run.file}-shm does not exist` },
    });
    expect(run.stored.size).toBe(0);
  });

  it("fails a snapshot that has to read the log itself, instead of guessing where it ends", async () => {
    const run = setup();
    const repl = run.start();
    run.add(3, "before");
    const index = run.readIndex();
    const torn = index.slice();
    torn[16] = (torn[16] ?? 0) ^ 1;
    checkpointLockHeld(() => run.writeIndex(torn));
    expect(expectErr(await repl.sync(), "TRANSIENT")).toMatchObject({
      ...INVALID,
      cause: { message: `${run.file}-shm: the two copies of its header differ` },
    });
    expect(run.stored.size).toBe(0);
    vi.restoreAllMocks();
    run.writeIndex(index);
    expectOk(await repl.sync());
    expect(await run.restored()).toEqual(run.live());
  });

  it("fails the sync, ships nothing and goes on where it stopped once it can", async () => {
    const run = setup();
    const repl = run.start();
    expectOk(await repl.sync());
    run.add(3, "before");
    const index = run.readIndex();
    const torn = index.slice();
    torn[INDEX_COPY_BYTES + 16] = (torn[INDEX_COPY_BYTES + 16] ?? 0) ^ 1;
    run.writeIndex(torn);
    const stored = run.stored.size;
    const synced = (await repl.status()).lastSyncAt;
    const failed = expectErr(await repl.sync(), "TRANSIENT");
    expect(failed).toMatchObject({
      ...INVALID,
      cause: { message: `${run.file}-shm: the two copies of its header differ` },
    });
    expect(run.stored.size).toBe(stored);
    expect((await repl.status()).lastSyncAt).toBe(synced);
    run.writeIndex(index);
    expectOk(await repl.sync());
    expect(await run.restored()).toEqual(run.live());
    expect(run.generations().size).toBe(1);
  });
});

const FULL_DISK = `
  import { statfsSync, statSync, rmSync, writeFileSync } from "node:fs";
  import { DatabaseSync } from "node:sqlite";
  const [impl, disk, out, snapshotBetween] = process.argv.slice(1);
  const { createReplicationSqlite, restoreFromBlobs } = await import(impl);
  const ok = (value) => ({ ok: true, value });
  const stored = new Map();
  const blobs = { put: async (key, data) => (stored.set(key, data.slice()), ok()), get: async (key) => ok(stored.get(key) ?? null), remove: async (key) => (stored.delete(key), ok()), move: async () => ok(), list: async (prefix) => ok([...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))) };
  const file = disk + "/live.db";
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const insert = app.prepare("INSERT INTO t (v) VALUES (?)");
  let clock = Date.UTC(2026, 0, 1);
  const warnings = [];
  const logger = { debug() {}, info() {}, warn: (message) => warnings.push(message), error: (message) => warnings.push(message) };
  const repl = createReplicationSqlite({ file, prefix: "replica/", checkpointBytes: 1e9, checkpointSeconds: 60, snapshotSeconds: 1e6, retentionSeconds: 1e7, restoreOnStart: false }, blobs, () => clock, { logger, checkIntervalMs: 3600000 });
  const syncs = [];
  const sync = async () => { clock += 1000; const result = await repl.sync(); syncs.push(result.ok); return result; };
  await sync();
  while (statSync(file + "-wal").size < 32 + 4120 * 4050) insert.run("x".repeat(3000));
  const { bavail, bsize } = statfsSync(disk);
  writeFileSync(disk + "/fill", new Uint8Array(bavail * bsize - 64 * 1024));
  let failure = null;
  for (let i = 0; i < 40 && failure === null; i++) { try { insert.run("small"); } catch (cause) { failure = cause.errcode; } }
  await sync();
  rmSync(disk + "/fill");
  if (snapshotBetween === "yes") { clock += 1000; syncs.push((await repl.snapshot()).ok); await sync(); }
  for (let i = 0; i < 6; i++) insert.run("later".padEnd(3000, "x"));
  await sync();
  const count = (db) => db.prepare("SELECT count(*) AS n FROM t").get().n;
  const restore = async (name) => { const restored = await restoreFromBlobs(blobs, "replica/", {}, out + name); if (!restored.ok) return restored.error.message; const db = new DatabaseSync(out + name); return { rows: count(db), check: db.prepare("PRAGMA integrity_check").get().integrity_check }; };
  const first = [count(app), await restore("/first.db")];
  clock += 120000;
  const checkpointed = (await sync()).value?.checkpointed;
  for (let i = 0; i < 30; i++) insert.run("after".padEnd(3000, "x"));
  await sync();
  const generations = new Set([...stored.keys()].map((key) => key.split("/")[2])).size;
  console.log(JSON.stringify({ failure, answers: [...new Set(syncs)], warnings, generations, checkpointed, first, last: [count(app), await restore("/last.db")] }));
  process.exit(0);
`;

const mounted = (disk: string, command: string[]) =>
  spawnSync("unshare", ["-Urm", "sh", "-c", 'mount -t tmpfs -o size=40m tmpfs "$0" && exec "$@"', disk, ...command], {
    encoding: "utf8",
    timeout: 60_000,
  });
const canMount = process.platform === "linux" && mounted(tmpdir(), ["true"]).status === 0;

describe.skipIf(!canMount)("replication/sqlite on a disk that is really full", () => {
  it.each([
    ["", "no", 1],
    [", also with a snapshot between the failed commit and the next write", "yes", 2],
  ])(
    "ships what is committed and nothing else, and stays restorable once there is space again%s",
    (_name, snapshotBetween, generations) => {
      const dir = tempDir("kestrel-repl-full-disk-");
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const [disk, out] = [join(dir, "disk"), join(dir, "out")];
      for (const folder of [disk, out]) mkdirSync(folder);
      const impl = fileURLToPath(new URL("./impl.ts", import.meta.url));
      const run = mounted(disk, [
        process.execPath,
        "--disable-warning=ExperimentalWarning",
        "--input-type=module",
        "-e",
        FULL_DISK,
        impl,
        disk,
        out,
        snapshotBetween,
      ]);
      expect(run.stderr).toBe("");
      const result: unknown = JSON.parse(run.stdout);
      const { first, last } = boundaryCast<{ first: [number, unknown]; last: [number, unknown] }>(result, "host");
      expect(result).toMatchObject({
        failure: expect.any(Number) as unknown,
        answers: [true],
        warnings: [],
        generations,
        checkpointed: true,
      });
      expect(first[1]).toEqual({ rows: first[0], check: "ok" });
      expect(last[1]).toEqual({ rows: last[0], check: "ok" });
    },
  );
});
