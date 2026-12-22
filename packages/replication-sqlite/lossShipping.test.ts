import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, restoreFromBlobs, type Replication } from "./impl.ts";

function memoryBlobs() {
  const stored = new Map<string, Uint8Array>();
  const state = { failing: false, stalled: null as null | Promise<void> };
  const blobs: Blobstore = {
    async put(key, data) {
      await state.stalled;
      if (state.failing) return err(failure("TRANSIENT", "the store answered 503"));
      stored.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) => ok(stored.get(key) ?? null),
    remove: async (key) => {
      stored.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) => ok([...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  return { blobs, stored, state };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function running(options: { checkIntervalMs?: number; checkpointBytes?: number } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "kestrel-repl-loss-"));
  cleanups.push(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "live.db");
  const memory = memoryBlobs();
  const errors: string[] = [];
  const logger: Logger = { step() {}, info() {}, warn() {}, error: (message) => errors.push(message) };
  const config = { file, prefix: "replica/", checkpointBytes: options.checkpointBytes ?? 4 * 1024 * 1024, checkpointSeconds: 300, snapshotSeconds: 86_400, retentionSeconds: 172_800, restoreOnStart: false };
  const repl: Replication = createReplicationSqlite(config, memory.blobs, Date.now, { logger, checkIntervalMs: options.checkIntervalMs ?? 20, copyBackBytes: 0 });
  cleanups.push(() => repl.close());
  const app = new DatabaseSync(file);
  cleanups.push(() => app.close());
  app.exec("PRAGMA busy_timeout = 0; CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)");
  const insert = app.prepare("INSERT INTO notes (text) VALUES (?)");
  let acknowledged = 0;
  const add = async (rows = 1) => {
    for (let i = 0; i < rows; i++) {
      insert.run("x".repeat(3000));
      acknowledged++;
    }
  };
  const restored = async () => {
    const out = join(dir, `restored-${Math.random().toString(36).slice(2)}.db`);
    expectOk(await restoreFromBlobs(memory.blobs, "replica/", {}, out));
    const copy = new DatabaseSync(out);
    try {
      return { rows: copy.prepare("SELECT count(*) AS n FROM notes").get()?.["n"], check: copy.prepare("PRAGMA integrity_check").get()?.["integrity_check"] };
    } finally {
      copy.close();
    }
  };
  const sealed = () => [...memory.stored.keys()].some((key) => key.endsWith("/sealed.json"));
  return { dir, file, repl, insert, add, restored, sealed, errors, ...memory, acknowledged: () => acknowledged };
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const askedToRestart = (repl: Replication): boolean => {
  const health = repl.health();
  return !health.ok && health.restartRequired;
};

const removeLog = (file: string): void => {
  rmSync(`${file}-wal`);
  rmSync(`${file}-shm`);
};

describe.skipIf(process.platform === "win32")("replication/sqlite after its database files were lost", () => {
  it("ships and seals every acknowledged row before it asks for a restart", async () => {
    const run = await running();
    await run.add(20);
    expectOk(await run.repl.sync());
    await run.add(25);
    removeLog(run.file);
    await run.add(5);
    await until(() => askedToRestart(run.repl));
    expect(run.sealed()).toBe(true);
    expect(await run.restored()).toEqual({ rows: run.acknowledged(), check: "ok" });
  });

  it("ships rows written after checkpoints and copy-backs", async () => {
    const run = await running({ checkpointBytes: 1 });
    await run.add(5);
    for (let round = 0; round < 4; round++) {
      expectOk(await run.repl.sync());
      await run.add(30);
    }
    removeLog(run.file);
    await until(() => askedToRestart(run.repl));
    expect(await run.restored()).toEqual({ rows: run.acknowledged(), check: "ok" });
  });

  it("does not ask for a restart while the upload fails, says so, and ships once it works again", async () => {
    const run = await running();
    await run.add(5);
    expectOk(await run.repl.sync());
    await run.add(10);
    run.state.failing = true;
    removeLog(run.file);
    await until(() => run.errors.some((message) => message.includes("could not ship")));
    const health = run.repl.health();
    expect(health).toMatchObject({ ok: false, restartRequired: false });
    expect(!health.ok && health.reason).toContain("do not restart it");
    run.state.failing = false;
    await until(() => askedToRestart(run.repl));
    expect(await run.restored()).toEqual({ rows: run.acknowledged(), check: "ok" });
  });

  it.skipIf(process.platform !== "linux")("leaves every row to the documented rescue script while the upload fails", async () => {
    const run = await running();
    await run.add(20);
    expectOk(await run.repl.sync());
    run.state.failing = true;
    await run.add(30);
    rmSync(`${run.file}-wal`);
    await until(() => !run.repl.health().ok);
    const guide = readFileSync(new URL("../../docs/operations.md", import.meta.url), "utf8");
    const script = join(run.dir, "rescue.sh");
    writeFileSync(script, (/```sh\n( {3}#!\/bin\/sh\n[\s\S]*?) {3}```/.exec(guide)?.[1] ?? "exit 9").replace(/^ {3}/gm, ""));
    const out = join(run.dir, "rescued");
    execFileSync("sh", [script, String(process.pid), run.file, out]);
    const copy = new DatabaseSync(join(out, "rescue.db"));
    try {
      expect({ rows: copy.prepare("SELECT count(*) AS n FROM notes").get()?.["n"], check: copy.prepare("PRAGMA integrity_check").get()?.["integrity_check"] }).toEqual({ rows: run.acknowledged(), check: "ok" });
    } finally {
      copy.close();
    }
  });

  it("finishes shipping when it is stopped while an upload is under way", async () => {
    const run = await running({ checkIntervalMs: 60_000 });
    await run.add(5);
    expectOk(await run.repl.sync());
    await run.add(10);
    let release = () => {};
    run.state.stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    removeLog(run.file);
    run.repl.quiesce();
    const stopping = run.repl.seal();
    setTimeout(release, 20);
    expectOk(await stopping);
    expect(await run.restored()).toEqual({ rows: run.acknowledged(), check: "ok" });
  });

  it("ships what a sync in progress had not, when the loss happens during it", async () => {
    const run = await running({ checkIntervalMs: 60_000 });
    await run.add(5);
    expectOk(await run.repl.sync());
    await run.add(10);
    let release = () => {};
    run.state.stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const syncing = run.repl.sync();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await run.add(10);
    removeLog(run.file);
    release();
    await syncing;
    expectOk(await run.repl.seal());
    expect(await run.restored()).toEqual({ rows: run.acknowledged(), check: "ok" });
  });

  it("holds the write lock of the database from the loss on", async () => {
    const run = await running();
    await run.add(3);
    expectOk(await run.repl.sync());
    removeLog(run.file);
    await until(() => !run.repl.health().ok);
    expect(() => run.insert.run("late")).toThrow("database is locked");
  });

  it("keeps the rows of the database it had when another file is renamed over it, and uploads no image of that file", async () => {
    const run = await running();
    await run.add(20);
    expectOk(await run.repl.sync());
    await run.add(5);
    copyFileSync(run.file, `${run.file}.other`);
    renameSync(`${run.file}.other`, run.file);
    await until(() => askedToRestart(run.repl));
    expectErr(await run.repl.snapshot(), "TRANSIENT");
    expect(() => run.insert.run("late")).toThrow("database is locked");
    expect(await run.restored()).toEqual({ rows: run.acknowledged(), check: "ok" });
  });

  it.skipIf(process.getuid?.() === 0)("reports a note instead of crashing when the files cannot be looked at", async () => {
    const run = await running();
    await run.add(1);
    expectOk(await run.repl.sync());
    chmodSync(run.dir, 0o000);
    await until(() => run.repl.notes().some((note) => note.code === "files-check-failed"));
    expect(run.repl.health().ok).toBe(true);
    chmodSync(run.dir, 0o755);
    await until(() => run.repl.notes().length === 0);
  });
});

const held = (file: string): string[] => {
  const inode = statSync(file).ino;
  return readFileSync("/proc/locks", "utf8")
    .split("\n")
    .filter((line) => line.includes(`:${inode} `) && line.includes(` ${process.pid} `))
    .map((line) => line.trim().split(/\s+/).at(-2) ?? "")
    .sort();
};

describe.skipIf(process.platform !== "linux")("replication/sqlite and the locks of its process", () => {
  const SHARED_DATABASE_BYTE = "1073741826";
  const SHM_ALIVE_BYTE = "128";

  it("keeps the lock on the database file and the one on -shm through a snapshot", async () => {
    const run = await running({ checkIntervalMs: 60_000 });
    await run.add(5);
    expectOk(await run.repl.snapshot());
    expect(held(run.file)).toContain(SHARED_DATABASE_BYTE);
    expect(held(`${run.file}-shm`)).toContain(SHM_ALIVE_BYTE);
  });

  it("keeps both locks through a copy-back", async () => {
    const run = await running({ checkIntervalMs: 60_000, checkpointBytes: 1 });
    await run.add(5);
    expectOk(await run.repl.sync());
    await run.add(40);
    expect(expectOk(await run.repl.sync()).checkpointed).toBe(true);
    expect(held(run.file)).toContain(SHARED_DATABASE_BYTE);
    expect(held(`${run.file}-shm`)).toContain(SHM_ALIVE_BYTE);
  });
});
