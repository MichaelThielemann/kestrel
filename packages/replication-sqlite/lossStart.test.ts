import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { applyPendingRestore, restoreMarker, type Replication } from "./impl.ts";
import replication from "./module.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function folder(): string {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "kestrel-repl-start-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memoryBlobs() {
  const stored = new Map<string, Uint8Array>();
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const state = { failing: false, stalled: false, release: () => release() };
  const blobs: Blobstore = {
    async put(key, data) {
      if (state.stalled) await released;
      if (state.failing) return err(failure("TRANSIENT", "the store answered 503"));
      stored.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) => (state.failing && key.includes("gen/") ? err(failure("TRANSIENT", "the store answered 503")) : ok(stored.get(key) ?? null)),
    remove: async (key) => {
      stored.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) => ok([...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  return { blobs, stored, state };
}

async function started(file: string, blobs: Blobstore, log: string[] = []) {
  const logger: Logger = { step() {}, info: (message) => log.push(message), warn: (message) => log.push(message), error: (message) => log.push(message) };
  const deps: Deps = { get: <T>() => boundaryCast<T>(blobs, "host"), find: () => undefined, logger, root: "/", eventTriggers: [], bootStartedAt: Date.now() };
  const instance = await replication.setup(replication.configSchema.parse({ file, siteId: "s" }), deps);
  let down = false;
  const stop = async () => {
    if (down) return;
    down = true;
    await replication.teardown?.(instance);
  };
  cleanups.push(stop);
  return { instance: boundaryCast<Replication>(instance, "host"), stop };
}

function rows(file: string): unknown {
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare("PRAGMA integrity_check").get()?.["integrity_check"]).toBe("ok");
    return db.prepare("SELECT count(*) AS n FROM notes").get()?.["n"];
  } finally {
    db.close();
  }
}

async function serving(options: { symlinked?: boolean } = {}) {
  const dir = folder();
  const file = join(dir, "live.db");
  const target = options.symlinked === true ? join(dir, "target.db") : file;
  if (target !== file) {
    new DatabaseSync(target).close();
    symlinkSync(target, file);
  }
  const memory = memoryBlobs();
  const first = await started(file, memory.blobs);
  const app = new DatabaseSync(file);
  cleanups.push(() => app.close());
  app.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)");
  const insert = app.prepare("INSERT INTO notes (text) VALUES (?)");
  const add = (n: number) => {
    for (let i = 0; i < n; i++) insert.run("x".repeat(3000));
  };
  add(50);
  expectOk(await first.instance.sync());
  add(20);
  const lose = () => {
    rmSync(`${target}-wal`);
    rmSync(`${target}-shm`);
  };
  const killedNow = () => {
    const other = folder();
    for (const name of readdirSync(dir)) if (!name.includes("instance") && !name.includes("-shm")) copyFileSync(join(dir, name), join(other, name));
    return join(other, "live.db");
  };
  return { dir, file, target, add, lose, killedNow, ...memory, ...first };
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const previous = (file: string): string[] => readdirSync(join(file, "..")).filter((name) => /^live\.db\.previous-[0-9TZ]+$/.test(name));

describe.skipIf(process.platform === "win32")("replication/sqlite starting after the log was lost", () => {
  it("restores the sealed generation and keeps the old file, after a clean stop", async () => {
    const run = await serving();
    run.lose();
    await until(() => {
      const health = run.instance.health();
      return !health.ok && health.restartRequired;
    });
    await run.stop();
    const log: string[] = [];
    const next = await started(run.file, run.blobs, log);
    await next.stop();
    expect(rows(run.file)).toBe(70);
    expect(previous(run.file)).toHaveLength(1);
    expect(log.some((message) => message.includes("kept the database file"))).toBe(true);
    expect(existsSync(`${run.file}.lost`)).toBe(false);
  });

  it("watches the files a symlinked database file leads to, and restores behind the link", async () => {
    const run = await serving({ symlinked: true });
    run.lose();
    await until(() => {
      const health = run.instance.health();
      return !health.ok && health.restartRequired;
    });
    await run.stop();
    const next = await started(run.file, run.blobs);
    await next.stop();
    expect(lstatSync(run.file).isSymbolicLink()).toBe(true);
    expect(rows(run.target)).toBe(70);
    expect(readdirSync(run.dir).filter((name) => /^target\.db\.previous-[0-9TZ]+$/.test(name))).toHaveLength(1);
  });

  it("restores the sealed generation when the process was killed right after the seal", async () => {
    const run = await serving();
    run.lose();
    await until(() => [...run.stored.keys()].some((key) => key.endsWith("sealed.json")));
    const file = run.killedNow();
    const next = await started(file, run.blobs);
    await next.stop();
    expect(rows(file)).toBe(70);
  });

  it("restores what was shipped when the process was killed before it could ship the rest", async () => {
    const run = await serving();
    run.state.stalled = true;
    run.lose();
    await until(() => existsSync(`${run.file}.lost`));
    const file = run.killedNow();
    const log: string[] = [];
    const next = await started(file, run.blobs, log);
    await next.stop();
    expect(rows(file)).toBe(50);
    expect(log.some((message) => message.includes("not sealed"))).toBe(true);
    run.state.release();
  });

  it("refuses to start while the store cannot be read, and leaves the file", async () => {
    const run = await serving();
    run.state.stalled = true;
    run.lose();
    await until(() => existsSync(`${run.file}.lost`));
    const file = run.killedNow();
    run.state.failing = true;
    await expect(started(file, run.blobs)).rejects.toThrow("live.db.lost");
    expect(existsSync(file)).toBe(true);
    expect(previous(file)).toHaveLength(0);
    run.state.failing = false;
    run.state.release();
  });
});

describe("replication/sqlite applying a prepared restore", () => {
  function databaseWith(file: string, count: number): void {
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT); WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${count}) INSERT INTO notes SELECT i, hex(randomblob(300)) FROM c`);
    db.close();
  }

  it.each([
    ["empty", (file: string) => writeFileSync(file, "")],
    ["cut short", (file: string) => (databaseWith(file, 500), truncateSync(file, 20_000))],
  ])("refuses a staged file that is %s and leaves the database", (_, damage) => {
    const file = join(folder(), "live.db");
    databaseWith(file, 7);
    damage(restoreMarker(file));
    expect(applyPendingRestore(file)).toBe(false);
    expect(rows(file)).toBe(7);
    expect(existsSync(restoreMarker(file))).toBe(false);
    expect(existsSync(`${restoreMarker(file)}.damaged`)).toBe(true);
  });

  it("keeps the files it replaced, the newest three of them", async () => {
    const file = join(folder(), "live.db");
    databaseWith(file, 1);
    for (let i = 2; i <= 6; i++) {
      databaseWith(restoreMarker(file), i);
      expect(applyPendingRestore(file)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    expect(rows(file)).toBe(6);
    expect(previous(file).sort().map((name) => rows(join(file, "..", name)))).toEqual([3, 4, 5]);
  });

  it.skipIf(process.platform === "win32")("restores a missing database to where a dangling link points, and keeps the link", async () => {
    const run = await serving();
    await run.stop();
    const dir = folder();
    mkdirSync(join(dir, "volume"));
    const link = join(dir, "live.db");
    symlinkSync(join(dir, "volume", "live.db"), link);
    const next = await started(link, run.blobs);
    await next.stop();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(rows(join(dir, "volume", "live.db"))).toBe(70);
  });
});
