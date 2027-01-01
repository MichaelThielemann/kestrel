import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr } from "@michaelthielemann/kestrel/result";
import type { Seal } from "./impl.ts";

/**
 * The content of `synced.json`: what the replica held at the end of the last complete sync, counted like a {@link Seal}.
 * It holds everything that was committed before that sync began, at `at` in epoch milliseconds by this machine's clock.
 */
export interface SyncedProof extends Pick<Seal, "lineage" | "lastFrame" | "segments" | "at"> {
  /** Whole milliseconds from the start of the sync until this object was written, by a monotonic clock. The time the store keeps for the object minus this is the start of the sync by the store's clock. */
  durationMs: number;
}

/** How long after its start a process writes `synced.json`, in milliseconds: 24 hours, long enough for the verification of an update. */
export const SYNCED_PROOF_MS = 24 * 60 * 60_000;

const UNWRITTEN =
  "replication/sqlite: could not write synced.json, which shows that the replica is current; the sync shipped every change all the same, and an automatic rollback will be held when nothing else reached the replica lately";

/** Returns what writes a proof under a key, for a sync that began when `performance.now()` was `began`. A store that refuses it is logged once until it accepts one again, and fails nothing. */
export function syncedProofWriter(
  blobs: Blobstore,
  logger: Logger,
): (key: string, counts: Omit<SyncedProof, "durationMs">, began: number) => Promise<void> {
  let refused = false;
  return async (key, counts, began) => {
    const proof: SyncedProof = { ...counts, durationMs: Math.ceil(performance.now() - began) };
    const put = await blobs.put(key, new TextEncoder().encode(JSON.stringify(proof)), {
      contentType: "application/json",
    });
    if (isErr(put) && !refused) logWarn(logger, UNWRITTEN, { key, ...errorData(put.error) });
    refused = isErr(put);
  };
}
