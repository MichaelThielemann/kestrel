import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { ADDRESSES_LOST, REFERENCED } from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { UNDECLARED } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import {
  LANGUAGE_REMOVED,
  languageRemovedFix,
  OMISSION_REASONS,
} from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import { EXPECT_UNTRANSLATED, type BulkRoute, type MediumSteps, type PipelineFacts } from "./derive.ts";
import type { BulkEntryReason } from "./reasons.ts";
import type { BulkStop, EntryFailure, EntryRow, JobRow } from "./store.ts";

const LEFT = "no further entry was started and the ones left over are as they were";

/** The stop of a job whose account cannot be identified any more. */
export const ACCOUNT_BLOCKED: BulkStop = {
  code: "account-blocked",
  message: `the account that started the job is deactivated or deleted, so ${LEFT}`,
  fix: "activate the account, then continue the job",
};

/** The stop of a job whose pipeline the site does not have any more. */
export function actionGone(pipeline: string): BulkStop {
  return {
    code: "action-gone",
    message: `the site has no bulk action "${pipeline}" any more, so ${LEFT}`,
    fix: "start the action again for the entries left over",
  };
}

function rightWithdrawn(refusal: string): BulkStop {
  return {
    code: "right-withdrawn",
    message: `the account that started the job has lost the right to the action (${refusal}), so ${LEFT}`,
    fix: "give the account the right again, then continue the job",
  };
}

/** Why the end of this run ends the whole job: the step that failed judges the account and not the entry. */
export function stopOf(event: RunEndEvent, facts: PipelineFacts | undefined): BulkStop | null {
  if (event.status === 401) return ACCOUNT_BLOCKED;
  if (event.status === 403 && event.step !== undefined && facts?.userOnly.has(event.step) === true)
    return rightWithdrawn(event.message ?? "no reason given");
  return null;
}

const KEEP_OR_REPLACE = "leave the translation in the trash, or remove the one the document holds and restore it then";

const SAVE_ALONE =
  "open the entry and save it there, where dropUndeclared agrees to the parts it deletes, or declare them again to keep them";

const RESTORE_ALONE = "restore the entry on its own, where omitFields agrees to leave out what cannot come back";

const AGREE_ANEW =
  "select the entry anew, so that the delete is asked for with the present number, or delete it on its own";

function fixOf({ status, step, details }: RunEndEvent): string | undefined {
  if (step === EXPECT_UNTRANSLATED && status === 409) return KEEP_OR_REPLACE;
  if (status !== 409) return undefined;
  if (details?.reason === UNDECLARED) return SAVE_ALONE;
  if (details?.reason === REFERENCED || details?.reason === ADDRESSES_LOST) return AGREE_ANEW;
  if (details?.reason === LANGUAGE_REMOVED && typeof details.locale === "string")
    return languageRemovedFix(details.locale);
  if (
    typeof details?.reason !== "string" ||
    !Object.hasOwn(OMISSION_REASONS, details.reason) ||
    !Array.isArray(details.omit)
  )
    return undefined;
  return details.reason === "no-field"
    ? `${RESTORE_ALONE}, or declare the field again to keep its value`
    : RESTORE_ALONE;
}

/** The refusal of a translation whose document holds content in `locale` that somebody wrote since it went to the trash. */
export function translationExists(documentId: string, locale: string): KestrelError {
  const reason: BulkEntryReason = "translation-exists";
  return failure(
    "CONFLICT",
    `the document ${documentId} holds content in "${locale}" that somebody wrote meanwhile, and bringing the translation back would overwrite it, so the translation stays in the trash`,
    { details: { reason, documentId, locale }, hint: KEEP_OR_REPLACE },
  );
}

/** The failure of an entry as the run answered it. */
export function failureOf(event: RunEndEvent): EntryFailure {
  const fix = fixOf(event);
  return {
    code: event.code ?? String(event.status),
    message: event.message ?? `the run ended with status ${event.status} and named no cause`,
    ...(event.step === undefined ? {} : { step: event.step }),
    ...(event.details === undefined ? {} : { details: event.details }),
    ...(fix === undefined ? {} : { fix }),
    ...(event.status >= 500 ? { runId: event.runId } : {}),
  };
}

/** The failure of an entry whose change was made before a later step failed, so that it is not made again; `left` names what that run did not carry out. */
export function madeAlready(event: RunEndEvent, left = event.step ?? "the failed step"): EntryFailure {
  return {
    ...failureOf(event),
    fix: `the change is stored and is not made again; look for the run in the log and make up for what ${left} left open`,
    written: true,
    runId: event.runId,
  };
}

/** The failure of an entry that is a medium, with what the run and the `earlier` ones say about its change: files are in no transaction, so a failed run may have made it. */
export function mediumFailure(
  event: RunEndEvent,
  { ahead, change, behind }: MediumSteps,
  earlier: EntryFailure | null,
): EntryFailure {
  const failed = failureOf(event);
  const { step = "" } = event;
  if (behind.has(step) || earlier?.written === true) {
    const fix =
      event.retryable === true
        ? "the change is stored; try the entry again, so that the steps behind it run"
        : `the change is stored; remove the cause and make up for what ${event.step ?? "the failed step"} and the steps behind it left open`;
    return { ...failed, fix, written: true };
  }
  const unchanged = ahead.has(step) || (step === change && event.status < 500);
  return unchanged && earlier?.writtenUnknown !== true ? failed : { ...failed, writtenUnknown: true };
}

/** The failure of an entry whose job was stored without the version its action compares now. */
export function versionMissing(): Required<Pick<EntryFailure, "code" | "message" | "details" | "fix">> {
  const reason: BulkEntryReason = "version-missing";
  return {
    code: "VALIDATION",
    message:
      "the job was stored without the updatedAt the entry was read with, which the action compares with the stored one before it writes, so nothing was written",
    details: { reason },
    fix: "select the entry anew and start the action again",
  };
}

/** The failure of a translation whose document does not exist, so that there is nothing to write it onto. */
export function documentGone(documentId: string): EntryFailure {
  const reason: BulkEntryReason = "document-gone";
  return {
    code: "NOT_FOUND",
    message: `the document ${documentId} the translation belongs to does not exist, so the translation stays in the trash`,
    details: { reason, documentId },
    fix: "restore the document first, then try the translation again",
  };
}

/** Whether a restore was refused only because it refers to documents of the job's own collection that do not exist: another entry of the job may bring them back. */
export function missesOwn(event: RunEndEvent, { collection }: Pick<JobRow, "collection">): boolean {
  const refs = event.status < 500 && Array.isArray(event.details?.refs) ? event.details.refs : [];
  return refs.length > 0 && refs.every((ref) => isRecord(ref) && ref.to === collection);
}

/** The ids of the documents of the job's own collection that a refused delete is still referred to from; `null` when it was refused for another reason or by anything else too. */
export function referringIds(
  event: RunEndEvent,
  job: Pick<JobRow, "collection">,
  row: Pick<EntryRow, "targetId">,
): string[] | null {
  const referrers = event.status === 409 && Array.isArray(event.details?.referrers) ? event.details.referrers : [];
  if (typeof event.details?.hidden === "number" && event.details.hidden > 0) return null;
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

function catchUp({ kind, collection }: Pick<BulkRoute, "kind" | "collection">): string {
  if (kind === "delete")
    return `have every output of the collection rendered anew, those of deleted entries included, as delivery.markAll:${collection ?? "<collection>"} does; a run over the entries that are left does not reach the page of a deleted one`;
  if (kind === "deleteMedia")
    return "clean up what the site made from the medium, such as image variants; the medium itself is gone";
  return `save the ${kind === "moveMedia" ? "medium" : "entry"} once more, so that its event is raised`;
}

/** How an entry ends that a run carried out before it was lost: done when nothing that follows from the change is unsure, else failed with the steps `unsure`, and it is not carried out again. */
export function carriedOut(
  unsure: readonly string[],
  route: Pick<BulkRoute, "kind" | "collection">,
): Partial<EntryRow> {
  if (unsure.length === 0) return { state: "done", failure: null };
  const reason: BulkEntryReason = "written-before-lost-outcome";
  const failure: EntryFailure = {
    code: "TRANSIENT",
    message: `the change is stored, and its run ended before it reported an outcome, as when the server ends during it; whether ${unsure.join(", ")} ran is not known, so what follows from the change, such as the public page or the audit entry, may be missing`,
    details: { reason, steps: [...unsure] },
    fix: catchUp(route),
    written: true,
  };
  return { state: "failed", retryable: false, failure };
}

/** How an entry ends whose last run was lost before it recorded a write: failed, and it may be tried again. `recorded` when a write is recorded in its transaction, so that it is certain that none took place; for a medium an earlier run may have told that the change is stored. */
export function givenUp(row: EntryRow, recorded: boolean): Partial<EntryRow> {
  const reason: BulkEntryReason = "run-lost";
  const stored = !recorded && row.failure?.written === true;
  const known = recorded
    ? "nothing was written"
    : stored
      ? "the change is stored, and the steps behind it are not finished"
      : "whether it was carried out is not known";
  const failure: EntryFailure = {
    code: "TRANSIENT",
    message: `the entry was started and no run reported an outcome (attempts: ${row.attempts}), as when the server ends during it; ${known}`,
    details: { reason, attempts: row.attempts },
    fix: `try the entry again${recorded ? "" : ", what is done already is recognised"}; when it fails like this again, look in the log for a restart of the server`,
    ...(recorded ? {} : stored ? { written: true } : { writtenUnknown: true }),
  };
  return { state: "failed", retryable: true, failure };
}
