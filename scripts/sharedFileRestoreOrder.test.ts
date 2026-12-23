import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "../packages/contracts/src/blobstore.ts";
import { databaseLossState } from "../packages/contracts/src/helpers/database-file.ts";
import { reportedRestoreAt } from "../packages/contracts/src/helpers/restore-sidecar.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { Contract } from "../packages/core/src/defineContract.ts";
import type { Deps, ModuleHealth } from "../packages/core/src/defineModule.ts";
import { silentLogger } from "../packages/core/src/logger.ts";
import { ok } from "../packages/core/src/result.ts";
import backupBlobstore, { configSchema as backupConfigSchema } from "../packages/backup-blobstore/module.ts";
import { checksumKey as backupChecksumKey, type Backup } from "../packages/backup-blobstore/impl.ts";
import persistenceSqlite, { configSchema as persistenceConfigSchema, type PersistenceSqliteInstance } from "../packages/persistence-sqlite/module.ts";
import replicationSqlite, { configSchema as replicationConfigSchema } from "../packages/replication-sqlite/module.ts";
import { checksumDocument, checksumKey as replicaChecksumKey, type Replication } from "../packages/replication-sqlite/impl.ts";

type Order = "replication-first" | "backup-first";
type Module = "replication" | "backup";
const ORDERS: Order[] = ["replication-first", "backup-first"];
const MODULES: Module[] = ["replication", "backup"];
const PRESENT = 3;
const PREPARED = { backup: 7, replication: 9 };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memory(): Blobstore & { held: Map<string, Uint8Array> } {
  const held = new Map<string, Uint8Array>();
  return {
    held,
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

function folder(): { dir: string; file: string } {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "kestrel-order-"));
  dirs.push(dir);
  return { dir, file: join(dir, "kestrel.db") };
}

function prepare(file: string, module: Module, good = true): void {
  const prepared = module === "backup" ? `${file}.restore-pending` : `${file}.restore`;
  if (good) database(prepared, PREPARED[module]);
  else writeFileSync(prepared, "not a database");
  if (module === "backup") writeFileSync(`${file}.restore-marker`, "backups/db\nsqlite");
}

const aside = (dir: string, infix: string): string[] => readdirSync(dir).filter((name) => name.includes(infix) && !/-(wal|shm)$/.test(name));

async function boot(dir: string, file: string, order: Order, blobs = memory()) {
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
  const startReplication = async () => boundaryCast<Replication>(await replicationSqlite.setup(replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site" }), deps), "host");
  const startBackup = async () => boundaryCast<Backup>(await backupBlobstore.setup(backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" }), deps), "host");
  let replication: Replication;
  let backup: Backup;
  if (order === "replication-first") {
    replication = await startReplication();
    backup = await startBackup();
  } else {
    backup = await startBackup();
    replication = await startReplication();
  }
  const persistence = boundaryCast<PersistenceSqliteInstance>(await persistenceSqlite.setup(persistenceConfigSchema.parse({ file }), deps), "host");
  const health = (module: Module): ModuleHealth | undefined =>
    module === "backup" ? backupBlobstore.health?.(boundaryCast<never>(backup, "host")) : replicationSqlite.health?.(boundaryCast<never>(replication, "host"));
  return {
    logged,
    bootStartedAt: deps.bootStartedAt ?? 0,
    async write(): Promise<boolean> {
      await persistence.ensureCollection("notes", { text: "string" });
      return (await persistence.createOne("notes", { id: `n${Math.random().toString(36).slice(2)}`, text: "a" })).ok;
    },
    async health(module: Module): Promise<ModuleHealth | undefined> {
      await replication.sync();
      return health(module);
    },
    async stop(): Promise<void> {
      await persistenceSqlite.teardown?.(boundaryCast<never>(persistence, "host"));
      await replicationSqlite.teardown?.(boundaryCast<never>(replication, "host"));
      await backupBlobstore.teardown?.(boundaryCast<never>(backup, "host"));
    },
  };
}

async function started(dir: string, file: string, order: Order, check: (app: Awaited<ReturnType<typeof boot>>) => Promise<void> = async () => {}, blobs = memory()): Promise<void> {
  const app = await boot(dir, file, order, blobs);
  try {
    await check(app);
    expect(await app.write()).toBe(true);
  } finally {
    await app.stop();
  }
}

const note = (part: string): object => ({ ok: true, note: expect.stringContaining(part) as unknown });

describe.each(ORDERS)("replication-sqlite and backup-blobstore on one file with a prepared restore, %s", (order) => {
  it.each(MODULES)("applies the one %s prepared and reports the restore", async (module) => {
    const { dir, file } = folder();
    database(file, PRESENT);
    prepare(file, module);
    await started(dir, file, order, async (app) => {
      expect(await app.health(module)).not.toHaveProperty("note", expect.stringContaining("waiting"));
      expect(reportedRestoreAt(file)).toBe(app.bootStartedAt);
      expect(app.logged.join("\n")).toContain(module === "backup" ? "applied pending restore" : "applied the prepared restore");
    });
    expect(rows(file)).toBe(PREPARED[module]);
    const [previous = "missing"] = aside(dir, ".previous-");
    expect(rows(join(dir, previous))).toBe(PRESENT);
    expect(readdirSync(dir).filter((name) => name.endsWith(".restore") || name.includes("restore-pending") || name.includes("restore-marker"))).toEqual([]);
  });

  it.each(MODULES)("sets the damaged one %s prepared aside and keeps the database", async (module) => {
    const { dir, file } = folder();
    database(file, PRESENT);
    prepare(file, module, false);
    await started(dir, file, order, async (app) => {
      expect(await app.health(module)).toMatchObject(note("failed its check"));
      expect(reportedRestoreAt(file)).toBeNull();
    });
    expect(rows(file)).toBe(PRESENT);
    const [rejected = "missing"] = aside(dir, ".restore-rejected-");
    expect(readFileSync(join(dir, rejected), "utf8")).toBe("not a database");
  });

  it("applies the one of replication-sqlite when both are prepared and keeps the other file", async () => {
    const { dir, file } = folder();
    database(file, PRESENT);
    prepare(file, "replication");
    prepare(file, "backup");
    let kept = "missing";
    await started(dir, file, order, async (app) => {
      kept = aside(dir, ".restore-superseded-")[0] ?? "missing";
      expect(await app.health("backup")).toMatchObject(note(kept));
      expect(app.logged.join("\n")).toContain(kept);
    });
    expect(rows(file)).toBe(PREPARED.replication);
    expect(rows(join(dir, kept))).toBe(PREPARED.backup);
    expect(aside(dir, ".previous-")).toHaveLength(1);
  });

  it.each([true, false])("applies the one of backup-blobstore when the one of replication-sqlite is damaged, database there: %s", async (present) => {
    const { dir, file } = folder();
    if (present) database(file, PRESENT);
    prepare(file, "replication", false);
    prepare(file, "backup");
    await started(dir, file, order, async (app) => {
      expect(await app.health("replication")).toMatchObject(note("failed its check"));
    });
    expect(rows(file)).toBe(PREPARED.backup);
    expect(aside(dir, ".restore-superseded-")).toEqual([]);
    expect(aside(dir, ".restore-rejected-")).toHaveLength(1);
  });

  it.each(MODULES)("applies the one %s prepared onto a missing database", async (module) => {
    const { dir, file } = folder();
    prepare(file, module);
    await started(dir, file, order);
    expect(rows(file)).toBe(PREPARED[module]);
  });

  it.each(MODULES)("refuses to start on the damaged one of %s without a database", async (module) => {
    const { dir, file } = folder();
    prepare(file, module, false);
    await expect(boot(dir, file, order)).rejects.toThrow("is not usable");
    expect(existsSync(file)).toBe(false);
  });

  it("ignores a prepared file of backup-blobstore without its marker", async () => {
    const { dir, file } = folder();
    database(file, PRESENT);
    database(`${file}.restore-pending`, PREPARED.backup);
    await started(dir, file, order);
    expect(rows(file)).toBe(PRESENT);
    expect(existsSync(`${file}.restore-pending`)).toBe(true);
  });

  it("keeps what the first start did over two more starts", async () => {
    const { dir, file } = folder();
    database(file, PRESENT);
    prepare(file, "replication");
    prepare(file, "backup");
    const blobs = memory();
    await started(dir, file, order, undefined, blobs);
    const after = aside(dir, ".previous-");
    for (let start = 0; start < 2; start++) {
      await started(dir, file, order, async (app) => {
        expect(await app.health("backup")).toEqual({ ok: true });
      }, blobs);
    }
    expect(rows(file)).toBe(PREPARED.replication);
    expect(aside(dir, ".previous-")).toEqual(after);
    expect(aside(dir, ".restore-superseded-")).toHaveLength(1);
  });

  it("leaves a restore waiting while something else has the database open, saying what gets lost and how to discard it", async () => {
    for (const module of MODULES) {
      const { dir, file } = folder();
      database(file, PRESENT);
      prepare(file, module);
      const other = { saved: true };
      databaseLossState(file).savers.add(other);
      try {
        await started(dir, file, order, async (app) => {
          const health = await app.health(module);
          for (const part of ["is waiting", "Everything written until it is applied will be replaced", ".previous-", "To discard the restore, delete"]) expect(health).toMatchObject(note(part));
        });
      } finally {
        databaseLossState(file).savers.delete(other);
      }
      expect(rows(file)).toBe(PRESENT);
      await started(dir, file, order);
      expect(rows(file)).toBe(PREPARED[module]);
    }
  });

  it("refuses to start with a waiting restore and no database while something else has it open", async () => {
    const { dir, file } = folder();
    prepare(file, "backup");
    const other = { saved: true };
    databaseLossState(file).savers.add(other);
    try {
      await expect(boot(dir, file, order)).rejects.toThrow("there is no database");
    } finally {
      databaseLossState(file).savers.delete(other);
    }
    expect(existsSync(`${file}.restore-pending`)).toBe(true);
  });

  it("answers from backup.restore that the next start does not apply it while one of replication-sqlite waits", async () => {
    const { dir, file } = folder();
    database(file, PRESENT);
    const blobs = memory();
    const config = backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" });
    database(`${file}.snapshot`, 2);
    const deps: Deps = { get: <T>(): T => boundaryCast<T>(blobs, "host"), find: <T>(): T | undefined => undefined, logger: silentLogger, root: dir, bootStartedAt: Date.now() + 60_000, eventTriggers: [] };
    const instance = await backupBlobstore.setup(config, deps);
    try {
      expect((await boundaryCast<Backup>(instance, "host").backup()).ok).toBe(true);
      const restore = async (): Promise<unknown> => {
        const restoreStep = backupBlobstore.steps?.(instance)["restore"];
        if (typeof restoreStep !== "function") throw new Error("no restore step");
        const answer = await boundaryCast<(ctx: never) => Promise<unknown>>(restoreStep, "host")(boundaryCast<never>({ payload: {}, params: {}, fail: () => null }, "host"));
        return boundaryCast<{ value: { result: unknown } }>(answer, "host").value.result;
      };
      expect(await restore()).toMatchObject({ appliedOnRestart: true });
      prepare(file, "replication");
      expect(await restore()).toMatchObject({ appliedOnRestart: false });
    } finally {
      await backupBlobstore.teardown!(instance);
    }
  });

  it("restores a missing file from the module set up first", async () => {
    const { dir, file } = folder();
    const blobs = memory();
    const seed = (key: string, checksum: string, count: number): void => {
      const source = join(dir, `seed-${count}.db`);
      database(source, count);
      const data = new Uint8Array(readFileSync(source));
      blobs.held.set(key, data);
      blobs.held.set(checksum, checksumDocument(data));
    };
    const snapshot = "replica/gen/20260101T000000Z/snapshot.db";
    seed(snapshot, replicaChecksumKey(snapshot), 9);
    seed("backups/db", backupChecksumKey("backups/db", "backups/db"), 7);
    await started(dir, file, order, undefined, blobs);
    expect(rows(file)).toBe(order === "replication-first" ? 9 : 7);
  });
});
