import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { StorageReason } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createBackupBlobstore, versionKey } from "./impl.ts";
import { quotaError, quotaMkdirError } from "../../test-fixtures/quotaError.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), writeFile: vi.fn(actual.writeFile) };
});

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const CAUSES: Array<[name: string, cause: Error, reason: StorageReason]> = [
  ["no write permission", Object.assign(new Error("permission denied"), { code: "EACCES" }), "storage-access-denied"],
  ["a full disk", Object.assign(new Error("no space left on device"), { code: "ENOSPC" }), "storage-full"],
  [
    "S3 AccessDenied",
    Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
    "storage-access-denied",
  ],
];

it.each(CAUSES)(
  "a backup after %s fails with the reason, and the next run writes a backup a restore accepts",
  async (_name, cause, reason) => {
    const root = tempDir("kestrel-backup-outage-");
    roots.push(root);
    await writeFile(join(root, "snapshot.db"), "content");
    const clock = { t: Date.UTC(2026, 0, 1) };
    const blobs = createFakeBlobstore();
    const backup = createBackupBlobstore(
      {
        file: join(root, "kestrel.db"),
        source: join(root, "snapshot.db"),
        key: "backups/kestrel.db",
        restoreOnStart: true,
        versions: 2,
      },
      blobs,
      () => clock.t,
    );
    blobs.failWith(cause);
    for (let run = 0; run < 3; run++)
      expect(expectErr(await backup.backup(), "TRANSIENT")).toMatchObject({ retryable: false, details: { reason } });
    blobs.recover();
    clock.t += 3_600_000;
    expect(expectOk(await backup.backup())).toEqual({
      key: "backups/kestrel.db",
      size: 7,
      versions: [versionKey("backups/kestrel.db", clock.t)],
    });
    expect(await backup.restoreWhenMissing()).toMatchObject({ restored: true, size: 7 });
  },
);

it.each(["UNKNOWN", "numbered"] as const)(
  "a restore over the disk quota is refused with the cause and leaves no file behind (%s)",
  async (kind) => {
    const root = tempDir("kestrel-backup-quota-");
    roots.push(root);
    await writeFile(join(root, "snapshot.db"), "content");
    const backup = createBackupBlobstore(
      {
        file: join(root, "kestrel.db"),
        source: join(root, "snapshot.db"),
        key: "backups/kestrel.db",
        restoreOnStart: true,
        versions: 0,
      },
      createFakeBlobstore(),
    );
    expectOk(await backup.backup());
    vi.mocked(writeFile).mockRejectedValueOnce(quotaError(kind));
    expect(expectErr(await backup.prepareRestore(), "TRANSIENT")).toMatchObject({
      message: "backup/blobstore: could not write the backup to the disk, so nothing was restored: no space left",
      retryable: false,
      details: { reason: "storage-full" },
    });
    expect(await readdir(root)).toEqual(["snapshot.db"]);
  },
);

it("the restore at a start names an exhausted quota that keeps the folder of the database from being created", async () => {
  const root = tempDir("kestrel-backup-quota-");
  roots.push(root);
  await writeFile(join(root, "snapshot.db"), "content");
  const backup = createBackupBlobstore(
    {
      file: join(root, "data", "kestrel.db"),
      source: join(root, "snapshot.db"),
      key: "backups/kestrel.db",
      restoreOnStart: true,
      versions: 0,
    },
    createFakeBlobstore(),
  );
  expectOk(await backup.backup());
  const refused = async (path: Parameters<typeof mkdir>[0], options: Parameters<typeof mkdir>[1]): Promise<never> => {
    throw quotaMkdirError(String(path), options);
  };
  vi.mocked(mkdir).mockImplementationOnce(refused).mockImplementationOnce(refused);
  await expect(backup.restoreWhenMissing()).rejects.toThrow(
    "so nothing was restored: no space left; free space or raise the quota",
  );
  expect(await readdir(root)).toEqual(["snapshot.db"]);
});
