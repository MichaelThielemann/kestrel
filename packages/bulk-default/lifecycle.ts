import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { moveJob } from "@michaelthielemann/kestrel-contracts/helpers/jobs.steps";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { BulkConfig } from "./config.ts";
import { ENTRIES, JOBS, type BulkStop, type EntryRow, type JobRow } from "./store.ts";

const DAY_MS = 86_400_000;

export interface LifecycleDeps {
  db: Persistence;
  events: Events;
  logger?: Logger | undefined;
  now: () => number;
}

/** What {@link createLifecycle} answers. Each method changes a job only while it is in the phase it was read in; `false` when it is not. */
export interface Lifecycle {
  finish: (job: JobRow) => Promise<Result<boolean, KestrelError>>;
  /** Ends the job before its last entry; the entries that wait stay as they are. */
  stop: (job: JobRow, stop: BulkStop) => Promise<Result<boolean, KestrelError>>;
  /** Takes back what waits to run and ends a job being cancelled once no entry runs any more; `false` while one does. */
  closeCancelled: (job: JobRow) => Promise<Result<boolean, KestrelError>>;
  /** Makes what is left of an ended job ready to run, then lets it run. */
  resume: (job: JobRow) => Promise<Result<boolean, KestrelError>>;
}

/** The ways a job ends and starts anew. A job that ends stopped or with failures raises `bulk.finished` for the user who started it. */
export function createLifecycle(
  config: Pick<BulkConfig, "retentionDays">,
  { db, events, logger, now }: LifecycleDeps,
): Lifecycle {
  const takeBack = (jobId: string) =>
    db.updateMany<EntryRow>(
      ENTRIES,
      { jobId, state: { in: ["scheduled", "retrying"] } },
      { state: "pending", runId: null },
    );

  const raiseFinished = async (job: JobRow, state: JobRow["phase"]): Promise<Result<void, KestrelError>> => {
    const failed = await db.count(ENTRIES, { jobId: job.id, state: "failed" });
    if (isErr(failed)) return failed;
    if (failed.value === 0 && state !== "stopped") return ok(undefined);
    try {
      await events.emit("bulk.finished", {
        jobId: job.id,
        userId: job.userId,
        action: job.action,
        collection: job.collection,
        state,
        failed: failed.value,
      });
    } catch (error) {
      logger?.error(
        "bulk/default: bulk.finished could not be raised, so nobody is told by a message that the job ended with failures or was stopped; the job itself shows it",
        { jobId: job.id, ...errorData(error) },
      );
    }
    return ok(undefined);
  };

  const end = async (
    job: JobRow,
    phase: "finished" | "cancelled" | "stopped",
    stop: BulkStop | null = null,
  ): Promise<Result<boolean, KestrelError>> => {
    const at = now();
    const moved = await moveJob(db, JOBS, job, {
      phase,
      stop,
      slot: null,
      endedAt: at,
      expiresAt: at + config.retentionDays * DAY_MS,
      updatedAt: at,
    });
    if (isErr(moved) || !moved.value) return moved;
    const taken = await takeBack(job.id);
    if (isErr(taken)) return taken;
    const raised = await raiseFinished(job, phase);
    return isErr(raised) ? raised : ok(true);
  };

  return {
    finish: (job) => end(job, "finished"),
    stop: (job, stop) => end(job, "stopped", stop),
    closeCancelled: async (job) => {
      const taken = await takeBack(job.id);
      if (isErr(taken)) return taken;
      const running = await db.count(ENTRIES, { jobId: job.id, state: "running" });
      if (isErr(running)) return running;
      return running.value > 0 ? ok(false) : end(job, "cancelled");
    },
    resume: async (job) => {
      const again = await db.updateMany<EntryRow>(
        ENTRIES,
        { jobId: job.id, state: "failed", retryable: true },
        { state: "pending", attempts: 0, retryable: false, runId: null },
      );
      if (isErr(again)) return again;
      const taken = await takeBack(job.id);
      if (isErr(taken)) return taken;
      const fresh = await db.updateMany<EntryRow>(
        ENTRIES,
        { jobId: job.id, state: "pending" },
        { attempts: 0, deferredAt: null },
      );
      if (isErr(fresh)) return fresh;
      return moveJob(db, JOBS, job, { phase: "running", updatedAt: now() });
    },
  };
}
