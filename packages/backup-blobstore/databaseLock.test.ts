import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { ok } from "@michaelthielemann/kestrel/result";
import { createBackupBlobstore } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const blobs: Blobstore = {
  put: async () => ok(),
  get: async () => ok(null),
  remove: async () => ok(),
  move: async () => ok(),
  list: async () => ok([]),
};

function locksOn(file: string): number {
  const inode = statSync(file).ino;
  const lines = new Set<string>();
  for (const fd of readdirSync("/proc/self/fd")) {
    let info: string;
    try {
      info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    for (const line of info.split("\n")) {
      if (line.startsWith("lock:") && line.includes(`:${inode} `)) lines.add(line.replace(/^lock:\s*\d+:\s*/, ""));
    }
  }
  return lines.size;
}

describe.skipIf(process.platform !== "linux")("backup/blobstore on a database file that is open", () => {
  it("uploads the file without dropping the connection's lock on it", async () => {
    const dir = tempDir("kestrel-backup-lock-");
    dirs.push(dir);
    const file = join(dir, "live.db");
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); PRAGMA wal_checkpoint(TRUNCATE)");
      const held = locksOn(file);
      expectOk(
        await createBackupBlobstore(
          { file, source: file, key: "backups/live.db", restoreOnStart: false, versions: 0 },
          blobs,
        ).backup(),
      );
      expect({ held: held > 0, after: locksOn(file) }).toEqual({ held: true, after: held });
    } finally {
      db.close();
    }
  });
});
