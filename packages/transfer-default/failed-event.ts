import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { JobKind } from "./store.ts";

/** Raises `transfer.failed` for a job that ended in phase `failed`; a bus that rejects is logged, never thrown. */
export async function raiseFailed(events: Events, logger: Logger | undefined, job: { id: string; userId: string; kind: JobKind }, reason: string): Promise<void> {
  try {
    await events.emit("transfer.failed", { jobId: job.id, userId: job.userId, kind: job.kind, reason });
  } catch (error) {
    logger?.error("transfer/default: transfer.failed could not be raised", { jobId: job.id, error: error instanceof Error ? error.message : String(error) });
  }
}

/** How many entries of a finished import ended `failed`, over every area. */
export function failedEntries(summary: Record<string, Record<string, number>>): number {
  return Object.values(summary).reduce((sum, outcomes) => sum + (outcomes.failed ?? 0), 0);
}
