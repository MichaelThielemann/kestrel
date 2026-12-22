import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { endianness } from "node:os";
import { DatabaseSync } from "node:sqlite";
import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { databaseLossState, isDatabaseSaved, openDatabaseFile, type DatabaseLossState } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, type Result } from "@michaelthielemann/kestrel/result";

const SUFFIXES = ["", "-wal", "-shm"];
const SHM_BACKFILL_ATTEMPTED = 128;

function identityOf(path: string): string | undefined {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats === undefined ? undefined : `${stats.dev}:${stats.ino}`;
}

/** Positional reads of a write-ahead log. */
export interface WalReader {
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** What {@link guardDatabaseFiles} answers. */
export interface DatabaseGuard {
  /** The record this process shares for the database; `lost` is set by the first check that finds a file gone. */
  state: DatabaseLossState;
  /** Whether what this guard's owner has to save is saved; set by {@link shipAfterLoss}. */
  own: { saved: boolean };
  /** Checks the three files, and from the first loss on takes the write lock of the database until it has it. */
  lost(): boolean;
  /** True once the write lock is held after a loss, so no write of this process is open or can begin. */
  drained(): boolean;
  /**
   * Opens the write-ahead log the connections of this process write to: `walFile`, or the descriptor the
   * guard holds once that path names another file or none. Null when there is no log.
   */
  openWal(walFile: string): Promise<WalReader | null>;
  /** Why the last check could not look at the files, or null. */
  checkFailure(): string | null;
  close(): void;
}

/**
 * Watches `file`, its `-wal` and its `-shm`, which SQLite keeps while a connection is open, so one that
 * is missing or another file means a connection of this process works on files nobody else sees. It
 * holds a descriptor of the `-wal`, which carries no SQLite locks, so what was committed stays readable.
 */
export function guardDatabaseFiles(file: string, logger: Logger): DatabaseGuard {
  const state = databaseLossState(file);
  if (state.savers.size === 0) Object.assign(state, { lost: null, replaced: false, fenced: false });
  const own = { saved: false };
  state.savers.add(own);
  const fence = new DatabaseSync(file);
  fence.prepare("SELECT count(*) FROM sqlite_master").get();
  const seen = new Map<string, string>();
  let walFd: number | null = null;
  let failed: string | null = null;
  let fencing = false;
  const changed = (): string | null => {
    for (const suffix of SUFFIXES) {
      const path = file + suffix;
      const current = identityOf(path);
      const before = seen.get(suffix);
      if (before === undefined) {
        if (current === undefined) continue;
        if (suffix === "-wal") walFd = openSync(path, "r");
        seen.set(suffix, current);
      } else if (current !== before) return `${path} was ${current === undefined ? "removed" : "replaced by another file"}`;
    }
    return null;
  };
  const watchReplaced = (): void => {
    if (state.replaced || !seen.has("")) return;
    try {
      state.replaced = identityOf(file) !== seen.get("");
    } catch (cause) {
      failed = `replication/sqlite: the database files could not be checked: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  };
  const lost = (): boolean => {
    if (state.lost === null) {
      let found: string | null;
      try {
        found = changed();
        failed = null;
      } catch (cause) {
        failed = `replication/sqlite: the database files could not be checked: ${cause instanceof Error ? cause.message : String(cause)}`;
        return false;
      }
      if (found === null) return false;
      state.lost = `replication/sqlite: ${found} while this process had the database open; another program that opened the database, or removed or moved its files, does this`;
      logger.error(`${state.lost}; writes are refused, reads too once the database file itself is gone, and what the replica lacks is shipped from the open log`, { file });
    }
    watchReplaced();
    if (!state.fenced) {
      try {
        fence.exec("BEGIN IMMEDIATE");
        state.fenced = fencing = true;
      } catch {
        return true;
      }
    }
    return true;
  };
  lost();
  const held = (): WalReader | null => {
    const fd = walFd;
    if (fd === null) return null;
    return {
      read: (buffer, offset, length, position) => Promise.resolve({ bytesRead: readSync(fd, buffer, offset, length, position) }),
      close: () => Promise.resolve(),
    };
  };
  return {
    state,
    own,
    lost,
    drained: () => state.fenced,
    async openWal(walFile) {
      if (!lost()) {
        if (!existsSync(walFile)) return null;
        try {
          const handle = await open(walFile, "r");
          if (!lost()) return handle;
          await handle.close();
        } catch (cause) {
          if (!lost()) throw cause;
        }
      }
      return held();
    },
    checkFailure: () => failed,
    close() {
      if (fencing) {
        fence.exec("ROLLBACK");
        state.fenced = false;
      }
      fence.close();
      if (walFd !== null) closeSync(walFd);
      walFd = null;
      state.savers.delete(own);
      if (state.savers.size === 0) Object.assign(state, { lost: null, replaced: false });
    },
  };
}

/**
 * What happens after a loss: `seal` ships what the replica lacks and seals the generation. Only once it
 * succeeded is the record of the database `saved`, which lets the health ask for a restart.
 */
export function shipAfterLoss<T extends { generation: string }>(guard: DatabaseGuard, file: string, staged: string, logger: Logger, seal: () => Promise<Result<T | null, BlobstoreError>>) {
  let failed: string | null = null;
  let retrying = false;
  const report = (): string | null => {
    if (guard.state.lost === null) return null;
    if (isDatabaseSaved(guard.state)) return `${guard.state.lost}. Every write of this process is in the replica, the generation is sealed and staged as ${staged}, which the next start on this disk puts in place of the database: restart the process. To keep the file at the database path instead, delete ${staged} first`;
    if (guard.own.saved) return `${guard.state.lost}. Another replication of this database has not saved what its replica lacks yet, so do not restart the process`;
    const why = failed === null ? "" : ` (last attempt: ${failed})`;
    return `${guard.state.lost}. Writes the replica lacks are only in this process, so do not restart it; shipping them is retried${why}. See "Opening the database next to a running server" in the operations guide`;
  };
  const save = async (): Promise<Result<T | null, BlobstoreError>> => {
    let sealed: Result<T | null, BlobstoreError>;
    try {
      sealed = await seal();
    } catch (cause) {
      sealed = err(failure("TRANSIENT", cause instanceof Error ? cause.message : String(cause), { cause }));
    }
    if (isErr(sealed)) {
      if (failed !== sealed.error.message) logger.error("replication/sqlite: could not ship the writes the replica lacks; they are only in this process, so do not restart it; trying again", { file, error: sealed.error.message });
      failed = sealed.error.message;
      return sealed;
    }
    if (!guard.own.saved) logger.info("replication/sqlite: shipped and sealed everything this process committed", { file, generation: sealed.value?.generation });
    guard.own.saved = true;
    return sealed;
  };
  return {
    save,
    report,
    error: (): BlobstoreError => failure("TRANSIENT", report() ?? ""),
    /** Saves through `queue` unless that is done or under way. */
    retry(queue: (task: typeof save) => Promise<unknown>): void {
      if (guard.own.saved || retrying) return;
      retrying = true;
      void queue(save).finally(() => {
        retrying = false;
      });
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
