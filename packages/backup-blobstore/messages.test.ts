import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createBackupBlobstore, type Config } from "./impl.ts";
import { checkSkippedRestore } from "./restoreFreshness.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const KEY = "backups/db";
const DENIED_FIX = "give the server's account or access key the right to read, write, list and delete there";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    chmodSync(join(dir, "data"), 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

function memory() {
  const stored = new Map<string, Uint8Array>();
  const state: { refusal: BlobstoreError | null } = { refusal: null };
  const blobs: Blobstore = {
    async put(key, data) {
      stored.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) => (state.refusal === null ? ok(stored.get(key) ?? null) : err(state.refusal)),
    remove: async (key) => {
      stored.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) =>
      state.refusal === null
        ? ok(
            [...stored]
              .filter(([key]) => key.startsWith(prefix))
              .map(([key, data]) => ({ key, size: data.byteLength })),
          )
        : err(state.refusal),
  };
  return { blobs, stored, state };
}

function setup(config: Partial<Config> = {}) {
  const dir = tempDir("kestrel-backup-say-");
  dirs.push(dir);
  const data = join(dir, "data");
  mkdirSync(data);
  const file = join(data, "kestrel.db");
  const store = memory();
  const full = { file, key: KEY, restoreOnStart: false, versions: 1, ...config };
  return { dir, data, file, config: full, backup: createBackupBlobstore(full, store.blobs), ...store };
}

function expectNoPath(error: KestrelError, dir: string): void {
  expect(JSON.stringify([error.message, error.details ?? {}])).not.toContain(dir);
  expect(errorData(error).cause).toContain(dir);
}

const asUser = describe.skipIf(process.platform === "win32" || process.getuid?.() === 0);

describe("backup/blobstore: what backup() answers", () => {
  it("says why the file alone is no backup, with the fix and the path for the log", async () => {
    const run = setup();
    writeFileSync(run.file, "main");
    writeFileSync(`${run.file}-wal`, "frames");
    const failed = expectErr(await run.backup.backup(), "INTERNAL");
    expect(failed).toMatchObject({
      message:
        "backup/blobstore: the write-ahead log beside the database holds 6 bytes, so the file alone is not a consistent copy and nothing was uploaded",
      details: { walBytes: 6 },
      hint: "set `source` to a snapshot written by `persistence.snapshot:<path>` before `backup.run`",
    });
    expectNoPath(failed, run.dir);
    expect(run.stored.size).toBe(0);
  });

  it("says that there is no file to back up", async () => {
    const run = setup();
    const named = createBackupBlobstore({ ...run.config, source: join(run.dir, "missing.db") }, run.blobs);
    for (const [backup, hint] of [
      [run.backup, "check the setting `file`"],
      [named, "run `persistence.snapshot:<path>` with the path of `source` before `backup.run`"],
    ] as const) {
      const failed = expectErr(await backup.backup(), "INTERNAL");
      expect(failed).toMatchObject({
        message: "backup/blobstore: there is no file to back up, so nothing was uploaded",
        details: { reason: "source-missing" },
        hint,
      });
      expectNoPath(failed, run.dir);
    }
    expect(run.stored.size).toBe(0);
  });

  it("stays INTERNAL without a path when the storage does not name a cause", async () => {
    const run = setup();
    const failed = expectErr(
      await createBackupBlobstore({ ...run.config, source: run.dir }, run.blobs).backup(),
      "INTERNAL",
    );
    expect(failed.message).toBe("backup/blobstore: could not read the file to back up, so nothing was uploaded");
    expect(errorData(failed).cause).toContain("EISDIR");
    expectNoPath(failed, run.dir);
  });
});

asUser("backup/blobstore: a disk that refuses", () => {
  it("answers the reason a file cannot be read for", async () => {
    const run = setup();
    writeFileSync(run.file, "main");
    chmodSync(run.file, 0o000);
    const failed = expectErr(await run.backup.backup(), "TRANSIENT");
    expect(failed).toMatchObject({
      status: 503,
      message: "backup/blobstore: could not read the file to back up, so nothing was uploaded: access denied",
      retryable: false,
      details: { reason: "storage-access-denied" },
      hint: DENIED_FIX,
    });
    expectNoPath(failed, run.dir);
    expect(run.stored.size).toBe(0);
  });

  it("answers the reason a restore cannot be written for, and prepares nothing", async () => {
    const run = setup();
    writeFileSync(run.file, "main");
    expectOk(await run.backup.backup());
    chmodSync(run.data, 0o555);
    const failed = expectErr(await run.backup.prepareRestore(), "TRANSIENT");
    chmodSync(run.data, 0o755);
    expect(failed).toMatchObject({
      message: "backup/blobstore: could not write the backup to the disk, so nothing was restored: access denied",
      retryable: false,
      details: { reason: "storage-access-denied" },
    });
    expectNoPath(failed, run.dir);
    expect(readdirSync(run.data)).toEqual(["kestrel.db"]);
  });

  it("names the file, the reason and the fix in the boot error of a start that cannot write it", async () => {
    const run = setup();
    writeFileSync(run.file, "main");
    expectOk(await run.backup.backup());
    rmSync(run.file);
    chmodSync(run.data, 0o555);
    await expect(run.backup.restoreWhenMissing()).rejects.toThrow(
      `backup/blobstore: could not write the backup to the disk, so nothing was restored: access denied; ${DENIED_FIX}. The file to restore is ${run.file}`,
    );
    chmodSync(run.data, 0o755);
    expect(existsSync(run.file)).toBe(false);
  });
});

describe("backup/blobstore: what a restore says", () => {
  it("names a missing version as listVersions does, without anything the store puts before it", async () => {
    const run = setup();
    writeFileSync(run.file, "main");
    expectOk(await run.backup.backup());
    const [version = ""] = expectOk(await run.backup.versions());
    run.stored.delete(version);
    expect(version.startsWith(`${KEY}.`)).toBe(true);
    expect(expectErr(await run.backup.prepareRestore(version), "NOT_FOUND").message).toBe(`no backup at ${version}`);
  });

  it("names the fix in the boot error, which shows no cause", async () => {
    const run = setup();
    run.state.refusal = storageFailure(
      "blobstore/s3: could not read the file",
      Object.assign(new Error("not allowed"), { name: "AccessDenied" }),
    );
    await expect(run.backup.restoreWhenMissing()).rejects.toThrow(
      `blobstore/s3: could not read the file: access denied; ${DENIED_FIX}`,
    );
    writeFileSync(run.file, "x");
    await expect(
      checkSkippedRestore({ ...run.config, restoreOnStart: true }, run.blobs, silentLogger, Date.now() - 1000, () =>
        Date.now(),
      ),
    ).rejects.toThrow(`access denied; ${DENIED_FIX}`);
  });
});
