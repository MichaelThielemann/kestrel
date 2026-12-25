import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { BulkKind, PipelineFacts } from "./derive.ts";
import type { BulkEntryReason } from "./reasons.ts";
import type { BulkStop, EntryFailure, EntryRow, JobRow } from "./store.ts";

const LEFT = "no further entry was started and the ones left over are as they were";

/** The stop of a job whose account cannot be identified any more. */
export const ACCOUNT_BLOCKED: BulkStop = { code: "account-blocked", message: `the account that started the job is deactivated or deleted, so ${LEFT}`, fix: "activate the account, then continue the job" };

/** The stop of a job whose pipeline the site does not have any more. */
export function actionGone(pipeline: string): BulkStop {
  return { code: "action-gone", message: `the site has no bulk action "${pipeline}" any more, so ${LEFT}`, fix: "start the action again for the entries left over" };
}

function rightWithdrawn(refusal: string): BulkStop {
  return { code: "right-withdrawn", message: `the account that started the job has lost the right to the action (${refusal}), so ${LEFT}`, fix: "give the account the right again, then continue the job" };
}

/** Why the end of this run ends the whole job: the step that failed judges the account and not the entry. */
export function stopOf(event: RunEndEvent, facts: PipelineFacts | undefined): BulkStop | null {
  if (event.status === 401) return ACCOUNT_BLOCKED;
  if (event.status === 403 && event.step !== undefined && facts?.userOnly.has(event.step) === true) return rightWithdrawn(event.message ?? "no reason given");
  return null;
}

/** The failure of an entry as the run answered it. */
export function failureOf(event: RunEndEvent): EntryFailure {
  return { code: event.code ?? String(event.status), message: event.message ?? `the run ended with status ${event.status} and named no cause`, ...(event.details === undefined ? {} : { details: event.details }), ...(event.status >= 500 ? { runId: event.runId } : {}) };
}

/** The failure of an entry whose change was made before a later step failed, so that it is not made again. */
export function madeAlready(event: RunEndEvent): EntryFailure {
  return { ...failureOf(event), fix: `the change is stored and is not made again; look for the run in the log and make up for what ${event.step ?? "the failed step"} left open`, runId: event.runId };
}

/** The failure of an entry whose job was stored without the version its action compares now. */
export function versionMissing(): Required<Omit<EntryFailure, "runId">> {
  const reason: BulkEntryReason = "version-missing";
  return { code: "VALIDATION", message: "the job was stored without the updatedAt the entry was read with, which the action compares with the stored one before it writes, so nothing was written", details: { reason }, fix: "select the entry anew and start the action again" };
}

/** The ids of the documents of the job's own collection that a refused delete is still referred to from; `null` when it was refused for another reason or by anything else too. */
export function referringIds(event: RunEndEvent, job: Pick<JobRow, "collection">, row: Pick<EntryRow, "targetId">): string[] | null {
  const referrers = event.status === 409 && Array.isArray(event.details?.referrers) ? event.details.referrers : [];
  const ids = new Set<string>();
  for (const referrer of referrers) {
    if (!isRecord(referrer) || referrer.type !== job.collection || typeof referrer.id !== "string") return null;
    if (referrer.id !== row.targetId) ids.add(referrer.id);
  }
  return ids.size === 0 ? null : [...ids];
}

/** How an entry whose run was lost runs again. */
export function putBack(row: EntryRow): Partial<EntryRow> {
  return { state: "pending", generation: row.generation + 1, runId: null };
}

/** How an entry ends that a run carried out before it was lost: done when nothing that follows from the change is unsure, else failed with the steps `unsure`, and it is not carried out again. */
export function carriedOut(unsure: readonly string[], kind: BulkKind): Partial<EntryRow> {
  if (unsure.length === 0) return { state: "done", failure: null };
  const reason: BulkEntryReason = "written-before-lost-outcome";
  const failure: EntryFailure = {
    code: "TRANSIENT",
    message: `the change is stored, and its run ended before it reported an outcome, as when the server ends during it; whether ${unsure.join(", ")} ran is not known, so what follows from the change, such as the public page or the audit entry, may be missing`,
    details: { reason, steps: [...unsure] },
    fix: kind === "delete" || kind === "deleteMedia" ? "publish the site anew, so that what was deleted leaves it" : "save the entry once more, so that its event is raised",
  };
  return { state: "failed", retryable: false, failure };
}

/** How an entry ends whose runs were all lost before one of them recorded a write: failed, and it may be tried again. `recorded` when a write is recorded in its transaction, so that it is certain that none took place. */
export function givenUp(row: EntryRow, recorded: boolean): Partial<EntryRow> {
  const reason: BulkEntryReason = "run-lost";
  const failure: EntryFailure = {
    code: "TRANSIENT",
    message: `the entry was started and no run reported an outcome (attempts: ${row.attempts}), as when the server ends during it; ${recorded ? "nothing was written" : "whether it was carried out is not known"}`,
    details: { reason, attempts: row.attempts },
    fix: `try the entry again${recorded ? "" : ", what is done already is recognised"}; when it fails like this again, look in the log for a restart of the server`,
  };
  return { state: "failed", retryable: true, failure };
}
