import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { preparedRestoreFiles } from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import { customFailure, STATUS_OF } from "@michaelthielemann/kestrel/errors";
import { err, ok, type Err } from "@michaelthielemann/kestrel/result";
import type { Replication, ReplicationNote } from "./impl.ts";
import { measuredBytes } from "./writeBack.ts";

const NOTE: ReplicationNote = {
  code: "local-start",
  text: "replication/sqlite: this process is a local start on a copy of the data, so the database is neither restored from the replica nor replicated into it, and what is saved here is only in the database file",
};

const refused = (what: string): Err<BlobstoreError> =>
  err(
    customFailure(
      "TRANSIENT",
      STATUS_OF.TRANSIENT,
      `replication/sqlite: ${what}, because this process is a local start on a copy of the data, which neither reads nor writes the replica`,
      {
        details: { reason: "local-start" },
        hint: "start the deployed app without KESTREL_LOCAL_START",
      },
    ),
  );

/** The replication of a local start: it opens neither the database nor the blob store, has nothing to seal, says so in its status and its health, and refuses every other call with `details.reason: "local-start"`. */
export function createLocalReplication(config: { file: string }): Replication {
  const file = resolve(config.file);
  const { prepared } = preparedRestoreFiles(file, "replication");
  return {
    sync: async () => refused("the sync did not run"),
    seal: async () => ok(null),
    snapshot: async () => refused("no snapshot was taken"),
    points: async () => refused("the restore points were not listed"),
    prepareRestore: async () => refused("no restore was prepared"),
    status: async () => ({
      generation: null,
      lineage: 0,
      shippedFrames: 0,
      lastSyncAt: null,
      lastSnapshotAt: null,
      lastCheckpointAt: null,
      walBytes: measuredBytes(`${file}-wal`) ?? 0,
      segmentsSinceSnapshot: 0,
      pendingRestore: existsSync(prepared) ? prepared : null,
    }),
    newerGeneration: async () => ({ replicaChecked: false, reason: "local-start" }),
    notes: () => [NOTE],
    health: () => ({ ok: true, note: NOTE.text }),
    settled: async () => {},
    restoreHandled: () => {},
    quiesce: () => {},
    close: () => {},
  };
}
