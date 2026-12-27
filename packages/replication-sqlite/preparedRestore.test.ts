import { readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { ok } from "@michaelthielemann/kestrel/result";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memory(): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
    async put(key, data) {
      blobs.set(key, new Uint8Array(data));
      return ok();
    },
    async get(key) {
      return ok(blobs.get(key) ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move() {
      return ok();
    },
    async list(prefix) {
      return ok(
        [...blobs]
          .filter(([key]) => key.startsWith(prefix ?? ""))
          .map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
}

function database(file: string, count: number): void {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS t (x)");
  for (let i = 0; i < count; i++) db.exec("INSERT INTO t VALUES (zeroblob(2000))");
  db.close();
}

function rows(file: string): number {
  const db = new DatabaseSync(file);
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM t").get()?.["n"]);
  } finally {
    db.close();
  }
}

function fresh(): { dir: string; file: string } {
  const dir = tempDir("kestrel-repl-prepared-");
  dirs.push(dir);
  return { dir, file: join(dir, "live.db") };
}

async function boot(file: string, blobs: Blobstore) {
  const logged: string[] = [];
  const log = (message: string): void => void logged.push(message);
  const deps = {
    get: <T>(): T => boundaryCast<T>(blobs, "host"),
    logger: { step() {}, debug() {}, info: log, warn: log, error: log },
    bootStartedAt: Date.now(),
    eventTriggers: [],
    find: () => undefined,
    root: dirname(file),
  };
  const instance = await module.setup(module.configSchema.parse({ file, siteId: "site" }), deps);
  return { instance, logged, health: () => module.health?.(instance), stop: async () => module.teardown?.(instance) };
}

describe("replication/sqlite start with a prepared restore", () => {
  it("keeps the replaced database and logs both names", async () => {
    const { dir, file } = fresh();
    database(file, 3);
    database(`${file}.restore`, 5);
    const app = await boot(file, memory());
    await app.stop();
    const previous = readdirSync(dir).find((name) => /\.previous-\w+$/.test(name)) ?? "";
    expect(rows(join(dir, previous))).toBe(3);
    expect(rows(file)).toBe(5);
    expect(app.logged.join("\n")).toContain("applied the prepared restore");
  });

  it("starts on the current database when the prepared file is truncated, with an error and a health note", async () => {
    const { dir, file } = fresh();
    database(file, 3);
    database(`${file}.restore`, 20);
    truncateSync(`${file}.restore`, 8192);
    const app = await boot(file, memory());
    const health = app.health();
    await app.stop();
    expect(rows(file)).toBe(3);
    const aside = readdirSync(dir).find((name) => name.includes(".restore-rejected-")) ?? "missing";
    expect(statSync(join(dir, aside)).size).toBe(8192);
    expect(health).toMatchObject({ ok: true, note: expect.stringContaining(aside) as unknown });
    expect(app.logged.join("\n")).toContain("was not applied");
    expect(app.logged.join("\n")).toContain("goes away with the next start");
  });

  it("refuses to start on an empty prepared file when there is no database", async () => {
    const { dir, file } = fresh();
    writeFileSync(`${file}.restore`, "");
    await expect(boot(file, memory())).rejects.toThrow(`${file}.restore`);
    expect(readdirSync(dir).sort()).toEqual(["live.db.restore"]);
  });
});
