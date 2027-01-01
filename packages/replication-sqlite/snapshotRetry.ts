import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { STORAGE_REASONS, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { SnapshotFailedNote } from "./noteCodes.ts";

const FIRST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 60 * 60_000;

/** When a snapshot the store did not take is tried again, and what a sync and the health say until it is stored. */
export interface SnapshotRetry {
  /** Records that the store did not take a snapshot of `bytes` bytes. The pause before the next attempt of a sync doubles from a minute up to an hour; an attempt during a pause leaves its end where it is. */
  failed(cause: BlobstoreError, bytes: number): void;
  /** Ends the pause: a snapshot is stored, or none is due any more. */
  clear(): void;
  /** Whether a sync leaves out a snapshot that is due. */
  waiting(): boolean;
  /** What a sync answers until the snapshot is stored, null when none failed. Its `cause` is what {@link SnapshotRetry.failed} recorded last. */
  error(): BlobstoreError | null;
  /** The note until the snapshot is stored. Synchronous, no I/O. */
  note(): SnapshotFailedNote | null;
}

/** Spaces the attempts at a snapshot the store does not take, so that a sync every minute does not upload the whole database each time. `shippedUntil` is the time up to which the replica holds every change, null before the first sync that succeeded. */
export function createSnapshotRetry(now: () => number, shippedUntil: () => number | null): SnapshotRetry {
  let last: {
    since: number;
    attempts: number;
    pause: number;
    nextAttemptAt: number;
    cause: BlobstoreError;
    bytes: number;
  } | null = null;
  const iso = (at: number): string => new Date(at).toISOString();
  const waiting = (): boolean => {
    const left = last === null ? 0 : last.nextAttemptAt - now();
    return left > 0 && left <= LONGEST_PAUSE_MS;
  };
  const error = (): BlobstoreError | null => {
    if (last === null) return null;
    const { since, attempts, nextAttemptAt, cause, bytes } = last;
    const reason = storageReasonOf(cause);
    const advice = cause.hint ?? STORAGE_REASONS[reason].hint;
    const shipped = shippedUntil();
    return failure(
      "TRANSIENT",
      [
        `replication/sqlite: the snapshot of the database could not be stored, ${attempts} attempt${attempts === 1 ? "" : "s"} since ${iso(since)}, the last one: ${cause.message}`,
        shipped === null
          ? "no sync of this process has succeeded yet"
          : `the replica holds every change up to ${iso(shipped)}`,
        `the first sync after ${iso(nextAttemptAt)} tries again, replication.snapshot at once`,
      ].join("; "),
      {
        cause,
        details: { ...cause.details, reason, nextAttemptAt },
        hint: `${advice === undefined ? "" : `${advice}; `}the store has to take a file of ${bytes} bytes within the timeout of its client; do not restart the app while this stands, unless the fix needs it: a new process ships no change before its first snapshot is stored`,
      },
    );
  };
  return {
    failed(cause, bytes) {
      const kept = last !== null && waiting() ? last : null;
      const pause = kept?.pause ?? Math.min(last === null ? FIRST_PAUSE_MS : last.pause * 2, LONGEST_PAUSE_MS);
      last = {
        since: last?.since ?? now(),
        attempts: (last?.attempts ?? 0) + 1,
        pause,
        nextAttemptAt: kept?.nextAttemptAt ?? now() + pause,
        cause,
        bytes,
      };
    },
    clear() {
      last = null;
    },
    waiting,
    error,
    note() {
      const failed = error();
      if (last === null || failed === null) return null;
      const { since, attempts, nextAttemptAt, cause } = last;
      return {
        code: "snapshot-failed",
        text: `${failed.message}. To fix it: ${failed.hint ?? "look for the cause in the log"}`,
        since,
        reason: storageReasonOf(cause),
        attempts,
        nextAttemptAt,
        shippedUntil: shippedUntil(),
      };
    },
  };
}
