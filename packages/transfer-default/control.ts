import { randomUUID } from "node:crypto";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { TransferConfig } from "./config.ts";
import { chosenBlockFields } from "./hidden-blocks.ts";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { OverwritePlan } from "./plan.ts";
import { ENTRIES, JOBS, UNSCHEDULED, type ConflictMode, type EntryCheck, type EntryFailure, type EntryRow, type JobKind, type JobRow, type Mode, type Outcome, type Pass, type Summary } from "./store.ts";

const DAY_MS = 86_400_000;

/** One entry of a job's report. */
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
  notes: TransferReportLine[];
  problems: Pick<EntryCheck, "missing" | "broken" | "cycle" | "defer" | "path" | "hiddenBlocks" | "incomplete">;
  /** After the check pass of an import: what an import with `conflictMode` `overwrite` does with the entry; `null` before it and for an export. */
  overwrite: OverwritePlan | null;
}

/** How many entries the check found conflicting, changed or invalid: `transfer.confirm` with `conflictMode` `stop` refuses to start while there is one. */
export function stopBlocking(summary: Summary | null): number {
  return Object.values(summary ?? {}).reduce((sum, counts) => sum + (counts.invalid ?? 0) + (counts.conflict ?? 0) + (counts.changed ?? 0), 0);
}

function labelOf(row: EntryRow): string | null {
  for (const key of ["title", "name", "label", "filename", "username", "slug"]) {
    const value = row.data[key];
    if (typeof value === "string" && value !== "") return value.slice(0, 200);
  }
  return null;
}

/** What the job's creator and the holders of the import permission do with a job: check, confirm, cancel, retry, read its report. */
export function createControl(config: TransferConfig, deps: { db: Persistence; now: () => number }) {
  const { db, now } = deps;
  return {
    /** Starts the check pass of a staged or checked job of `userId` in `mode`; `omitHiddenBlocks` drops the hidden blocks of the incoming documents from the block fields their export routes name. */
    async check(jobId: string, userId: string, mode: Mode, omitHiddenBlocks = false): Promise<Result<JobRow, KestrelError>> {
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      if (job.value === null || job.value.userId !== userId) return err(failure("NOT_FOUND", "transfer/default: no such job of the caller"));
      if (job.value.phase !== "staged" && job.value.phase !== "checked") return err(failure("CONFLICT", "transfer/default: only a staged or checked job can be checked", { details: { reason: "phase", phase: job.value.phase } }));
      const chosen = omitHiddenBlocks ? chosenBlockFields(job.value.manifest, config.exports) : null;
      if (chosen !== null && chosen.size === 0) {
        const content = isRecord(job.value.manifest) && isRecord(job.value.manifest.areas) && isRecord(job.value.manifest.areas.content) ? Object.keys(job.value.manifest.areas.content) : [];
        return err(failure("VALIDATION", `transfer/default: omitHiddenBlocks needs a collection of the file whose export route names its block fields (blockFields) as json fields of the file, and ${content.length === 0 ? "the file holds no collection" : `none of ${content.map((collection) => `"${collection}"`).join(", ")} does`}`, { details: { reason: "omit-hidden-blocks" } }));
      }
      const reset = await db.updateMany<EntryRow>(ENTRIES, { jobId }, { ...UNSCHEDULED, state: "staged", passes: [], updatedAt: now() });
      if (isErr(reset)) return reset;
      const removed = await db.deleteMany(ENTRIES, { jobId, area: { in: ["details", "flag"] } });
      if (isErr(removed)) return removed;
      const at = now();
      const updated = await db.updateMany<JobRow>(JOBS, { id: jobId, phase: job.value.phase }, { phase: "checking", mode, nonce: randomUUID(), generation: job.value.generation + 1, summary: null, hiddenBlocks: null, overwrite: null, broken: null, incomplete: null, planned: false, wave: null, waves: null, conflictMode: null, removeHiddenBlocks: false, omitHiddenBlockFields: chosen === null ? null : Object.fromEntries(chosen), busyAt: 0, updatedAt: at, expiresAt: at + config.jobRetentionDays * DAY_MS });
      if (isErr(updated)) return updated;
      if (updated.value !== 1) return err(failure("CONFLICT", "transfer/default: the job changed meanwhile", { details: { reason: "phase" } }));
      const after = await db.findOne<JobRow>(JOBS, { id: jobId });
      return isErr(after) ? after : after.value === null ? err(failure("NOT_FOUND", "transfer/default: no such job")) : ok(after.value);
    },

    /** Confirms a checked job of `userId` and starts its import; `stop` refuses while the check found a conflict or an invalid entry. */
    async confirm(jobId: string, userId: string, conflictMode: ConflictMode, includeBroken: boolean, removeHiddenBlocks = false): Promise<Result<JobRow, KestrelError>> {
      if (removeHiddenBlocks && conflictMode !== "overwrite") return err(failure("VALIDATION", `transfer/default: removeHiddenBlocks takes effect only with conflictMode overwrite; ${conflictMode} never writes over a stored document`, { details: { reason: "remove-hidden-blocks" } }));
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      if (job.value === null) return err(failure("NOT_FOUND", "transfer/default: no such job"));
      if (job.value.userId !== userId) return err(failure("FORBIDDEN", "transfer/default: only the user who created the job can confirm it", { details: { reason: "creator" } }));
      if (job.value.phase !== "checked") return err(failure("CONFLICT", "transfer/default: only a checked job can be confirmed", { details: { reason: "phase", phase: job.value.phase } }));
      if (conflictMode === "stop") {
        const blocking = stopBlocking(job.value.summary);
        if (blocking > 0) return err(failure("CONFLICT", `transfer/default: the check found ${blocking} conflicting, changed or invalid entries; the stop mode does not start`, { details: { reason: "stop", count: blocking } }));
      }
      const updated = await db.updateMany<JobRow>(JOBS, { id: jobId, phase: "checked" }, { phase: "importing", conflictMode, includeBroken, removeHiddenBlocks, planned: false, wave: null, waves: null, busyAt: 0, updatedAt: now() });
      if (isErr(updated)) return updated;
      if (updated.value !== 1) return err(failure("CONFLICT", "transfer/default: the job changed meanwhile", { details: { reason: "phase" } }));
      const after = await db.findOne<JobRow>(JOBS, { id: jobId });
      return isErr(after) ? after : after.value === null ? err(failure("NOT_FOUND", "transfer/default: no such job")) : ok(after.value);
    },

    /** Cancels a job in its check pass, import or export; what an import wrote stays, what an export read is removed by the next sweep. With `kind`, a job of the other kind is not found, exactly like an unknown id. */
    async cancel(jobId: string, kind?: JobKind): Promise<Result<JobRow, KestrelError>> {
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      if (job.value === null || (kind !== undefined && job.value.kind !== kind)) return err(failure("NOT_FOUND", "transfer/default: no such job"));
      const phase = job.value.phase;
      if (phase !== "staged" && phase !== "checking" && phase !== "checked" && phase !== "importing" && phase !== "relinking" && phase !== "exporting" && phase !== "packing") return err(failure("CONFLICT", "transfer/default: the job cannot be cancelled now", { details: { reason: "phase", phase } }));
      const updated = await db.updateMany<JobRow>(JOBS, { id: jobId, phase }, { phase: "cancelled", finishedAt: now(), updatedAt: now(), ...(job.value.kind === "export" ? { expiresAt: now(), runId: null, exportLock: null } : {}) });
      if (isErr(updated)) return updated;
      if (updated.value !== 1) return err(failure("CONFLICT", "transfer/default: the job changed meanwhile", { details: { reason: "phase" } }));
      if (phase === "importing" || phase === "relinking") {
        const deferred = await db.updateMany<EntryRow>(ENTRIES, { jobId, outcome: "deferred", state: { in: ["settled", "pending", "scheduled", "retrying"] } }, { state: "settled", reason: "relink-not-run", updatedAt: now() });
        if (isErr(deferred)) return deferred;
        const rows = await db.updateMany<EntryRow>(ENTRIES, { jobId, state: { in: ["pending", "scheduled", "retrying"] } }, { state: "settled", outcome: "cancelled", updatedAt: now() });
        if (isErr(rows)) return rows;
      }
      const after = await db.findOne<JobRow>(JOBS, { id: jobId });
      return isErr(after) ? after : after.value === null ? err(failure("NOT_FOUND", "transfer/default: no such job")) : ok(after.value);
    },

    /** Schedules the failed entries of a finished job of `userId` again, with the entries and references a stop left undone, under a new generation. */
    async retry(jobId: string, userId: string): Promise<Result<JobRow, KestrelError>> {
      const job = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(job)) return job;
      if (job.value === null) return err(failure("NOT_FOUND", "transfer/default: no such job"));
      if (job.value.userId !== userId) return err(failure("FORBIDDEN", "transfer/default: only the user who created the job can retry it", { details: { reason: "creator" } }));
      if (job.value.phase !== "finished" || job.value.kind === "export") return err(failure("CONFLICT", "transfer/default: only a finished import can retry its failed entries", { details: { reason: "phase", phase: job.value.phase } }));
      const failed = await db.updateMany<EntryRow>(ENTRIES, { jobId, outcome: "failed" }, { state: "pending", outcome: null, failure: null, attempts: 0, runId: null, updatedAt: now() });
      if (isErr(failed)) return failed;
      const stopped = await db.updateMany<EntryRow>(ENTRIES, { jobId, outcome: "skipped", reason: "stopped" }, { state: "pending", outcome: null, reason: null, attempts: 0, runId: null, updatedAt: now() });
      if (isErr(stopped)) return stopped;
      const unlinked = await db.updateMany<EntryRow>(ENTRIES, { jobId, outcome: "deferred", reason: "relink-not-run" }, { relink: true, reason: null, updatedAt: now() });
      if (isErr(unlinked)) return unlinked;
      if (failed.value + stopped.value + unlinked.value === 0) return err(failure("CONFLICT", "transfer/default: the job has no failed entries and no unlinked references", { details: { reason: "none-failed" } }));
      const next = await db.findMany<EntryRow>(ENTRIES, { jobId, state: "pending", pass: "import" }, { sort: { wave: "asc" }, limit: 1 });
      if (isErr(next)) return next;
      const updated = await db.updateMany<JobRow>(JOBS, { id: jobId, phase: "finished" }, { phase: "importing", wave: next.value.items[0]?.wave ?? null, generation: job.value.generation + 1, finishedAt: null, updatedAt: now() });
      if (isErr(updated)) return updated;
      const after = await db.findOne<JobRow>(JOBS, { id: jobId });
      return isErr(after) ? after : after.value === null ? err(failure("NOT_FOUND", "transfer/default: no such job")) : ok(after.value);
    },

    /** How many of a job's entries are settled. */
    async progress(jobId: string): Promise<Result<{ total: number; settled: number }, KestrelError>> {
      const total = await db.count(ENTRIES, { jobId });
      if (isErr(total)) return total;
      const settled = await db.count(ENTRIES, { jobId, state: "settled" });
      return isErr(settled) ? settled : ok({ total: total.value, settled: settled.value });
    },

    /** One page of a job's report, in entry order; `outcome` narrows it to one outcome. */
    async report(jobId: string, limit: number, offset: number, outcome?: string): Promise<Result<{ items: ReportEntry[]; total: number }, KestrelError>> {
      const page = await db.findMany<EntryRow>(ENTRIES, { jobId, ...(outcome === undefined ? {} : { outcome }) }, { sort: { n: "asc" }, limit, offset, withTotal: true });
      if (isErr(page)) return page;
      const items = page.value.items.map((row): ReportEntry => {
        const check = row.check;
        const problems: ReportEntry["problems"] = {};
        if (check?.missing) problems.missing = check.missing;
        if (check?.broken) problems.broken = check.broken;
        if (check?.cycle) problems.cycle = check.cycle;
        if (row.defer) problems.defer = row.defer;
        if (check?.path) problems.path = check.path;
        if (check?.hiddenBlocks) problems.hiddenBlocks = check.hiddenBlocks;
        if (check?.incomplete) problems.incomplete = check.incomplete;
        return { entry: row.n, area: row.area, collection: row.collection, locale: row.locale, sourceId: row.sourceId, targetId: row.targetId ?? check?.existingId ?? null, label: labelOf(row), check: check?.status ?? null, outcome: row.outcome, reason: row.reason ?? check?.reason ?? null, passes: row.passes, attempts: row.attempts, failure: row.failure ?? check?.failure ?? null, notes: row.notes ?? [], problems, overwrite: row.overwrite ?? null };
      });
      return ok({ items, total: page.value.total });
    },
  };
}

/** The operations {@link createControl} builds. */
export type Control = ReturnType<typeof createControl>;
