import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { EntryRuns } from "@michaelthielemann/kestrel-contracts/helpers/jobs.entries";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { BulkConfig } from "./config.ts";
import { DOCUMENT_KINDS, type BulkRoute, type PipelineFacts } from "./derive.ts";
import { carriedOut, givenUp, putBack } from "./outcome.ts";
import { afterRun, pipelineOf } from "./stages.ts";
import { ENTRIES, type EntryRow, type JobRow } from "./store.ts";

export interface LostDeps {
  db: Persistence;
  media?: MediaFiles | undefined;
  now: () => number;
  entries: EntryRuns<EntryRow>;
  routes: ReadonlyMap<string, BulkRoute>;
  facts: () => ReadonlyMap<string, PipelineFacts>;
  progressed: (jobId: string, atMost: number) => Promise<Result<number, KestrelError>>;
  isQuiet: (cutoff: number) => Promise<Result<boolean, KestrelError>>;
}

/** What is made of an entry whose run was lost: what it did is kept, and only the rest runs again. */
export function createLost(
  config: Pick<BulkConfig, "stuckAfterSeconds" | "maxAttempts" | "raiseAhead">,
  { db, media, now, entries, routes, facts, progressed, isQuiet }: LostDeps,
) {
  const recordsWrites = (pipeline: string): boolean => DOCUMENT_KINDS.includes(routes.get(pipeline)?.kind ?? "change");
  const runsThrough = (job: JobRow, row: EntryRow): string => pipelineOf(job, row, routes) ?? job.pipeline;
  const endWritten = (pipeline: string): Partial<EntryRow> =>
    carriedOut(facts().get(pipeline)?.behindRecord ?? [], routes.get(pipeline) ?? { kind: "change" });

  const isCarriedOut = async (
    row: EntryRow,
    job: JobRow,
    kind: BulkRoute["kind"],
  ): Promise<Result<boolean, KestrelError>> => {
    if (media === undefined || recordsWrites(job.pipeline)) return ok(false);
    const file = await media.file(row.targetId);
    if (isErr(file)) return file;
    if (kind === "deleteMedia") return ok(file.value === null);
    const movesOnly = Object.keys(job.body).every((field) => field === "folder");
    return ok(movesOnly && file.value !== null && file.value.folder === job.body.folder);
  };

  const endBefore = async (row: EntryRow, job: JobRow): Promise<Result<Partial<EntryRow> | null, KestrelError>> => {
    if (row.written) return ok(endWritten(runsThrough(job, row)));
    const route = routes.get(job.pipeline);
    if (!row.started || route === undefined) return ok(null);
    const carried = await isCarriedOut(row, job, route.kind);
    if (isErr(carried)) return carried;
    return ok(carried.value ? carriedOut(facts().get(job.pipeline)?.behindAction ?? [], route) : null);
  };

  const endCarriedOut = async (job: JobRow): Promise<Result<void, KestrelError>> => {
    const back = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, state: "pending", started: true });
    if (isErr(back)) return back;
    for (const row of back.value.items) {
      const end = await endBefore(row, job);
      if (isErr(end)) return end;
      if (end.value === null) continue;
      const ended = await db.updateMany<EntryRow>(
        ENTRIES,
        { id: row.id, state: "pending", generation: row.generation },
        afterRun(row, end.value),
      );
      if (isErr(ended)) return ended;
    }
    return ok(undefined);
  };

  const releaseLost = async (job: JobRow): Promise<Result<void, KestrelError>> => {
    const cutoff = now() - config.stuckAfterSeconds * 1000;
    if (job.updatedAt >= cutoff) return ok(undefined);
    const quiet = await isQuiet(cutoff);
    if (isErr(quiet)) return quiet;
    const filter = { jobId: job.id, ...(quiet.value ? {} : { runId: { ne: null } }) };
    const released = await entries.release({
      filter,
      maxAttempts: config.maxAttempts,
      limit: config.raiseAhead,
      whenRetrying: "putBack",
      putBack,
      givenUp: (row) =>
        afterRun(row, row.written ? endWritten(runsThrough(job, row)) : givenUp(row, recordsWrites(job.pipeline))),
    });
    if (isErr(released)) return released;
    const ended = await endCarriedOut(job);
    if (isErr(ended) || !quiet.value) return ended;
    const noted = await progressed(job.id, now());
    return isErr(noted) ? noted : ok(undefined);
  };

  return { recordsWrites, runsThrough, isCarriedOut, endBefore, releaseLost };
}
