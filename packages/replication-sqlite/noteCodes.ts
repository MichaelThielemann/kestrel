import type { RestoreFacts } from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import { STORAGE_REASONS, type StorageReason } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";

/** The stable codes of the notes the replication reports in its health and in `replication.readStatus`, with the situation each one stands for. */
export const REPLICATION_NOTE_CODES = {
  "wal-lost":
    "the database, its write-ahead log or its shared memory file was removed or replaced under the running process; the health is not ok, and asks for a restart once everything written is in the replica",
  "earlier-loss":
    "an earlier process lost files of the database and did not write its log back; a generation of the replica may hold later writes",
  "files-check-failed": "the database files could not be checked",
  "restore-prepared": "a restore is prepared and waits for a restart on this disk",
  "replica-unused":
    "the missing database was filled from the backup of backup-blobstore, which is set up before replication-sqlite, although the replica holds data",
  "restore-superseded":
    "a restore of backup-blobstore was not applied because one of replication-sqlite was prepared too; its file is kept",
  "restore-applied":
    "a restore that backup-blobstore had prepared was applied by this module; a database that was there is kept",
  "restore-rejected":
    "the prepared restore failed its check at the start and was set aside; the database is the one from before",
  "empty-start":
    "the replica held no snapshot at start, so the database started empty; expected on a first start, a wrong blobstore or prefix on any other",
  "sync-behind": "no sync has succeeded for several sync intervals",
  "write-back-failed":
    "the write-ahead log could not be written back into the database file, so it grows, and no snapshot is taken while that fails; syncs still ship every change",
  "snapshot-failed":
    "the store did not take the last snapshot, which is tried again at growing intervals; syncs still ship every change",
  "other-writer": "another process writes into the same replica",
  "restore-elsewhere":
    "another process writes into the same replica, and a listing showed origin.json, which marks a placed restore, in a generation newer than the one this process had then; the replica does not say which of the two processes is to go on",
  "superseded-generation":
    "the missing database was restored from a generation whose process had written a snapshot over the sealed one of another process; what only the other process saved is in that one",
  "database-size": "the database file is larger than databaseSizeNoteBytes",
  "local-start":
    "the process is a local start on a copy of the data; the database is neither restored from the replica nor replicated into it",
  "lock-check-failed": "the instance lock could not be checked",
  "lock-lost": "the instance lock is lost, so the process no longer holds the database alone; the health is not ok",
} as const;

export type ReplicationNoteCode = keyof typeof REPLICATION_NOTE_CODES;

/** The note from the first attempt that could not write the write-ahead log back into the database file until all of it is written back. Times are epoch milliseconds. */
export interface WriteBackFailedNote {
  code: "write-back-failed";
  text: string;
  /** When the first attempt failed. */
  since: number;
  /** Why the last attempt that failed did so. */
  reason: StorageReason;
  /** Whether the last attempt failed, which pauses the snapshots; false while only a connection that reads the database holds a part of the log. */
  failing: boolean;
  /** The size of the `-wal` file after the last attempt. */
  walBytes: number;
  /** The time up to which the replica holds every change; null before the first sync of the process that succeeded. */
  shippedUntil: number | null;
}

/** The note from a snapshot the store did not take until one is stored. Times are epoch milliseconds. */
export interface SnapshotFailedNote {
  code: "snapshot-failed";
  text: string;
  /** When the first attempt failed. */
  since: number;
  /** Why the last attempt failed. */
  reason: StorageReason;
  /** How many attempts failed since. */
  attempts: number;
  /** The first sync after this time tries again; `replication.snapshot` does not wait for it. */
  nextAttemptAt: number;
  /** The time up to which the replica holds every change; null before the first sync of the process that succeeded. */
  shippedUntil: number | null;
}

/** The note of a restore that `replication.prepareRestore` prepared in this process and the next start applies. */
export interface RestorePreparedNote {
  code: "restore-prepared";
  text: string;
  deferred: false;
  preparedBy: "replication";
  /** The prepared file, which the next start on this disk puts in place of the database. */
  preparedFile: string;
  /** The file that says the prepared file belongs to this database; deleting both discards the restore. */
  markerFile: string;
  /** The generation of the replica the restore is from. */
  generation: string;
  /** The time the restored data is from, in epoch milliseconds. */
  restoreTo: number;
}

/** The note after a start that filled the missing database from the backup and found data in the replica. Times are epoch milliseconds. */
export interface ReplicaUnusedNote {
  code: "replica-unused";
  text: string;
  /** When the data of the backup was backed up; null where the store does not record it. */
  dataAt: number | null;
  replicaChecked: true;
  /** The newest generation of the replica at the start. */
  generation: string;
  /** The time until which the retention keeps that generation at least. */
  keptUntil: number;
}

/** The note after a start that filled the missing database from the backup and could not look into the replica. */
export interface ReplicaUncheckedNote {
  code: "replica-unused";
  text: string;
  /** When the data of the backup was backed up, in epoch milliseconds; null where the store does not record it. */
  dataAt: number | null;
  replicaChecked: false;
}

/** The note after a start that rebuilt the missing database from a generation with `supersedes.json`. Times are epoch milliseconds. */
export interface SupersededGenerationNote {
  code: "superseded-generation";
  text: string;
  /** The generation the start restored. */
  generation: string;
  /** The generation of another process that the process of the restored one had written a snapshot over. */
  supersededGeneration: string;
  /** When the other process ended; null when its `sealed.json` did not say or could not be read. */
  sealedAt: number | null;
  /** The time until which the retention keeps that generation at least; null when the replica no longer holds it. */
  keptUntil: number | null;
}

/** The note about a restore the start dealt with, with the facts `describeRestore` of the contracts package answers. */
export type RestoreStartNote = RestoreFacts & { text: string };

type NoteWithFacts =
  | WriteBackFailedNote
  | SnapshotFailedNote
  | RestorePreparedNote
  | ReplicaUnusedNote
  | ReplicaUncheckedNote
  | SupersededGenerationNote
  | RestoreStartNote;

/** A note that states nothing beyond its code and text. */
export interface PlainNote {
  code: Exclude<ReplicationNoteCode, NoteWithFacts["code"]>;
  text: string;
}

/** One note with its stable code, the human-readable text the health also carries, and the facts of the text as fields of the code. */
export type ReplicationNote = PlainNote | NoteWithFacts;

const STRING = { type: "string" };
const NUMBER = { type: "number" };
const NUMBER_OR_NULL = { type: ["number", "null"] };
const MODULE = { type: "string", enum: ["replication", "backup"] };
const only = (value: boolean): object => ({ type: "boolean", enum: [value] });
const RESTORE_FILES = { preparedBy: MODULE, preparedFile: STRING, markerFile: STRING };

const FACTS: Record<NoteWithFacts["code"], ReadonlyArray<Record<string, object>>> = {
  "write-back-failed": [
    {
      since: NUMBER,
      reason: { type: "string", enum: Object.keys(STORAGE_REASONS) },
      failing: { type: "boolean" },
      walBytes: NUMBER,
      shippedUntil: NUMBER_OR_NULL,
    },
  ],
  "snapshot-failed": [
    {
      since: NUMBER,
      reason: { type: "string", enum: Object.keys(STORAGE_REASONS) },
      attempts: NUMBER,
      nextAttemptAt: NUMBER,
      shippedUntil: NUMBER_OR_NULL,
    },
  ],
  "restore-prepared": [
    { deferred: only(false), ...RESTORE_FILES, generation: STRING, restoreTo: NUMBER },
    { deferred: only(true), ...RESTORE_FILES },
  ],
  "restore-applied": [
    { replacedDatabase: only(true), file: STRING, previousFile: STRING },
    { replacedDatabase: only(false), file: STRING },
  ],
  "restore-superseded": [{ setAsideFile: STRING }],
  "restore-rejected": [{ preparedBy: MODULE, setAsideFile: STRING }],
  "superseded-generation": [
    { generation: STRING, supersededGeneration: STRING, sealedAt: NUMBER_OR_NULL, keptUntil: NUMBER_OR_NULL },
  ],
  "replica-unused": [
    { dataAt: NUMBER_OR_NULL, replicaChecked: only(true), generation: STRING, keptUntil: NUMBER },
    { dataAt: NUMBER_OR_NULL, replicaChecked: only(false) },
  ],
};

const noteSchema = (codes: readonly string[], facts: Record<string, object> = {}): object => ({
  type: "object",
  properties: { code: { type: "string", enum: codes }, text: STRING, ...facts },
  required: ["code", "text", ...Object.keys(facts)],
});

/** The JSON schema of a {@link ReplicationNote}: one variant for the codes without fields of their own, then one or two per code with fields. */
export const REPLICATION_NOTE_SCHEMA = {
  oneOf: [
    noteSchema(Object.keys(REPLICATION_NOTE_CODES).filter((code) => !Object.hasOwn(FACTS, code))),
    ...Object.entries(FACTS).flatMap(([code, variants]) => variants.map((facts) => noteSchema([code], facts))),
  ],
};
