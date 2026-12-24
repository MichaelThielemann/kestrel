import { readdir, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { StorageReason } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createBackupBlobstore, versionKey } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

const quotaErrors = ["UNKNOWN", `Unknown system error ${-constants.errno.EDQUOT}`].map((code) => Object.assign(new Error(`${code}: over the quota`), { code, errno: -constants.errno.EDQUOT, syscall: "write" }));

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const CAUSES: Array<[name: string, cause: Error, reason: StorageReason]> = [
  ["no write permission", Object.assign(new Error("permission denied"), { code: "EACCES" }), "storage-access-denied"],
  ["a full disk", Object.assign(new Error("no space left on device"), { code: "ENOSPC" }), "storage-full"],
  ["S3 AccessDenied", Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }), "storage-access-denied"],
];

it.each(CAUSES)("a backup after %s fails with the reason, and the next run writes a backup a restore accepts", async (_name, cause, reason) => {
  const root = tempDir("kestrel-backup-outage-");
  roots.push(root);
  await writeFile(join(root, "snapshot.db"), "content");
  const clock = { t: Date.UTC(2026, 0, 1) };
  const blobs = createFakeBlobstore();
  const backup = createBackupBlobstore({ file: join(root, "kestrel.db"), source: join(root, "snapshot.db"), key: "backups/kestrel.db", restoreOnStart: true, versions: 2 }, blobs, () => clock.t);
  blobs.failWith(cause);
  for (let run = 0; run < 3; run++) expect(expectErr(await backup.backup(), "TRANSIENT")).toMatchObject({ retryable: false, details: { reason } });
  blobs.recover();
  clock.t += 3_600_000;
  expect(expectOk(await backup.backup())).toEqual({ key: "backups/kestrel.db", size: 7, versions: [versionKey("backups/kestrel.db", clock.t)] });
  expect(await backup.restoreWhenMissing()).toMatchObject({ restored: true, size: 7 });
});

it.each(quotaErrors)("a restore over the disk quota is refused with the cause and leaves no file behind ($code)", async (cause) => {
  const root = tempDir("kestrel-backup-quota-");
  roots.push(root);
  await writeFile(join(root, "snapshot.db"), "content");
  const backup = createBackupBlobstore({ file: join(root, "kestrel.db"), source: join(root, "snapshot.db"), key: "backups/kestrel.db", restoreOnStart: true, versions: 0 }, createFakeBlobstore());
  expectOk(await backup.backup());
  vi.mocked(writeFile).mockRejectedValueOnce(cause);
  expect(expectErr(await backup.prepareRestore(), "TRANSIENT")).toMatchObject({ message: "backup/blobstore: could not write the backup to the disk, so nothing was restored: no space left", retryable: false, details: { reason: "storage-full" } });
  expect(await readdir(root)).toEqual(["snapshot.db"]);
});
