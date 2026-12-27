import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { customFailure, STATUS_OF } from "@michaelthielemann/kestrel/errors";
import { err, type Err } from "@michaelthielemann/kestrel/result";
import type { Backup } from "./impl.ts";

/** The note in the health of a local start. */
export const LOCAL_START_NOTE =
  "backup/blobstore: this process is a local start on a copy of the data, so the file is neither restored from a backup nor backed up";

const refused = (what: string): Err<BlobstoreError> =>
  err(
    customFailure(
      "TRANSIENT",
      STATUS_OF.TRANSIENT,
      `backup/blobstore: ${what}, because this process is a local start on a copy of the data, which neither reads nor writes the backups`,
      {
        details: { reason: "local-start" },
        hint: "start the deployed app without KESTREL_LOCAL_START",
      },
    ),
  );

/** The backup of a local start: it never calls the blob store, restores nothing, and refuses every other call with `details.reason: "local-start"`. */
export function createLocalBackup(config: { key: string }): Backup {
  return {
    key: config.key,
    backup: async () => refused("the backup did not run"),
    prepareRestore: async () => refused("no restore was prepared"),
    restoreWhenMissing: async () => ({ restored: false, key: config.key, size: 0 }),
    versions: async () => refused("the backups were not listed"),
  };
}
