import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import { type Replication } from "./impl.ts";
import replication from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function folder(): string {
  const dir = tempDir("kestrel-repl-start-");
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
    get: async (key) =>
      state.failing && key.includes("gen/")
        ? err(failure("TRANSIENT", "the store answered 503"))
        : ok(stored.get(key) ?? null),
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

async function started(file: string, blobs: Blobstore, log: string[] = []) {
  const logger: Logger = {
    step() {},
    info: (message) => log.push(message),
    warn: (message) => log.push(message),
    error: (message) => log.push(message),
  };
  const deps: Deps = {
    get: <T>() => boundaryCast<T>(blobs, "host"),
    find: () => undefined,
    logger,
    root: "/",
    eventTriggers: [],
    bootStartedAt: Date.now(),
  };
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
    for (const name of readdirSync(dir))
      if (!name.includes("instance") && !name.includes("-shm")) copyFileSync(join(dir, name), join(other, name));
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

const askedToRestart = (instance: Replication) => () => {
  const health = instance.health();
  return !health.ok && health.restartRequired;
};

const noteOf = (instance: Replication): string => {
  const health = instance.health();
  return health.ok ? (health.note ?? "") : "";
};

async function restarted(file: string, blobs: Blobstore) {
  const log: string[] = [];
  await new Promise((resolve) => setTimeout(resolve, 50));
  const next = await started(file, blobs, log);
  return { ...next, log, note: noteOf(next.instance), codes: next.instance.notes().map((entry) => entry.code) };
}

describe.skipIf(process.platform === "win32")("replication/sqlite and the note it leaves after a loss", () => {
  it("removes the note at a clean stop, which writes the lost log back into the file", async () => {
    const run = await serving();
    run.lose();
    await until(askedToRestart(run.instance));
    expect(existsSync(`${run.file}.lost`)).toBe(true);
    await run.stop();
    expect(existsSync(`${run.file}.lost`)).toBe(false);
    expect(rows(run.file)).toBe(70);
    const next = await restarted(run.file, run.blobs);
    expect(next.codes).not.toContain("earlier-loss");
  });

  it("does the same when nothing could be shipped, and the next start needs no store to use the file", async () => {
    const run = await serving();
    run.state.failing = true;
    run.lose();
    await until(() => !run.instance.health().ok);
    await run.stop();
    expect(rows(run.file)).toBe(70);
    const next = await restarted(run.file, run.blobs);
    await next.stop();
    expect(rows(run.file)).toBe(70);
  });

  it("starts with the local file after a kill and names the generation that may hold later writes, with health ok", async () => {
    const run = await serving();
    run.lose();
    await until(askedToRestart(run.instance));
    const generation = (await run.instance.status()).generation;
    const file = run.killedNow();
    const next = await restarted(file, run.blobs);
    expect(rows(file)).toBe(50);
    expect(next.instance.health().ok).toBe(true);
    expect(next.codes).toContain("earlier-loss");
    for (const part of [
      String(generation),
      "replication.prepareRestore",
      "drops everything written since the loss",
      "any next start, also one after a crash",
      "retention",
      `delete ${file}.lost`,
    ])
      expect(next.note).toContain(part);
    expect(next.log.some((message) => message.includes(String(generation)))).toBe(true);
    await next.stop();
    expect(existsSync(`${file}.lost`)).toBe(true);
    expect(
      readdirSync(join(file, "..")).filter((name) => name.includes("previous") || name.endsWith(".restore")),
    ).toEqual([]);
  });

  it("drops the note once a prepared restore was applied, so the advice cannot be followed twice", async () => {
    const run = await serving();
    run.lose();
    await until(askedToRestart(run.instance));
    const generation = (await run.instance.status()).generation ?? "";
    const file = run.killedNow();
    const warned = await restarted(file, run.blobs);
    expectOk(await warned.instance.prepareRestore({ generation }));
    await warned.stop();
    expect(existsSync(`${file}.lost`)).toBe(true);
    const applied = await restarted(file, run.blobs);
    expect(rows(file)).toBe(70);
    expect(existsSync(`${file}.lost`)).toBe(false);
    expect(applied.codes).not.toContain("earlier-loss");
  });

  it("drops the note once the missing file was rebuilt from the replica", async () => {
    const run = await serving();
    await run.stop();
    writeFileSync(
      `${run.file}.lost`,
      JSON.stringify({ prefix: "replica/", generation: "g", at: "2026-01-01T00:00:00.000Z" }),
    );
    rmSync(run.file);
    const next = await restarted(run.file, run.blobs);
    expect(rows(run.file)).toBe(70);
    expect(existsSync(`${run.file}.lost`)).toBe(false);
    expect(next.codes).not.toContain("earlier-loss");
  });

  it.each([
    ["empty", ""],
    ["damaged", "{not json"],
    [
      "written for another replica",
      JSON.stringify({ prefix: "other/", generation: "g", at: "2026-01-01T00:00:00.000Z" }),
    ],
  ])("warns about a note that is %s, names the file and starts", async (_, content) => {
    const run = await serving();
    await run.stop();
    writeFileSync(`${run.file}.lost`, content);
    const next = await restarted(run.file, run.blobs);
    expect(next.note).toContain(`${run.file}.lost`);
    expect(next.log.some((message) => message.includes(".lost"))).toBe(true);
    expect(rows(run.file)).toBe(70);
  });

  it("ships and asks for a restart although the note cannot be written", async () => {
    const run = await serving();
    mkdirSync(`${run.file}.lost.part`);
    run.lose();
    await until(askedToRestart(run.instance));
    expect([...run.stored.keys()].some((key) => key.endsWith("sealed.json"))).toBe(true);
  });

  it("leaves a file that was put in place after the stop as it is, whatever the note says", async () => {
    const run = await serving();
    run.state.failing = true;
    run.lose();
    await until(() => !run.instance.health().ok);
    const file = run.killedNow();
    run.state.failing = false;
    const other = new DatabaseSync(`${file}.other`);
    other.exec("CREATE TABLE a (x); INSERT INTO a VALUES (1)");
    other.close();
    renameSync(`${file}.other`, file);
    const next = await restarted(file, run.blobs);
    await next.stop();
    const db = new DatabaseSync(file);
    try {
      expect(
        db
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
          .all()
          .map((row) => row["name"]),
      ).toEqual(["a"]);
    } finally {
      db.close();
    }
  });

  it("watches the files a symlinked database file leads to", async () => {
    const run = await serving({ symlinked: true });
    run.lose();
    await until(askedToRestart(run.instance));
    await run.stop();
    expect(lstatSync(run.file).isSymbolicLink()).toBe(true);
    expect(rows(run.target)).toBe(70);
    expect(existsSync(`${run.file}.lost`)).toBe(false);
  });

  it("restores a missing database to where a dangling link points, and keeps the link", async () => {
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
