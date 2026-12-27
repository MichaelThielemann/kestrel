import { randomUUID } from "node:crypto";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { TransferConfig } from "./config.ts";
import { chosenBlockFields } from "./hidden-blocks.ts";
import { BLOCK_FIELDS_HINT } from "./hints.ts";
import { cancelEntries, hasUndone, prepareEntries, type HeldJob } from "./claims.ts";
import { changedMeanwhile, wrongPhase } from "./phase.ts";
import type { CorrectedLine, CorrectedMoreLine } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { OverwritePlan } from "./plan.ts";
import {
  ENTRIES,
  JOBS,
  OPEN,
  type Area,
  type ConflictMode,
  type EntryCheck,
  type EntryFailure,
  type EntryRow,
  type JobKind,
  type JobRow,
  type Mode,
  type Outcome,
  type Pass,
  type Summary,
} from "./store.ts";

const DAY_MS = 86_400_000;

/** One entry of a job's report. */
/** A note as the report answers it. The members beside those of the line belong to the reasons `corrected` and `corrected-more`. */
export type ReportNote = TransferReportLine &
  Partial<Pick<CorrectedLine, "path" | "changes" | "removed" | "markup">> &
  Partial<Pick<CorrectedMoreLine, "total" | "counts">>;

export interface ReportEntry {
  entry: number;
  area: string;
  collection: string | null;
  locale: string | null;
  sourceId: string | null;
  targetId: string | null;
  label: string | null;
  check: string | null;
  outcome: Outcome | null;
  reason: string | null;
  passes: Pass[];
  attempts: number;
  failure: EntryFailure | null;
  /** What the steps of the entry's runs did not take from the file, e.g. a workflow state they did not keep. */
  notes: ReportNote[];
  problems: Pick<
    EntryCheck,
    | "matches"
    | "missing"
    | "broken"
    | "cycle"
    | "defer"
    | "path"
    | "hiddenBlocks"
    | "undeclared"
    | "undeclaredInFile"
    | "incomplete"
  >;
  /** After the check pass of an import: what an import with `conflictMode` `overwrite` does with the entry; `null` before it and for an export. */
  overwrite: OverwritePlan | null;
}

/** How many entries the check found conflicting, changed or invalid: `transfer.confirm` with `conflictMode` `stop` refuses to start while there is one. */
export function stopBlocking(summary: Summary | null): number {
  return Object.values(summary ?? {}).reduce(
    (sum, counts) => sum + (counts.invalid ?? 0) + (counts.conflict ?? 0) + (counts.changed ?? 0),
    0,
  );
}

function labelOf(row: EntryRow): string | null {
  for (const key of ["title", "name", "label", "filename", "username", "slug"]) {
    const value = row.data[key];
    if (typeof value === "string" && value !== "") return value.slice(0, 200);
  }
  return null;
}

const REPORTED: Area[] = ["content", "media", "framing", "users", "details", "flag"];

/** What the job's creator and the holders of the import permission do with a job: check, confirm, cancel, retry, read its report. */
export function createControl(
  config: TransferConfig,
  deps: {
    db: Persistence;
    now: () => number;
    removeParts: (jobId: string) => Promise<KestrelError | null>;
    failWithoutFiles: (job: JobRow) => Promise<KestrelError | null>;
    logger?: Logger | undefined;
  },
) {
  const { db, now } = deps;
  const start = async (job: HeldJob, unfinished: string, notStarted: string): Promise<Result<JobRow, KestrelError>> => {
    const prepared = await prepareEntries(db, job, now);
    if (isErr(prepared))
      deps.logger?.error(`transfer/default: ${unfinished} after stuckAfterSeconds`, {
        jobId: job.id,
        ...errorData(prepared.error),
      });
    const after = await db.findOne<JobRow>(JOBS, { id: job.id });
    if (isErr(after)) return after;
    const started = !isErr(prepared) && prepared.value;
    if (after.value === null || (!started && after.value.phase === "cancelled"))
      return changedMeanwhile(db, job.id, notStarted);
    return ok(after.value);
  };
  const discardUpload = async (jobId: string): Promise<Result<boolean, KestrelError>> => {
    const at = now();
    const updated = await db.updateMany<JobRow>(
      JOBS,
      { id: jobId, phase: { in: OPEN } },
      { phase: "cancelled", finishedAt: at, updatedAt: at, busyAt: 0, expiresAt: at, parts: [] },
    );
    if (isErr(updated)) return updated;
    if (updated.value !== 1) return ok(false);
    const left = await deps.removeParts(jobId);
    if (left !== null)
      deps.logger?.error(
        "transfer/default: the upload was cancelled, and removing its parts failed; the next transfer.sweep removes them",
        { jobId, ...errorData(left) },
      );
    return ok(true);
  };
  return {
    /** Cancels an upload that is still open and removes its parts; `false`, with nothing changed, for a job in any other phase. */
    discardUpload,

    /** Starts the check pass of a staged or checked job of `userId` in `mode`, or ends the job as `failed` when a file its staging wrote is gone; `omitHiddenBlocks` drops the hidden blocks of the incoming documents from the block fields their export routes name. A reset of the entries that is cut off here is finished by `transfer.advance` before it checks one. */
    async check(
      jobId: string,
      userId: string,
      mode: Mode,
      omitHiddenBlocks = false,
    ): Promise<Result<JobRow, KestrelError>> {
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      if (job.value === null || job.value.userId !== userId)
        return err(failure("NOT_FOUND", "transfer/default: no such job of the caller"));
      if (job.value.phase !== "staged" && job.value.phase !== "checked")
        return err(
          wrongPhase(
            job.value,
            `the job is in phase ${job.value.phase}, and only a staged or checked job can be checked`,
          ),
        );
      const chosen = omitHiddenBlocks ? chosenBlockFields(job.value.manifest, config.exports) : null;
      if (chosen !== null && chosen.size === 0) {
        const content =
          isRecord(job.value.manifest) &&
          isRecord(job.value.manifest.areas) &&
          isRecord(job.value.manifest.areas.content)
            ? Object.keys(job.value.manifest.areas.content)
            : [];
        const cause =
          content.length === 0
            ? "the file holds no collection"
            : `no export route names a block field the file has for ${content.map((collection) => `"${collection}"`).join(", ")}`;
        return err(
          failure("VALIDATION", `transfer/default: omitHiddenBlocks has nothing to leave out, because ${cause}`, {
            details: { reason: "omit-hidden-blocks" },
            ...(content.length === 0 ? {} : { hint: BLOCK_FIELDS_HINT }),
          }),
        );
      }
      const lost = await deps.failWithoutFiles(job.value);
      if (lost !== null) return err(lost);
      const at = now();
      const nonce = job.value.nonce ?? randomUUID();
      const updated = await db.updateMany<JobRow>(
        JOBS,
        { id: jobId, phase: job.value.phase },
        {
          phase: "checking",
          mode,
          nonce,
          generation: job.value.generation + 1,
          summary: null,
          hiddenBlocks: null,
          undeclared: null,
          overwrite: null,
          broken: null,
          incomplete: null,
          planned: false,
          wave: null,
          waves: null,
          conflictMode: null,
          removeHiddenBlocks: false,
          removeUndeclared: false,
          omitHiddenBlockFields: chosen === null ? null : Object.fromEntries(chosen),
          busyAt: at,
          updatedAt: at,
          expiresAt: at + config.jobRetentionDays * DAY_MS,
        },
      );
      if (isErr(updated)) return updated;
      if (updated.value !== 1) return changedMeanwhile(db, jobId, "this request started no check");
      return start(
        { id: jobId, phase: "checking", busyAt: at },
        "the check was started, and resetting its entries failed; transfer.advance resets them",
        "this request started no check",
      );
    },

    /** Confirms a checked job of `userId` and starts its import, or ends the job as `failed` when a file its staging wrote is gone; `stop` refuses while the check found a conflict or an invalid entry. */
    async confirm(
      jobId: string,
      userId: string,
      conflictMode: ConflictMode,
      includeBroken: boolean,
      removeHiddenBlocks = false,
      removeUndeclared = false,
    ): Promise<Result<JobRow, KestrelError>> {
      if (removeHiddenBlocks && conflictMode !== "overwrite")
        return err(
          failure(
            "VALIDATION",
            `transfer/default: removeHiddenBlocks takes effect only with conflictMode overwrite; ${conflictMode} never writes over a stored document`,
            { details: { reason: "remove-hidden-blocks" } },
          ),
        );
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      if (job.value === null) return err(failure("NOT_FOUND", "transfer/default: no such job"));
      if (job.value.userId !== userId)
        return err(
          failure("FORBIDDEN", "transfer/default: only the user who created the job can confirm it", {
            details: { reason: "creator" },
          }),
        );
      if (job.value.phase !== "checked")
        return err(
          wrongPhase(job.value, `the job is in phase ${job.value.phase}, and only a checked job can be confirmed`),
        );
      if (conflictMode === "stop") {
        const blocking = stopBlocking(job.value.summary);
        if (blocking > 0)
          return err(
            failure(
              "CONFLICT",
              `transfer/default: the check found ${blocking} conflicting, changed or invalid entries; the stop mode does not start`,
              { details: { reason: "stop", count: blocking } },
            ),
          );
      }
      const lost = await deps.failWithoutFiles(job.value);
      if (lost !== null) return err(lost);
      const updated = await db.updateMany<JobRow>(
        JOBS,
        { id: jobId, phase: "checked" },
        {
          phase: "importing",
          conflictMode,
          includeBroken,
          removeHiddenBlocks,
          removeUndeclared,
          planned: false,
          wave: null,
          waves: null,
          busyAt: 0,
          updatedAt: now(),
        },
      );
      if (isErr(updated)) return updated;
      if (updated.value !== 1) return changedMeanwhile(db, jobId, "this request changed nothing");
      const after = await db.findOne<JobRow>(JOBS, { id: jobId });
      return isErr(after)
        ? after
        : after.value === null
          ? err(failure("NOT_FOUND", "transfer/default: no such job"))
          : ok(after.value);
    },

    /** Cancels an open upload, or a job in its check pass, import or export; the parts of an upload are removed with it, what an import wrote stays, and `transfer.advance` settles the entries this request could not. What an export read is removed by the next sweep. With `kind`, a job of the other kind is not found, exactly like an unknown id. */
    async cancel(jobId: string, kind?: JobKind): Promise<Result<JobRow, KestrelError>> {
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      if (job.value === null || (kind !== undefined && job.value.kind !== kind))
        return err(failure("NOT_FOUND", "transfer/default: no such job"));
      const phase = job.value.phase;
      if (OPEN.includes(phase)) {
        const discarded = await discardUpload(jobId);
        if (isErr(discarded)) return discarded;
        if (!discarded.value) return changedMeanwhile(db, jobId, "this request changed nothing");
        const upload = await db.findOne<JobRow>(JOBS, { id: jobId });
        return isErr(upload)
          ? upload
          : upload.value === null
            ? err(failure("NOT_FOUND", "transfer/default: no such job"))
            : ok(upload.value);
      }
      if (
        phase !== "staged" &&
        phase !== "checking" &&
        phase !== "checked" &&
        phase !== "importing" &&
        phase !== "relinking" &&
        phase !== "exporting" &&
        phase !== "packing"
      )
        return err(wrongPhase(job.value, `a job in phase ${phase} cannot be cancelled`));
      const at = now();
      const importing = phase === "importing" || phase === "relinking";
      const updated = await db.updateMany<JobRow>(
        JOBS,
        { id: jobId, phase },
        {
          phase: "cancelled",
          finishedAt: at,
          updatedAt: at,
          busyAt: importing ? at : 0,
          ...(job.value.kind === "export" ? { expiresAt: at, runId: null, exportLock: null } : {}),
        },
      );
      if (isErr(updated)) return updated;
      if (updated.value !== 1) return changedMeanwhile(db, jobId, "this request changed nothing");
      const unsettled = importing ? await cancelEntries(db, jobId, now).catch((thrown: unknown) => thrown) : null;
      if (unsettled !== null)
        deps.logger?.error(
          "transfer/default: the import was cancelled, and settling its entries failed; the next transfer.advance settles them",
          { jobId, ...errorData(unsettled) },
        );
      const after = await db.findOne<JobRow>(JOBS, { id: jobId });
      return isErr(after)
        ? after
        : after.value === null
          ? err(failure("NOT_FOUND", "transfer/default: no such job"))
          : ok(after.value);
    },

    /** Schedules the failed entries of a finished job of `userId` again, with the entries and references a stop left undone, under a new generation. A change of the entries that is cut off here is finished by `transfer.advance`. */
    async retry(jobId: string, userId: string): Promise<Result<JobRow, KestrelError>> {
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      if (job.value === null) return err(failure("NOT_FOUND", "transfer/default: no such job"));
      if (job.value.userId !== userId)
        return err(
          failure("FORBIDDEN", "transfer/default: only the user who created the job can retry it", {
            details: { reason: "creator" },
          }),
        );
      if (job.value.phase !== "finished" || job.value.kind === "export")
        return err(
          wrongPhase(
            job.value,
            `the ${job.value.kind} is in phase ${job.value.phase}, and only a finished import can retry its failed entries`,
          ),
        );
      const undone = await hasUndone(db, jobId);
      if (isErr(undone)) return undone;
      if (!undone.value)
        return err(
          failure("CONFLICT", "transfer/default: the job has no failed entries and no unlinked references", {
            details: { reason: "none-failed" },
          }),
        );
      const at = now();
      const updated = await db.updateMany<JobRow>(
        JOBS,
        { id: jobId, phase: "finished" },
        {
          phase: "importing",
          planned: true,
          busyAt: at,
          wave: null,
          generation: job.value.generation + 1,
          finishedAt: null,
          updatedAt: at,
        },
      );
      if (isErr(updated)) return updated;
      if (updated.value !== 1) return changedMeanwhile(db, jobId, "this request changed nothing");
      return start(
        { id: jobId, phase: "importing", busyAt: at },
        "the retry was started, and scheduling its entries failed; transfer.advance schedules them",
        "this request started no retry",
      );
    },

    /** How many of a job's entries are settled. */
    async progress(jobId: string): Promise<Result<{ total: number; settled: number }, KestrelError>> {
      const total = await db.count(ENTRIES, { jobId });
      if (isErr(total)) return total;
      const settled = await db.count(ENTRIES, { jobId, state: "settled" });
      return isErr(settled) ? settled : ok({ total: total.value, settled: settled.value });
    },

    /** One page of a job's report, in entry order; `outcome` narrows it to one outcome. */
    async report(
      jobId: string,
      limit: number,
      offset: number,
      outcome?: string,
    ): Promise<Result<{ items: ReportEntry[]; total: number }, KestrelError>> {
      const page = await db.findMany<EntryRow>(
        ENTRIES,
        { jobId, ...(outcome === undefined ? { area: { in: REPORTED } } : { outcome }) },
        { sort: { n: "asc" }, limit, offset, withTotal: true },
      );
      if (isErr(page)) return page;
      const items = page.value.items.map((row): ReportEntry => {
        const check = row.check;
        const problems: ReportEntry["problems"] = {};
        if (check?.matches) problems.matches = check.matches;
        if (check?.missing) problems.missing = check.missing;
        if (check?.broken) problems.broken = check.broken;
        if (check?.cycle) problems.cycle = check.cycle;
        if (row.defer) problems.defer = row.defer;
        if (check?.path) problems.path = check.path;
        if (check?.hiddenBlocks) problems.hiddenBlocks = check.hiddenBlocks;
        if (check?.undeclared) problems.undeclared = check.undeclared;
        if (check?.undeclaredInFile) problems.undeclaredInFile = check.undeclaredInFile;
        if (check?.incomplete) problems.incomplete = check.incomplete;
        return {
          entry: row.n,
          area: row.area,
          collection: row.collection,
          locale: row.locale,
          sourceId: row.sourceId,
          targetId: row.targetId ?? check?.existingId ?? null,
          label: labelOf(row),
          check: check?.status ?? null,
          outcome: row.outcome,
          reason: row.reason ?? check?.reason ?? null,
          passes: row.passes,
          attempts: row.attempts,
          failure: row.failure ?? check?.failure ?? null,
          notes: row.notes ?? [],
          problems,
          overwrite: row.overwrite ?? null,
        };
      });
      return ok({ items, total: page.value.total });
    },
  };
}

/** The operations {@link createControl} builds. */
export type Control = ReturnType<typeof createControl>;
