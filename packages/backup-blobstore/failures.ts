import { storageFailure, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";

const NOTHING_UPLOADED = "so nothing was uploaded";

/** The answer of a backup while the write-ahead log `wal` holds data that `file` lacks. */
export function inconsistentCopy(wal: string, bytes: number): KestrelError<"INTERNAL"> {
  return failure(
    "INTERNAL",
    `backup/blobstore: the write-ahead log beside the database holds ${bytes} bytes, so the file alone is not a consistent copy and nothing was uploaded`,
    {
      details: { walBytes: bytes },
      cause: new Error(`${wal} holds ${bytes} bytes`),
      hint: "set `source` to a snapshot written by `persistence.snapshot:<path>` before `backup.run`",
    },
  );
}

/** The answer of a backup that could not read `file`; `fromSource` says that the setting `source` names it. */
export function unreadable(file: string, cause: unknown, fromSource: boolean): KestrelError<"INTERNAL" | "TRANSIENT"> {
  const call = `read ${file}`;
  if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
    return failure("INTERNAL", `backup/blobstore: there is no file to back up, ${NOTHING_UPLOADED}`, {
      details: { reason: "source-missing" },
      cause: new Error(call, { cause }),
      hint: fromSource
        ? "run `persistence.snapshot:<path>` with the path of `source` before `backup.run`"
        : "check the setting `file`",
    });
  }
  const what = `backup/blobstore: could not read the file to back up, ${NOTHING_UPLOADED}`;
  return storageReasonOf(cause) === "storage-unknown"
    ? failure("INTERNAL", what, { cause: new Error(call, { cause }) })
    : storageFailure(what, cause, { call });
}

/** The answer of a restore that could not write `file`; null when the storage does not say why, as for a bug. */
export function unwritable(file: string, cause: unknown): KestrelError<"TRANSIENT"> | null {
  return storageReasonOf(cause) === "storage-unknown"
    ? null
    : storageFailure("backup/blobstore: could not write the backup to the disk, so nothing was restored", cause, {
        call: `write ${file}`,
      });
}

/** `error` for the boot report, which prints the message of what `setup()` throws and nothing of its cause: the message with the fix, and with `file` the file it is about. */
export function bootError(error: KestrelError, file?: string): Error {
  const text = error.hint === undefined ? error.message : `${error.message}; ${error.hint}`;
  return new Error(file === undefined ? text : `${text}. The file to restore is ${file}`, { cause: error });
}
