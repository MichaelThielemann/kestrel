import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr } from "@michaelthielemann/kestrel/result";
import type { Seal } from "./impl.ts";

/** The content of `synced.json`: what the replica held at the end of the last complete sync, counted like a {@link Seal}. `at` is the start of that sync in epoch milliseconds; everything committed before it is in the replica. */
export type SyncedProof = Pick<Seal, "lineage" | "lastFrame" | "segments" | "at">;

/** How long after its start a process writes `synced.json`, in milliseconds: 24 hours, long enough for the verification of an update. */
export const SYNCED_PROOF_MS = 24 * 60 * 60_000;

const UNWRITTEN = "replication/sqlite: could not write synced.json, which shows that the replica is current; the sync itself succeeded, and an automatic rollback will be held when nothing else reached the replica lately";

/** Returns what writes a proof under a key. A store that refuses it is logged once until it accepts one again, and fails nothing. */
export function syncedProofWriter(blobs: Blobstore, logger: Logger): (key: string, proof: SyncedProof) => Promise<void> {
  let refused = false;
  return async (key, proof) => {
    const put = await blobs.put(key, new TextEncoder().encode(JSON.stringify(proof)), { contentType: "application/json" });
    if (isErr(put) && !refused) logWarn(logger, UNWRITTEN, { key, ...errorData(put.error) });
    refused = isErr(put);
  };
}
