import { readSync, statSync } from "node:fs";
import { endianness } from "node:os";
import { DatabaseSync } from "node:sqlite";
import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { openDatabaseFile } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";

const SUFFIXES = ["-wal", "-shm"];
const SHM_BACKFILL_ATTEMPTED = 128;

function identityOf(path: string): string | undefined {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats === undefined ? undefined : `${stats.dev}:${stats.ino}`;
}

function watchDatabaseFiles(file: string): () => string | null {
  const seen = new Map(SUFFIXES.map((suffix) => [suffix, identityOf(file + suffix)]));
  return () => {
    for (const suffix of SUFFIXES) {
      const path = file + suffix;
      const current = identityOf(path);
      const before = seen.get(suffix);
      if (before === undefined) seen.set(suffix, current);
      else if (current !== before) return `${path} was ${current === undefined ? "removed" : "replaced by another file"}`;
    }
    return null;
  };
}

/**
 * Watches the `-wal` and the `-shm` of `file`, which SQLite keeps while a connection is open, so one
 * that is missing or another file means a connection of this process works on files nobody else sees.
 * From the first `lost()` that finds this, it logs the reason once and holds the write lock of the
 * database, so that writes of this process are refused, until `close()`.
 */
export function guardDatabaseFiles(file: string, logger: Logger): { lost(): boolean; reason(): string | null; error(): BlobstoreError; close(): void } {
  const fence = new DatabaseSync(file);
  fence.prepare("SELECT count(*) FROM sqlite_master").get();
  const changed = watchDatabaseFiles(file);
  let reason: string | null = null;
  let fenced = false;
  return {
    lost() {
      if (reason === null) {
        const found = changed();
        if (found === null) return false;
        reason = `replication/sqlite: ${found} while this process had the database open, so what it writes from then on can be lost and nothing more is shipped to the replica; writes are refused until the process restarts. Another program that opened the database, or removed or moved its files, does this`;
        logger.error(reason, { file });
      }
      if (!fenced) {
        try {
          fence.exec("BEGIN IMMEDIATE");
          fenced = true;
        } catch {
          return true;
        }
      }
      return true;
    },
    reason: () => reason,
    error: () => failure("TRANSIENT", reason ?? ""),
    close() {
      if (fenced) fence.exec("ROLLBACK");
      fence.close();
    },
  };
}

/** Reads how far a checkpoint has set out to copy the WAL of `file` back, from its `-shm`; null when that file cannot be read. */
export async function backfillAttempted(file: string): Promise<{ read: () => number | null; release: () => Promise<void> } | null> {
  const shm = await openDatabaseFile(`${file}-shm`).catch(() => null);
  if (shm === null) return null;
  const bytes = new Uint8Array(4);
  const little = endianness() === "LE";
  return {
    read: () => {
      try {
        return readSync(shm.handle.fd, bytes, 0, 4, SHM_BACKFILL_ATTEMPTED) === 4 ? new DataView(bytes.buffer).getUint32(0, little) : null;
      } catch {
        return null;
      }
    },
    release: () => shm.release(),
  };
}
