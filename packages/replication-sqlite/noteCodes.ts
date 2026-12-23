/** The stable codes of the notes the replication reports in its health and in `replication.readStatus`, with the situation each one stands for. */
export const REPLICATION_NOTE_CODES = {
  "wal-lost": "the database, its write-ahead log or its shared memory file was removed or replaced under the running process; the health is not ok, and asks for a restart once everything written is in the replica",
  "earlier-loss": "an earlier process lost files of the database and did not write its log back; a generation of the replica may hold later writes",
  "files-check-failed": "the database files could not be checked",
  "restore-prepared": "a restore is prepared and waits for a restart on this disk",
  "replica-unused": "the missing database was filled from the backup of backup-blobstore, which is set up before replication-sqlite, although the replica holds data",
  "restore-superseded": "a restore of backup-blobstore was not applied because one of replication-sqlite was prepared too; its file is kept",
  "restore-applied": "a restore that backup-blobstore had prepared was applied by this module and replaced the database; the one that was there is kept",
  "restore-rejected": "the prepared restore failed its check at the start and was set aside; the database is the one from before",
  "empty-start": "the replica held no snapshot at start, so the database started empty; expected on a first start, a wrong blobstore or prefix on any other",
  "sync-behind": "no sync has succeeded for several sync intervals",
  "other-writer": "another process writes into the same replica",
  "database-size": "the database file is larger than databaseSizeNoteBytes",
  "lock-check-failed": "the instance lock could not be checked",
  "lock-lost": "the instance lock is lost, so the process no longer holds the database alone; the health is not ok",
} as const;

export type ReplicationNoteCode = keyof typeof REPLICATION_NOTE_CODES;

/** One note with its stable code and the human-readable text the health also carries. */
export interface ReplicationNote {
  code: ReplicationNoteCode;
  text: string;
}
