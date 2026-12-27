import type { DetachedTranslation } from "@michaelthielemann/kestrel-contracts/detachedTranslations";
import type { BulkRoute } from "./derive.ts";
import type { BulkEntryReason } from "./reasons.ts";
import type { EntryFailure, EntryRow, FailedRun, Follow, JobRow } from "./store.ts";

/** The pipeline the next or current run of the entry goes through: the one of its job, or for a translation behind a restored document the one its route names; `null` when the route names none any more. */
export function pipelineOf(
  job: Pick<JobRow, "pipeline">,
  row: Pick<EntryRow, "follow">,
  routes: ReadonlyMap<string, BulkRoute>,
): string | null {
  const current = row.follow?.current ?? null;
  return current === null ? job.pipeline : (routes.get(job.pipeline)?.translations ?? null);
}

/** What the trash calls the entry the next or current run brings back: its id, or for a deleted document its own id with the version it was deleted in. */
export function trashAddress({ follow, targetId, version }: Pick<EntryRow, "follow" | "targetId" | "version">): string {
  return follow?.current?.id ?? (version === null ? targetId : `${targetId}@${version}`);
}

/** The place an entry starts at that is a translation selected by itself. */
export function translationOnly(id: string): Follow {
  return { current: { id, locale: null }, next: [], failed: [] };
}

function translationsFailed(failed: readonly FailedRun[]): EntryFailure {
  const reason: BulkEntryReason = "translations-failed";
  const locales = failed.map(({ id, locale }) => locale ?? id);
  return {
    code: "CONFLICT",
    message: `the document is back, and ${failed.length === 1 ? "a translation" : `${failed.length} translations`} of it failed (${locales.join(", ")})`,
    details: { reason, locales },
    fix: "remove the cause each of them names, then restore those that are still in the trash",
    written: true,
  };
}

function failureOfAll(targetId: string, failed: readonly FailedRun[]): EntryFailure {
  const own = failed.find(({ id }) => id === targetId);
  const others = failed.filter(({ id }) => id !== targetId);
  const translations = others.map(({ failure, ...of }) => ({ ...of, ...failure }));
  return { ...(own?.failure ?? translationsFailed(others)), ...(others.length === 0 ? {} : { translations }) };
}

const named = ({ id, locale }: DetachedTranslation): DetachedTranslation => ({ id, locale });

/**
 * What the end of a run means for the whole entry. Behind a run that ended for good an entry whose document is back goes
 * on with its next translation. With the last one it is done, or failed with everything that failed on the way; what may
 * be tried again of that is then its next run.
 */
export function afterRun(
  { targetId, follow }: Pick<EntryRow, "targetId" | "follow">,
  end: Partial<EntryRow>,
): Partial<EntryRow> {
  if (follow === null || (end.state !== "done" && end.state !== "failed")) return end;
  const { current, next, failed } = follow;
  const refused =
    end.state === "failed" && end.failure
      ? [{ ...(current ?? { id: targetId, locale: null }), retryable: end.retryable === true, failure: end.failure }]
      : [];
  const all = [...failed, ...refused];
  const goesOn = { runId: null, attempts: 0, started: false, written: false };
  const [following, ...rest] = next;
  if (following !== undefined)
    return {
      ...goesOn,
      state: "pending",
      failure: null,
      retryable: false,
      follow: { current: following, next: rest, failed: all },
    };
  if (all.length === 0) return { ...end, failure: null };
  const [again, ...later] = all.filter(({ retryable }) => retryable);
  const failure = failureOfAll(targetId, all);
  if (again === undefined) return { ...end, state: "failed", retryable: false, failure };
  return {
    ...goesOn,
    state: "failed",
    retryable: true,
    failure,
    follow: { current: named(again), next: later.map(named), failed: all.filter(({ retryable }) => !retryable) },
  };
}
