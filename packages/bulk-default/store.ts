import type { UndeclaredPart } from "@michaelthielemann/kestrel-contracts/completeness";
import type { LocaleGaps } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import type { DetachedTranslation } from "@michaelthielemann/kestrel-contracts/detachedTranslations";
import type { Correction } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { ReplacedChoice } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { EntryState } from "@michaelthielemann/kestrel-contracts/helpers/jobs.entries";
import type { JobState } from "@michaelthielemann/kestrel-contracts/helpers/jobs.steps";
import type { Schema } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { BulkStopCode } from "./reasons.ts";

export const JOBS = "bulk_jobs";
export const ENTRIES = "bulk_entries";

/** Every collection this module stores; the persistence handle it is given reaches these and no other. */
export const COLLECTIONS: readonly string[] = [JOBS, ENTRIES];

/**
 * What is under way with a job: `starting` until its entries are stored, `resuming` while what is left of an ended one is
 * made ready to run, `running`, `cancelling` until the entry under way ends, then one of the ends `finished`, `cancelled`
 * and `stopped`; `removing` while its rows are deleted.
 */
export type Phase =
  "starting" | "resuming" | "running" | "cancelling" | "finished" | "cancelled" | "stopped" | "removing";

/** The phases a job counts as under way in, up to `maxOpenJobs` per account. */
export const OPEN_PHASES: readonly Phase[] = ["starting", "resuming", "running", "cancelling"];
/** The phases a job ends in. */
export const ENDED_PHASES: readonly Phase[] = ["finished", "cancelled", "stopped"];

/** Why a job stopped before its end, and what to do about it. */
export interface BulkStop {
  code: BulkStopCode;
  message: string;
  fix: string;
}

export interface JobRow extends JobState {
  phase: Phase;
  userId: string;
  /** The account and the key of its start request: a second start with the same key finds the job. */
  startKey: string | null;
  /** The account and which of its `maxOpenJobs` places the job takes; `null` once it ended. */
  slot: string | null;
  /** The digest of the start request, which tells a repeated one from another with the same key. */
  digest: string;
  pipeline: string;
  action: string;
  collection: string;
  total: number;
  body: Record<string, unknown>;
  query: Record<string, string>;
  stop: BulkStop | null;
  createdAt: number;
  endedAt: number | null;
  expiresAt: number | null;
  /** Of an ended job: whether `bulk.finished` was raised or nobody has to be told. `null` or absent while the job is under way. */
  announced?: boolean | null;
}

/** The schema of {@link JOBS} this release reads and writes. */
export const JOBS_SCHEMA: Schema = {
  userId: "string",
  startKey: { type: "string", unique: true },
  slot: { type: "string", unique: true },
  digest: "string",
  pipeline: "string",
  action: "string",
  collection: "string",
  total: "number",
  body: "json",
  query: "json",
  phase: "string",
  generation: "number",
  stop: "json",
  createdAt: "number",
  updatedAt: "number",
  endedAt: "number",
  expiresAt: "number",
  announced: "boolean",
};

/** The secondary indexes of {@link JOBS}. */
export const JOBS_INDEXES: readonly (readonly string[])[] = [
  ["userId", "createdAt"],
  ["phase"],
  ["expiresAt"],
  ["announced"],
];

/** Why an entry failed, as the pipeline of the single entry would have answered it. */
export interface EntryFailure {
  code: string;
  message: string;
  /** The step that refused the entry, as the error answer of a request names it; absent for a failure the module itself found and for a run that failed outside every step. */
  step?: string;
  details?: Record<string, unknown>;
  /** What to do, for a failure the module itself found. */
  fix?: string;
  /** Set when the change is stored although the entry failed, since a later step failed or its run was lost behind the change. Absent when nothing was written, and with `writtenUnknown`. */
  written?: true;
  /** Set for a medium when nobody knows whether the change is stored: the step that makes it failed halfway, or every run was lost. */
  writtenUnknown?: true;
  /** The run to look for in the log, for a failure without a cause the user could act on. */
  runId?: string;
  /** The translations that failed behind a restored document, each with its own cause; one without `written` is still in the trash. */
  translations?: TranslationFailure[];
}

/** Why a translation behind a restored document failed. */
export interface TranslationFailure extends EntryFailure, DetachedTranslation {
  /** Whether it may be tried again. */
  retryable: boolean;
}

/** The states of an entry: it waits to be raised as `pending`, the helpers of the job core name the ones under way, and it ends as `done` or `failed`. */
export type State = "pending" | "scheduled" | "running" | "retrying" | "done" | "failed";

/** The states of an entry that has no outcome. */
export const OPEN_STATES: readonly State[] = ["pending", "scheduled", "running", "retrying"];

/** A run of an entry from the trash that failed for good: the one of its document, or the one of a translation of it. */
export interface FailedRun extends DetachedTranslation {
  retryable: boolean;
  failure: EntryFailure;
}

/** Where an entry from the trash stands whose document is stored: the translation its next or current run brings back, those behind it, and what failed for good. */
export interface Follow {
  /** `null` while the run that brought the document back has not ended. */
  current: DetachedTranslation | null;
  next: DetachedTranslation[];
  failed: FailedRun[];
}

/** A value of an entry that was stored in another form than the action gave it or the trash held it. The value itself is not repeated, so the row names no content; the document holds it. */
export interface EntryCorrection extends Omit<Correction, "written"> {
  /** The language the value was written in; absent in a collection without languages. */
  locale?: string;
}

/** What the runs of an entry corrected, as the answer of a single write holds it in `_corrected`. */
export interface EntryCorrections {
  corrections: EntryCorrection[];
  total: number;
}

/** The places the runs of an entry answered in `_incomplete` or `_unoffered`, one entry of gaps per language and run. */
export interface EntryGaps {
  gaps: LocaleGaps[];
  total: number;
}

/** What the runs of an entry answered in `_undeclared`, each part with the language that holds it. */
export interface EntryUndeclared {
  places: (UndeclaredPart & { locale?: string })[];
  total: number;
}

export interface EntryRow extends EntryState {
  jobId: string;
  state: State;
  /** Where the entry stands in the order of the job. */
  position: number;
  targetId: string;
  /** The `updatedAt` of the document as it was selected; with it the target of a restore is a deleted document in that version, without it an entry of the trash. For a translation selected by itself it is the version of the stored document to compare, and moves on with what the job writes to that document. */
  version: number | null;
  /** Whether a run held the entry before and its outcome is not known; for a medium, a run that answered a failure clears it. */
  started: boolean;
  /** Set in the transaction that writes the document; for a medium, once its event was raised. */
  written: boolean;
  /** Set in the transaction that brings the document of an entry from the trash, or a translation of it, back, and kept through every later run of the entry. */
  broughtBack?: boolean | null;
  /** How many entries of the job were deleted when this one last went to the end of the order, since others referred to it. */
  deferredAt: number | null;
  /** Whether a failed entry may be tried again. */
  retryable: boolean;
  failure: EntryFailure | null;
  /** The document an entry from the trash belongs to: known once it is back, and from the start for a translation selected by itself. */
  documentId: string | null;
  /** `null` for an entry that is not from the trash or whose document is not back. */
  follow: Follow | null;
  /** Noted in the transaction that brings a document or a translation back; `null` while every text came back as the trash held it. */
  corrected: EntryCorrections | null;
  /** The empty required places a document or a translation came back with; `null` while none did. */
  incomplete?: EntryGaps | null;
  /** The places holding a value its choice does not offer any more; `null` while none came back. */
  unoffered?: EntryGaps | null;
  /** What came back although the site no longer declares it; `null` while nothing did. */
  undeclared?: EntryUndeclared | null;
  /** The choices that came back as another one, since the site no longer offers what the entry held; `null` while none did. */
  replaced?: ReplacedChoice[] | null;
  /** What the request agreed to for this entry alone, as the query its run gets; `null` when nothing. */
  consent?: Record<string, string> | null;
}

/** The schema of {@link ENTRIES} this release reads and writes: no title and no time. */
export const ENTRIES_SCHEMA: Schema = {
  jobId: "string",
  position: "number",
  targetId: "string",
  version: "number",
  state: "string",
  generation: "number",
  attempts: "number",
  runId: "string",
  started: "boolean",
  written: "boolean",
  broughtBack: "boolean",
  deferredAt: "number",
  retryable: "boolean",
  failure: "json",
  documentId: "string",
  follow: "json",
  corrected: "json",
  incomplete: "json",
  unoffered: "json",
  undeclared: "json",
  replaced: "json",
  consent: "json",
};

/** The secondary indexes of {@link ENTRIES}. */
export const ENTRIES_INDEXES: readonly (readonly string[])[] = [
  ["jobId", "state", "position"],
  ["jobId", "position"],
  ["jobId", "targetId"],
  ["runId"],
];
