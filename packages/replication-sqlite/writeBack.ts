import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import {
  STORAGE_REASONS,
  storageFailure,
  storageReasonOf,
  type StorageReason,
} from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { causeKey } from "./causes.ts";
import type { WriteBackFailedNote } from "./noteCodes.ts";
import type { WalState } from "./snapshot.ts";

const RETRY_LIMIT_MS = 60_000;
const FAILED =
  "replication/sqlite: the write-ahead log is not written back into the database file; it grows with every write, and no snapshot is taken";
const RECOVERED = "replication/sqlite: the write-ahead log is written back into the database file again";

/** The size of `file` in bytes, null when there is none or it cannot be measured. */
export function measuredBytes(file: string): number | null {
  try {
    return statSync(file, { throwIfNoEntry: false })?.size ?? null;
  } catch {
    return null;
  }
}

/** Thrown by {@link WriteBack.checkpoint} when SQLite could not copy the WAL back; `failure` is what a step answers for it. */
export class WriteBackError extends Error {
  readonly failure: BlobstoreError;

  constructor(cause: unknown) {
    const failure = storageFailure(
      "replication/sqlite: could not write the write-ahead log back into the database file, so no snapshot was taken",
      cause,
    );
    super(failure.message, { cause });
    this.failure = failure;
  }
}

/** What {@link watchWriteBack} asks the replication it serves. */
export interface WriteBackSource {
  logger: Logger;
  now(): number;
  /** The size of the WAL file in bytes, asked for after an attempt that did not copy back every frame. */
  walBytes(): number;
  /** The time up to which the replica holds every change, null before the first sync that succeeded. */
  shippedUntil(): number | null;
  /** True while the outcome of an attempt says nothing about the disk: the connections are closed or the database files are lost. */
  ignored(): boolean;
  /** The delay before the timer's second attempt; it doubles up to a minute. */
  retryMs: number;
}

/** The checkpoints of one replication and what is known about the last ones. */
export interface WriteBack {
  /** Runs a checkpoint on `connection`; throws a {@link WriteBackError} when SQLite fails, and records either outcome. */
  checkpoint(connection: DatabaseSync, mode: "PASSIVE" | "RESTART"): WalState;
  /** Runs `task`, or answers `"failed"` when a checkpoint in it could not write back. */
  attempt<T>(task: () => T): T | "failed";
  /** True from a failed attempt until a checkpoint has copied back every frame. */
  failing(): boolean;
  /** Whether the timer may try again; a failed attempt puts the next one off. */
  retryDue(): boolean;
  /** The note while the log is not written back; `startedAt` is the start of the process and `lastSyncError` why the last sync failed. Synchronous, no I/O. */
  note(startedAt: number, lastSyncError: string | null): WriteBackFailedNote | null;
}

/** Records whether the WAL can be copied back into the database file: one log line per cause, and one once every frame is copied back. */
export function watchWriteBack(source: WriteBackSource): WriteBack {
  let failed: { since: number; reason: StorageReason; failing: boolean; walBytes: number; causes: Set<string> } | null =
    null;
  let delay = 0;
  let notBefore = 0;
  const iso = (at: number): string => new Date(at).toISOString();
  const recordFailure = (error: WriteBackError): void => {
    failed ??= { since: source.now(), reason: "storage-unknown", failing: true, walBytes: 0, causes: new Set() };
    failed.reason = storageReasonOf(error.failure);
    failed.failing = true;
    failed.walBytes = source.walBytes();
    delay = Math.min(delay === 0 ? source.retryMs : delay * 2, RETRY_LIMIT_MS);
    notBefore = performance.now() + delay;
    const key = causeKey(error.failure);
    if (failed.causes.has(key)) return;
    failed.causes.add(key);
    const shippedUntil = source.shippedUntil();
    logWarn(source.logger, FAILED, {
      since: iso(failed.since),
      walBytes: failed.walBytes,
      shippedUntil: shippedUntil === null ? null : iso(shippedUntil),
      ...errorData(error.failure),
    });
  };
  const recordSuccess = (state: WalState): void => {
    if (failed === null) return;
    if (state.busy !== 0 || state.log < 0 || state.log !== state.checkpointed) {
      failed.failing = false;
      failed.walBytes = source.walBytes();
      return;
    }
    source.logger.info(RECOVERED, { since: iso(failed.since) });
    failed = null;
    delay = 0;
    notBefore = 0;
  };
  return {
    checkpoint(connection, mode) {
      let state: WalState;
      try {
        state = boundaryCast<WalState | undefined>(
          connection.prepare(`PRAGMA wal_checkpoint(${mode})`).get(),
          "host",
        ) ?? { busy: 1, log: -1, checkpointed: -1 };
      } catch (cause) {
        const error = new WriteBackError(cause);
        if (!source.ignored()) recordFailure(error);
        throw error;
      }
      recordSuccess(state);
      return state;
    },
    attempt(task) {
      try {
        return task();
      } catch (cause) {
        if (cause instanceof WriteBackError) return "failed";
        throw cause;
      }
    },
    failing: () => failed !== null,
    retryDue: () => performance.now() >= notBefore,
    note(startedAt, lastSyncError) {
      if (failed === null) return null;
      const { since, reason, failing, walBytes } = failed;
      const shippedUntil = source.shippedUntil();
      const text = [
        `replication/sqlite: the write-ahead log has not been written back into the database file since ${iso(since)}: ${STORAGE_REASONS[reason].text}`,
        ...(failing ? [] : ["Writing works again, but a connection that reads the database holds a part of the log"]),
        `The log holds ${walBytes} bytes and grows with every write, the database file lacks the changes in ${failing ? "it, and no snapshot is taken" : "that part, and snapshots are taken again"}`,
        shippedUntil === null
          ? `No sync of this process has succeeded since its start at ${iso(startedAt)}; a start on an empty disk loses every change since then, unless the stop before it still ships them`
          : `The replica holds every change up to ${iso(shippedUntil)}; a start on an empty disk loses the later ones, unless the stop before it still ships them`,
      ];
      if (lastSyncError !== null) text.push(`The last sync failed: ${lastSyncError}`);
      return { code: "write-back-failed", text: text.join(". "), since, reason, failing, walBytes, shippedUntil };
    },
  };
}
