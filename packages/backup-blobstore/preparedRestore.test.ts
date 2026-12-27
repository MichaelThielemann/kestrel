import { readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { ok } from "@michaelthielemann/kestrel/result";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createBackupBlobstore } from "./impl.ts";
import module from "./module.ts";
import { applyModuleRestore } from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const blobs: Blobstore = {
  async put() {
    return ok();
  },
  async get() {
    return ok(null);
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

function memory(): Blobstore {
  const held = new Map<string, Uint8Array>();
  return {
    ...blobs,
    async put(key, data) {
      held.set(key, new Uint8Array(data));
      return ok();
    },
    async get(key) {
      return ok(held.get(key) ?? null);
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

function prepare(content: (pending: string) => void, marker = "backups/db"): { dir: string; file: string } {
  const dir = tempDir("kestrel-backup-prepared-");
  dirs.push(dir);
  const file = join(dir, "app.db");
  content(`${file}.restore-pending`);
  writeFileSync(`${file}.restore-marker`, marker);
  return { dir, file };
}

async function boot(file: string) {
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
  const instance = await module.setup(
    module.configSchema.parse({ file, source: join(dirname(file), "snapshot.db"), key: "backups/db" }),
    deps,
  );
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
    expect(app.logged.join("\n")).toContain("goes away with the next start");
    expect(
      readdirSync(dir).filter((name) => name.includes("restore-marker") || name.includes("restore-pending")),
    ).toEqual([]);
  });

  it.each([
    ["a database", true],
    ["a file of another kind", false],
  ])("records at prepareRestore that the content is %s and demands a database only then", async (_name, isDatabase) => {
    const dir = tempDir("kestrel-backup-prepared-");
    dirs.push(dir);
    const file = join(dir, "app.db");
    if (isDatabase) database(file, 2);
    else writeFileSync(file, "plain text content");
    const store = memory();
    const backup = createBackupBlobstore({ file, key: "backups/db", restoreOnStart: false, versions: 0 }, store);
    expect((await backup.backup()).ok).toBe(true);
    expect((await backup.prepareRestore()).ok).toBe(true);
    rmSync(file);
    writeFileSync(`${file}.restore-pending`, "other text");
    if (isDatabase) await expect(applyModuleRestore(file, "backup")).rejects.toThrow(`${file}.restore-pending`);
    else {
      expect((await applyModuleRestore(file, "backup")).outcome).toBe("applied");
      expect(readFileSync(file, "utf8")).toBe("other text");
    }
  });

  it("keeps a healthy database when the prepared file lost its header and the marker names no database", async () => {
    const { dir, file } = prepare((pending) => writeFileSync(pending, Buffer.alloc(4096)));
    database(file, 3);
    const app = await boot(file);
    await app.stop();
    expect(rows(file)).toBe(3);
    expect(readdirSync(dir).filter((name) => name.includes(".restore-rejected-"))).toHaveLength(1);
  });

  it("refuses to start on a bad prepared file when there is no database, leaving it and its marker", async () => {
    const { dir, file } = prepare((pending) => writeFileSync(pending, "not a database"), "backups/db\nsqlite");
    await expect(boot(file)).rejects.toThrow(`${file}.restore-pending`);
    expect(readdirSync(dir).sort()).toEqual(["app.db.restore-marker", "app.db.restore-pending"]);
    expect(readFileSync(`${file}.restore-pending`, "utf8")).toBe("not a database");
  });
});
