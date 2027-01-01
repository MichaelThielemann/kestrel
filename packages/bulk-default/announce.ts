import { createHash } from "node:crypto";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { moveJob } from "@michaelthielemann/kestrel-contracts/helpers/jobs.steps";
import type { LifecycleDeps } from "./lifecycle.ts";
import { ENDED_PHASES, ENTRIES, JOBS, type JobRow } from "./store.ts";

const OWED_PER_PASS = 100;

/** What {@link createAnnouncing} answers. */
export interface Announcing {
  /** Whether nobody has to be told how a job ended that goes to `phase`: every entry is through and none failed. */
  settledBy: (jobId: string, phase: JobRow["phase"]) => Promise<Result<boolean, KestrelError>>;
  /** Raises `bulk.finished` for an ended job and notes it once `emit` returned; an `emit` that throws leaves the job owed, with a line in the log for each new cause. */
  announce: (job: JobRow) => Promise<Result<void, KestrelError>>;
  /** Announces the ended jobs still owed, at most a hundred in one pass; the next pass goes on behind them. */
  announceOwed: () => Promise<Result<void, KestrelError>>;
}

/** Tells by `bulk.finished` how a job ended. Each attempt for the same end of a job carries the same `eventId`. */
export function createAnnouncing({ db, events, logger }: LifecycleDeps): Announcing {
  const raising = new Set<string>();
  const logged = new Map<string, string>();
  let behind = "";

  const failedIn = (jobId: string) => db.count(ENTRIES, { jobId, state: "failed" });

  const raise = async (job: JobRow, eventId: string): Promise<Result<void, KestrelError>> => {
    const failed = await failedIn(job.id);
    if (isErr(failed)) return failed;
    const { id, phase, generation } = job;
    const owed = await db.findOne<JobRow>(JOBS, { id, phase, generation, announced: false });
    if (isErr(owed)) return owed;
    if (owed.value === null) return ok(undefined);
    try {
      await events.emit("bulk.finished", {
        eventId,
        jobId: job.id,
        userId: job.userId,
        action: job.action,
        collection: job.collection,
        state: job.phase,
        failed: failed.value,
      });
    } catch (error) {
      const data = errorData(error);
      const cause = `${data.error}: ${data.cause ?? ""}`;
      if (logged.get(job.id) !== cause)
        logger?.error(
          "bulk/default: bulk.finished could not be raised, or a listener of it failed, so the user may not be told by a message that the job ended with failures or was stopped; the job itself shows it, and bulk.advance raises it again until the job is removed",
          { jobId: job.id, ...data },
        );
      logged.set(job.id, cause);
      return ok(undefined);
    }
    logged.delete(job.id);
    const noted = await moveJob(db, JOBS, job, { announced: true }, { announced: false });
    return isErr(noted) ? noted : ok(undefined);
  };

  const announce = async (job: JobRow): Promise<Result<void, KestrelError>> => {
    const eventId = createHash("sha256")
      .update(`${job.id}:${String(job.endedAt)}`)
      .digest("hex");
    if (raising.has(eventId)) return ok(undefined);
    raising.add(eventId);
    try {
      return await raise(job, eventId);
    } finally {
      raising.delete(eventId);
    }
  };

  return {
    settledBy: async (jobId, phase) => {
      if (phase === "stopped") return ok(false);
      const failed = await failedIn(jobId);
      return isErr(failed) ? failed : ok(failed.value === 0);
    },
    announce,
    announceOwed: async () => {
      const from = behind;
      const owed = await db.findMany<JobRow>(
        JOBS,
        { announced: false, phase: { in: [...ENDED_PHASES] }, id: { gt: from } },
        { sort: { id: "asc" }, limit: OWED_PER_PASS + 1 },
      );
      if (isErr(owed)) return owed;
      const jobs = owed.value.items.slice(0, OWED_PER_PASS);
      behind = owed.value.items.length > OWED_PER_PASS ? (jobs.at(-1)?.id ?? "") : "";
      const ids = new Set(jobs.map((job) => job.id));
      for (const id of logged.keys())
        if (id > from && (behind === "" || id <= behind) && !ids.has(id)) logged.delete(id);
      for (const job of jobs) {
        const announced = await announce(job);
        if (isErr(announced)) return announced;
      }
      return ok(undefined);
    },
  };
}
