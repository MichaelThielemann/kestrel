import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { checksumKey, createBackupBlobstore, exists, pendingRestoreFile, restoreMarker, versionKey } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const KEY = "backups/kestrel.db";
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function store(): Blobstore & { blobs: Map<string, Uint8Array>; failPut(key: string): void } {
  const blobs = new Map<string, Uint8Array>();
  const failing = new Set<string>();
  return {
    blobs,
    failPut(key) {
      failing.add(key);
    },
    async put(key, data) {
      if (failing.delete(key)) return err(failure("TRANSIENT", `injected failure of put ${key}`));
      blobs.set(key, data);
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
      return err(failure("TRANSIENT", "not needed"));
    },
    async list(prefix) {
      return ok([...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })));
    },
  };
}

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function workDir(): Promise<string> {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "kestrel-backup-checksum-"));
  dirs.push(dir);
  return dir;
}

const checksumOf = (data: Uint8Array): unknown => ({ sha256: createHash("sha256").update(data).digest("hex"), size: data.byteLength });
const readJson = (data: Uint8Array | undefined): unknown => (data === undefined ? undefined : JSON.parse(new TextDecoder().decode(data)));

describe("backup/blobstore checksums", () => {
  it("writes a checksum next to the backup and each version, outside the keys versions() lists", async () => {
    const dir = await workDir();
    await writeFile(join(dir, "src.db"), "hello");
    const blobs = store();
    let clock = Date.UTC(2026, 0, 1);
    const backup = createBackupBlobstore({ file: join(dir, "src.db"), key: KEY, restoreOnStart: false, versions: 3 }, blobs, () => clock++);
    const result = expectOk(await backup.backup());
    const version = versionKey(KEY, Date.UTC(2026, 0, 1));
    expect(result.versions).toEqual([version]);
    expect(checksumKey(KEY, KEY)).toBe(`${KEY}-sha256`);
    expect(checksumKey(KEY, version)).toBe(`${KEY}-sha256${version.slice(KEY.length)}`);
    expect(readJson(blobs.blobs.get(checksumKey(KEY, KEY)))).toEqual(checksumOf(encode("hello")));
    expect(readJson(blobs.blobs.get(checksumKey(KEY, version)))).toEqual(checksumOf(encode("hello")));
    expect(expectOk(await backup.versions())).toEqual([version]);
  });

  it("removes the checksum of every version the rotation removes", async () => {
    const dir = await workDir();
    await writeFile(join(dir, "src.db"), "hello");
    const blobs = store();
    let clock = Date.UTC(2026, 0, 1);
    const backup = createBackupBlobstore({ file: join(dir, "src.db"), key: KEY, restoreOnStart: false, versions: 2 }, blobs, () => (clock += 1000));
    for (let i = 0; i < 4; i++) expectOk(await backup.backup());
    const kept = expectOk(await backup.versions());
    expect(kept).toHaveLength(2);
    expect([...blobs.blobs.keys()].sort()).toEqual([KEY, checksumKey(KEY, KEY), ...kept.map((version) => checksumKey(KEY, version)), ...kept].sort());
  });

  it("refuses to restore a missing file from a backup that does not match its checksum and leaves no file", async () => {
    const dir = await workDir();
    await writeFile(join(dir, "src.db"), "hello");
    const blobs = store();
    expectOk(await createBackupBlobstore({ file: join(dir, "src.db"), key: KEY, restoreOnStart: true, versions: 0 }, blobs).backup());
    blobs.blobs.set(KEY, encode("hellx"));
    const file = join(dir, "data", "kestrel.db");
    const restore = createBackupBlobstore({ file, key: KEY, restoreOnStart: true, versions: 0 }, blobs);
    await expect(restore.restoreWhenMissing()).rejects.toThrow(`${KEY} does not match its checksum ${KEY}-sha256`);
    expect(await exists(file)).toBe(false);
    expect(await exists(`${file}.part`)).toBe(false);
  });

  it("refuses to stage a version that does not match its checksum, writing neither the staged file nor the marker", async () => {
    const dir = await workDir();
    const file = join(dir, "kestrel.db");
    await writeFile(file, "live");
    const blobs = store();
    const backup = createBackupBlobstore({ file, key: KEY, restoreOnStart: false, versions: 2 }, blobs, () => Date.UTC(2026, 0, 1));
    expectOk(await backup.backup());
    const version = versionKey(KEY, Date.UTC(2026, 0, 1));
    blobs.blobs.set(version, encode("liv"));
    const error = expectErr(await backup.prepareRestore(version), "CONFLICT");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(`${version} does not match its checksum`);
    expect(error.details).toEqual({ key: version, checksumKey: checksumKey(KEY, version) });
    expect(await exists(pendingRestoreFile(file))).toBe(false);
    expect(await exists(restoreMarker(file))).toBe(false);
    expect(await readFile(file, "utf8")).toBe("live");
  });

  it("answers TRANSIENT, and stages nothing, when the backup read first does not match but the backup and checksum read again do", async () => {
    const dir = await workDir();
    const file = join(dir, "kestrel.db");
    await writeFile(file, "live");
    const blobs = store();
    const backup = createBackupBlobstore({ file, key: KEY, restoreOnStart: false, versions: 0 }, blobs);
    await writeFile(file, "newer");
    expectOk(await backup.backup());
    await writeFile(file, "live");
    let reads = 0;
    const racing: Blobstore = { ...blobs, get: async (key) => (key === KEY && reads++ === 0 ? ok(encode("older")) : blobs.get(key)) };
    const error = expectErr(await createBackupBlobstore({ file, key: KEY, restoreOnStart: false, versions: 0 }, racing).prepareRestore(), "TRANSIENT");
    expect(error.message).toContain("changed while it was read");
    expect(reads).toBe(2);
    expect(await exists(pendingRestoreFile(file))).toBe(false);
  });

  it("refuses a checksum it cannot read", async () => {
    const dir = await workDir();
    const blobs = store();
    blobs.blobs.set(KEY, encode("hello"));
    blobs.blobs.set(checksumKey(KEY, KEY), encode("{"));
    const restore = createBackupBlobstore({ file: join(dir, "kestrel.db"), key: KEY, restoreOnStart: true, versions: 0 }, blobs);
    await expect(restore.restoreWhenMissing()).rejects.toThrow(`${KEY}-sha256, the checksum of ${KEY}, cannot be read`);
    expect(await exists(join(dir, "kestrel.db"))).toBe(false);
  });

  it("refuses to restore a missing file from a backup without a checksum, as a release before 6.1 wrote it, and leaves no file", async () => {
    const dir = await workDir();
    const blobs = store();
    blobs.blobs.set(KEY, encode("legacy"));
    const file = join(dir, "kestrel.db");
    const restore = createBackupBlobstore({ file, key: KEY, restoreOnStart: true, versions: 0 }, blobs);
    await expect(restore.restoreWhenMissing()).rejects.toThrow(`${KEY} has no checksum ${KEY}-sha256, so it is not restored`);
    expect(await exists(file)).toBe(false);
  });

  it("refuses to stage a version without a checksum with CONFLICT, writing neither the staged file nor the marker", async () => {
    const dir = await workDir();
    const blobs = store();
    const version = versionKey(KEY, Date.UTC(2026, 0, 1));
    blobs.blobs.set(version, encode("legacy"));
    const file = join(dir, "kestrel.db");
    const error = expectErr(await createBackupBlobstore({ file, key: KEY, restoreOnStart: false, versions: 1 }, blobs).prepareRestore(version), "CONFLICT");
    expect(error.retryable).toBe(false);
    expect(error.details).toEqual({ key: version, checksumKey: checksumKey(KEY, version), missing: true });
    expect(await exists(pendingRestoreFile(file))).toBe(false);
    expect(await exists(restoreMarker(file))).toBe(false);
  });

  it("restores a backup whose checksum appears between its first and second read", async () => {
    const dir = await workDir();
    const blobs = store();
    blobs.blobs.set(KEY, encode("hello"));
    const sums: string[] = [];
    const late: Blobstore = {
      ...blobs,
      get: async (key) => {
        if (key === checksumKey(KEY, KEY) && sums.push(key) === 2) blobs.blobs.set(key, encode(JSON.stringify(checksumOf(encode("hello")))));
        return blobs.get(key);
      },
    };
    const file = join(dir, "kestrel.db");
    expect(await createBackupBlobstore({ file, key: KEY, restoreOnStart: true, versions: 0 }, late).restoreWhenMissing()).toEqual({ restored: true, key: KEY, size: 5 });
    expect(sums).toHaveLength(2);
  });

  it("leaves a backup whose checksum upload failed without a checksum, never with the one of the backup before, and refuses to restore it", async () => {
    const dir = await workDir();
    const source = join(dir, "src.db");
    await writeFile(source, "first");
    const blobs = store();
    const backup = createBackupBlobstore({ file: source, key: KEY, restoreOnStart: false, versions: 0 }, blobs);
    expectOk(await backup.backup());
    await writeFile(source, "second");
    blobs.failPut(checksumKey(KEY, KEY));
    expectErr(await backup.backup(), "TRANSIENT");
    expect(new TextDecoder().decode(blobs.blobs.get(KEY))).toBe("second");
    expect(blobs.blobs.has(checksumKey(KEY, KEY))).toBe(false);
    const file = join(dir, "restored.db");
    const restore = createBackupBlobstore({ file, key: KEY, restoreOnStart: true, versions: 0 }, blobs);
    await expect(restore.restoreWhenMissing()).rejects.toThrow(`${KEY} has no checksum`);
    expect(await exists(file)).toBe(false);
    expectOk(await backup.backup());
    expect(await restore.restoreWhenMissing()).toEqual({ restored: true, key: KEY, size: 6 });
    expect(await readFile(file, "utf8")).toBe("second");
  });

  it("checks the restore of a backup this release wrote", async () => {
    const dir = await workDir();
    await writeFile(join(dir, "src.db"), "hello");
    const blobs = store();
    expectOk(await createBackupBlobstore({ file: join(dir, "src.db"), key: KEY, restoreOnStart: true, versions: 0 }, blobs).backup());
    const restore = createBackupBlobstore({ file: join(dir, "kestrel.db"), key: KEY, restoreOnStart: true, versions: 0 }, blobs);
    expect(await restore.restoreWhenMissing()).toEqual({ restored: true, key: KEY, size: 5 });
  });

  it("fails the start, leaving no file, when the backup of the missing file has no checksum", async () => {
    const dir = await workDir();
    const blobs = store();
    blobs.blobs.set(KEY, encode("legacy"));
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (message) => warnings.push(message) };
    const deps: Deps = {
      get: <T>(contract: Contract<T>): T => {
        if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
        return boundaryCast<T>(blobs, "host");
      },
      find: <T>(): T | undefined => undefined,
      logger,
      root: dir,
      eventTriggers: [],
    };
    await expect(module.setup(configSchema.parse({ file: join(dir, "kestrel.db"), key: KEY, source: join(dir, "snapshot.db") }), deps)).rejects.toThrow(`${KEY} has no checksum`);
    expect(await exists(join(dir, "kestrel.db"))).toBe(false);
    expect(warnings.filter((message) => message.includes("no checksum"))).toEqual([]);
  });
});
