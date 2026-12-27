import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { ok } from "@michaelthielemann/kestrel/result";
import { createBackupBlobstore, pendingRestoreFile } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

let umask = 0;
beforeAll(() => {
  umask = process.umask(0o022);
});
afterAll(() => {
  process.umask(umask);
});

function memoryBlobs(): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
    put: async (key, data) => {
      blobs.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) => ok(blobs.get(key) ?? null),
    remove: async (key) => {
      blobs.delete(key);
      return ok();
    },
    move: async (from, to) => {
      blobs.set(to, blobs.get(from) ?? new Uint8Array());
      blobs.delete(from);
      return ok();
    },
    list: async (prefix) =>
      ok([...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe.skipIf(process.platform === "win32")("permissions of the files a backup writes", () => {
  it("restores for the owner only, also over a part file others can read", async () => {
    const dir = tempDir("kestrel-backup-modes-");
    const blobs = memoryBlobs();
    const source = join(dir, "src.db");
    const db = new DatabaseSync(source);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    db.close();
    expectOk(
      await createBackupBlobstore(
        { file: source, key: "backups/db", restoreOnStart: true, versions: 0 },
        blobs,
      ).backup(),
    );

    const file = join(dir, "data", "kestrel.db");
    mkdirSync(join(dir, "data"));
    writeFileSync(`${file}.part`, "left over");
    chmodSync(`${file}.part`, 0o644);
    const backup = createBackupBlobstore({ file, key: "backups/db", restoreOnStart: true, versions: 0 }, blobs);
    await backup.restoreWhenMissing();
    expect(mode(file)).toBe(0o600);

    chmodSync(file, 0o640);
    expectOk(await backup.prepareRestore());
    expect(mode(pendingRestoreFile(file))).toBe(0o640);
  });
});
