import { existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "../packages/contracts/src/blobstore.ts";
import { databaseLossState } from "../packages/contracts/src/helpers/database-file.ts";
import { fileBirthMs, freshnessOf, reportedRestoreAt } from "../packages/contracts/src/helpers/restore-sidecar.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { Contract } from "../packages/core/src/defineContract.ts";
import type { Deps, ModuleHealth } from "../packages/core/src/defineModule.ts";
import { silentLogger } from "../packages/core/src/logger.ts";
import { ok } from "../packages/core/src/result.ts";
import backupBlobstore, { configSchema as backupConfigSchema } from "../packages/backup-blobstore/module.ts";
import {
  checksumKey as backupChecksumKey,
  createBackupBlobstore,
  type Backup,
} from "../packages/backup-blobstore/impl.ts";
import persistenceSqlite, {
  configSchema as persistenceConfigSchema,
  type PersistenceSqliteInstance,
} from "../packages/persistence-sqlite/module.ts";
import replicationSqlite, { configSchema as replicationConfigSchema } from "../packages/replication-sqlite/module.ts";
import {
  checksumDocument,
  checksumKey as replicaChecksumKey,
  createReplicationSqlite,
  type Replication,
} from "../packages/replication-sqlite/impl.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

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
    async put(key, data) {
      held.set(key, new Uint8Array(data));
      return ok();
    },
    async get(key) {
      return ok(held.get(key) ?? null);
    },
    async remove(key) {
      held.delete(key);
      return ok();
    },
    async move() {
      return ok();
    },
    async list(prefix) {
      return ok(
        [...held].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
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
  const dir = tempDir("kestrel-order-");
  dirs.push(dir);
  return { dir, file: join(dir, "kestrel.db") };
}

function prepare(file: string, module: Module, good = true): void {
  const prepared = module === "backup" ? `${file}.restore-pending` : `${file}.restore`;
  if (good) database(prepared, PREPARED[module]);
  else writeFileSync(prepared, "not a database");
  if (module === "backup") writeFileSync(`${file}.restore-marker`, "backups/db\nsqlite");
  else writeFileSync(`${file}.restore-staged`, file);
}

const aside = (dir: string, infix: string): string[] =>
  readdirSync(dir).filter((name) => name.includes(infix) && !/-(wal|shm)$/.test(name));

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
  const startReplication = async () =>
    boundaryCast<Replication>(
      await replicationSqlite.setup(
        replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site" }),
        deps,
      ),
      "host",
    );
  const startBackup = async () =>
    boundaryCast<Backup>(
      await backupBlobstore.setup(
        backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" }),
        deps,
      ),
      "host",
    );
  let replication: Replication;
  let backup: Backup;
  if (order === "replication-first") {
    replication = await startReplication();
    backup = await startBackup();
  } else {
    backup = await startBackup();
    replication = await startReplication();
  }
  const persistence = boundaryCast<PersistenceSqliteInstance>(
    await persistenceSqlite.setup(persistenceConfigSchema.parse({ file }), deps),
    "host",
  );
  const health = (module: Module): ModuleHealth | undefined =>
    module === "backup"
      ? backupBlobstore.health?.(boundaryCast<never>(backup, "host"))
      : replicationSqlite.health?.(boundaryCast<never>(replication, "host"));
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

async function started(
  dir: string,
  file: string,
  order: Order,
  check: (app: Awaited<ReturnType<typeof boot>>) => Promise<void> = async () => {},
  blobs = memory(),
): Promise<void> {
  const app = await boot(dir, file, order, blobs);
  try {
    await check(app);
    expect(await app.write()).toBe(true);
  } finally {
    await app.stop();
  }
}

const first = (order: Order): Module => (order === "replication-first" ? "replication" : "backup");

const note = (part: string): object => ({ ok: true, note: expect.stringContaining(part) as unknown });

describe.each(ORDERS)("replication-sqlite and backup-blobstore on one file with a prepared restore, %s", (order) => {
  it.each(MODULES)("applies the one %s prepared and reports the restore", async (module) => {
    const { dir, file } = folder();
    database(file, PRESENT);
    prepare(file, module);
    await started(dir, file, order, async (app) => {
      expect(await app.health(module)).not.toHaveProperty("note", expect.stringContaining("waiting"));
      expect(reportedRestoreAt(file)).toBe(app.bootStartedAt);
      expect(app.logged.join("\n")).toContain(
        module === "backup" ? "applied pending restore" : "applied the prepared restore",
      );
    });
    expect(rows(file)).toBe(PREPARED[module]);
    const [previous = "missing"] = aside(dir, ".previous-");
    expect(rows(join(dir, previous))).toBe(PRESENT);
    expect(
      readdirSync(dir).filter(
        (name) =>
          name.endsWith(".restore") ||
          name.includes("restore-pending") ||
          name.includes("restore-marker") ||
          name.includes("restore-staged"),
      ),
    ).toEqual([]);
  });

  it.each(MODULES)("sets the damaged one %s prepared aside and keeps the database", async (module) => {
    const { dir, file } = folder();
    database(file, PRESENT);
    prepare(file, module, false);
    await started(dir, file, order, async (app) => {
      expect(await app.health(first(order))).toMatchObject(note("failed its check"));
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
      expect(await app.health(first(order))).toMatchObject(note(kept));
      expect(app.logged.join("\n")).toContain(kept);
    });
    expect(rows(file)).toBe(PREPARED.replication);
    expect(rows(join(dir, kept))).toBe(PREPARED.backup);
    expect(aside(dir, ".previous-")).toHaveLength(1);
  });

  it.each([true, false])(
    "applies the one of backup-blobstore when the one of replication-sqlite is damaged, database there: %s",
    async (present) => {
      const { dir, file } = folder();
      if (present) database(file, PRESENT);
      prepare(file, "replication", false);
      prepare(file, "backup");
      await started(dir, file, order, async (app) => {
        expect(await app.health(first(order))).toMatchObject(note("failed its check"));
      });
      expect(rows(file)).toBe(PREPARED.backup);
      expect(aside(dir, ".restore-superseded-")).toEqual([]);
      expect(aside(dir, ".restore-rejected-")).toHaveLength(1);
    },
  );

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
      await started(
        dir,
        file,
        order,
        async (app) => {
          expect(await app.health("backup")).toEqual({ ok: true });
        },
        blobs,
      );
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
          for (const part of [
            "is waiting",
            "Everything written until it is applied will be replaced",
            ".previous-",
            "To discard the restore, delete",
          ])
            expect(health).toMatchObject(note(part));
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
    const deps: Deps = {
      get: <T>(): T => boundaryCast<T>(blobs, "host"),
      find: <T>(): T | undefined => undefined,
      logger: silentLogger,
      root: dir,
      bootStartedAt: Date.now() + 60_000,
      eventTriggers: [],
    };
    const instance = await backupBlobstore.setup(config, deps);
    try {
      expect((await boundaryCast<Backup>(instance, "host").backup()).ok).toBe(true);
      const restore = async (): Promise<unknown> => {
        const restoreStep = backupBlobstore.steps?.(instance)["restore"];
        if (typeof restoreStep !== "function") throw new Error("no restore step");
        const answer = await boundaryCast<(ctx: never) => Promise<unknown>>(
          restoreStep,
          "host",
        )(boundaryCast<never>({ payload: {}, params: {}, fail: () => null }, "host"));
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

describe("replication-sqlite and backup-blobstore on one file and a lost disk", () => {
  interface Setup {
    order: Order;
    backupRestores?: boolean;
    replicationRestores?: boolean;
    replicationFile?: (file: string) => string;
  }

  async function start(
    dir: string,
    file: string,
    blobs: Blobstore,
    { order, backupRestores = true, replicationRestores = true, replicationFile = (same) => same }: Setup,
  ) {
    const errors: string[] = [];
    const deps: Deps = {
      get: <T>(): T => boundaryCast<T>(blobs, "host"),
      find: <T>(): T | undefined => undefined,
      logger: { ...silentLogger, error: (message) => void errors.push(message) },
      root: dir,
      bootStartedAt: Date.now() + 60_000 + Math.random(),
      eventTriggers: [],
    };
    const startBackup = () =>
      backupBlobstore.setup(
        backupConfigSchema.parse({
          file,
          source: `${file}.snapshot`,
          key: "backups/db",
          restoreOnStart: backupRestores,
        }),
        deps,
      );
    const startReplication = () =>
      replicationSqlite.setup(
        replicationConfigSchema.parse({
          file: replicationFile(file),
          prefix: "replica/",
          siteId: "test-site",
          restoreOnStart: replicationRestores,
        }),
        deps,
      );
    const first = order === "backup-first" ? await startBackup() : await startReplication();
    const second = order === "backup-first" ? await startReplication() : await startBackup();
    const [backup, replication] = order === "backup-first" ? [first, second] : [second, first];
    const warnings: string[] = [];
    const detach = replicationSqlite.attach?.(
      replication,
      boundaryCast<never>(
        {
          describe: () => ({ core: { version: "0.0.0" }, pipelines: [] }),
          observe: () => () => {},
          warn: (warning: { check: string; message: string; hint?: string }) =>
            void warnings.push(`${warning.check}: ${warning.message} hint: ${warning.hint}`),
        },
        "host",
      ),
    );
    return {
      errors,
      warnings,
      note: (): string => {
        const health = replicationSqlite.health?.(replication);
        return health?.ok === true ? (health.note ?? "") : "";
      },
      async stop(): Promise<void> {
        detach?.();
        await replicationSqlite.teardown?.(replication);
        await backupBlobstore.teardown?.(backup);
      },
    };
  }

  async function stored(dir: string, versions: number, replica: boolean): Promise<Blobstore> {
    const blobs = memory();
    const source = join(dir, "source.db");
    database(source, PREPARED.backup);
    expect(
      (
        await createBackupBlobstore({ file: source, key: "backups/db", restoreOnStart: false, versions }, blobs, () =>
          Date.parse("2026-01-02T03:04:05.006Z"),
        ).backup()
      ).ok,
    ).toBe(true);
    if (replica) {
      const snapshot = "replica/gen/20260101T000000Z/snapshot.db";
      const data = new Uint8Array(readFileSync(source));
      blobs.held.set(snapshot, data);
      blobs.held.set(replicaChecksumKey(snapshot), checksumDocument(data));
    }
    return blobs;
  }

  it("warns at every start when backup-blobstore is set up first and both restore on start", async () => {
    const { dir, file } = folder();
    database(file, PRESENT);
    const blobs = await stored(dir, 1, false);
    for (let boots = 0; boots < 2; boots++) {
      const app = await start(dir, file, blobs, { order: "backup-first" });
      await app.stop();
      expect(app.warnings).toEqual([
        expect.stringMatching(
          /^restore-order: .*usually newer hint: once a sync has filled the replica, list replication-sqlite before backup-blobstore/,
        ) as unknown,
      ]);
    }
  });

  it.each<[string, Setup]>([
    ["replication-sqlite is set up first", { order: "replication-first" }],
    ["backup-blobstore does not restore on start", { order: "backup-first", backupRestores: false }],
    ["replication-sqlite does not restore on start", { order: "backup-first", replicationRestores: false }],
    ["the two name different files", { order: "backup-first", replicationFile: (file) => `${file}.other` }],
  ])("does not warn when %s", async (_name, setup) => {
    const { dir, file } = folder();
    database(file, PRESENT);
    database(`${file}.other`, PRESENT);
    const app = await start(dir, file, await stored(dir, 1, false), setup);
    await app.stop();
    expect(app.warnings).toEqual([]);
  });

  it.each([
    [1, "2026-01-02T03:04:05.006Z"],
    [0, "a time the store does not record"],
  ])(
    "says that the replica was not used when the backup fills a missing file, with versions: %s",
    async (versions, time) => {
      const { dir, file } = folder();
      const blobs = await stored(dir, versions, true);
      const app = await start(dir, file, blobs, { order: "backup-first" });
      const note = app.note();
      await app.stop();
      expect(rows(file)).toBe(PREPARED.backup);
      for (const part of [
        "restored from the backup",
        time,
        "the replica was not used",
        "kestrel restore --generation 20260101T000000Z",
        "replication.prepareRestore",
        "retention keeps it at least until",
      ])
        expect(note).toContain(part);
      expect(app.errors.join("\n")).toContain("the replica was not used");
      const next = await start(dir, file, blobs, { order: "backup-first" });
      await next.stop();
      expect(next.note()).not.toContain("the replica was not used");
      expect(next.errors).toEqual([]);
    },
  );

  it("says nothing of the sort when the replica holds no data", async () => {
    const { dir, file } = folder();
    const app = await start(dir, file, await stored(dir, 1, false), { order: "backup-first" });
    const note = app.note();
    await app.stop();
    expect(rows(file)).toBe(PREPARED.backup);
    expect(note).not.toContain("the replica was not used");
    expect(app.errors).toEqual([]);
  });
});

describe("a prepared file next to a database that only one module is configured for", () => {
  function deps(dir: string, logged: string[], blobs = memory(), bootStartedAt = Date.now() + 60_000): Deps {
    const log = (message: string): void => void logged.push(message);
    return {
      get: <T>(): T => boundaryCast<T>(blobs, "host"),
      find: <T>(): T | undefined => undefined,
      logger: { ...silentLogger, info: log, warn: log, error: log },
      root: dir,
      bootStartedAt,
      eventTriggers: [],
    };
  }

  const startBackup = async (file: string, on: Deps) =>
    backupBlobstore.setup(backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db" }), on);

  it.each([
    ["a database", (path: string) => database(path, PREPARED.replication)],
    ["a text file", (path: string) => writeFileSync(path, "my own notes")],
  ])(
    "is left alone by backup-blobstore when a person put %s there, replication-sqlite on another file or nowhere",
    async (_name, put) => {
      for (const elsewhere of [false, true]) {
        const { dir, file } = folder();
        database(file, PRESENT);
        put(`${file}.restore`);
        const before = readFileSync(`${file}.restore`);
        const logged: string[] = [];
        const on = deps(dir, logged);
        const backup = await startBackup(file, on);
        if (elsewhere) {
          database(`${file}.other`, PRESENT);
          const replication = await replicationSqlite.setup(
            replicationConfigSchema.parse({ file: `${file}.other`, siteId: "test-site" }),
            on,
          );
          await replicationSqlite.teardown?.(replication);
        }
        await backupBlobstore.teardown?.(backup);
        expect(rows(file)).toBe(PRESENT);
        expect(readFileSync(`${file}.restore`).equals(before)).toBe(true);
        expect(
          readdirSync(dir).filter((name) => name.startsWith("kestrel.db.restore-") || name.includes(".previous-")),
        ).toEqual([]);
      }
    },
  );

  it.each(ORDERS)(
    "applies a file without a marker, as 6.x staged it, by replication-sqlite only, %s",
    async (order) => {
      const { dir, file } = folder();
      database(file, PRESENT);
      database(`${file}.restore`, PREPARED.replication);
      await started(dir, file, order, async (app) => {
        expect(app.logged.join("\n")).toContain("replication/sqlite: applied the prepared restore");
        expect(app.logged.join("\n")).not.toContain("backup/blobstore: applied");
      });
      expect(rows(file)).toBe(PREPARED.replication);
    },
  );

  it("is logged and noted by the module that applies it", async () => {
    const { dir, file } = folder();
    database(file, PRESENT);
    await preparedByReplication(file);
    const logged: string[] = [];
    const warned: string[] = [];
    const on = deps(dir, logged);
    const backup = await startBackup(file, {
      ...on,
      logger: { ...on.logger, warn: (message) => void warned.push(message) },
    });
    try {
      expect(warned.join("\n")).toContain("backup/blobstore: applied the prepared restore of replication-sqlite");
      const [previous = "missing"] = aside(dir, ".previous-");
      expect(backupBlobstore.health?.(backup)).toMatchObject(note(join(dir, previous)));
      expect(warned.join("\n")).toContain(join(dir, previous));
    } finally {
      await backupBlobstore.teardown?.(backup);
    }
    expect(rows(file)).toBe(PREPARED.replication);
  });

  it("warns and notes when replication-sqlite applies what backup-blobstore staged, though that module is gone", async () => {
    const { dir, file } = folder();
    database(file, PRESENT);
    prepare(file, "backup");
    const warned: string[] = [];
    const on = deps(dir, []);
    const replication = await replicationSqlite.setup(replicationConfigSchema.parse({ file, siteId: "test-site" }), {
      ...on,
      logger: { ...on.logger, warn: (message) => void warned.push(message) },
    });
    try {
      const [previous = "missing"] = aside(dir, ".previous-");
      expect(replicationSqlite.health?.(replication)).toMatchObject(note(join(dir, previous)));
      expect(warned.join("\n")).toContain("applied pending restore of backup-blobstore");
    } finally {
      await replicationSqlite.teardown?.(replication);
    }
    expect(rows(file)).toBe(PREPARED.backup);
  });

  it.each<Module>(["replication", "backup"])(
    "removes a marker without its prepared file at a start of %s, so that it vouches for no later file",
    async (module) => {
      const { dir, file } = folder();
      database(file, PRESENT);
      writeFileSync(`${file}.restore-staged`, file);
      writeFileSync(`${file}.restore-marker`, "backups/db\nsqlite");
      const on = deps(dir, []);
      if (module === "backup") await backupBlobstore.teardown?.(await startBackup(file, on));
      else
        await replicationSqlite.teardown?.(
          await replicationSqlite.setup(replicationConfigSchema.parse({ file, siteId: "test-site" }), on),
        );
      expect(existsSync(`${file}.restore-staged`)).toBe(false);
      expect(existsSync(`${file}.restore-marker`)).toBe(false);
    },
  );

  it("does not say the replica was unused when replication-sqlite applied its own restore over the backup", async () => {
    const { dir, file } = folder();
    const blobs = memory();
    const source = join(dir, "source.db");
    database(source, PREPARED.backup);
    expect(
      (
        await createBackupBlobstore(
          { file: source, key: "backups/db", restoreOnStart: false, versions: 1 },
          blobs,
        ).backup()
      ).ok,
    ).toBe(true);
    const snapshot = "replica/gen/20260101T000000Z/snapshot.db";
    const data = new Uint8Array(readFileSync(source));
    blobs.held.set(snapshot, data);
    blobs.held.set(replicaChecksumKey(snapshot), checksumDocument(data));
    database(`${file}.restore`, PREPARED.replication);
    const logged: string[] = [];
    const on = deps(dir, logged, blobs);
    const backup = await startBackup(file, on);
    const replication = await replicationSqlite.setup(
      replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site" }),
      on,
    );
    const health = replicationSqlite.health?.(replication);
    await replicationSqlite.teardown?.(replication);
    await backupBlobstore.teardown?.(backup);
    expect(rows(file)).toBe(PREPARED.replication);
    expect(JSON.stringify(health)).not.toContain("the replica was not used");
    expect(logged.join("\n")).not.toContain("the replica was not used");
  });

  it("tells to use one path when the two modules spell the database differently", async () => {
    const { dir, file } = folder();
    database(file, PRESENT);
    const link = join(dir, "link.db");
    symlinkSync(file, link);
    database(`${link}.restore-pending`, PREPARED.backup);
    writeFileSync(`${link}.restore-marker`, "backups/db\nsqlite");
    const logged: string[] = [];
    const on = deps(dir, logged);
    const replication = await replicationSqlite.setup(replicationConfigSchema.parse({ file, siteId: "test-site" }), on);
    const backup = await startBackup(link, on);
    try {
      expect(backupBlobstore.health?.(backup)).toMatchObject(note("use the same path in both"));
    } finally {
      await replicationSqlite.teardown?.(replication);
      await backupBlobstore.teardown?.(backup);
    }
  });

  it("starts an empty replica with replication-sqlite first once backup-blobstore was first for one start", async (context) => {
    const { dir, file } = folder();
    database(`${file}.probe`, 0);
    context.skip(
      freshnessOf(fileBirthMs(`${file}.probe`), Date.now() - 1000) !== "fresh",
      "this file system reports no birth times",
    );
    const blobs = memory();
    const source = join(dir, "source.db");
    database(source, PREPARED.backup);
    expect(
      (
        await createBackupBlobstore(
          { file: source, key: "backups/db", restoreOnStart: false, versions: 1 },
          blobs,
        ).backup()
      ).ok,
    ).toBe(true);
    const lose = (): void => {
      for (const suffix of ["", "-wal", "-shm", ".restored-at"]) rmSync(file + suffix, { force: true });
    };
    const boots = async (order: Order): Promise<string | null> => {
      const on = deps(dir, [], blobs, Date.now() - 1000);
      const replicate = () =>
        replicationSqlite.setup(replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site" }), on);
      let replication = order === "replication-first" ? await replicate() : undefined;
      let backup: unknown;
      try {
        backup = await startBackup(file, on);
      } catch (err) {
        await replicationSqlite.teardown?.(replication);
        return err instanceof Error ? err.message : String(err);
      }
      replication ??= await replicate();
      expect((await boundaryCast<Replication>(replication, "host").sync()).ok).toBe(true);
      await replicationSqlite.teardown?.(replication);
      await backupBlobstore.teardown?.(boundaryCast<never>(backup, "host"));
      return null;
    };
    expect(await boots("replication-first")).toContain("list backup-blobstore before replication-sqlite for one start");
    lose();
    expect(await boots("backup-first")).toBeNull();
    expect(rows(file)).toBe(PREPARED.backup);
    lose();
    expect(await boots("replication-first")).toBeNull();
    expect(rows(file)).toBe(PREPARED.backup);
  });
});

async function preparedByReplication(file: string): Promise<void> {
  const blobs = memory();
  const source = `${file}.source`;
  database(source, PREPARED.replication);
  const data = new Uint8Array(readFileSync(source));
  const snapshot = "replica/gen/20260101T000000Z/snapshot.db";
  blobs.held.set(snapshot, data);
  blobs.held.set(replicaChecksumKey(snapshot), checksumDocument(data));
  const writer = createReplicationSqlite(
    {
      file,
      prefix: "replica/",
      checkpointBytes: 1 << 20,
      checkpointSeconds: 300,
      snapshotSeconds: 86400,
      retentionSeconds: 172800,
      restoreOnStart: false,
    },
    blobs,
  );
  expect((await writer.prepareRestore({ generation: "20260101T000000Z" })).ok).toBe(true);
  writer.close();
  rmSync(source);
}
