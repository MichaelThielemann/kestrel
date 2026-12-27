import type { NamedTables } from "@michaelthielemann/kestrel";
import type { ModuleRun } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import type { BlobArea, SiteAreas } from "../areas.ts";
import type { OpsContext } from "../context.ts";
import type { UpdateSettings } from "../environments.ts";
import type { Journal } from "../journal.ts";
import type { SealState } from "../layout.ts";
import type { FailureNotes } from "../errors.ts";
import type { SealReport } from "../replica.ts";
import type { StoredRestore } from "../stored.ts";
import type { ReadyProbe, UpdateTarget } from "./target.ts";

/**
 * Exit codes of an update command. `done` (0): the command finished, for `deploy` and `resume` with the new release
 * verified. `refused` (1): a gate or check refused before production changed (no matching receipt for a version or
 * storage-shape change, more than one instance, an active rolling deployment, a staging failure), the run halted
 * because verification could not tell (403, no connection, or a check that could not read the store or the target) or
 * because it failed and the new release wrote since its start or what it wrote could not be read, a question had no
 * answer, or a rollback could not finish; the output and `update status` name the state production is in and the command
 * to run next. `usage` (2):
 * a usage or configuration error. `rolledBack` (3): a hard failure after the stop, after which the automatic rollback
 * brought back the cutover state and verified it.
 */
export const UPDATE_EXIT = { done: 0, refused: 1, usage: 2, rolledBack: 3 } as const;

/** One of {@link UPDATE_EXIT}. */
export type UpdateExitCode = (typeof UPDATE_EXIT)[keyof typeof UPDATE_EXIT];

/**
 * The phases of an update run. `prepare` rehearses on a copy and writes the receipt; `deploy` gates, stages, stops,
 * takes the cutover backup, migrates, promotes, swaps, starts and verifies; `contentMigrations` is the migration of
 * the cutover copy inside `deploy`; `verify` checks the running release again; `accept` closes the run; `rollback`
 * brings back the cutover state; `resume` and `abort` continue or end an interrupted run; `cleanup` retires what an
 * accepted update left behind.
 */
export const UPDATE_PHASES = [
  "prepare",
  "deploy",
  "contentMigrations",
  "verify",
  "accept",
  "rollback",
  "resume",
  "abort",
  "cleanup",
] as const;
export type UpdatePhase = (typeof UPDATE_PHASES)[number];

/** The steps of `prepare`, in the order the journal records them. */
export const PREPARE_STEPS = ["preflight", "plan", "rehearsal", "receipt"] as const;

/**
 * The steps of `deploy`, in the order the journal records them. Everything up to `precopy` runs while the old release
 * serves; `stop` begins the app's downtime and `verify` ends it. `promote`, `swap` and `start` run as one step of the
 * tool without a question between them, and `retire` runs only after `verify` passed.
 */
export const DEPLOY_STEPS = [
  "gate",
  "stage",
  "configuration",
  "precopy",
  "stop",
  "seal",
  "cutover-backup",
  "database-check",
  "migrate",
  "promote",
  "swap",
  "start",
  "verify",
  "retire",
] as const;
export type DeployStep = (typeof DEPLOY_STEPS)[number];

/** The steps of the migration of the cutover copy (phase `contentMigrations`), in journal order. */
export const MIGRATE_STEPS = [
  "copy",
  "storage-migrations",
  "content-migrations",
  "take-over",
  "migrate-check",
] as const;
export type MigrateStep = (typeof MIGRATE_STEPS)[number];

/**
 * The steps of `rollback`, in journal order, between a `rollback` started record and a `rollback` done record that
 * ends it; `stop` and `seal` are skipped when the app is already stopped and sealed.
 */
export const ROLLBACK_STEPS = [
  "stop",
  "seal",
  "re-promote",
  "restore-originals",
  "restore-delivery",
  "restore-configuration",
  "restore-droplet",
  "start",
  "rollback-verify",
] as const;
export type RollbackStep = (typeof ROLLBACK_STEPS)[number];

/** The steps of `cleanup`, in journal order. */
export const CLEANUP_STEPS = ["cleanup-check", "cleanup-delete", "unpin"] as const;

/**
 * Where an update run stands, derived from its journal. `prepared`: a prepare run wrote its receipt. `deploying`: a
 * deploy began and has not stopped the app, or began its stop without recording how it ended. `untouched`: the deploy's
 * own process ended before its stop began, or its stop failed with the app still running; production is as it was. A
 * later command on the run that ends does not change its state.
 * `down`: the app was stopped, or a failed stop left it stopped, and the new release is not started yet. `verifying`: the new release was started and
 * verification has not concluded. `halted`: verification could not tell. `verified`: the new release passed. `accepted`.
 * `rolling-back`. `rolled-back`. `aborted`: ended by `abort` before the promotion. `cleaned`: `cleanup` ended the run.
 */
export type UpdateRunState =
  | "prepared"
  | "deploying"
  | "untouched"
  | "down"
  | "verifying"
  | "halted"
  | "verified"
  | "accepted"
  | "rolling-back"
  | "rolled-back"
  | "aborted"
  | "cleaned";

/** States in which a run needs `resume`, `rollback` or `abort` before another deploy may start. */
export const OPEN_STATES: ReadonlySet<UpdateRunState> = new Set([
  "deploying",
  "down",
  "verifying",
  "halted",
  "rolling-back",
]);

/**
 * One record of an update run's journal, with the phase it belongs to. Each command opens with a `run` record
 * (`{ command, env, phase }`); every later record names its phase in `data.phase` or belongs to the phase of the record
 * before it. `resume` writes a `resume` record and then the steps of the phase it continues; `abort` ends with `abort`
 * done (`{ promoted }`); `accept` with `accept` done; `cleanup` with `unpin` done.
 */
export interface UpdateRecord {
  seq: number;
  step: string;
  state: "started" | "done" | "failed" | "skipped";
  at: number;
  phase: UpdatePhase;
  data: Record<string, unknown>;
}

/** An update run as its journal shows it. */
export interface UpdateRun {
  runId: string;
  env: string;
  /** Every record, in `seq` order. */
  records: UpdateRecord[];
  state: UpdateRunState;
  /** The last step that reached `done`, with its phase. */
  lastDone: { phase: UpdatePhase; step: string } | null;
  /** The highest `seq`; a process that continues the run writes from `lastSeq + 1`. */
  lastSeq: number;
  /** The receipt the gate matched, as `<planHash>/<prepare run id>`, or null for an ordinary deploy. */
  receipt: string | null;
  stagedDroplet: string | null;
  /** The droplet the app ran before the swap. */
  previousDroplet: string | null;
  cutoverBackup: string | null;
  promoted: { generation: string; nonce: string } | null;
  versions: VersionChange | null;
  /** The tables that hold only instance state, as the host names them ({@link HostFacts.instanceStateTables}, recorded by the gate) and the modules of the release do ({@link StartedCopy.named}, recorded by the check of the cutover database). */
  instanceState: readonly string[];
  /** Where the site keeps its files, as the gate recorded it; null for a run of a release before 7. */
  areas: SiteAreas | null;
  startedAt: number;
  lastAt: number;
}

/** Versions of the packages whose name starts with `@michaelthielemann/kestrel`, by name. */
export type VersionSet = Record<string, string>;

/** The versions a deploy moves from and to; `from` is null when no earlier verified deploy recorded them. */
export interface VersionChange {
  from: VersionSet | null;
  to: VersionSet;
}

/** One storage-shape migration a plan found pending on a replica copy. */
export interface PlannedStorageMigration {
  module: string;
  id: string;
  kind: "auto" | "ask" | "cleanup";
  blobWrites: boolean;
  pending: number;
  /** The release whose storage shape the migration produces. */
  introducedIn: string;
  /** The version of the module's storage version row on the copy, or null when the stored data has none. */
  stored: string | null;
}

/**
 * What an update changes in the stored data, found on a copy of the replica: the storage-shape migrations pending in
 * this release's modules and the content migrations the release brings that the database's ledger does not hold.
 * Counts are informative; {@link planHash} covers ids only, so a new upload between prepare and deploy does not
 * invalidate the receipt.
 */
export interface UpdatePlan {
  versions: VersionChange;
  storage: PlannedStorageMigration[];
  content: string[];
  /** Question ids the migrations ask, answered from `--answers` in the pipeline. */
  questions: string[];
}

/** One check of the rehearsal on the production copy, with its counts. */
export interface RehearsalCheck {
  name: string;
  ok: boolean;
  detail: string;
  counts?: Record<string, number>;
  /** For `database-check`: the findings the operator accepted, which the gate of a deploy takes over. */
  accepted?: DatabaseProblem[];
}

/** What `prepare` measured while it ran the update on a copy. */
export interface Rehearsal {
  ok: boolean;
  checks: RehearsalCheck[];
  /** Milliseconds per rehearsed step, such as `migrate`, `boot` and `render`. */
  timings: Record<string, number>;
  /** Peak resident memory of the local start in bytes, or null when not measured. */
  peakRssBytes: number | null;
  fullMedia: boolean;
}

/**
 * The acknowledgement `prepare` writes once into the backup location (the update's receipt): the version change and
 * the hash of the plan it rehearsed. A deploy that changes versions or has storage migrations pending needs a receipt
 * of this environment with the same `versions.to` and `planHash`; a receipt has no expiry.
 */
export interface UpdateReceipt {
  schema: "kestrel-ops/update-receipt@1";
  env: string;
  /** The prepare run that wrote it. */
  runId: string;
  createdAt: number;
  tool: { name: string; version: string };
  versions: VersionChange;
  planHash: string;
  plan: UpdatePlan;
  rehearsal: Rehearsal;
}

/** The release a deploy stages: its directory and the versions it brings, from `bundle.json` or the project. */
export interface ReleaseFacts {
  /** Absolute directory the target stages. */
  dir: string;
  /**
   * Absolute directory of the project the release's versions were read from: the one the command runs in, or the one
   * a bundle was written from. Packages a target reads there, or inside {@link ReleaseFacts.dir}, are the release's
   * own, never the running ones.
   */
  projectDir: string;
  versions: VersionSet;
  lockfileSha256: string | null;
}

/**
 * Facts the host project contributes through its upgrade plugin, written into `bundle.json`: environment names
 * whose values are secrets, those among them the stored data depends on, environment values (no secrets) of a local start,
 * the variables the release does not start without, the ids of its content migrations, the tables that hold only
 * instance state and the areas of the blob store.
 */
export interface HostFacts {
  secretEnvNames?: readonly string[];
  /** Names among `secretEnvNames` whose values the stored data depends on, such as the keys that seal second factors and known devices: a restore of a backup taken with another value asks before it changes anything. */
  storedDataSecretEnvNames?: readonly string[];
  localBootEnv?: Readonly<Record<string, string>>;
  /** Environment variables the release refuses to start without on the platform, each with the text that says how to set it, or an empty one. A deploy that finds a value for one neither on the app nor in the configuration of the release asks before the stop. */
  requiredEnv?: Readonly<Record<string, string>>;
  /** Ids of the content migrations the release brings; a deploy applies those the database's ledger does not hold. */
  contentMigrations?: readonly string[];
  /** Tables in which the release keeps nothing but instance state: each row is derived from other stored data, the configuration or the build, and the app writes it again after a start on an earlier state. A rollback may discard them without a question; a table that is not listed counts as stored content. An update refuses the tables it knows to hold stored content, but cannot check those of other modules. */
  instanceStateTables?: readonly string[];
  /** The parts of the blob store the modules of the release name for themselves, and those the project names. Files in none of them count as stored content. */
  blobAreas?: readonly BlobArea[];
  /** Why the host could not name `blobAreas`, such as a configuration that does not load; the prefixes of `kestrel.environments.json` then apply alone. */
  blobAreasProblem?: string;
  /** Why the host gives no facts at all, such as a plugin that does not load. A restore then asks about every secret variable that differs, since any of them may be one the stored data depends on. */
  unavailable?: string;
}

/** A condition a check of a database copy found that stops a deploy: the module that reported it, its stable check name and its text. */
export interface DatabaseProblem {
  module: string;
  check: string;
  message: string;
  /** What to do about it. It is shown to the operator and is in no journal record and no receipt. */
  hint?: string;
}

/** What starting the release on a copy of the database found: the problems that stop a deploy and, when the start refused, why. */
export interface DatabaseCheckResult {
  problems: readonly DatabaseProblem[];
  refusal: string | null;
  /** What to do about the refusal, when the check knows it. */
  hint?: string;
  /** The start that passed, left out by a check that keeps no copy. */
  started?: StartedCopy;
}

/** A copy of the database the release was started on, ready and stopped again. */
export interface StartedCopy {
  /** The copy with everything the release wrote during that start. */
  file: string;
  /** The tables each module of the release names: those that hold only instance state, and those it names as the result of its work. */
  named: readonly NamedTables[];
  /** The names of the events that start raised and no consumer gets, since the release keeps them in memory only. */
  undelivered?: readonly string[];
  /** Milliseconds from the start of the process until it was ready. */
  bootMs: number;
}

/** What the release did to the stored content of a copy at its start, and what of it an update takes over. */
export interface StartedWork {
  /** The copy the release was started on. */
  file: string;
  /** The tables of the release that hold only instance state, as the host and the modules name them. */
  instanceState: string[];
  /** The tables with stored content the start changed. */
  wrote: string[];
  /** Those of them no module names as the result of its work, and each storage version of a module that names no table. */
  unnamed: string[];
  /** The tables the modules name, with these modules, whose storage versions belong to them; null when there is nothing to take over or `unnamed` holds something. */
  takeOver: { tables: string[]; modules: string[] } | null;
  /** The events of {@link StartedCopy.undelivered}. */
  undelivered?: readonly string[];
}

/** Checks a copy of the database by starting the release on it; supplied by the command line, which can load the project. */
export type DatabaseCheck = (database: string) => Promise<DatabaseCheckResult>;

/** A condition of the stored content that stops no update, and what to do about it. */
export interface ContentNotice {
  message: string;
  hint?: string;
  /** Worth knowing and no problem: `update prepare` prints it without the word warning. */
  isNote?: boolean;
}

/** Reads a copy of the database for conditions of the stored content worth knowing before the update; supplied by the command line, which can load the project. */
export type ContentReview = (database: string) => Promise<readonly ContentNotice[]>;

/** Why a rollback runs. `automatic`: a hard failure after the stop. `requested`: `update rollback`. `abort`: `update abort` after the promotion. */
export type RollbackReason = { kind: "automatic"; failure: string } | { kind: "requested" } | { kind: "abort" };

/**
 * The verdict of verification. `passed`: every hard check held. `failed`: a hard check failed (no running instance,
 * crash events, readiness `not-ready`, no acknowledgement of the promoted generation, no first snapshot, a sync time
 * that does not advance, no render started), which rolls back. `unverifiable`: readiness was `unverifiable`, or a
 * check could not read the store or the target, which halts.
 */
export type VerifyVerdict = "passed" | "failed" | "unverifiable";

/** One hard or soft check of verification. */
export interface VerifyCheck {
  name:
    | "instance"
    | "crashes"
    | "ready"
    | "provenance"
    | "first-snapshot"
    | "sync-advances"
    | "render-started"
    | "pages"
    | "media"
    | "readable";
  hard: boolean;
  ok: boolean;
  detail: string;
}

/** What verification needs to know about the run it checks. */
export interface VerifyInput {
  /** The generation the deploy promoted and the nonce of its `origin.json`. */
  promoted: { generation: string; nonce: string };
  /** When the start was requested, by the store's clock; keys and segments after it count as the new release's. */
  startedAt: number;
  /**
   * The run's cutover backup. When its `site.jsonl` lists no page under the delivery prefix, the check `render-started`
   * is skipped; without it, or when that file cannot be read, the check applies.
   */
  cutoverBackup?: string | null;
}

/** The result of verification. */
export interface VerifyResult {
  verdict: VerifyVerdict;
  checks: VerifyCheck[];
  ready: ReadyProbe;
  /** The generation the new release writes, sorting after the promoted one, or null when none appeared. */
  ownGeneration: string | null;
}

/** What the migration of the cutover copy starts from. */
export interface MigrateInput {
  /** The cutover backup whose `db.sqlite` is the starting point; a migration that was interrupted starts again from it. */
  cutoverBackup: string;
  /** The plan the gate matched; migrations it does not name are refused. */
  plan: UpdatePlan;
  /** A working file the migrated copy is written to. */
  outFile: string;
  /** Called with the copy after its storage migrations and before its content migrations; a rejection ends the migration. It answers what {@link MigrateInput.started} holds. A plan without storage migrations never calls it. */
  checkStorageCopy: (file: string) => Promise<StartedWork | undefined>;
  /** What the check of the cutover database found that the release does to stored content at its start. Left out by a check that keeps no copy, and for a plan with storage migrations. */
  started?: StartedWork | undefined;
}

/** What the migration of the cutover copy did. */
export interface MigrateResult {
  /** sha256 of the migrated copy. */
  sha256: string;
  storage: ModuleRun[];
  /** Content migrations applied by the local start, in order. */
  content: string[];
  /** Tables whose rows differ from the cutover copy after both phases, such as the content-migration ledger, the storage versions and the migrated collections. */
  changedTables: string[];
}

/** What retiring the previous releases after a passed verification did. */
export interface RetireResult {
  /** Droplets deleted. */
  droplets: string[];
  /** Revisions that named a deleted droplet and can no longer be rolled back to. */
  revisions: string[];
  /** The previous droplet's bits, saved into the backup location before it was deleted, or null when they were not saved. */
  savedDroplet: string | null;
  /** Droplets left in place: the previous one when saving its bits failed, and those another open deploy run needs. */
  kept: string[];
  /** Keys of droplet bits and recorded configurations earlier closed runs saved that no rollback needs any more and that could not be deleted. */
  leftovers: string[];
}

/** What a rollback did. */
export interface RollbackResult {
  /** `previous-release`: the old droplet runs on the cutover state. `stopped`: the cutover state is promoted but no old droplet was left to start; the app stays stopped. */
  ended: "previous-release" | "stopped";
  /** The generation the rollback promoted from the cutover backup. */
  generation: string;
  seal: SealState;
  delivery: { written: string[]; removed: string[]; relisted: number };
  /** Files outside the originals and the public site: those that were gone and are back, those that differ from the cutover backup and stay, and those that could be neither compared nor put back; absent when there was no cutover backup to compare with. */
  stored?: StoredRestore;
  originalsRestored: string[];
  configuration: { set: string[]; removed: string[]; unrestorable: string[] };
  /** Keys of the derived prefixes compared with the cutover backup's ETag listing: live but not in the listing, with another ETag or size, and listed but gone; or the `problem` that kept them from being compared. */
  derived: { added: string[]; changed: string[]; missing: string[]; problem?: string };
}

/** How the derived prefixes compared with the cutover backup's ETag listing in a rollback: counts, and up to 20 keys of each, or the `problem` that kept them from being compared. */
export interface DerivedReport {
  problem?: string;
  added: number;
  changed: number;
  missing: number;
  keys: { added: string[]; changed: string[]; missing: string[] };
}

/** Time spent in one step, and whether the app was down during it. */
export interface StepTiming {
  phase: UpdatePhase;
  step: string;
  startedAt: number;
  endedAt: number | null;
  ms: number | null;
  appDown: boolean;
}

/** The timings of a run: every step, and the app's downtime from the stop until verification passed or the rollback started the old release. */
export interface UpdateReport {
  runId: string;
  steps: StepTiming[];
  downtimeMs: number | null;
  /** The comparison of the derived prefixes by the run's last rollback that got that far; absent without one. */
  derived?: DerivedReport;
  /** The stored files the run's last rollback that got that far did not bring back to the cutover backup; absent without one. */
  stored?: StoredReport;
}

/** Stored files a rollback did not bring back to the cutover backup, as the journal names them: those that changed and stay, those that could be neither compared nor put back, and those left out since the environment keeps something else there. */
export type StoredReport = Pick<StoredRestore, "kept" | "failed" | "left">;

/** How an update command ended. */
export interface UpdateOutcome {
  exitCode: UpdateExitCode;
  runId: string;
  state: UpdateRunState;
  /** One line for the operator, such as the next command to run. */
  message: string;
  /** The fix and the output of another program for a failure the message names; the terminal shows them below it, and no `--json` document holds them. */
  notes?: FailureNotes;
  report: UpdateReport;
}

/**
 * The steps one phase uses from another, injected so each phase can be tested on its own. {@link defaultSteps} wires
 * the real ones.
 */
export interface UpdateSteps {
  waitForSeal(
    ctx: UpdateContext,
    stoppedAt: number,
    running?: Readonly<Record<string, string>> | null,
    sealedBefore?: readonly string[],
  ): Promise<SealReport>;
  migrateCopy(ctx: UpdateContext, input: MigrateInput): Promise<MigrateResult>;
  verify(ctx: UpdateContext, input: VerifyInput): Promise<VerifyResult>;
  rollback(ctx: UpdateContext, run: UpdateRun, reason: RollbackReason): Promise<RollbackResult>;
  retire(ctx: UpdateContext, run: UpdateRun): Promise<RetireResult>;
  continueDeploy(ctx: UpdateContext, run: UpdateRun): Promise<UpdateOutcome>;
}

/**
 * Everything an update command works with. `journal` writes into the journal of the update run `run.id`, continuing
 * its numbering: that run is this process's `runId` for `prepare` and `deploy`, and the deploy's run for every later
 * command. `runId` stays this process's own, for the lock and the working directory.
 */
export interface UpdateContext extends OpsContext {
  target: UpdateTarget;
  journal: Journal;
  update: UpdateSettings;
  release: ReleaseFacts;
  host: HostFacts;
  /** Checks a copy of the database by starting the release on it. */
  checkDatabase: DatabaseCheck;
  /** Reads a copy of the database for what `update prepare` says about the stored content. */
  reviewContent?: ContentReview;
  run: { id: string };
  steps: UpdateSteps;
}
