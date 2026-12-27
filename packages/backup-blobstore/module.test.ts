import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { acquireInstanceLock } from "@michaelthielemann/kestrel-contracts/helpers/instance-lock";
import { endForeignLocks, holdForeignLock } from "@michaelthielemann/kestrel-contracts/testing/foreignLock";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Step } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { instanceLockFile, type InstanceLock } from "@michaelthielemann/kestrel/instanceLock";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { checksumDocument, checksumKey, type Backup } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

function fakeBlobstore(): Blobstore & { blobs: Map<string, { data: Uint8Array; contentType: string }> } {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    blobs,
    async put(key, data, options) {
      blobs.set(key, { data, contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(key) {
      return ok(blobs.get(key)?.data ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) throw new Error(`${from} not found`);
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
}

function moduleDeps(blobs: Blobstore, root: string, bootStartedAt?: number): Deps {
  return {
    ...(bootStartedAt === undefined ? {} : { bootStartedAt }),
    get<T>(contract: Contract<T>): T {
      if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(blobs, "host");
    },
    find: <T>(): T | undefined => undefined,
    logger: silentLogger,
    root,
    eventTriggers: [],
  };
}

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function boot(): Promise<Backup> {
  const dir = tempDir("kestrel-backup-mod-");
  dirs.push(dir);
  const file = join(dir, "kestrel.db");
  await writeFile(file, "hello");
  await writeFile(join(dir, "snapshot.db"), "hello");
  const blobs = fakeBlobstore();
  const config = configSchema.parse({
    file,
    source: join(dir, "snapshot.db"),
    key: "backups/db",
    restoreOnStart: false,
    versions: 2,
  });
  return boundaryCast<Backup>(await module.setup(config, moduleDeps(blobs, dir)), "host");
}

describe("backup/blobstore module via runPipeline", () => {
  it("run backs up the file and reports key and size", async () => {
    const instance = await boot();
    const pipeline = definePipeline({ name: "run", steps: ["backup.run"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toMatchObject({ key: "backups/db", size: 5 });
  });

  it("listVersions lists the versions written by run", async () => {
    const instance = await boot();
    const run = definePipeline({ name: "run", steps: ["backup.run"] });
    await runPipeline(run, {}, { modules: [{ module, instance }] });
    const pipeline = definePipeline({ name: "listVersions", steps: ["backup.listVersions"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(boundaryCast<{ versions: string[] }>(result.result, "host").versions.length).toBe(1);
  });

  it("restore stages the latest version to be applied on the next start", async () => {
    const instance = await boot();
    const run = definePipeline({ name: "run", steps: ["backup.run"] });
    await runPipeline(run, {}, { modules: [{ module, instance }] });
    const pipeline = definePipeline({ name: "restore", steps: ["backup.restore"] });
    const result = await runPipeline(pipeline, { body: {} }, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toMatchObject({ key: "backups/db", pending: true, appliedOnRestart: true });
  });

  it("restore rejects a non-string key as VALIDATION before the step runs", async () => {
    const instance = await boot();
    const pipeline = definePipeline({ name: "restore-invalid", steps: ["backup.restore"] });
    const result = await runPipeline(pipeline, { body: { key: 123 } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });

  it("restore rejects an unknown body key as VALIDATION", async () => {
    const instance = await boot();
    const pipeline = definePipeline({ name: "restore-extra-key", steps: ["backup.restore"] });
    const result = await runPipeline(
      pipeline,
      { body: { key: "backups/db", nope: true } },
      { modules: [{ module, instance }] },
    );
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });
});

function writeResult(result: unknown): Step {
  return async (ctx) => ok({ ...ctx, result });
}

describe("backup/blobstore run without a snapshot", () => {
  it("answers 500, not retryable, and uploads nothing while the -wal file of the source holds data", async () => {
    const dir = tempDir("kestrel-backup-run-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    await writeFile(file, "hello");
    await writeFile(`${file}-wal`, "frames");
    const blobs = fakeBlobstore();
    const config = configSchema.parse({ file, source: file, key: "backups/db", restoreOnStart: false, versions: 1 });
    const instance = boundaryCast<Backup>(await module.setup(config, moduleDeps(blobs, dir)), "host");
    const result = await runPipeline(
      definePipeline({ name: "run", steps: ["backup.run"] }),
      {},
      { modules: [{ module, instance }] },
    );
    expect(result).toMatchObject({ status: 500, code: "INTERNAL", retryable: false });
    expect(blobs.blobs.size).toBe(0);
  });

  it("declares the 500 of backup.run", async () => {
    expect(module.describe!(await boot()).run.errors).toHaveProperty("500");
  });
});

describe("backup/blobstore setup warnings", () => {
  async function setupWith(extra: Record<string, unknown>): Promise<string[]> {
    const dir = tempDir("kestrel-backup-warn-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    await writeFile(file, "hello");
    const warnings: string[] = [];
    const deps = {
      ...moduleDeps(fakeBlobstore(), dir),
      logger: { ...silentLogger, warn: (message: string) => void warnings.push(message) },
    };
    const config = configSchema.parse({
      file,
      source: join(dir, "snapshot.db"),
      key: "backups/db",
      restoreOnStart: false,
      ...extra,
    });
    const instance = boundaryCast<Backup & { lock: { release(): void } }>(await module.setup(config, deps), "host");
    instance.lock.release();
    return warnings;
  }

  it("stays quiet when a source is set", async () => {
    expect(await setupWith({ source: "snapshot.db" })).toEqual([]);
  });

  it("refuses a config without a source", () => {
    const parsed = configSchema.safeParse({ file: "kestrel.db", key: "backups/db" });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path.join("."))).toEqual(["source"]);
    expect(configSchema.safeParse({ file: "kestrel.db", source: "", key: "backups/db" }).success).toBe(false);
  });

  it("warns once at setup when restoreOnStart is on with versions: 0, since a stopped run leaves a backup the start refuses", async () => {
    const warnings = await setupWith({ source: "snapshot.db", restoreOnStart: true, versions: 0 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("`versions: 0`");
    expect(await setupWith({ source: "snapshot.db", restoreOnStart: false, versions: 0 })).toEqual([]);
    expect(await setupWith({ source: "snapshot.db", restoreOnStart: true, versions: 1 })).toEqual([]);
  });
});

describe("backup/blobstore checkRestored", () => {
  async function restoredAt(instance: Backup): Promise<unknown> {
    const run = await runPipeline(
      definePipeline({ name: "checkRestored", steps: ["backup.checkRestored"] }),
      {},
      { modules: [{ module, instance }] },
    );
    expect(run.status).toBe(200);
    return boundaryCast<Record<string, unknown>>(run.result, "host")._databaseRestoredAt;
  }

  it("answers the start of the boot that restored the file, from a prepared restore or a missing file, in that boot and every later one", async () => {
    const dir = tempDir("kestrel-backup-restored-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const blobs = fakeBlobstore();
    blobs.blobs.set("backups/db", { data: new TextEncoder().encode("hello"), contentType: "application/octet-stream" });
    blobs.blobs.set(checksumKey("backups/db", "backups/db"), {
      data: checksumDocument(new TextEncoder().encode("hello")),
      contentType: "application/json",
    });
    const config = configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db" });
    const start = async (): Promise<{ instance: Backup; bootStartedAt: number }> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const bootStartedAt = Date.now();
      return {
        instance: boundaryCast<Backup>(await module.setup(config, moduleDeps(blobs, dir, bootStartedAt)), "host"),
        bootStartedAt,
      };
    };
    const missing = await start();
    expect(await restoredAt(missing.instance)).toBe(missing.bootStartedAt);
    const kept = await start();
    expect(await restoredAt(kept.instance)).toBe(missing.bootStartedAt);
    expect((await kept.instance.prepareRestore()).ok).toBe(true);
    const restoring = await start();
    expect(await restoredAt(restoring.instance)).toBe(restoring.bootStartedAt);
    expect(await restoredAt((await start()).instance)).toBe(restoring.bootStartedAt);
  });

  it("answers null for a file no restore wrote", async () => {
    expect(await restoredAt(await boot())).toBeNull();
  });

  it("leaves a restore whose record could not be written to the next start", async () => {
    const dir = tempDir("kestrel-backup-unrecorded-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const blobs = fakeBlobstore();
    blobs.blobs.set("backups/db", { data: new TextEncoder().encode("hello"), contentType: "application/octet-stream" });
    blobs.blobs.set(checksumKey("backups/db", "backups/db"), {
      data: checksumDocument(new TextEncoder().encode("hello")),
      contentType: "application/json",
    });
    const config = configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db" });
    const unblockRecord = async (): Promise<void> => {
      await rm(`${file}.restored-at`, { recursive: true, force: true });
    };
    const blockRecord = async (): Promise<void> => {
      await unblockRecord();
      await mkdir(join(`${file}.restored-at`, "blocked"), { recursive: true });
    };

    await blockRecord();
    await expect(module.setup(config, moduleDeps(blobs, dir, Date.now()))).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
    await unblockRecord();
    const rebuilt = Date.now() + 1;
    const afterRebuild = boundaryCast<Backup>(await module.setup(config, moduleDeps(blobs, dir, rebuilt)), "host");
    expect(await restoredAt(afterRebuild)).toBe(rebuilt);

    expect((await afterRebuild.prepareRestore()).ok).toBe(true);
    await blockRecord();
    await expect(module.setup(config, moduleDeps(blobs, dir, rebuilt + 1))).rejects.toThrow();
    expect(existsSync(`${file}.restore-marker`)).toBe(true);
    await unblockRecord();
    const applied = rebuilt + 2;
    expect(
      await restoredAt(boundaryCast<Backup>(await module.setup(config, moduleDeps(blobs, dir, applied)), "host")),
    ).toBe(applied);
  });

  it("keeps the other members of the result", async () => {
    const instance = await boot();
    const run = await runPipeline(
      definePipeline({ name: "checkRestored", steps: ["test.earlier", "backup.checkRestored"] }),
      {},
      {
        modules: [{ module, instance }],
        steps: { "test.earlier": writeResult({ kept: 1 }) },
        writes: { "test.earlier": ["result"] },
      },
    );
    expect(run.result).toEqual({ kept: 1, _databaseRestoredAt: null });
  });
});

function lockFileOf(file: string): string {
  const path = instanceLockFile(file);
  if (path === undefined) throw new Error(`${file} names no lock file`);
  return path;
}

function checksums(paths: readonly string[]): Record<string, string | null> {
  return Object.fromEntries(
    paths.map((path) => [
      path,
      existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null,
    ]),
  );
}

function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected setup to fail");
    },
    (error: unknown) => error,
  );
}

function readsOf(blobs: Blobstore): Blobstore & { keys: string[] } {
  const keys: string[] = [];
  return {
    ...blobs,
    keys,
    async get(key) {
      keys.push(key);
      return blobs.get(key);
    },
    async list(prefix) {
      keys.push(`${prefix}*`);
      return blobs.list(prefix);
    },
  };
}

describe("backup/blobstore instance lock", () => {
  const shares: InstanceLock[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    await endForeignLocks();
    for (const share of shares.splice(0)) share.release();
  });

  async function freshDir(): Promise<string> {
    const dir = realpathSync(tempDir("kestrel-backup-lock-"));
    dirs.push(dir);
    return dir;
  }

  it("refuses a file another process holds before it applies a pending restore, leaving every file next to the database unchanged", async () => {
    const dir = await freshDir();
    const file = join(dir, "kestrel.db");
    for (const [suffix, content] of [
      ["", "live"],
      ["-wal", "wal"],
      ["-shm", "shm"],
      [".restore-pending", "staged"],
      [".restore-marker", "backups/db"],
      [".restored-at", "{}"],
    ] as const)
      await writeFile(`${file}${suffix}`, content);
    const holder = await holdForeignLock(file);
    const files = ["", "-wal", "-shm", ".restore-pending", ".restore-marker", ".restored-at"].map(
      (suffix) => `${file}${suffix}`,
    );
    const before = checksums(files);
    const blobs = readsOf(fakeBlobstore());

    const error = await failureOf(
      module.setup(
        configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db" }),
        moduleDeps(blobs, dir, Date.now()),
      ),
    );

    expect(error).toMatchObject({ code: "instance-locked", module: "backup/blobstore" });
    expect(String(error)).toContain(`host "${holder.host}", pid ${holder.pid}`);
    expect(checksums(files)).toEqual(before);
    expect(blobs.keys).toEqual([]);

    await holder.release();
    const instance = await module.setup(
      configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db" }),
      moduleDeps(blobs, dir, Date.now()),
    );
    expect(readFileSync(file, "utf8")).toBe("staged");
    await module.teardown!(instance);
  });

  it("refuses a file another process holds before it restores the missing file from the backup, creating no file", async () => {
    const dir = await freshDir();
    const file = join(dir, "kestrel.db");
    await holdForeignLock(file);
    const blobs = readsOf(fakeBlobstore());
    await blobs.put("backups/db", new TextEncoder().encode("hello"));

    expect(
      await failureOf(
        module.setup(
          configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db" }),
          moduleDeps(blobs, dir, Date.now()),
        ),
      ),
    ).toMatchObject({ code: "instance-locked" });

    expect(readdirSync(dir).sort()).toEqual(["kestrel.db.instance-lock", "kestrel.db.instance-lock.info"]);
    expect(blobs.keys).toEqual([]);
  });

  it("starts beside another process's lock with allowConcurrentProcesses and leaves that lock as it is", async () => {
    const dir = await freshDir();
    const file = join(dir, "kestrel.db");
    await holdForeignLock(file);
    const held = readFileSync(`${lockFileOf(file)}.info`, "utf8");
    const blobs = fakeBlobstore();
    await blobs.put("backups/db", new TextEncoder().encode("hello"));
    await blobs.put(checksumKey("backups/db", "backups/db"), checksumDocument(new TextEncoder().encode("hello")));

    const instance = await module.setup(
      configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db", allowConcurrentProcesses: true }),
      moduleDeps(blobs, dir, Date.now()),
    );
    expect(readFileSync(file, "utf8")).toBe("hello");
    await module.teardown!(instance);

    expect(readFileSync(`${lockFileOf(file)}.info`, "utf8")).toBe(held);
  });

  it("holds the lock beside the file until teardown and gives it up when the start fails", async () => {
    const dir = await freshDir();
    const file = join(dir, "kestrel.db");
    await writeFile(file, "hello");
    const instance = await module.setup(
      configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db", restoreOnStart: false }),
      moduleDeps(fakeBlobstore(), dir, Date.now()),
    );
    expect(existsSync(lockFileOf(file))).toBe(true);
    await module.teardown!(instance);
    expect(existsSync(lockFileOf(file))).toBe(false);

    await mkdir(join(`${file}.restore-marker`, "blocked"), { recursive: true });
    await writeFile(`${file}.restore-pending`, "staged");
    expect(
      await failureOf(
        module.setup(
          configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db" }),
          moduleDeps(fakeBlobstore(), dir, Date.now()),
        ),
      ),
    ).toBeInstanceOf(Error);
    expect(existsSync(lockFileOf(file))).toBe(false);
  });

  it("reports a lock file that was deleted as needing a restart", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const dir = await freshDir();
    const file = join(dir, "kestrel.db");
    await writeFile(file, "hello");
    shares.push(acquireInstanceLock(file, { module: "test" }));
    const instance = await module.setup(
      configSchema.parse({ file, source: join(dir, "snapshot.db"), key: "backups/db", restoreOnStart: false }),
      moduleDeps(fakeBlobstore(), dir, Date.now()),
    );
    expect(module.health!(instance)).toEqual({ ok: true });

    rmSync(lockFileOf(file));
    vi.advanceTimersByTime(5_000);

    expect(module.health!(instance)).toMatchObject({ ok: false, restartRequired: true });
    await module.teardown!(instance);
  });
});
