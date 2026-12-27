import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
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
import {
  backupTime,
  checksumKey,
  createBackupBlobstore,
  exists,
  pendingRestoreFile,
  restoreMarker,
  versionKey,
} from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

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
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
}

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function workDir(): Promise<string> {
  const dir = tempDir("kestrel-backup-checksum-");
  dirs.push(dir);
  return dir;
}

const checksumOf = (data: Uint8Array): unknown => ({
  sha256: createHash("sha256").update(data).digest("hex"),
  size: data.byteLength,
});
const readJson = (data: Uint8Array | undefined): unknown =>
  data === undefined ? undefined : JSON.parse(new TextDecoder().decode(data));

describe("backup/blobstore checksums", () => {
  it("writes a checksum next to the backup and each version, outside the keys versions() lists", async () => {
    const dir = await workDir();
    await writeFile(join(dir, "src.db"), "hello");
    const blobs = store();
    let clock = Date.UTC(2026, 0, 1);
    const backup = createBackupBlobstore(
      { file: join(dir, "src.db"), key: KEY, restoreOnStart: false, versions: 3 },
      blobs,
      () => clock++,
    );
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
    const backup = createBackupBlobstore(
      { file: join(dir, "src.db"), key: KEY, restoreOnStart: false, versions: 2 },
      blobs,
      () => (clock += 1000),
    );
    for (let i = 0; i < 4; i++) expectOk(await backup.backup());
    const kept = expectOk(await backup.versions());
    expect(kept).toHaveLength(2);
    expect([...blobs.blobs.keys()].sort()).toEqual(
      [KEY, checksumKey(KEY, KEY), ...kept.map((version) => checksumKey(KEY, version)), ...kept].sort(),
    );
  });

  it("neither lists nor removes a file of somebody else whose name begins with the key, and keeps as many versions", async () => {
    const dir = await workDir();
    await writeFile(join(dir, "src.db"), "hello");
    const blobs = store();
    const foreign = [`${KEY}.old`, `${KEY}.0-notes`, `${KEY}.2026-01-01`, `${KEY}.2026-01-01T00-00-00-000Z.txt`];
    for (const key of foreign) blobs.blobs.set(key, encode("theirs"));
    const start = Date.UTC(2026, 0, 1);
    let clock = start;
    const backup = createBackupBlobstore(
      { file: join(dir, "src.db"), key: KEY, restoreOnStart: false, versions: 2 },
      blobs,
      () => (clock += 1000),
    );
    for (let i = 0; i < 4; i++) expectOk(await backup.backup());
    expect(expectOk(await backup.versions())).toEqual([versionKey(KEY, start + 4000), versionKey(KEY, start + 3000)]);
    expect(await backupTime(blobs, KEY)).toBe("2026-01-01T00:00:04.000Z");
    expect(foreign.filter((key) => !blobs.blobs.has(key))).toEqual([]);
  });

  it("refuses to restore a missing file from a backup that does not match its checksum and leaves no file", async () => {
    const dir = await workDir();
    await writeFile(join(dir, "src.db"), "hello");
    const blobs = store();
    expectOk(
      await createBackupBlobstore(
        { file: join(dir, "src.db"), key: KEY, restoreOnStart: true, versions: 0 },
        blobs,
      ).backup(),
    );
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
    const backup = createBackupBlobstore({ file, key: KEY, restoreOnStart: false, versions: 2 }, blobs, () =>
      Date.UTC(2026, 0, 1),
    );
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
    const racing: Blobstore = {
      ...blobs,
      get: async (key) => (key === KEY && reads++ === 0 ? ok(encode("older")) : blobs.get(key)),
    };
    const error = expectErr(
      await createBackupBlobstore({ file, key: KEY, restoreOnStart: false, versions: 0 }, racing).prepareRestore(),
      "TRANSIENT",
    );
    expect(error.message).toContain("changed while it was read");
    expect(reads).toBe(2);
    expect(await exists(pendingRestoreFile(file))).toBe(false);
  });

  it("refuses a checksum it cannot read", async () => {
    const dir = await workDir();
    const blobs = store();
    blobs.blobs.set(KEY, encode("hello"));
    blobs.blobs.set(checksumKey(KEY, KEY), encode("{"));
    const restore = createBackupBlobstore(
      { file: join(dir, "kestrel.db"), key: KEY, restoreOnStart: true, versions: 0 },
      blobs,
    );
    await expect(restore.restoreWhenMissing()).rejects.toThrow(`${KEY}-sha256, the checksum of ${KEY}, cannot be read`);
    expect(await exists(join(dir, "kestrel.db"))).toBe(false);
  });

  it("refuses to restore a missing file from a backup without a checksum, as a release before 6.1 wrote it, and leaves no file", async () => {
    const dir = await workDir();
    const blobs = store();
    blobs.blobs.set(KEY, encode("legacy"));
    const file = join(dir, "kestrel.db");
    const restore = createBackupBlobstore({ file, key: KEY, restoreOnStart: true, versions: 0 }, blobs);
    await expect(restore.restoreWhenMissing()).rejects.toThrow(
      `${KEY} has no checksum ${KEY}-sha256, so it is not restored`,
    );
    expect(await exists(file)).toBe(false);
  });

  it("refuses to stage a version without a checksum with CONFLICT, writing neither the staged file nor the marker", async () => {
    const dir = await workDir();
    const blobs = store();
    const version = versionKey(KEY, Date.UTC(2026, 0, 1));
    blobs.blobs.set(version, encode("legacy"));
    const file = join(dir, "kestrel.db");
    const error = expectErr(
      await createBackupBlobstore({ file, key: KEY, restoreOnStart: false, versions: 1 }, blobs).prepareRestore(
        version,
      ),
      "CONFLICT",
    );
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
        if (key === checksumKey(KEY, KEY) && sums.push(key) === 2)
          blobs.blobs.set(key, encode(JSON.stringify(checksumOf(encode("hello")))));
        return blobs.get(key);
      },
    };
    const file = join(dir, "kestrel.db");
    expect(
      await createBackupBlobstore({ file, key: KEY, restoreOnStart: true, versions: 0 }, late).restoreWhenMissing(),
    ).toEqual({ restored: true, key: KEY, size: 5 });
    expect(sums).toHaveLength(2);
  });

  it("leaves a backup whose checksum upload failed with the checksum of the backup before, restores it through its newest version, and without versions refuses it until the next backup", async () => {
    const dir = await workDir();
    const source = join(dir, "src.db");
    for (const versions of [1, 0]) {
      await writeFile(source, "first");
      const blobs = store();
      let clock = Date.UTC(2026, 0, 1);
      const backup = createBackupBlobstore(
        { file: source, key: KEY, restoreOnStart: false, versions },
        blobs,
        () => (clock += 1000),
      );
      expectOk(await backup.backup());
      await writeFile(source, "second");
      blobs.failPut(checksumKey(KEY, KEY));
      expectErr(await backup.backup(), "TRANSIENT");
      expect(new TextDecoder().decode(blobs.blobs.get(KEY))).toBe("second");
      expect(readJson(blobs.blobs.get(checksumKey(KEY, KEY)))).toEqual(checksumOf(encode("first")));
      const file = join(dir, `restored-${versions}.db`);
      const restore = createBackupBlobstore({ file, key: KEY, restoreOnStart: true, versions }, blobs);
      if (versions === 0) {
        await expect(restore.restoreWhenMissing()).rejects.toThrow(`${KEY} does not match its checksum`);
        expect(await exists(file)).toBe(false);
        expectOk(await backup.backup());
      }
      expect(await restore.restoreWhenMissing()).toEqual({ restored: true, key: KEY, size: 6 });
      expect(await readFile(file, "utf8")).toBe("second");
    }
  });

  it("names, when the start refuses the backup, a copy of the newest version that matches its checksum and nothing that needs a running app", async () => {
    const dir = await workDir();
    const blobs = store();
    blobs.blobs.set(KEY, encode("legacy"));
    const restore = createBackupBlobstore(
      { file: join(dir, "kestrel.db"), key: KEY, restoreOnStart: true, versions: 2 },
      blobs,
    );
    const error = await restore.restoreWhenMissing().then(
      () => null,
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );
    expect(error).toContain(
      `copy the newest version ${KEY}.<time> that matches its checksum over ${KEY}, and its checksum ${KEY}-sha256.<time> over ${KEY}-sha256`,
    );
    expect(error).not.toContain("run backup.run again");
    const staged = expectErr(await restore.prepareRestore(), "CONFLICT");
    expect(staged.message).toContain("run backup.run again");
  });

  it("names, without versions, a repair of the backup in the store and warns that a backup run from an empty database replaces it", async () => {
    const dir = await workDir();
    const blobs = store();
    blobs.blobs.set(KEY, encode("second"));
    blobs.blobs.set(checksumKey(KEY, KEY), encode(JSON.stringify(checksumOf(encode("first")))));
    const restore = createBackupBlobstore(
      { file: join(dir, "kestrel.db"), key: KEY, restoreOnStart: true, versions: 0 },
      blobs,
    );
    const error = await restore.restoreWhenMissing().then(
      () => null,
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );
    expect(error).toContain("integrity_check");
    expect(error).toContain(`over ${KEY}-sha256`);
    expect(error).toContain("replaces the only backup");
    expect(error).not.toContain("newest version");
    expect(error).not.toContain("until the next");
    expect(await exists(join(dir, "kestrel.db"))).toBe(false);
  });

  it("checks the restore of a backup this release wrote", async () => {
    const dir = await workDir();
    await writeFile(join(dir, "src.db"), "hello");
    const blobs = store();
    expectOk(
      await createBackupBlobstore(
        { file: join(dir, "src.db"), key: KEY, restoreOnStart: true, versions: 0 },
        blobs,
      ).backup(),
    );
    const restore = createBackupBlobstore(
      { file: join(dir, "kestrel.db"), key: KEY, restoreOnStart: true, versions: 0 },
      blobs,
    );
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
    await expect(
      module.setup(
        configSchema.parse({ file: join(dir, "kestrel.db"), key: KEY, source: join(dir, "snapshot.db") }),
        deps,
      ),
    ).rejects.toThrow(`${KEY} has no checksum`);
    expect(await exists(join(dir, "kestrel.db"))).toBe(false);
    expect(warnings.filter((message) => message.includes("no checksum"))).toEqual([]);
  });

  describe("a backup that stops after each store operation in turn", () => {
    function stopping(inner: Blobstore, after: number): Blobstore & { operations: () => number } {
      let done = 0;
      const stopped = (): boolean => {
        if (done >= after) return true;
        done += 1;
        return false;
      };
      const refused = err(failure("TRANSIENT", "the process stopped"));
      return {
        operations: () => done,
        put: async (key, data, options) => (stopped() ? refused : inner.put(key, data, options)),
        get: (key) => inner.get(key),
        remove: async (key) => (stopped() ? refused : inner.remove(key)),
        move: async (from, to) => (stopped() ? refused : inner.move(from, to)),
        list: async (prefix) => (stopped() ? refused : inner.list(prefix)),
      };
    }

    for (const versions of [2, 0]) {
      it(`restores the previous or the new bytes into a missing file, never unchecked ones, with versions: ${versions}`, async () => {
        const dir = await workDir();
        const source = join(dir, "src.db");
        let clock = Date.UTC(2026, 0, 1);
        const seeded = async (): Promise<ReturnType<typeof store>> => {
          const blobs = store();
          for (const text of ["zero", "first"]) {
            await writeFile(source, text);
            expectOk(
              await createBackupBlobstore(
                { file: source, key: KEY, restoreOnStart: false, versions },
                blobs,
                () => (clock += 1000),
              ).backup(),
            );
          }
          await writeFile(source, "second");
          return blobs;
        };
        const full = stopping(await seeded(), Number.POSITIVE_INFINITY);
        expectOk(
          await createBackupBlobstore(
            { file: source, key: KEY, restoreOnStart: false, versions },
            full,
            () => (clock += 1000),
          ).backup(),
        );
        const operations = full.operations();
        expect(operations).toBeGreaterThan(versions === 0 ? 2 : 4);
        const outcomes = new Set<string>();
        for (let after = 0; after <= operations; after++) {
          const blobs = await seeded();
          const run = await createBackupBlobstore(
            { file: source, key: KEY, restoreOnStart: false, versions },
            stopping(blobs, after),
            () => (clock += 1000),
          ).backup();
          if (after < operations) expectErr(run, "TRANSIENT");
          const file = join(dir, `restored-${versions}-${after}.db`);
          const restored = await createBackupBlobstore({ file, key: KEY, restoreOnStart: true, versions }, blobs)
            .restoreWhenMissing()
            .then(
              async () => readFile(file, "utf8"),
              (cause: unknown) => {
                expect(cause instanceof Error ? cause.message : "").toContain(
                  versions === 0 ? "With versions: 0 no version" : "To start, copy the newest version",
                );
                return "refused";
              },
            );
          if (restored === "refused") expect(await exists(file)).toBe(false);
          outcomes.add(restored);
        }
        expect([...outcomes].sort()).toEqual(versions === 0 ? ["first", "refused", "second"] : ["first", "second"]);
      });
    }

    it("lets a restore that runs during a backup that keeps versions restore the previous or the new bytes, or answer TRANSIENT", async () => {
      const dir = await workDir();
      const source = join(dir, "src.db");
      let clock = Date.UTC(2026, 0, 1);
      const outcomes = new Set<string>();
      for (const versions of [1, 2]) {
        for (let pauseBackup = 0; pauseBackup <= 8; pauseBackup++) {
          for (let pauseRestore = 0; pauseRestore <= 8; pauseRestore++) {
            const blobs = store();
            await writeFile(source, "first");
            expectOk(
              await createBackupBlobstore(
                { file: source, key: KEY, restoreOnStart: false, versions },
                blobs,
                () => (clock += 1000),
              ).backup(),
            );
            await writeFile(source, "second");
            const backupGate = paused(blobs, pauseBackup);
            const restoreGate = paused(blobs, pauseRestore);
            const backup = createBackupBlobstore(
              { file: source, key: KEY, restoreOnStart: false, versions },
              backupGate.store,
              () => (clock += 1000),
            ).backup();
            await Promise.race([backupGate.reached, backup]);
            const file = join(dir, `live-${versions}-${pauseBackup}-${pauseRestore}.db`);
            const restore = createBackupBlobstore(
              { file, key: KEY, restoreOnStart: false, versions },
              restoreGate.store,
            ).prepareRestore();
            await Promise.race([restoreGate.reached, restore]);
            backupGate.resume();
            expectOk(await backup);
            restoreGate.resume();
            const result = await restore;
            if (result.ok) {
              const staged = await readFile(pendingRestoreFile(file), "utf8");
              expect(["first", "second"]).toContain(staged);
              outcomes.add(staged);
            } else {
              expect(result.error.code, result.error.message).toBe("TRANSIENT");
              outcomes.add("TRANSIENT");
            }
          }
        }
      }
      expect(outcomes.has("first")).toBe(true);
      expect(outcomes.has("second")).toBe(true);
    });
  });
});

function paused(inner: Blobstore, after: number): { store: Blobstore; reached: Promise<void>; resume: () => void } {
  let done = 0;
  let reach = (): void => {};
  let resume = (): void => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const gate = async <T>(run: () => Promise<T>): Promise<T> => {
    if (done === after) {
      reach();
      await resumed;
    }
    done += 1;
    return run();
  };
  return {
    reached,
    resume,
    store: {
      put: (key, data, options) => gate(() => inner.put(key, data, options)),
      get: (key) => gate(() => inner.get(key)),
      remove: (key) => gate(() => inner.remove(key)),
      move: (from, to) => gate(() => inner.move(from, to)),
      list: (prefix) => gate(() => inner.list(prefix)),
    },
  };
}
