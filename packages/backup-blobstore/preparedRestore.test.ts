import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { ok } from "@michaelthielemann/kestrel/result";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import module from "./module.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const blobs: Blobstore = {
  async put() { return ok(); },
  async get() { return ok(null); },
  async remove() { return ok(); },
  async move() { return ok(); },
  async list() { return ok([]); },
};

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

function prepare(content: (pending: string) => void): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "kestrel-backup-prepared-"));
  dirs.push(dir);
  const file = join(dir, "app.db");
  content(`${file}.restore-pending`);
  writeFileSync(`${file}.restore-marker`, "backups/db");
  return { dir, file };
}

async function boot(file: string) {
  const logged: string[] = [];
  const log = (message: string): void => void logged.push(message);
  const deps = { get: <T>(): T => boundaryCast<T>(blobs, "host"), logger: { step() {}, debug() {}, info: log, warn: log, error: log }, bootStartedAt: Date.now(), eventTriggers: [], find: () => undefined, root: dirname(file) };
  const instance = await module.setup(module.configSchema.parse({ file, source: join(dirname(file), "snapshot.db"), key: "backups/db" }), deps);
  return { logged, health: module.health?.(instance), stop: async () => module.teardown?.(instance) };
}

describe("backup/blobstore start with a prepared restore", () => {
  it("keeps the replaced database", async () => {
    const { dir, file } = prepare((pending) => database(pending, 5));
    database(file, 3);
    const app = await boot(file);
    await app.stop();
    const previous = readdirSync(dir).find((name) => /\.previous-\w+$/.test(name)) ?? "";
    expect(rows(join(dir, previous))).toBe(3);
    expect(rows(file)).toBe(5);
  });

  it("starts on the current database when the prepared file is empty, with an error and a health note", async () => {
    const { dir, file } = prepare((pending) => writeFileSync(pending, ""));
    database(file, 3);
    const app = await boot(file);
    await app.stop();
    expect(rows(file)).toBe(3);
    const aside = readdirSync(dir).find((name) => name.includes(".restore-rejected-")) ?? "missing";
    expect(app.health).toMatchObject({ ok: true, note: expect.stringContaining(aside) as unknown });
    expect(app.logged.join("\n")).toContain("was not applied");
    expect(readdirSync(dir).filter((name) => name.includes("restore-marker") || name.includes("restore-pending"))).toEqual([]);
  });

  it("refuses to start on a bad prepared file when there is no database, leaving it and its marker", async () => {
    const { dir, file } = prepare((pending) => writeFileSync(pending, "not a database"));
    await expect(boot(file)).rejects.toThrow(`${file}.restore-pending`);
    expect(readdirSync(dir).sort()).toEqual(["app.db.restore-marker", "app.db.restore-pending"]);
    expect(readFileSync(`${file}.restore-pending`, "utf8")).toBe("not a database");
  });
});
