import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, expect } from "vitest";
import { BLOBSTORE, type Blobstore } from "../packages/contracts/src/blobstore.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { Contract } from "../packages/core/src/defineContract.ts";
import type { Deps } from "../packages/core/src/defineModule.ts";
import { failure } from "../packages/core/src/errors.ts";
import { instanceLockFile } from "../packages/core/src/instanceLock.ts";
import { silentLogger } from "../packages/core/src/logger.ts";
import { err, ok } from "../packages/core/src/result.ts";
import backupBlobstore, { configSchema as backupConfigSchema } from "../packages/backup-blobstore/module.ts";
import { checksumKey as backupChecksumKey, type Backup } from "../packages/backup-blobstore/impl.ts";
import replicationSqlite, { configSchema as replicationConfigSchema } from "../packages/replication-sqlite/module.ts";
import {
  checksumDocument,
  checksumKey as replicaChecksumKey,
  type Replication,
} from "../packages/replication-sqlite/impl.ts";
import {
  fileBirthMs,
  freshnessOf,
  reportedRestoreAt,
  restoreSidecar,
} from "../packages/contracts/src/helpers/restore-sidecar.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

function placeChecksummed(blobs: Map<string, Uint8Array>, key: string, data: Uint8Array): void {
  blobs.set(key, data);
  blobs.set(key.startsWith("replica/") ? replicaChecksumKey(key) : backupChecksumKey(key, key), checksumDocument(data));
}

function fakeBlobs(): Blobstore & { blobs: Map<string, Uint8Array>; calls: string[] } {
  const blobs = new Map<string, Uint8Array>();
  const calls: string[] = [];
  return {
    blobs,
    calls,
    async put(key, data) {
      calls.push(`put:${key}`);
      blobs.set(key, new Uint8Array(data));
      return ok();
    },
    async get(key) {
      calls.push(`get:${key}`);
      return ok(blobs.get(key) ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok(
        [...blobs.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((key) => ({ key, size: blobs.get(key)?.byteLength ?? 0 })),
      );
    },
  };
}

function deps(blobs: Blobstore, root: string, bootStartedAt: number): Deps {
  return {
    get<T>(contract: Contract<T>): T {
      if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(blobs, "host");
    },
    find: <T>(): T | undefined => undefined,
    logger: silentLogger,
    root,
    bootStartedAt,
    eventTriggers: [],
  };
}

function emptySqliteDb(): Uint8Array {
  const dir = tempDir("kestrel-shared-seed-");
  const file = join(dir, "seed.db");
  const db = new DatabaseSync(file);
  db.close();
  const bytes = readFileSync(file);
  rmSync(dir, { recursive: true, force: true });
  return new Uint8Array(bytes);
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("replication-sqlite and backup-blobstore configured on the same file", () => {
  for (const order of ["replication-first", "backup-first"] as const) {
    it(`boots cleanly on a fresh disk with a restore point for both, exactly one restore happening (${order})`, async () => {
      const bootStartedAt = Date.now();
      const dir = tempDir("kestrel-shared-");
      dirs.push(dir);
      const file = join(dir, "kestrel.db");
      const blobs = fakeBlobs();
      const seed = emptySqliteDb();
      placeChecksummed(blobs.blobs, "replica/gen/20260101T000000Z/snapshot.db", seed);
      placeChecksummed(blobs.blobs, "backups/db", seed);

      const replicationConfig = replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site" });
      const backupConfig = backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" });

      const run = async (): Promise<[Replication | Backup, Replication | Backup]> => {
        if (order === "replication-first") {
          const r = boundaryCast<Replication>(
            await replicationSqlite.setup(replicationConfig, deps(blobs, dir, bootStartedAt)),
            "host",
          );
          const b = boundaryCast<Backup>(
            await backupBlobstore.setup(backupConfig, deps(blobs, dir, bootStartedAt)),
            "host",
          );
          return [r, b];
        }
        const b = boundaryCast<Backup>(
          await backupBlobstore.setup(backupConfig, deps(blobs, dir, bootStartedAt)),
          "host",
        );
        const r = boundaryCast<Replication>(
          await replicationSqlite.setup(replicationConfig, deps(blobs, dir, bootStartedAt)),
          "host",
        );
        return [b, r];
      };

      const [first] = await run();
      expect(existsSync(file)).toBe(true);
      expect(
        blobs.calls.filter((c) => c.startsWith("get:") && !c.endsWith(".json") && !c.includes("sha256")),
      ).toHaveLength(1);
      if ("close" in first) first.close();
    });
  }

  it("shares one instance lock on the file and gives it up with the last of the two teardowns", async () => {
    const dir = tempDir("kestrel-shared-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const lockFile = instanceLockFile(file) ?? "";
    const blobs = fakeBlobs();
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY)");
    db.close();

    const replication = await replicationSqlite.setup(
      replicationConfigSchema.parse({ file, restoreOnStart: false, siteId: "test-site" }),
      deps(blobs, dir, Date.now()),
    );
    const backup = await backupBlobstore.setup(
      backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db", restoreOnStart: false }),
      deps(blobs, dir, Date.now()),
    );
    expect(existsSync(lockFile)).toBe(true);

    await backupBlobstore.teardown!(backup);
    expect(existsSync(lockFile)).toBe(true);
    await replicationSqlite.teardown!(replication);
    expect(existsSync(lockFile)).toBe(false);
  });

  it("refuses allowConcurrentProcesses on one of the two modules and not on the other as a configuration error", async () => {
    const dir = tempDir("kestrel-shared-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const blobs = fakeBlobs();
    const db = new DatabaseSync(file);
    db.close();

    const replication = await replicationSqlite.setup(
      replicationConfigSchema.parse({
        file,
        restoreOnStart: false,
        siteId: "test-site",
        allowConcurrentProcesses: true,
      }),
      deps(blobs, dir, Date.now()),
    );
    const refused = backupBlobstore.setup(
      backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db", restoreOnStart: false }),
      deps(blobs, dir, Date.now()),
    );

    await expect(refused).rejects.toMatchObject({ code: "invalid-module-config", module: "backup/blobstore" });
    await expect(refused).rejects.toThrow(
      /backup\/blobstore is configured without allowConcurrentProcesses for .*, but replication\/sqlite names the same database file allowConcurrentProcesses: true/,
    );
    await replicationSqlite.teardown!(replication);
    expect(existsSync(instanceLockFile(file) ?? "")).toBe(false);
    const backup = await backupBlobstore.setup(
      backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db", restoreOnStart: false }),
      deps(blobs, dir, Date.now()),
    );
    await backupBlobstore.teardown!(backup);
  });

  it("still fails when the file turned up fresh this boot without either module having restored it", async () => {
    const bootStartedAt = Date.now();
    const dir = tempDir("kestrel-shared-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    db.close();
    if (freshnessOf(fileBirthMs(file), bootStartedAt) !== "fresh") return;

    const blobs = fakeBlobs();
    placeChecksummed(blobs.blobs, "backups/db", emptySqliteDb());
    const backupConfig = backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" });

    await expect(backupBlobstore.setup(backupConfig, deps(blobs, dir, bootStartedAt))).rejects.toThrow(
      /was created during this start-up while the backup holds a restore point/,
    );
  });

  it("restores a WAL database that was backed up from its snapshot, with every row, and leaves the sidecar in its established form", async () => {
    const dir = tempDir("kestrel-shared-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const snapshot = join(dir, "snapshot.db");
    const blobs = fakeBlobs();

    const live = new DatabaseSync(file);
    live.exec(
      "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE pages (id INTEGER PRIMARY KEY, title TEXT NOT NULL)",
    );
    const insert = live.prepare("INSERT INTO pages (title) VALUES (?)");
    for (let i = 0; i < 200; i += 1) insert.run(`page ${i}`);
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
    live.exec(`VACUUM INTO '${snapshot}'`);

    const backupConfig = backupConfigSchema.parse({ file, source: snapshot, key: "backups/db", restoreOnStart: false });
    const backup = await backupBlobstore.setup(backupConfig, deps(blobs, dir, Date.now()));
    const written = await boundaryCast<Backup>(backup, "host").backup();
    expect(written.ok).toBe(true);
    await backupBlobstore.teardown!(backup);
    live.close();
    for (const name of [file, `${file}-wal`, `${file}-shm`, snapshot]) rmSync(name, { force: true });

    const bootStartedAt = Date.now();
    const restored = await backupBlobstore.setup(
      backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" }),
      deps(blobs, dir, bootStartedAt),
    );
    try {
      const check = new DatabaseSync(file);
      expect(check.prepare("SELECT COUNT(*) AS n FROM pages").get()).toEqual({ n: 200 });
      expect(check.prepare("SELECT title FROM pages WHERE id = 200").get()).toEqual({ title: "page 199" });
      check.close();
      expect(readFileSync(restoreSidecar(file), "utf8")).toBe(
        `{"restoredAtBootStartedAt":${bootStartedAt},"reported":true}`,
      );
      expect(reportedRestoreAt(file)).toBe(bootStartedAt);
      placeChecksummed(blobs.blobs, "replica/gen/20260101T000000Z/snapshot.db", emptySqliteDb());
      const replication = await replicationSqlite.setup(
        replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site" }),
        deps(blobs, dir, bootStartedAt),
      );
      await replicationSqlite.teardown!(replication);
    } finally {
      await backupBlobstore.teardown!(restored);
    }
  });

  const SIDECARS: Array<[string, (boot: number) => string]> = [
    ["plain", (boot) => `{"restoredAtBootStartedAt":${boot}}`],
    ["reported", (boot) => `{"restoredAtBootStartedAt":${boot},"reported":true}`],
    [
      "placed",
      (boot) =>
        `{"restoredAtBootStartedAt":${boot},"reported":true,"placed":{"generation":"20260101T000000Z","nonce":null,"origin":"{}"}}`,
    ],
  ];

  for (const [form, content] of SIDECARS) {
    for (const module of ["backup", "replication"] as const) {
      it(`${module} recognizes a ${form} sidecar of this boot on a file that turned up fresh, and refuses the same file without it`, async () => {
        const bootStartedAt = Date.now();
        const dir = tempDir("kestrel-shared-");
        dirs.push(dir);
        const file = join(dir, "kestrel.db");
        const db = new DatabaseSync(file);
        db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
        db.close();
        if (freshnessOf(fileBirthMs(file), bootStartedAt) !== "fresh") return;
        const blobs = fakeBlobs();
        placeChecksummed(blobs.blobs, "backups/db", emptySqliteDb());
        placeChecksummed(blobs.blobs, "replica/gen/20260101T000000Z/snapshot.db", emptySqliteDb());
        const start = async (): Promise<unknown> =>
          module === "backup"
            ? backupBlobstore.setup(
                backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" }),
                deps(blobs, dir, bootStartedAt),
              )
            : replicationSqlite.setup(
                replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site" }),
                deps(blobs, dir, bootStartedAt),
              );

        await expect(start()).rejects.toThrow(/was created during this start-up/);
        writeFileSync(restoreSidecar(file), content(bootStartedAt));
        const instance = boundaryCast<never>(await start(), "host");
        await (module === "backup" ? backupBlobstore.teardown!(instance) : replicationSqlite.teardown!(instance));
      });
    }
  }
});
