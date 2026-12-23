import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "../packages/contracts/src/blobstore.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { Contract } from "../packages/core/src/defineContract.ts";
import type { Deps, ModuleHealth } from "../packages/core/src/defineModule.ts";
import { silentLogger } from "../packages/core/src/logger.ts";
import { ok } from "../packages/core/src/result.ts";
import backupBlobstore, { configSchema as backupConfigSchema } from "../packages/backup-blobstore/module.ts";
import persistenceSqlite, { configSchema as persistenceConfigSchema, type PersistenceSqliteInstance } from "../packages/persistence-sqlite/module.ts";
import replicationSqlite, { configSchema as replicationConfigSchema } from "../packages/replication-sqlite/module.ts";
import type { Backup } from "../packages/backup-blobstore/impl.ts";
import type { Replication } from "../packages/replication-sqlite/impl.ts";

type Order = "replication-first" | "backup-first";
type Prepared = "good" | "damaged";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memory(): Blobstore {
  const held = new Map<string, Uint8Array>();
  return {
    async put(key, data) { held.set(key, new Uint8Array(data)); return ok(); },
    async get(key) { return ok(held.get(key) ?? null); },
    async remove(key) { held.delete(key); return ok(); },
    async move() { return ok(); },
    async list(prefix) { return ok([...held].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))); },
  };
}

function database(file: string, rows: number): void {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS t (x)");
  for (let i = 0; i < rows; i++) db.exec("INSERT INTO t VALUES (1)");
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

function projectWithPendingRestore(prepared: Prepared): { dir: string; file: string; pending: string; pendingBytes: Buffer } {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "kestrel-order-"));
  dirs.push(dir);
  const file = join(dir, "kestrel.db");
  database(file, 3);
  const pending = `${file}.restore-pending`;
  if (prepared === "good") database(pending, 7);
  else writeFileSync(pending, "not a database");
  writeFileSync(`${file}.restore-marker`, "backups/db\nsqlite");
  return { dir, file, pending, pendingBytes: readFileSync(pending) };
}

async function boot(dir: string, file: string, order: Order) {
  const blobs = memory();
  const logged: string[] = [];
  const log = (message: string): void => void logged.push(message);
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(blobs, "host");
    },
    find: <T>(): T | undefined => undefined,
    logger: { ...silentLogger, info: log, warn: log, error: log },
    root: dir,
    bootStartedAt: Date.now() + 60_000,
    eventTriggers: [],
  };
  const startReplication = () => replicationSqlite.setup(replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site" }), deps);
  const startBackup = () => backupBlobstore.setup(backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" }), deps);
  const first = order === "replication-first" ? await startReplication() : await startBackup();
  const second = order === "replication-first" ? await startBackup() : await startReplication();
  const replication = boundaryCast<Replication>(order === "replication-first" ? first : second, "host");
  const backup = boundaryCast<Backup>(order === "replication-first" ? second : first, "host");
  const persistence = boundaryCast<PersistenceSqliteInstance>(await persistenceSqlite.setup(persistenceConfigSchema.parse({ file }), deps), "host");
  return {
    logged,
    async write(): Promise<boolean> {
      await persistence.ensureCollection("notes", { text: "string" });
      return (await persistence.createOne("notes", { id: `n${Math.random().toString(36).slice(2)}`, text: "a" })).ok;
    },
    async health(): Promise<{ replication: ModuleHealth | undefined; backup: ModuleHealth | undefined }> {
      await replication.sync();
      return { replication: replicationSqlite.health?.(replication), backup: backupBlobstore.health?.(backup) };
    },
    async stop(): Promise<void> {
      await persistenceSqlite.teardown?.(persistence);
      await replicationSqlite.teardown?.(replication);
      await backupBlobstore.teardown?.(backup);
    },
  };
}

const aside = (dir: string, infix: string): string[] => readdirSync(dir).filter((name) => name.includes(infix) && !/-(wal|shm)$/.test(name));

describe("a prepared restore of backup-blobstore when replication-sqlite is set up before it", () => {
  it.each(["good", "damaged"] as const)("leaves a %s prepared file waiting and keeps serving the present database", async (prepared) => {
    const { dir, file, pending, pendingBytes } = projectWithPendingRestore(prepared);
    const app = await boot(dir, file, "replication-first");
    try {
      expect(await app.write()).toBe(true);
      const health = await app.health();
      expect(health.replication).toMatchObject({ ok: true });
      expect(health.backup).toMatchObject({ ok: true, note: expect.stringContaining("list backup-blobstore before replication-sqlite") as unknown });
      expect(health.backup).toMatchObject({ note: expect.stringContaining(pending) as unknown });
      expect(app.logged.join("\n")).toContain("is waiting and was not applied");
      expect(await app.write()).toBe(true);
    } finally {
      await app.stop();
    }
    expect(rows(file)).toBe(3);
    expect(readFileSync(pending).equals(pendingBytes)).toBe(true);
    expect(existsSync(`${file}.restore-marker`)).toBe(true);
    expect([...aside(dir, ".previous-"), ...aside(dir, ".restore-rejected-")]).toEqual([]);
  });

  it("applies the waiting restore at the next start once the order is corrected", async () => {
    const { dir, file, pending } = projectWithPendingRestore("good");
    await (await boot(dir, file, "replication-first")).stop();
    const app = await boot(dir, file, "backup-first");
    try {
      expect(await app.write()).toBe(true);
      expect((await app.health()).backup).toEqual({ ok: true });
    } finally {
      await app.stop();
    }
    expect(rows(file)).toBe(7);
    expect(existsSync(pending)).toBe(false);
    const [previous = "missing"] = aside(dir, ".previous-");
    expect(rows(join(dir, previous))).toBe(3);
  });

  it("sets a damaged waiting file aside at the next start once the order is corrected", async () => {
    const { dir, file, pending, pendingBytes } = projectWithPendingRestore("damaged");
    await (await boot(dir, file, "replication-first")).stop();
    const app = await boot(dir, file, "backup-first");
    try {
      expect(await app.write()).toBe(true);
      expect((await app.health()).backup).toMatchObject({ ok: true, note: expect.stringContaining("failed its check") as unknown });
    } finally {
      await app.stop();
    }
    expect(rows(file)).toBe(3);
    expect(existsSync(pending)).toBe(false);
    const [rejected = "missing"] = aside(dir, ".restore-rejected-");
    expect(readFileSync(join(dir, rejected)).equals(pendingBytes)).toBe(true);
  });

  it("applies a good prepared file at once when backup-blobstore is set up first", async () => {
    const { dir, file, pending } = projectWithPendingRestore("good");
    const app = await boot(dir, file, "backup-first");
    try {
      expect(await app.write()).toBe(true);
      expect((await app.health()).replication).toMatchObject({ ok: true });
    } finally {
      await app.stop();
    }
    expect(rows(file)).toBe(7);
    expect(existsSync(pending)).toBe(false);
  });
});
