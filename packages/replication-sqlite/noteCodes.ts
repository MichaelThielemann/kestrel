/** The stable codes of the notes the replication reports in its health and in `replication.readStatus`, with the situation each one stands for. */
export const REPLICATION_NOTE_CODES = {
  "restore-prepared": "a restore is prepared and waits for a restart on this disk",
  "empty-start": "the replica held no snapshot at start, so the database started empty; expected on a first start, a wrong blobstore or prefix on any other",
  "sync-behind": "no sync has succeeded for several sync intervals",
  "other-writer": "another process writes into the same replica",
  "database-size": "the database file is larger than databaseSizeNoteBytes",
  "lock-heartbeat-failed": "the heartbeat of the instance lock could not be written",
  "lock-lost": "the instance lock is lost, so the process no longer holds the database alone; the health is not ok",
} as const;

export type ReplicationNoteCode = keyof typeof REPLICATION_NOTE_CODES;

/** One note with its stable code and the human-readable text the health also carries. */
export interface ReplicationNote {
  code: ReplicationNoteCode;
  text: string;
}
