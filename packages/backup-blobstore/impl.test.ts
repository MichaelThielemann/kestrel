import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, it, expect } from "vitest";
import { BLOBSTORE, type Blobstore, type BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { errorData, silentLogger } from "@michaelthielemann/kestrel/logger";
import {
  checksumDocument,
  checksumKey,
  createBackupBlobstore,
  exists,
  pendingRestoreFile,
  restoreMarker,
  versionKey,
} from "./impl.ts";
import module from "./module.ts";
import { applyModuleRestore } from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import { tempDir } from "../../test-fixtures/tempDir.ts";

function fakeBlobstore(): Blobstore & {
  blobs: Map<string, { data: Uint8Array; contentType: string }>;
  failNext(code: "TRANSIENT"): void;
} {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  let pending: "TRANSIENT" | null = null;
  const injected = (): BlobstoreError | null => {
    if (pending === null) return null;
    pending = null;
    return failure("TRANSIENT", "fakeBlobstore: injected TRANSIENT");
  };
  return {
    blobs,
    failNext(code) {
      pending = code;
    },
    async put(key, data, options) {
      const e = injected();
      if (e) return err(e);
      blobs.set(key, { data, contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(key) {
      const e = injected();
      if (e) return err(e);
      return ok(blobs.get(key)?.data ?? null);
    },
    async remove(key) {
      const e = injected();
      if (e) return err(e);
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const e = injected();
      if (e) return err(e);
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      const e = injected();
      if (e) return err(e);
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
}

function deps(blobs: Blobstore, root: string): Deps {
  return {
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
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("backup/blobstore", () => {
  it("backs up a file and restores it into a missing path", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const file = join(dir, "data", "kestrel.db");
    const blobs = fakeBlobstore();
    await writeFile(join(dir, "src.db"), "hello");
    const src = createBackupBlobstore(
      { file: join(dir, "src.db"), key: "backups/kestrel.db", restoreOnStart: true, versions: 0 },
      blobs,
    );
    expect(expectOk(await src.backup())).toEqual({ key: "backups/kestrel.db", size: 5, versions: [] });

    const dst = createBackupBlobstore({ file, key: "backups/kestrel.db", restoreOnStart: true, versions: 0 }, blobs);
    expect(await exists(file)).toBe(false);
    expect(await dst.restoreWhenMissing()).toEqual({ restored: true, key: "backups/kestrel.db", size: 5 });
    expect(await readFile(file, "utf8")).toBe("hello");
  });

  it("restoreWhenMissing leaves an existing file untouched", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const blobs = fakeBlobstore();
    await writeFile(file, "live");
    blobs.blobs.set("backups/db", { data: new TextEncoder().encode("stale"), contentType: "application/octet-stream" });
    blobs.blobs.set(checksumKey("backups/db", "backups/db"), {
      data: checksumDocument(new TextEncoder().encode("stale")),
      contentType: "application/json",
    });
    const b = createBackupBlobstore({ file, key: "backups/db", restoreOnStart: true, versions: 0 }, blobs);
    expect(await b.restoreWhenMissing()).toEqual({ restored: false, key: "backups/db", size: 0 });
    expect(await readFile(file, "utf8")).toBe("live");
  });

  it("restore without a backup answers NOT_FOUND and does nothing", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const b = createBackupBlobstore(
      { file: join(dir, "x.db"), key: "none", restoreOnStart: true, versions: 0 },
      fakeBlobstore(),
    );
    expect(await b.restoreWhenMissing()).toEqual({ restored: false, key: "none", size: 0 });
    const error = expectErr(await b.prepareRestore(), "NOT_FOUND");
    expect(error.message).toMatch(/no backup at none/);
    expect(await exists(join(dir, "x.db"))).toBe(false);
    expect(await exists(restoreMarker(join(dir, "x.db")))).toBe(false);
  });

  it("prepareRestore stages the blob next to the live file and setup swaps it in on the next start", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const blobs = fakeBlobstore();
    blobs.blobs.set("backups/db", {
      data: new TextEncoder().encode("from-backup"),
      contentType: "application/octet-stream",
    });
    blobs.blobs.set(checksumKey("backups/db", "backups/db"), {
      data: checksumDocument(new TextEncoder().encode("from-backup")),
      contentType: "application/json",
    });
    await writeFile(file, "live");
    await writeFile(`${file}-wal`, "wal");
    const b = createBackupBlobstore({ file, key: "backups/db", restoreOnStart: false, versions: 0 }, blobs);

    expect(expectOk(await b.prepareRestore())).toEqual({
      prepared: true,
      key: "backups/db",
      size: 11,
      file: pendingRestoreFile(file),
    });
    expect(await readFile(file, "utf8")).toBe("live");
    expect(await readFile(restoreMarker(file), "utf8")).toBe("backups/db");

    expect(await applyModuleRestore(file, "backup")).toMatchObject({ outcome: "applied", key: "backups/db", size: 11 });
    expect(await readFile(file, "utf8")).toBe("from-backup");
    expect(await exists(`${file}-wal`)).toBe(false);
    expect(await exists(pendingRestoreFile(file))).toBe(false);
    expect(await exists(restoreMarker(file))).toBe(false);
    expect((await applyModuleRestore(file, "backup")).outcome).toBe("none");
  });

  it("a marker without a staged file is dropped instead of applied", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    await writeFile(file, "live");
    await writeFile(restoreMarker(file), "backups/db");
    expect((await applyModuleRestore(file, "backup")).outcome).toBe("none");
    expect(await readFile(file, "utf8")).toBe("live");
    expect(await exists(restoreMarker(file))).toBe(false);
  });

  it("the restore step reports a pending restore and setup applies it", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const blobs = fakeBlobstore();
    blobs.blobs.set("backups/db", {
      data: new TextEncoder().encode("from-backup"),
      contentType: "application/octet-stream",
    });
    blobs.blobs.set(checksumKey("backups/db", "backups/db"), {
      data: checksumDocument(new TextEncoder().encode("from-backup")),
      contentType: "application/json",
    });
    await writeFile(file, "live");
    const instance = await module.setup(
      module.configSchema.parse({
        file,
        source: join(dir, "snapshot.db"),
        key: "backups/db",
        restoreOnStart: true,
        versions: 0,
      }),
      deps(blobs, dir),
    );
    const restore = module.steps!(instance).restore;

    const result = expectOk(await restore(createContext({ trigger: { kind: "http", name: "t" }, payload: {} })));
    expect(result.result).toEqual({
      key: "backups/db",
      size: 11,
      file: pendingRestoreFile(file),
      pending: true,
      appliedOnRestart: true,
    });
    expect(await readFile(file, "utf8")).toBe("live");

    await module.setup(
      module.configSchema.parse({
        file,
        source: join(dir, "snapshot.db"),
        key: "backups/db",
        restoreOnStart: true,
        versions: 0,
      }),
      deps(blobs, dir),
    );
    expect(await readFile(file, "utf8")).toBe("from-backup");
  });

  it("keeps timestamped versions, prunes old ones and restores a chosen version", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const file = join(dir, "db");
    const blobs = fakeBlobstore();
    let t = Date.UTC(2026, 0, 1);
    const b = createBackupBlobstore({ file, key: "backups/db", restoreOnStart: true, versions: 2 }, blobs, () => t);
    for (const content of ["v1", "v2", "v3"]) {
      await writeFile(file, content);
      expectOk(await b.backup());
      t += 60_000;
    }
    const versions = expectOk(await b.versions());
    expect(versions).toEqual([
      versionKey("backups/db", Date.UTC(2026, 0, 1) + 120_000),
      versionKey("backups/db", Date.UTC(2026, 0, 1) + 60_000),
    ]);
    expect(blobs.blobs.size).toBe(6);
    expect(expectOk(await b.prepareRestore(versions[1]))).toMatchObject({ prepared: true, key: versions[1], size: 2 });
    expect(await applyModuleRestore(file, "backup")).toMatchObject({ key: versions[1] });
    expect(await readFile(file, "utf8")).toBe("v2");
    expectOk(await b.prepareRestore());
    await applyModuleRestore(file, "backup");
    expect(await readFile(file, "utf8")).toBe("v3");
    await expect(b.prepareRestore("media/some-upload.png")).rejects.toThrow(/not a backup of/);
  });

  it("two boots keep their own key; the first instance's restore step still accepts its own key after a second boot with a different key", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const blobsA = fakeBlobstore();
    const first = await module.setup(
      module.configSchema.parse({
        file: join(dir, "a.db"),
        source: join(dir, "snapshot.db"),
        key: "backups/a",
        restoreOnStart: false,
        versions: 0,
      }),
      deps(blobsA, dir),
    );
    await module.setup(
      module.configSchema.parse({
        file: join(dir, "b.db"),
        source: join(dir, "snapshot.db"),
        key: "backups/b",
        restoreOnStart: false,
        versions: 0,
      }),
      deps(fakeBlobstore(), dir),
    );
    await writeFile(join(dir, "src.db"), "hello");
    expectOk(
      await createBackupBlobstore(
        { file: join(dir, "src.db"), key: "backups/a", restoreOnStart: false, versions: 0 },
        blobsA,
      ).backup(),
    );
    const restore = module.steps!(first).restore;
    const result = expectOk(
      await restore(createContext({ trigger: { kind: "http", name: "t" }, payload: { key: "backups/a" } })),
    );
    expect(result.result).toMatchObject({ key: "backups/a", pending: true, appliedOnRestart: true });
  });

  it("an unknown backup version is a VALIDATION failure", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const blobs = fakeBlobstore();
    const instance = await module.setup(
      module.configSchema.parse({
        file,
        source: join(dir, "snapshot.db"),
        key: "backups/db",
        restoreOnStart: false,
        versions: 0,
      }),
      deps(blobs, dir),
    );
    const restore = module.steps!(instance).restore;
    const error = expectErr(
      await restore(createContext({ trigger: { kind: "http", name: "t" }, payload: { key: "backups/db.nope" } })),
      "VALIDATION",
    );
    expect(error.message).toMatch(/unknown backup version/);
  });

  it("a transient blobstore failure surfaces as a retryable 503 from backup.run", async () => {
    const dir = tempDir("kestrel-backup-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    await writeFile(file, "hello");
    await writeFile(join(dir, "snapshot.db"), "hello");
    const blobs = fakeBlobstore();
    const instance = await module.setup(
      module.configSchema.parse({
        file,
        source: join(dir, "snapshot.db"),
        key: "backups/db",
        restoreOnStart: false,
        versions: 0,
      }),
      deps(blobs, dir),
    );
    const run = module.steps!(instance).run;
    blobs.failNext("TRANSIENT");
    const error = expectErr(
      await run(createContext({ trigger: { kind: "http", name: "t" }, payload: {} })),
      "TRANSIENT",
    );
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
  });
});

describe("backup/blobstore without a snapshot source", () => {
  async function workspace(): Promise<{ dir: string; file: string; blobs: ReturnType<typeof fakeBlobstore> }> {
    const dir = tempDir("kestrel-backup-wal-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    await writeFile(file, "main");
    return { dir, file, blobs: fakeBlobstore() };
  }

  it("refuses with INTERNAL, naming the snapshot step as the fix, and uploads nothing while the -wal file holds data", async () => {
    const { file, blobs } = await workspace();
    await writeFile(`${file}-wal`, "frames");
    const backup = createBackupBlobstore({ file, key: "backups/db", restoreOnStart: false, versions: 2 }, blobs);
    const error = expectErr(await backup.backup(), "INTERNAL");
    expect(error.status).toBe(500);
    expect(error.retryable).toBe(false);
    expect(errorData(error).cause).toContain(`${file}-wal`);
    expect(error.hint).toContain("persistence.snapshot:<path>");
    expect(error.hint).toContain("`source`");
    expect(blobs.blobs.size).toBe(0);
  });

  it("refuses the same way when source names the file itself", async () => {
    const { file, blobs } = await workspace();
    await writeFile(`${file}-wal`, "frames");
    const backup = createBackupBlobstore(
      { file, source: file, key: "backups/db", restoreOnStart: false, versions: 0 },
      blobs,
    );
    expectErr(await backup.backup(), "INTERNAL");
    expect(blobs.blobs.size).toBe(0);
  });

  it("uploads the file when its -wal file is missing or empty", async () => {
    const { file, blobs } = await workspace();
    const backup = createBackupBlobstore({ file, key: "backups/db", restoreOnStart: false, versions: 0 }, blobs);
    expect(expectOk(await backup.backup())).toMatchObject({ key: "backups/db", size: 4 });
    await writeFile(`${file}-wal`, "");
    expect(expectOk(await backup.backup())).toMatchObject({ key: "backups/db", size: 4 });
  });

  it("uploads the source and ignores a -wal file next to the database", async () => {
    const { dir, file, blobs } = await workspace();
    await writeFile(`${file}-wal`, "frames");
    await writeFile(join(dir, "snapshot.db"), "snapshot");
    const backup = createBackupBlobstore(
      { file, source: join(dir, "snapshot.db"), key: "backups/db", restoreOnStart: false, versions: 0 },
      blobs,
    );
    expect(expectOk(await backup.backup())).toMatchObject({ key: "backups/db", size: 8 });
    expect(new TextDecoder().decode(blobs.blobs.get("backups/db")?.data)).toBe("snapshot");
  });

  it("answers TRANSIENT with the reason, and uploads nothing, when the -wal file cannot be checked", async () => {
    const { dir, blobs } = await workspace();
    await writeFile(join(dir, "plain"), "not a directory");
    const file = join(dir, "plain", "kestrel.db");
    const backup = createBackupBlobstore({ file, key: "backups/db", restoreOnStart: false, versions: 2 }, blobs);
    const error = expectErr(await backup.backup(), "TRANSIENT");
    expect(error).toMatchObject({ retryable: false, details: { reason: "storage-missing" } });
    expect(errorData(error).cause).toMatch(/ENOTDIR/);
    expect(errorData(error).cause).toContain(`${file}-wal`);
    expect(blobs.blobs.size).toBe(0);
  });

  it("answers INTERNAL, with the file and the error code for the log, and uploads nothing, when the source is no file", async () => {
    const { dir, file, blobs } = await workspace();
    const backup = createBackupBlobstore(
      { file, source: dir, key: "backups/db", restoreOnStart: false, versions: 2 },
      blobs,
    );
    const error = expectErr(await backup.backup(), "INTERNAL");
    expect(errorData(error).cause).toContain(`read ${dir}`);
    expect(errorData(error).cause).toContain("EISDIR");
    expect(blobs.blobs.size).toBe(0);
    const missing = createBackupBlobstore(
      { file, source: join(dir, "missing.db"), key: "backups/db", restoreOnStart: false, versions: 2 },
      blobs,
    );
    const absent = expectErr(await missing.backup(), "INTERNAL");
    expect(absent.details).toEqual({ reason: "source-missing" });
    expect(errorData(absent).cause).toContain(join(dir, "missing.db"));
  });
});
