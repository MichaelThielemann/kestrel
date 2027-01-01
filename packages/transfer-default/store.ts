import type { Document, Schema } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import type {
  FoundRef,
  ImportCheckStatus,
  ImportPathCheck,
  TransferReportLine,
} from "@michaelthielemann/kestrel-contracts/transferContext";
import type { ImportGaps } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { BrokenSummary, IncompleteSummary, OverwritePlan, OverwriteSummary, UndeclaredSummary } from "./plan.ts";
import type { Part } from "./source.ts";
import type { TransferLimit } from "./reasons.ts";

export const JOBS = "transfer_jobs";
export const ENTRIES = "transfer_entries";

/** Every collection this module stores; the persistence handle it is given reaches these and no other. */
export const COLLECTIONS: readonly string[] = [JOBS, ENTRIES];

/** The schema of {@link JOBS} this release reads and writes. */
export const JOBS_SCHEMA: Schema = {
  userId: "string",
  phase: "string",
  size: "number",
  sha256: "string",
  received: "number",
  parts: "json",
  createdAt: "number",
  updatedAt: "number",
  expiresAt: "number",
  failure: "json",
  manifest: "json",
  counts: "json",
  mode: "string",
  conflictMode: "string",
  includeBroken: "boolean",
  removeHiddenBlocks: "boolean",
  removeUndeclared: "boolean",
  omitHiddenBlockFields: "json",
  hiddenBlocks: "json",
  undeclared: "json",
  nonce: "string",
  generation: "number",
  wave: "number",
  waves: "json",
  planned: "boolean",
  busyAt: "number",
  summary: "json",
  overwrite: "json",
  broken: "json",
  incomplete: "json",
  finishedAt: "number",
  kind: "string",
  plan: "json",
  runId: "string",
  claimedAt: "number",
  attempts: "number",
  exportLock: { type: "string", unique: true },
};

/** The secondary indexes of {@link ENTRIES}. */
export const ENTRIES_INDEXES: readonly (readonly string[])[] = [
  ["jobId", "state", "pass", "wave", "n"],
  ["jobId", "n"],
  ["jobId", "state", "updatedAt"],
  ["runId"],
  ["jobId", "collection", "sourceId"],
  ["jobId", "outcome", "n"],
];

/** The schema of {@link ENTRIES} this release reads and writes. */
export const ENTRIES_SCHEMA: Schema = {
  jobId: "string",
  n: "number",
  area: "string",
  collection: "string",
  locale: "string",
  sourceId: "string",
  file: "json",
  data: "json",
  state: "string",
  route: "string",
  pass: "string",
  generation: "number",
  runId: "string",
  claimedAt: "number",
  attempts: "number",
  check: "json",
  outcome: "string",
  reason: "string",
  failure: "json",
  notes: "json",
  passes: "json",
  wave: "number",
  defer: "json",
  relink: "boolean",
  claims: "number",
  parent: "number",
  targetId: "string",
  overwrite: "json",
  storedAt: "number",
  accountState: "string",
  updatedAt: "number",
};

/**
 * Where a job is: receiving parts, received whole, being staged, staged, refused for good, in its check pass, checked,
 * importing, relinking the entries whose cycle was cut, reading an export, packing its archive, finished, or cancelled.
 */
export type Phase =
  | "uploading"
  | "uploaded"
  | "staging"
  | "staged"
  | "failed"
  | "checking"
  | "checked"
  | "importing"
  | "relinking"
  | "exporting"
  | "packing"
  | "finished"
  | "cancelled";

/** The phases of an upload that is still open: it takes parts, or waits to be staged. */
export const OPEN: Phase[] = ["uploading", "uploaded"];

/** Whether a job takes a file in or writes one out. */
export type JobKind = "import" | "export";

/** One read of an export: an export pipeline, run chunk by chunk, in one locale or without one. */
export interface ExportTask {
  pipeline: string;
  area: "content" | "media" | "users";
  collection: string | null;
  locale: string | null;
}

/** How a run that read a chunk of an export failed: the step, its message and its `details.reason`. */
export interface ReadFailure {
  step?: string;
  message: string;
  cause?: string;
}

/** One read of all tasks of a member, from its first chunk to its last. */
export interface ExportRound {
  /** Counts from 1. */
  number: number;
  /** When its first chunk was read. */
  since: number;
  /** Stands for the entries the store held then; `null` when the store of the area cannot be asked. */
  held: string | null;
  /** The chunks read so far. */
  reads: number;
  /** The total the last chunk answered. */
  total: number | null;
  /** Whether the total changed between two chunks of a task. */
  moved: boolean;
  /** Stands for what each chunk so far answered. */
  trace: string;
  /** The trace of the whole round before it; `null` in the first one. */
  before: string | null;
  /** Whether the ids the store held before the first round are noted, and with them the ids each chunk answers. */
  noted: boolean;
}

/** What an export reads and how far it got: its tasks, the current one and the offset of its next chunk. */
export interface ExportPlan {
  tasks: ExportTask[];
  task: number;
  offset: number;
  /** The round of the current member; absent or `null` before its first chunk. */
  round?: ExportRound | null;
  /** The event of the current chunk was raised at this time and no run has claimed it yet. */
  scheduledAt: number | null;
  /** The number the next entry row of the export gets. */
  rows: number;
  /** When a read was last finished; absent before the first one. */
  progressAt?: number;
  /** The failure the latest failed run of the current chunk reported; absent or `null` when none did. */
  failed?: ReadFailure | null;
  /** Whether the export leaves the hidden blocks out of the block fields its content routes name; absent means no. */
  omitHiddenBlocks?: boolean;
  /** Per chosen collection, the block fields `omitHiddenBlocks` applies to, resolved when the export started; absent means none. */
  omittableBlockFields?: Record<string, string[]>;
}

/** How a job's ids are chosen: a migration keeps the file's ids, an import gives new ones. */
export type Mode = "migration" | "import";

/** What happens to an entry that differs from or collides with stored data: left alone, written over, or the job stops. */
export type ConflictMode = "skip" | "overwrite" | "stop";

/** The pass an entry runs in. */
export type Pass = "check" | "import" | "relink";

/** Where an entry is within its pass; `settled` ends it, `outcome` (import) or `check` (check pass) saying how. */
export type EntryState = "staged" | "pending" | "scheduled" | "running" | "retrying" | "settled";

/** How an entry ended in the import: written, the same as stored, left out, failed, cancelled, or waiting for the relink pass. */
export type Outcome = "created" | "updated" | "unchanged" | "skipped" | "failed" | "cancelled" | "deferred";

/** Why a run of an entry failed, from the run's end and the failing step's field errors. */
export interface EntryFailure {
  code: string;
  /** The failing step's `details.reason`, e.g. `locked` or `exists`, telling conflicts apart. */
  reason?: string;
  step?: string;
  message?: string;
  fields?: unknown;
}

/** A reference whose target is neither in the file nor stored. */
export interface MissingRef {
  field: string;
  target: string;
  id: string;
  via: "field" | "body";
}

/** The verdict of the check pass on one entry. */
export interface EntryCheck {
  status: ImportCheckStatus | "invalid";
  existingId?: string;
  /** For a `conflict` in which no verdict can tell the document that is meant: the ids of all that match. */
  matches?: string[];
  reason?: string;
  path?: ImportPathCheck;
  refs?: FoundRef[];
  failure?: EntryFailure;
  /** References the entry would write broken: links and media ids inside a body, which a save does not check. */
  broken?: MissingRef[];
  /** `ref` fields whose target neither the file nor the site holds; the import writes them only with `includeBroken`. */
  missing?: MissingRef[];
  /** The fields of a cycle of required references the entry is in. */
  cycle?: string[];
  /** Optional `ref` fields written empty on import and set by the relink pass, because a cycle is cut there. */
  defer?: string[];
  /** For an entry of a collection the file marks as lacking hidden blocks: the marked fields of the stored document that hold hidden blocks, with how many, or `null` for each marked field when the document could not be read. */
  hiddenBlocks?: Array<{ field: string; count: number | null }>;
  /** What writing the entry over the stored document deletes there because the site no longer declares it. */
  undeclared?: UndeclaredLoss;
  /** What the entry holds in the file and the site does not declare; every other member is judged without it. */
  undeclaredInFile?: UndeclaredLoss;
  /** The empty required places the entry would bring into live content, and what the import does with the entry instead. */
  incomplete?: ImportGaps;
}

/** Per area, how many entries the check pass or the import counted per status or outcome. */
export type Summary = Record<string, Record<string, number>>;

/** Why a job was refused: a short machine-readable reason, the message, and where in the file. */
export interface Refusal {
  reason: string;
  message: string;
  member?: string;
  line?: number;
  limit?: TransferLimit;
  /** For an export that could not read an area: the `details.reason` of the failed run, e.g. `storage-busy`, when it named one. */
  cause?: string;
  /** For an export whose time was over: when it last finished a read, when that is known. */
  progressAt?: number;
}

/** How many entries a staged file holds per area; `content` per collection. */
export interface Counts {
  content: Record<string, number>;
  media: number;
  framing: number;
  users: number;
}

export interface JobRow extends Document {
  userId: string;
  phase: Phase;
  size: number;
  sha256: string;
  received: number;
  parts: Part[];
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  failure: Refusal | null;
  manifest: unknown;
  counts: Counts | null;
  mode: Mode | null;
  conflictMode: ConflictMode | null;
  includeBroken: boolean;
  /** Whether an overwrite may remove stored hidden blocks the file lacks. */
  removeHiddenBlocks: boolean;
  /** Whether an overwrite may delete what the stored documents hold and the site no longer declares; `null` in a job of an older release. */
  removeUndeclared?: boolean | null;
  /** Per collection, the fields the import drops the hidden blocks of the incoming documents from, resolved when the check pass started with `omitHiddenBlocks`; `null` without the option. */
  omitHiddenBlockFields: Record<string, string[]> | null;
  /** Per marked collection, how many entries the check found overwriting stored hidden blocks; `null` before the check pass. */
  hiddenBlocks: Record<string, number> | null;
  /** Known only to the job and its events, which prove by it that they are the job's own; set by the first check or when an export starts, and never changed. */
  nonce: string | null;
  /** For an import: goes up with each check and retry. For an export: goes up each time a chunk is raised or read, so an event with another generation belongs to an earlier chunk or an earlier run of the same one. */
  generation: number;
  wave: number | null;
  /** The waves the import planned, in the order it runs them; `null` before it planned and for an export. */
  waves?: number[] | null;
  planned: boolean;
  /**
   * While the job runs: when the process that changes its entries or packs it took it or last renewed its hold, `0` when none
   * does. For a cancelled import: when it was cancelled, until every entry has ended and the import is closed with `0`.
   */
  busyAt: number;
  summary: Summary | null;
  /** After the check pass of an import: how many entries an import with `conflictMode` `overwrite` writes over stored ones; `null` before it. */
  overwrite?: OverwriteSummary | null;
  /** After the check pass of an import: how many entries an import without `includeBroken` skips with reason `broken-reference`, per `conflictMode`; `null` before it. */
  broken?: BrokenSummary | null;
  /** After the check pass of an import: how many entries it leaves out or writes offline because a required field is empty, per choice of `includeBroken` and `removeHiddenBlocks` and per `conflictMode`; `null` before it. */
  incomplete?: IncompleteSummary | null;
  /** After the check pass of an import: what an overwrite deletes of stored documents because the site no longer declares it; `null` before it and when it deletes none. */
  undeclared?: UndeclaredSummary | null;
  finishedAt: number | null;
  kind: JobKind;
  plan: ExportPlan | null;
  /** The run that holds the current chunk of an export. */
  runId: string | null;
  claimedAt: number | null;
  attempts: number;
  /** The creator's id while the export runs, `null` otherwise; unique, so that a user has one running export at a time. */
  exportLock: string | null;
}

/**
 * The area an entry belongs to; `framing` is the framing of a media entry, staged as an entry of its own. The texts of
 * a medium per locale and the active flag of a user are entries the import adds after the check (`details`, `flag`). A row
 * of the area `ids` is no entry: it holds ids an export has to read or has read.
 */
export type Area = "content" | "media" | "framing" | "users" | "details" | "flag" | "ids";

export interface EntryRow extends Document {
  jobId: string;
  n: number;
  area: Area;
  collection: string | null;
  locale: string | null;
  sourceId: string | null;
  file: string[] | null;
  data: Record<string, unknown>;
  state: EntryState;
  route: string | null;
  pass: Pass | null;
  /** Goes up each time the entry is raised or taken back, and a new check keeps it: an event of the job with another generation belongs to an earlier run. */
  generation: number;
  runId: string | null;
  claimedAt: number | null;
  attempts: number;
  check: EntryCheck | null;
  outcome: Outcome | null;
  reason: string | null;
  failure: EntryFailure | null;
  /** What the steps of the entry's successful runs reported they did not take from the file, e.g. a workflow state. */
  notes: TransferReportLine[] | null;
  passes: Pass[];
  wave: number | null;
  defer: string[] | null;
  relink: boolean;
  /** How often runs of this job claimed the entry in its import pass, never reset; from the second claim on, a target found may be this job's own write. */
  claims: number;
  parent: number | null;
  targetId: string | null;
  /** After the check pass of an import: what an import with `conflictMode` `overwrite` does with the entry; `null` before it. */
  overwrite?: OverwritePlan | null;
  /** The `updatedAt` of the stored document the entry was judged against, {@link NOTHING_STORED} when there was none; every write of the job itself to that document moves it on, so another value in the store is somebody else's change. `null` when no version was noted. */
  storedAt?: number | null;
  /** On the entry of a user: the state of the stored account the entry was judged against, as `authn.planImport` marks it; every write of the job itself to that account, also by the entry of its active flag, moves it on. {@link CHANGED_BY_ANOTHER_ENTRY} once an entry of the file that stands for the same account changed it. `null` when no state was noted. */
  accountState?: string | null;
  updatedAt: number;
}

/** What a pass sets on an entry row, as it is before the first one; a new check sets an entry back to it. */
export const UNJUDGED = {
  route: null,
  pass: null,
  runId: null,
  claimedAt: null,
  attempts: 0,
  check: null,
  outcome: null,
  reason: null,
  failure: null,
  notes: null,
  wave: null,
  defer: null,
  relink: false,
  claims: 0,
  storedAt: null,
  accountState: null,
  parent: null,
  targetId: null,
  overwrite: null,
} as const satisfies Partial<EntryRow>;

/** The members of a new entry row that only a pass sets. */
export const UNSCHEDULED = { ...UNJUDGED, generation: 0 } as const satisfies Partial<EntryRow>;

/** The version of a document that is not stored, as `content.set` takes it for `expectedUpdatedAt`; older than any stored one. */
export const NOTHING_STORED = 0;

/** The `accountState` of an entry whose stored account the import has changed with another entry of the file. */
export const CHANGED_BY_ANOTHER_ENTRY = "another-entry";

/** The members of a new job that only the check pass and the import set. */
export const UNCHECKED = {
  mode: null,
  conflictMode: null,
  includeBroken: false,
  removeHiddenBlocks: false,
  removeUndeclared: false,
  omitHiddenBlockFields: null,
  hiddenBlocks: null,
  undeclared: null,
  overwrite: null,
  broken: null,
  incomplete: null,
  nonce: null,
  generation: 0,
  wave: null,
  waves: null,
  planned: false,
  busyAt: 0,
  summary: null,
  finishedAt: null,
  kind: "import",
  plan: null,
  runId: null,
  claimedAt: null,
  attempts: 0,
  exportLock: null,
} as const satisfies Partial<JobRow>;
