import { z } from "zod";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { databaseLossState, withoutRestartWhileUnsaved, type DatabaseLossState } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { lockDatabaseFile, withLockHealth, type ProcessLock } from "@michaelthielemann/kestrel-contracts/helpers/process-lock";
import { markRestoredThisBoot, reportedRestoreAt } from "@michaelthielemann/kestrel-contracts/helpers/restore-sidecar";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { first, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type Deps } from "@michaelthielemann/kestrel/defineModule";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { applyPendingRestore, createBackupBlobstore, exists, pendingRestoreFile, type Backup, type Config } from "./impl.ts";
import { checkSkippedRestore } from "./restoreFreshness.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

export const configSchema = z
  .object({
    file: z.string().min(1),
    source: z.string().min(1).describe("The file backup.run uploads: a snapshot written by persistence.snapshot:<path> before it, so the copy is consistent while the database runs"),
    key: z.string().min(1),
    restoreOnStart: z.boolean().default(true),
    versions: z.number().int().min(0).default(24),
    allowConcurrentProcesses: z.boolean().default(false).describe("Let other processes open the file while this one runs, instead of refusing to start beside them"),
    requireSignatures: z.boolean().default(true).describe("With signingKey: false restores a backup whose checksum carries no signature of the key or one of another key, once its SHA-256 matched, and logs a warning; for introducing or replacing the key. Without signingKey it has no effect"),
    signingKey: z.string().min(32).optional().describe("secret"),
  })
  .strict();

type BackupInstance = Backup & { loss: DatabaseLossState; lock: ProcessLock; reportedRestoreAt: () => number | null; logger: Logger; restoreNote: string | undefined };

const NO_VERSIONS = "backup/blobstore: `restoreOnStart` is on with `versions: 0`, so a `backup.run` that stops between the upload of the backup and of its checksum leaves a backup that the start on an empty disk refuses, and no version exists to repair it from; the boot error names a repair in the store. A `backup.run` from an empty database replaces the only backup. Keep at least one version, whose checksum lets the start check the backup";

async function start(cfg: Config, deps: Deps): Promise<Backup & { reportedRestoreAt: () => number | null; restoreNote: string | undefined }> {
  const blobs = deps.get(BLOBSTORE);
  if (cfg.restoreOnStart && cfg.versions === 0) logWarn(deps.logger, NO_VERSIONS, { file: cfg.file, key: cfg.key });
  const bootStartedAt = deps.bootStartedAt ?? Date.now();
  const record = (): void => markRestoredThisBoot(cfg.file, bootStartedAt, true);
  let restoreNote: string | undefined;
  const applied = await applyPendingRestore(cfg.file, record, (result) => {
    if (result.outcome === "applied") deps.logger.info("backup/blobstore: the database replaced by the pending restore was kept", { file: result.file, previous: result.previous });
    if (result.outcome === "deferred") {
      restoreNote = `backup/blobstore: a prepared restore of ${cfg.file} is waiting and was not applied, because replication-sqlite is set up before this module and already has the database open. To apply it, list backup-blobstore before replication-sqlite in kestrel.config.modules and restart on the same disk; until then ${pendingRestoreFile(cfg.file)} stays where it is and this start uses ${cfg.file}`;
      logWarn(deps.logger, restoreNote, { file: cfg.file });
    }
    if (result.outcome !== "rejected") return;
    restoreNote = `backup/blobstore: the pending restore of ${cfg.file} failed its check (${result.reason}) and was not applied; this start uses ${cfg.file}, and the rejected file is ${result.setAside}. This note goes away with the next start`;
    deps.logger.error(restoreNote, { file: cfg.file });
  }, (message, details) => logWarn(deps.logger, `backup/blobstore: ${message}`, details));
  if (applied) deps.logger.info("backup/blobstore: applied pending restore", { file: cfg.file, key: applied.key, size: applied.size });
  const backup = createBackupBlobstore(cfg, blobs, Date.now, deps.logger);
  if (cfg.restoreOnStart && !applied) {
    if (await exists(cfg.file)) await checkSkippedRestore(cfg, blobs, deps.logger, bootStartedAt);
    else await backup.restoreWhenMissing(record);
  }
  return { ...backup, reportedRestoreAt: () => reportedRestoreAt(cfg.file), restoreNote };
}

export default defineModule({
  name: "backup/blobstore",
  provides: [],
  requires: [BLOBSTORE],
  before: [PERSISTENCE],
  configSchema,

  async setup(cfg, deps): Promise<BackupInstance> {
    const lock = lockDatabaseFile(cfg.file, "backup/blobstore", cfg.allowConcurrentProcesses);
    try {
      return { ...(await start(cfg, deps)), loss: databaseLossState(cfg.file), lock, logger: deps.logger };
    } catch (err) {
      lock.release();
      throw err;
    }
  },

  teardown: (backup) => backup.lock.release(),

  health: (backup) => withoutRestartWhileUnsaved(backup.loss, withLockHealth(backup.lock, backup.restoreNote === undefined ? { ok: true } : { ok: true, note: backup.restoreNote })),

  steps: (backup) => ({
    checkRestored: async (ctx: Context) => {
      const previous = isRecord(ctx.result) ? ctx.result : {};
      return ok({ ...ctx, result: { ...previous, _databaseRestoredAt: backup.reportedRestoreAt() } });
    },
    run: async (ctx: Context) => {
      const result = await backup.backup();
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },
    restore: async (ctx: Context) => {
      const key = first(ctx.payload.key);
      if (key !== undefined) {
        const versions = await backup.versions();
        if (isErr(versions)) return ctx.fail(versions.error);
        if (!versions.value.includes(key) && key !== backup.key) return ctx.fail("VALIDATION", `unknown backup version ${key}`);
      }
      const result = await backup.prepareRestore(key);
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: { key: result.value.key, size: result.value.size, file: result.value.file, pending: true, appliedOnRestart: true } });
    },
    listVersions: async (ctx: Context) => {
      const result = await backup.versions();
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: { versions: result.value } });
    },
  }),

  describe: () => ({
    checkRestored: {
      effect: "read",
      summary: "When the latest restore of the file was a prepared restore or a restore of a missing file from a periodic backup, by this module or another one (adds `_databaseRestoredAt`, the start of the boot that wrote it or null, to the result)",
      reads: [],
      writes: ["result._databaseRestoredAt"],
      extendsOutput: { type: "object", properties: { _databaseRestoredAt: { type: ["number", "null"] } }, required: ["_databaseRestoredAt"] },
    },
    run: { effect: "write", summary: "Back up the file", reads: [], writes: ["result"], errors: { 500: "source names file itself and its -wal file holds data, so nothing was uploaded" }, output: { type: "object", properties: { key: { type: "string" }, size: { type: "number" }, versions: { type: "array", items: { type: "string" } } }, required: ["key", "size", "versions"] } },
    restore: {
      effect: "write",
      summary: "Stage the latest or a chosen version next to the file; applied on the next start on the same disk, lost on an ephemeral disk",
      reads: [],
      writes: ["result"],
      input: { type: "object", properties: { key: { type: "string" } }, additionalProperties: false },
      output: { type: "object", properties: { key: { type: "string" }, size: { type: "number" }, file: { type: "string" }, pending: { type: "boolean", enum: [true] }, appliedOnRestart: { type: "boolean", enum: [true] } }, required: ["key", "size", "file", "pending", "appliedOnRestart"] },
      errors: { 400: "unknown version", 404: "no backup", 409: "the backup has no checksum, does not match it or, with signingKey, carries no valid signature" },
    },
    listVersions: { effect: "read", summary: "List backup versions", reads: [], writes: ["result"], output: { type: "object", properties: { versions: { type: "array", items: { type: "string" } } }, required: ["versions"] } },
  }),
});
