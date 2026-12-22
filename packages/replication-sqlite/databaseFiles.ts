import { closeSync, existsSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { endianness } from "node:os";
import { DatabaseSync } from "node:sqlite";
import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { databaseLossState, isDatabaseSaved, openDatabaseFile, type DatabaseLossState } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, type Result } from "@michaelthielemann/kestrel/result";
import { asideName, pruneAside } from "./startFiles.ts";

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
  /** True when the path of the database holds a file this process did not have open. */
  foreign(): boolean;
  close(): void;
}

/**
 * Watches `file`, its `-wal` and its `-shm`, which SQLite keeps while a connection is open, so one that
 * is missing or another file means a connection of this process works on files nobody else sees. It
 * holds a descriptor of the `-wal`, which carries no SQLite locks, so what was committed stays readable.
 */
export function guardDatabaseFiles(file: string, logger: Logger, onLoss: (foreign: boolean) => void = () => {}): DatabaseGuard {
  const state = databaseLossState(file);
  if (state.savers.size === 0) Object.assign(state, { lost: null, replaced: false, detachedLog: null, fenced: false });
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
  const failedToCheck = (cause: unknown): void => {
    failed = `replication/sqlite: the database files could not be checked: ${cause instanceof Error ? cause.message : String(cause)}`;
  };
  const gone = (): boolean => seen.has("") && identityOf(file) !== seen.get("");
  const foreign = (): boolean => gone() && identityOf(file) !== undefined;
  const detach = (): void => {
    const name = asideName(file, "detached");
    for (const suffix of SUFFIXES.slice(1)) {
      if (identityOf(file + suffix) !== seen.get(suffix) || !seen.has(suffix)) continue;
      renameSync(file + suffix, name + suffix);
      state.detachedLog = name;
    }
    pruneAside(file, "detached", logger);
  };
  const report = (): void => {
    try {
      onLoss(foreign());
    } catch (cause) {
      logger.error("replication/sqlite: could not leave a note for the next start; trying again", { file, error: cause instanceof Error ? cause.message : String(cause) });
    }
  };
  let wasForeign = false;
  const watchDatabase = (first: boolean): void => {
    try {
      const another = foreign();
      if (!state.replaced && gone()) {
        detach();
        state.replaced = true;
        report();
      } else if (first || another !== wasForeign) report();
      wasForeign = another;
    } catch (cause) {
      failedToCheck(cause);
    }
  };
  const lost = (): boolean => {
    const first = state.lost === null;
    if (first) {
      let found: string | null;
      try {
        found = changed();
        failed = null;
      } catch (cause) {
        failedToCheck(cause);
        return false;
      }
      if (found === null) return false;
      state.lost = `replication/sqlite: ${found} while this process had the database open; another program that opened the database, or removed or moved its files, does this`;
      logger.error(`${state.lost}; writes are refused, reads too once the database file itself is gone, and what the replica lacks is shipped from the open log`, { file });
    }
    watchDatabase(first);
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
    foreign,
    close() {
      if (fencing) {
        fence.exec("ROLLBACK");
        state.fenced = false;
      }
      fence.close();
      if (walFd !== null) closeSync(walFd);
      walFd = null;
      state.savers.delete(own);
      if (state.savers.size === 0) Object.assign(state, { lost: null, replaced: false, detachedLog: null });
    },
  };
}

/** What {@link shipAfterLoss} needs from the replication it serves. */
export interface LossShipping<T> {
  /** The database file as configured, for the report. */
  file: string;
  /** The delay before the second attempt; it doubles up to a minute. */
  retryMs: number;
  /** True while there is no generation to ship into. */
  unshippable(): boolean;
  /** True once this process prepared a restore, which the next start applies before anything else. */
  prepared(): boolean;
  /** Leaves the note the next start acts on; throws when it cannot. */
  note(): void;
  /** Ships what the replica lacks and seals the generation. */
  seal(): Promise<Result<T | null, BlobstoreError>>;
}

/** What happens after a loss: the record of the database is `saved`, which lets the health ask for a restart, only once `seal` succeeded. */
export function shipAfterLoss<T extends { generation: string }>(guard: DatabaseGuard, logger: Logger, shipping: LossShipping<T>) {
  let failed: string | null = null;
  let retrying = false;
  let delay = 0;
  let notBefore = 0;
  let sealedGeneration: string | null = null;
  const report = (): string | null => {
    const { lost, detachedLog } = guard.state;
    if (lost === null) return null;
    if (isDatabaseSaved(guard.state)) {
      const state = `generation ${sealedGeneration ?? "none"} of the replica`;
      if (shipping.prepared()) return `${lost}. Every write of this process is sealed in ${state}. A restore prepared before is applied by the next start instead: delete ${shipping.file}.restore to keep that from happening. Restart the process`;
      if (!guard.foreign()) return `${lost}. Every write of this process is sealed in ${state}: restart the process. On a disk that outlives it, the next start restores that generation and keeps the file at ${shipping.file} under another name`;
      const log = detachedLog === null ? "" : `, and the log it wrote to is ${detachedLog}-wal`;
      return `${lost}. The file at ${shipping.file} is not the one this process wrote; it stays as it is and the next start opens it. What this process had is sealed in ${state}${log}; to return to it, call replication.prepareRestore with that generation and restart. Restart the process`;
    }
    if (guard.own.saved) return `${lost}. Another replication of this database has not saved what its replica lacks yet, so do not restart the process`;
    if (shipping.unshippable()) return `${lost}. This cannot be shipped. Copy the data out now, then stop the server.`;
    const why = failed === null ? "" : ` (last attempt: ${failed})`;
    return `${lost}. Writes the replica lacks are only in this process, so do not restart it; shipping them is retried${why}. See "Opening the database next to a running server" in the operations guide`;
  };
  const save = async (): Promise<Result<T | null, BlobstoreError>> => {
    let sealed: Result<T | null, BlobstoreError>;
    try {
      shipping.note();
      sealed = await shipping.seal();
    } catch (cause) {
      sealed = err(failure("TRANSIENT", cause instanceof Error ? cause.message : String(cause), { cause }));
    }
    if (isErr(sealed)) {
      if (failed !== sealed.error.message) logger.error("replication/sqlite: could not ship the writes the replica lacks; they are only in this process, so do not restart it; trying again", { file: shipping.file, error: sealed.error.message });
      failed = sealed.error.message;
      delay = Math.min(delay === 0 ? shipping.retryMs : delay * 2, 60_000);
      notBefore = performance.now() + delay;
      return sealed;
    }
    sealedGeneration = sealed.value?.generation ?? null;
    if (!guard.own.saved) logger.info("replication/sqlite: shipped and sealed everything this process committed", { file: shipping.file, generation: sealedGeneration });
    guard.own.saved = true;
    return sealed;
  };
  return {
    save,
    report,
    error: (): BlobstoreError => failure("TRANSIENT", report() ?? ""),
    /** Saves through `queue` unless that is done, under way or waiting for its next attempt. */
    retry(queue: (task: typeof save) => Promise<unknown>): void {
      if (guard.own.saved || retrying || performance.now() < notBefore) return;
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
