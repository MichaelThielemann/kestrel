import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, listReplica, restoreFromBlobs, type Replication } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const IO_FAILED = { message: "disk I/O error", errcode: 778 };
const DISK_FULL = { message: "database or disk is full", errcode: 13 };

const disk: { fault: { message: string; errcode: number } | null; passes: number; held: boolean; failures: number } = {
  fault: null,
  passes: 0,
  held: false,
  failures: 0,
};

beforeEach(() => {
  Object.assign(disk, { fault: null, passes: 0, held: false, failures: 0 });
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the statement as this
  const original = StatementSync.prototype.get;
  vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
    this: StatementSync,
    ...args: Parameters<typeof original>
  ) {
    if (!this.sourceSQL.includes("wal_checkpoint")) return original.apply(this, args);
    if (disk.held) return { busy: 0, log: 300, checkpointed: 0 };
    if (disk.fault === null || disk.passes-- > 0) return original.apply(this, args);
    disk.failures++;
    throw Object.assign(new Error(disk.fault.message), { code: "ERR_SQLITE_ERROR", errcode: disk.fault.errcode });
  });
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  disk.fault = null;
  disk.held = false;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function memoryBlobs() {
  const stored = new Map<string, Uint8Array>();
  const hooks: { refuses: (key: string) => boolean; stored: (key: string) => void } = {
    refuses: () => false,
    stored: () => {},
  };
  const refused = (key: string): Result<never, BlobstoreError> | null =>
    hooks.refuses(key) ? err(failure("TRANSIENT", "the store answered 503")) : null;
  const blobs: Blobstore = {
    async put(key, data) {
      const refusal = refused(key);
      if (refusal !== null) return refusal;
      stored.set(key, new Uint8Array(data));
      hooks.stored(key);
      return ok();
    },
    get: async (key) => refused(key) ?? ok(stored.get(key) ?? null),
    remove: async (key) => {
      stored.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) =>
      refused(prefix) ??
      ok([...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  return { blobs, stored, hooks };
}

const MINUTE = 60_000;
const START = Date.UTC(2026, 0, 1);
const at = (minutes: number): string => new Date(START + minutes * MINUTE).toISOString();

interface LogLine {
  level: "warn" | "info" | "error";
  message: string;
  data: Record<string, unknown> | undefined;
}

function setup(
  overrides: Partial<Parameters<typeof createReplicationSqlite>[0]> = {},
  options: { copyBackBytes?: number; checkIntervalMs?: number } = {},
) {
  const dir = tempDir("kestrel-repl-back-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  cleanups.push(() => app.close());
  app.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  let t = START;
  const memory = memoryBlobs();
  const lines: LogLine[] = [];
  const into = (level: LogLine["level"]) => (message: string, data?: Record<string, unknown>) =>
    void lines.push({ level, message, data });
  const logger = { ...silentLogger, warn: into("warn"), info: into("info"), error: into("error") };
  const repl: Replication = createReplicationSqlite(
    {
      file,
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 60,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: true,
      ...overrides,
    },
    memory.blobs,
    () => t,
    { logger, checkIntervalMs: 60_000, ...options },
  );
  let closed = false;
  const close = () => {
    if (!closed) repl.close();
    closed = true;
  };
  cleanups.push(close);
  let rows = 0;
  const insert = (n = 1) => {
    for (let i = 0; i < n; i++) app.prepare("INSERT INTO t (v) VALUES ('x')").run();
    rows += n;
  };
  const minutes = (n: number) => {
    t += n * MINUTE;
  };
  const restored = async () => {
    const out = join(dir, `restored-${Math.random().toString(36).slice(2)}.db`);
    expectOk(await restoreFromBlobs(memory.blobs, "replica/", {}, out));
    const copy = new DatabaseSync(out);
    try {
      return {
        rows: copy.prepare("SELECT count(*) AS n FROM t").get()?.["n"],
        check: copy.prepare("PRAGMA integrity_check").get()?.["integrity_check"],
      };
    } finally {
      copy.close();
    }
  };
  const generations = async () =>
    [...new Set(expectOk(await listReplica(memory.blobs, "replica/")).points.map((point) => point.generation))].sort();
  const codes = () => repl.notes().map((note) => note.code);
  const about = (part: string) => lines.filter((line) => line.message.includes(part));
  return { dir, file, repl, close, insert, minutes, restored, generations, codes, about, rows: () => rows, ...memory };
}

async function synced(run: ReturnType<typeof setup>): Promise<void> {
  run.insert(3);
  expectOk(await run.repl.sync());
}

const ticks = () => new Promise((resolve) => setTimeout(resolve, 60));

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const FAILED_LINE = "the write-ahead log is not written back into the database file";
const RECOVERED_LINE = "the write-ahead log is written back into the database file again";

describe("replication/sqlite sync while the log cannot be written back", () => {
  it("counts the sync, ships every change and notes the cause instead of a sync that is behind", async () => {
    const run = setup();
    await synced(run);
    disk.fault = IO_FAILED;
    for (let minute = 1; minute <= 6; minute++) {
      run.minutes(1);
      run.insert(2);
      expect(expectOk(await run.repl.sync())).toMatchObject({ checkpointed: false, pruned: 0 });
      expect((await run.repl.status()).lastSyncAt).toBe(START + minute * MINUTE);
      expect(run.codes()).toEqual(["write-back-failed"]);
    }
    expect(run.repl.health()).toMatchObject({ ok: true, note: run.repl.notes()[0]?.text });
    expect(run.about("no sync has succeeded")).toEqual([]);
    expect(run.about(FAILED_LINE)).toHaveLength(1);
    expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
  });

  it("answers what a sync answers otherwise, without a new field", async () => {
    const run = setup();
    await synced(run);
    run.minutes(1);
    run.insert();
    const before = Object.keys(expectOk(await run.repl.sync()));
    disk.fault = IO_FAILED;
    run.minutes(1);
    run.insert();
    expect(Object.keys(expectOk(await run.repl.sync()))).toEqual(before);
  });

  it("says since when, why, how large the log is, and what a start on an empty disk loses", async () => {
    const run = setup();
    await synced(run);
    run.minutes(1);
    disk.fault = IO_FAILED;
    run.insert();
    expectOk(await run.repl.sync());
    run.minutes(1);
    run.insert();
    expectOk(await run.repl.sync());
    const { walBytes } = await run.repl.status();
    expect(run.repl.notes()).toEqual([
      {
        code: "write-back-failed",
        text: `replication/sqlite: the write-ahead log has not been written back into the database file since ${at(1)}: read or write failed; the stored data may be intact. The log holds ${walBytes} bytes and grows with every write, the database file lacks the changes in it, and no snapshot is taken. The replica holds every change up to ${at(2)}; a start on an empty disk loses the later ones, unless the stop before it still ships them`,
        since: START + MINUTE,
        reason: "storage-io-failed",
        failing: true,
        walBytes,
        shippedUntil: START + 2 * MINUTE,
      },
    ]);
  });

  it("says that a reader holds the rest of the log and that snapshots go on once writing works again", async () => {
    const run = setup({ snapshotSeconds: 120 });
    await synced(run);
    run.minutes(1);
    disk.fault = DISK_FULL;
    run.insert();
    expectOk(await run.repl.sync());
    const [refused] = run.repl.notes();
    const reader = new DatabaseSync(run.file);
    cleanups.push(() => reader.close());
    reader.exec("BEGIN; SELECT count(*) FROM t");
    run.insert(20);
    disk.fault = null;
    run.minutes(2);
    expect(expectOk(await run.repl.sync())).toMatchObject({ checkpointed: false });
    expect(await run.generations()).toHaveLength(2);
    const { walBytes } = await run.repl.status();
    expect(refused).toMatchObject({ failing: true });
    expect(run.repl.notes()).toEqual([
      {
        code: "write-back-failed",
        text: `replication/sqlite: the write-ahead log has not been written back into the database file since ${at(1)}: no space left. Writing works again, but a connection that reads the database holds a part of the log. The log holds ${walBytes} bytes and grows with every write, the database file lacks the changes in that part, and snapshots are taken again. The replica holds every change up to ${at(3)}; a start on an empty disk loses the later ones, unless the stop before it still ships them`,
        since: START + MINUTE,
        reason: "storage-full",
        failing: false,
        walBytes,
        shippedUntil: START + 3 * MINUTE,
      },
    ]);
    disk.fault = IO_FAILED;
    run.minutes(1);
    run.insert();
    expectOk(await run.repl.sync());
    expect(run.repl.notes()).toEqual([
      expect.objectContaining({
        since: START + MINUTE,
        reason: "storage-io-failed",
        failing: true,
        text: expect.stringContaining("and no snapshot is taken") as unknown,
      }),
    ]);
    disk.fault = null;
    reader.exec("COMMIT");
    run.minutes(1);
    expect(expectOk(await run.repl.sync())).toMatchObject({ checkpointed: true });
    expect(run.codes()).toEqual([]);
    expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
  });

  it("names the last sync that succeeded and why the last one failed when the store fails as well", async () => {
    const run = setup();
    await synced(run);
    run.minutes(1);
    disk.fault = DISK_FULL;
    run.insert();
    expectOk(await run.repl.sync());
    run.hooks.refuses = () => true;
    run.minutes(1);
    run.insert();
    expectErr(await run.repl.sync(), "TRANSIENT");
    const [note] = run.repl.notes();
    expect(note).toMatchObject({ code: "write-back-failed", reason: "storage-full", shippedUntil: START + MINUTE });
    expect(note?.text).toContain(
      `The replica holds every change up to ${at(1)}; a start on an empty disk loses the later ones`,
    );
    expect(note?.text).toContain("The last sync failed: the store answered 503");
  });

  it("takes no snapshot that is due, still removes what the retention has passed, and catches up once it works again", async () => {
    const run = setup({ snapshotSeconds: 120, retentionSeconds: 60 });
    await synced(run);
    run.minutes(2);
    run.insert();
    expectOk(await run.repl.sync());
    const [, second] = await run.generations();
    expect(second).toBeDefined();
    disk.fault = IO_FAILED;
    let pruned = 0;
    for (let i = 0; i < 6; i++) {
      run.minutes(2);
      run.insert();
      pruned += expectOk(await run.repl.sync()).pruned;
    }
    expect(pruned).toBeGreaterThan(0);
    expect(await run.generations()).toEqual([second]);
    expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
    disk.fault = null;
    run.minutes(1);
    expect(expectOk(await run.repl.sync())).toMatchObject({ checkpointed: true });
    expect(run.codes()).toEqual([]);
    expect((await run.generations()).length).toBe(2);
    expect(run.about(RECOVERED_LINE)).toEqual([
      { level: "info", message: `replication/sqlite: ${RECOVERED_LINE}`, data: { since: at(4) } },
    ]);
    expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
  });

  it("writes no snapshot over the sealed generation of another process either, and does once it works again", async () => {
    const run = setup();
    await synced(run);
    const other = "20260101T120000Z-019b7a0f3000019b7a0f300000000000000000000000";
    for (const name of ["snapshot.db", "sealed.json"])
      run.stored.set(`replica/gen/${other}/${name}`, new TextEncoder().encode("{}"));
    disk.fault = IO_FAILED;
    for (let i = 0; i < 4; i++) {
      run.minutes(5);
      run.insert();
      expectOk(await run.repl.sync());
    }
    expect((await run.generations()).at(-1)).toBe(other);
    expect(run.codes()).toEqual(["write-back-failed", "other-writer"]);
    disk.fault = null;
    run.minutes(5);
    expectOk(await run.repl.sync());
    expect((await run.generations()).at(-1)).not.toBe(other);
    expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
  });

  it("takes no snapshot when only the read for it finds that the log cannot be written back", async () => {
    const run = setup({ snapshotSeconds: 60, checkpointSeconds: 3600 });
    await synced(run);
    const before = await run.generations();
    run.minutes(1);
    run.insert();
    disk.fault = IO_FAILED;
    disk.passes = 1;
    expect(expectOk(await run.repl.sync())).toMatchObject({ checkpointed: false });
    expect(await run.generations()).toEqual(before);
    expect(run.codes()).toEqual(["write-back-failed"]);
    expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
  });

  for (const [where, copyBackBytes] of [
    ["the last step of the checkpoint", undefined],
    ["a round of the copy-back", 0],
  ] as const) {
    describe(`in ${where}, after it read changes committed since the sync shipped`, () => {
      async function between(run: ReturnType<typeof setup>): Promise<void> {
        await synced(run);
        run.minutes(2);
        run.insert();
        let once = true;
        run.hooks.stored = (key) => {
          if (!once || !key.endsWith(".wal")) return;
          once = false;
          run.insert(4);
        };
        disk.fault = IO_FAILED;
        disk.passes = 2;
      }

      it("ships them in the same run", async () => {
        const run = setup({}, copyBackBytes === undefined ? {} : { copyBackBytes });
        await between(run);
        expect(expectOk(await run.repl.sync())).toMatchObject({ checkpointed: false });
        expect(run.codes()).toEqual(["write-back-failed"]);
        expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
      });

      it("fails the run when they cannot be shipped, and ships them with the next one", async () => {
        const run = setup({}, copyBackBytes === undefined ? {} : { copyBackBytes });
        await between(run);
        const shipping = run.hooks.stored;
        run.hooks.stored = (key) => {
          shipping(key);
          if (key.endsWith(".wal")) run.hooks.refuses = () => true;
        };
        expect(expectErr(await run.repl.sync(), "TRANSIENT").message).toBe("the store answered 503");
        expect((await run.repl.status()).lastSyncAt).toBe(START);
        run.hooks.refuses = () => false;
        run.hooks.stored = () => {};
        expectOk(await run.repl.sync());
        expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
      });
    });
  }

  it("fails when the store refuses what a checkpoint that works has read", async () => {
    const run = setup();
    await synced(run);
    run.minutes(2);
    run.insert();
    run.hooks.stored = (key) => {
      if (!key.endsWith(".wal")) return;
      run.hooks.stored = () => {};
      run.insert();
      run.hooks.refuses = () => true;
    };
    expectErr(await run.repl.sync(), "TRANSIENT");
    expect(run.codes()).toEqual([]);
  });

  it("leaves a snapshot that is due to the next run, also when the disk works again within this one", async () => {
    const run = setup({ snapshotSeconds: 60 });
    await synced(run);
    const before = await run.generations();
    run.minutes(1);
    run.insert();
    disk.fault = IO_FAILED;
    run.hooks.refuses = (key) => {
      if (key === "replica/gen/") disk.fault = null;
      return false;
    };
    expectOk(await run.repl.sync());
    expect(await run.generations()).toEqual(before);
    run.minutes(1);
    expectOk(await run.repl.sync());
    expect(await run.generations()).toHaveLength(2);
  });

  it("writes the log back with the first sync after the disk works again, before a checkpoint is due", async () => {
    const run = setup({ checkpointSeconds: 3600 });
    await synced(run);
    run.minutes(1);
    run.insert();
    disk.fault = IO_FAILED;
    expectOk(await run.repl.sync());
    expect(run.codes()).toEqual(["write-back-failed"]);
    disk.fault = null;
    run.minutes(1);
    run.insert();
    expect(expectOk(await run.repl.sync())).toMatchObject({ checkpointed: true });
    expect(run.codes()).toEqual([]);
  });

  it("logs a second cause once, and a cause that comes back not again", async () => {
    const run = setup();
    await synced(run);
    for (const fault of [IO_FAILED, DISK_FULL, IO_FAILED, DISK_FULL]) {
      disk.fault = fault;
      run.minutes(1);
      run.insert();
      expectOk(await run.repl.sync());
    }
    expect(run.about(FAILED_LINE).map((line) => [line.level, line.data?.["reason"], line.data?.["cause"]])).toEqual([
      ["warn", "storage-io-failed", expect.stringContaining("disk I/O error") as unknown],
      ["warn", "storage-full", expect.stringContaining("database or disk is full") as unknown],
    ]);
    expect(run.about(FAILED_LINE)[0]?.data).toMatchObject({
      since: at(1),
      shippedUntil: at(0),
      hint: expect.stringContaining("free space") as unknown,
    });
  });
});

describe("replication/sqlite without a generation while the log cannot be written back", () => {
  it("fails the sync with the reason, and the replica holds nothing", async () => {
    const run = setup();
    run.insert();
    disk.fault = IO_FAILED;
    for (let i = 0; i < 4; i++) {
      const failed = expectErr(await run.repl.sync(), "TRANSIENT");
      expect(failed.message).toBe(
        "replication/sqlite: could not write the write-ahead log back into the database file, so no snapshot was taken: read or write failed; the stored data may be intact",
      );
      expect(failed).toMatchObject({ retryable: false, details: { reason: "storage-io-failed" } });
      run.minutes(1);
    }
    expect(run.stored.size).toBe(0);
    expect(run.codes()).toEqual(["sync-behind", "write-back-failed"]);
    const [behind, back] = run.repl.notes();
    expect(behind?.text).not.toContain("disk I/O error");
    expect(back).toMatchObject({ shippedUntil: null });
    expect(back?.text).toContain(
      `No sync of this process has succeeded since its start at ${at(0)}; a start on an empty disk loses every change since then, unless the stop before it still ships them`,
    );
  });

  it("answers the reason when it seals", async () => {
    const run = setup();
    run.insert();
    disk.fault = IO_FAILED;
    expect(expectErr(await run.repl.seal(), "TRANSIENT")).toMatchObject({ details: { reason: "storage-io-failed" } });
  });
});

describe("replication/sqlite stop while the log cannot be written back", () => {
  it("ships what the syncs before it could not, so a start on an empty disk loses nothing", async () => {
    const run = setup();
    await synced(run);
    disk.fault = IO_FAILED;
    run.hooks.refuses = () => true;
    run.minutes(1);
    run.insert(5);
    expectErr(await run.repl.sync(), "TRANSIENT");
    run.hooks.refuses = () => false;
    expect(expectOk(await run.repl.seal())).toMatchObject({ generation: (await run.generations())[0] });
    run.close();
    expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
  });
});

describe("replication/sqlite snapshot while the log cannot be written back", () => {
  it("answers an error with the reason and keeps the generation", async () => {
    const run = setup();
    await synced(run);
    const before = await run.generations();
    run.insert();
    disk.fault = DISK_FULL;
    const failed = expectErr(await run.repl.snapshot(), "TRANSIENT");
    expect(failed.message).toBe(
      "replication/sqlite: could not write the write-ahead log back into the database file, so no snapshot was taken: no space left",
    );
    expect(failed.details).toEqual({ reason: "storage-full" });
    expect(await run.generations()).toEqual(before);
  });
});

describe("replication/sqlite between syncs while the log cannot be written back", () => {
  for (const [when, first] of [
    ["with a generation", true],
    ["before the first sync", false],
  ] as const) {
    it(`logs one line per cause ${when}, keeps running, and logs one line once it works again`, async () => {
      const run = setup({ checkpointBytes: 1 }, { checkIntervalMs: 5 });
      if (first) await synced(run);
      disk.fault = IO_FAILED;
      run.insert(3);
      await until(() => run.about(FAILED_LINE).length === 1);
      await ticks();
      expect(run.about(FAILED_LINE)).toHaveLength(1);
      expect(run.codes()).toEqual(["write-back-failed"]);
      disk.fault = DISK_FULL;
      await until(() => run.about(FAILED_LINE).length === 2);
      await ticks();
      expect(run.about(FAILED_LINE).map((line) => line.data?.["reason"])).toEqual([
        "storage-io-failed",
        "storage-full",
      ]);
      disk.fault = null;
      await until(() => run.about(RECOVERED_LINE).length === 1);
      await ticks();
      expect(run.about(RECOVERED_LINE)).toHaveLength(1);
      expect(run.codes()).toEqual([]);
      expect((await run.repl.status()).lastCheckpointAt).not.toBeNull();
      expectOk(await run.repl.sync());
      expect(await run.restored()).toEqual({ rows: run.rows(), check: "ok" });
    });
  }

  it("keeps the note while the log answers without an error and copies nothing", async () => {
    const run = setup({ checkpointBytes: 1 }, { checkIntervalMs: 5 });
    await synced(run);
    disk.fault = IO_FAILED;
    run.insert();
    await until(() => run.codes().includes("write-back-failed"));
    disk.held = true;
    await ticks();
    expect(run.codes()).toEqual(["write-back-failed"]);
    expect(run.about(RECOVERED_LINE)).toEqual([]);
  });

  it("tries less and less often while it fails", async () => {
    const run = setup({ checkpointBytes: 1 }, { checkIntervalMs: 5 });
    await synced(run);
    disk.fault = IO_FAILED;
    run.insert();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(disk.failures).toBeGreaterThan(0);
    expect(disk.failures).toBeLessThan(20);
  });

  it("reports the loss of the files alone once they are gone", async () => {
    const run = setup();
    await synced(run);
    run.minutes(1);
    run.insert();
    disk.fault = IO_FAILED;
    expectOk(await run.repl.sync());
    expect(run.codes()).toEqual(["write-back-failed"]);
    rmSync(`${run.file}-wal`);
    expectErr(await run.repl.sync(), "TRANSIENT");
    expect(run.codes()).toEqual(["wal-lost"]);
  });

  it("closes every connection when the log cannot be written back after a loss", async () => {
    const run = setup();
    await synced(run);
    rmSync(`${run.file}-wal`);
    disk.fault = IO_FAILED;
    expect(run.repl.health().ok).toBe(true);
    expectErr(await run.repl.sync(), "TRANSIENT");
    expect(run.repl.health().ok).toBe(false);
    expect(() => run.close()).not.toThrow();
    expect(run.about(FAILED_LINE)).toEqual([]);
  });
});

const LIMITED = `
  import { writeFileSync } from "node:fs";
  import { DatabaseSync } from "node:sqlite";
  const { createReplicationSqlite } = await import(process.argv[1]);
  const dir = process.argv[2];
  const file = dir + "/live.db";
  const stored = new Map();
  const ok = (value) => ({ ok: true, value });
  const blobs = {
    put: async (key, data) => (stored.set(key, new Uint8Array(data)), ok()),
    get: async (key) => ok(stored.get(key) ?? null),
    remove: async (key) => (stored.delete(key), ok()),
    move: async () => ok(),
    list: async (prefix) => ok([...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v)");
  const insert = app.prepare("INSERT INTO t VALUES (randomblob(4000))");
  const add = (n) => { for (let i = 0; i < n; i++) insert.run(); };
  for (let i = 0; i < 18; i++) { add(20); app.exec("PRAGMA wal_checkpoint(TRUNCATE)"); }
  const lines = [];
  const logger = { step() {}, info: (message) => lines.push(message), warn: (message) => lines.push(message), error: (message) => lines.push(message) };
  const repl = createReplicationSqlite({ file, prefix: "replica/", checkpointBytes: 1, checkpointSeconds: 0, snapshotSeconds: 86400, retentionSeconds: 172800, restoreOnStart: true }, blobs, Date.now, { logger, checkIntervalMs: 5 });
  const first = await repl.sync();
  add(80);
  const second = await repl.sync();
  await new Promise((resolve) => setTimeout(resolve, 200));
  add(1);
  const third = await repl.sync();
  for (const [key, data] of stored) writeFileSync(dir + "/" + encodeURIComponent(key), data);
  const notes = repl.notes().filter((note) => note.code === "write-back-failed").map((note) => note.reason);
  console.log(JSON.stringify({ syncs: [first, second, third].map((result) => [result.ok, result.ok ? result.value.checkpointed : result.error.message]), notes, lines: lines.filter((line) => line.includes("write-ahead log")), rows: app.prepare("SELECT count(*) AS n FROM t").get().n, check: app.prepare("PRAGMA quick_check").get().quick_check }));
  process.exit(0);
`;

describe.skipIf(process.platform !== "linux")(
  "replication/sqlite under a real limit on the size of the database file",
  () => {
    it("keeps running, ships every row and names the reason", async () => {
      const dir = tempDir("kestrel-repl-limit-");
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const impl = fileURLToPath(new URL("./impl.ts", import.meta.url));
      const run = spawnSync(
        "bash",
        [
          "-c",
          'ulimit -f 1700; exec "$@"',
          "bash",
          process.execPath,
          "--disable-warning=ExperimentalWarning",
          "--input-type=module",
          "-e",
          LIMITED,
          impl,
          dir,
        ],
        { encoding: "utf8", timeout: 60_000 },
      );
      expect(run.stderr).toBe("");
      expect(JSON.parse(run.stdout)).toEqual({
        syncs: [
          [true, expect.anything()],
          [true, false],
          [true, false],
        ],
        notes: ["storage-io-failed"],
        lines: [expect.stringContaining(FAILED_LINE)],
        rows: 441,
        check: "ok",
      });
      const memory = memoryBlobs();
      for (const name of readdirSync(dir))
        if (name.startsWith("replica%2F"))
          memory.stored.set(decodeURIComponent(name), new Uint8Array(readFileSync(join(dir, name))));
      const out = join(dir, "restored.db");
      expectOk(await restoreFromBlobs(memory.blobs, "replica/", {}, out));
      const copy = new DatabaseSync(out);
      cleanups.push(() => copy.close());
      expect([
        copy.prepare("SELECT count(*) AS n FROM t").get()?.["n"],
        copy.prepare("PRAGMA integrity_check").get()?.["integrity_check"],
      ]).toEqual([441, "ok"]);
    });
  },
);
