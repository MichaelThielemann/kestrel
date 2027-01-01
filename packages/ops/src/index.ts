export type { AppProgress } from "./appProgress.ts";
export {
  AreaMap,
  resolveEnvironment,
  withAreas,
  type AreaFinding,
  type AreaFacts,
  type BlobArea,
  type KeyRole,
  type KeySpan,
  type OpsEnvironment,
  type SiteAreas,
  type StoredGroup,
} from "./areas.ts";
export {
  acceptSeal,
  createBackup,
  listBackups,
  precopy,
  prune,
  readManifest,
  readSeal,
  sampleSize,
  unpin,
  verifyBackup,
  PRUNE_MIN_AGE_MS,
  type BackupMode,
  type BackupOptions,
  type BackupResult,
  type BackupSummary,
  type Problem,
  type PruneResult,
  type Verification,
} from "./backup.ts";
export { writeBundle, OPS_PACKAGE, type BundleInfo } from "./bundle.ts";
export { REPLICATION_PACKAGE, runtimeVersion, startTarget, type OpsContext, type UncheckedRebuild } from "./context.ts";
export {
  commandRunner,
  resolveCredential,
  withSecretFile,
  type CommandRunner,
  type CredentialSource,
} from "./credentials.ts";
export {
  ENVIRONMENTS_FILE,
  environmentProblems,
  loadEnvironments,
  overlaps,
  UPDATE_DEFAULTS,
  updateSettings,
  type CredentialConfig,
  type Environment,
  type LocalBootConfig,
  type StorageConfig,
  type UpdateSettings,
} from "./environments.ts";
export { OpsError, type OpsErrorOptions } from "./errors.ts";
export { Interrupt, interruptible, Interrupted, type SignalSource } from "./interrupt.ts";
export { Journal, listRuns, openRuns, RUN_STALE_MS, type JournalEntry, type RunSummary } from "./journal.ts";
export {
  BACKUP_KINDS,
  backupId,
  keys,
  parseBackupId,
  stamp,
  unstamp,
  type BackupKind,
  type BlobEntry,
  type DerivedEntry,
  type FileFailure,
  type Manifest,
  type SealState,
  type SiteEntry,
  type StoredEntry,
} from "./layout.ts";
export { acquireLock, breakLocks, heldLocks, LOCK_STALE_MS, type HeldLock, type Lock } from "./lock.ts";
export { createOutput, type Output } from "./output.ts";
export { confirm, QUESTIONS, type AnswerSource, type Prompt, type QuestionId } from "./questions.ts";
export { Redactor } from "./redact.ts";
export { fingerprintOf } from "./secrets.ts";
export {
  acknowledgement,
  blobstoreOf,
  buildDatabase,
  checkPromotable,
  listGenerations,
  markerKey,
  MAX_SKEW_MS,
  promote,
  promotionName,
  sealOf,
  stableGenerations,
  stableNames,
  type Acknowledgement,
  type Applied,
  type Generation,
  type Origin,
  type PollOptions,
  type Promoted,
  type PromoteInput,
  type Seal,
  type SealReport,
} from "./replica.ts";
export {
  restoreBackup,
  restoreToLocal,
  type LocalRestoreOptions,
  type RestoreOptions,
  type RestoreResult,
} from "./restore.ts";
export { restoreAt, type RestoreAtOptions, type RestoreAtResult, type RestoredPoint } from "./restoreAt.ts";
export type { PointTarget } from "./point.ts";
export { runOps, terminalPrompt, USAGE, type RunOptions, type StoreFactory } from "./run.ts";
export { s3Store, type S3Store, type S3StoreConfig } from "./s3Store.ts";
export { appClock, serverClock, type ServerClock } from "./serverTime.ts";
export {
  deleteSessions,
  hasAccessChanges,
  integrityCheck,
  lossReport,
  SESSIONS_TABLE,
  type AccessChanges,
  type LossReport,
  type TableDiff,
} from "./sqlite.ts";
export { recordPlacement, refuseUnfinishedPlacement, unfinishedMessage, unfinishedPlacements } from "./placements.ts";
export { probeProtection, status, type Protection, type StatusReport } from "./status.ts";
export { stopTarget, type BeforeStop, type Stopped, type StopOptions } from "./stop.ts";
export {
  ObjectMissing,
  PreconditionFailed,
  StoreError,
  transfer,
  type CopyOptions,
  type ObjectInfo,
  type ObjectStore,
} from "./store.ts";
export {
  localTarget,
  type LocalTargetConfig,
  type Target,
  type TargetDeps,
  type TargetFacts,
  type TargetFactory,
  type TargetStatus,
} from "./target.ts";
export { createWorkspace, stateDir, type Workspace } from "./workspace.ts";
export * from "./update/index.ts";
