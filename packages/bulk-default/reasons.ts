/** Why a request is refused: the values `details.reason` takes in the answers of bulk/default, with the situation each one stands for. */
export const BULK_REQUEST_REASONS = {
  "selection-kind": "the site knows no selection of this kind; `kind` names it",
  "selection-mixed": "the selection names a job and entries, and only one of them can be meant",
  "no-entries": "the selection names no entry",
  "too-many-entries": "the selection names more entries than one job may have; `max` and `count` say how many",
  "duplicate-entry": "the selection names an entry twice; `id` names it",
  "translation-not-taken":
    "an entry is named as a translation of a document, and the action restores no translations; `id` names the entry",
  "job-gone": "the user has no job with the id the selection names; it expired, was removed or belongs to someone else",
  "job-not-reversible": "the job the selection names deleted no documents of the collection the action restores",
  "version-missing":
    "an entry comes without `updatedAt`, which the action compares before it writes; `id` names the entry",
  "folder-missing": "the body names no target folder to move to",
  "too-long":
    "the target folder has more characters than a folder may have; `field` names it and `limit` the most it may have",
  "comment-not-taken": "the body holds a comment, and the transition the action runs takes none; `transition` names it",
  "body-fixed":
    "the body names a field the action sets itself with another value; `field` and `value` name what it sets",
  "undeclared-consent": "the query names `dropUndeclared`, which agrees for one entry to the parts it loses",
  "omit-consent":
    "the query names `omitFields`, which agrees for one entry of the trash to the parts it comes back without",
  "reference-consent":
    "the query names `breakReferences` or `breakAddresses`, which agrees for one entry to what its delete breaks; `parameter` names it",
  "request-key-used": "the user started another job with the same `requestKey`",
  "too-many-jobs": "the user has as many jobs under way as the site allows at once; `max` says how many",
  ended: "the job has ended, so there is nothing to cancel; `state` names how",
  "under-way": "the job is still under way; `state` names in which state",
  "nothing-to-retry": "the job has no entry that could be tried again and none left over",
  "removed-meanwhile": "the job was removed while it was being stored, as when its account is deleted",
  "local-start": "the server runs on a copy of the data, where jobs rest",
} as const;

/** Why a job stopped before its end: the values `stop.code` of a job takes, with the situation each one stands for. */
export const BULK_STOP_CODES = {
  "account-blocked": "the account that started the job is deactivated or gone",
  "right-withdrawn": "the account that started the job has lost the right to the action",
  "action-gone": "the site has no such bulk action any more",
} as const;

/** What the module itself says about a failed entry: the values `details.reason` of a failure takes beside those of the steps of the pipeline. */
export const BULK_ENTRY_REASONS = {
  "run-lost": "the entry was started, and every run ended without an outcome",
  "written-before-lost-outcome":
    "a run carried the action out and ended before it reported an outcome; `steps` names the steps of which it is not known whether they ran",
  "document-gone": "the document a translation belongs to does not exist; `documentId` names it",
  "translation-exists":
    "the document holds content in the language of the translation, which bringing it back would overwrite; `documentId` and `locale` name them",
  "translations-failed":
    "the document is back, and translations of it failed; `locales` names them, and `translations` of the failure the cause of each",
  "version-missing": "the job was stored without the version of the entry, which the action compares before it writes",
} as const;

/** A key of {@link BULK_REQUEST_REASONS}. */
export type BulkRequestReason = keyof typeof BULK_REQUEST_REASONS;
/** A key of {@link BULK_STOP_CODES}. */
export type BulkStopCode = keyof typeof BULK_STOP_CODES;
/** A key of {@link BULK_ENTRY_REASONS}. */
export type BulkEntryReason = keyof typeof BULK_ENTRY_REASONS;
