import { z } from "zod";
import {
  correctedOutput,
  noteCorrections,
  NOTES_CORRECTIONS,
  unmergedCorrections,
  withCorrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { refusedSentFields } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import {
  databaseLossState,
  withoutRestartWhileUnsaved,
  type DatabaseLossState,
} from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import {
  lockDatabaseFile,
  withLockHealth,
  type ProcessLock,
} from "@michaelthielemann/kestrel-contracts/helpers/process-lock";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Err } from "@michaelthielemann/kestrel/result";
import { exposureWarning } from "./exposure.ts";
import { createPersistenceSqlite, persistenceFailure, type PersistenceSqlite } from "./impl.ts";

export const configSchema = z
  .object({
    file: z.string().min(1),
    busyTimeoutMs: z.number().int().min(0).optional(),
    cacheSizeMiB: z
      .number()
      .int()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Page cache of the connection in MiB (PRAGMA cache_size); when unset SQLite's default of about 2 MiB applies. A larger cache speeds up scans of large tables and costs up to that much memory",
      ),
    acquireTimeoutMs: z
      .number()
      .int()
      .min(100)
      .optional()
      .describe(
        "How long a request may wait for its turn at the connection before it is answered 503; when unset, busyTimeoutMs + 10000",
      ),
    /** How long an atomic group may hold the connection once it has it, measured from BEGIN IMMEDIATE. */
    scopeTimeoutMs: z.number().int().min(100).default(5000),
    reportStorageFaults: z
      .boolean()
      .default(true)
      .describe(
        "Report a failed call with a full disk, an I/O error, a corrupt or foreign database file or a read-only database as not ready in health() until the process restarts; the failing call itself answers as before",
      ),
    restartOnStorageFault: z
      .boolean()
      .default(false)
      .describe(
        "Report an I/O error or a corrupt or foreign database file with restartRequired in health(), so a liveness probe restarts the process; only for a disk that a restart rebuilds the database on, as replication restoreOnStart does on an empty ephemeral disk. An exhausted quota or file size limit is such an I/O error, although the database is intact: the restart cures it only on a disk that starts empty, where the rows since the last sync are lost, and repeats with the next write on a lasting disk",
      ),
    allowConcurrentProcesses: z
      .boolean()
      .default(false)
      .describe("Let other processes open the file while this one runs, instead of refusing to start beside them"),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.restartOnStorageFault && !config.reportStorageFaults) {
      ctx.addIssue({
        code: "custom",
        path: ["restartOnStorageFault"],
        message: "needs reportStorageFaults, which records the fault it reports",
      });
    }
    if (config.acquireTimeoutMs === undefined) return;
    const busy = config.busyTimeoutMs ?? 5000;
    if (config.acquireTimeoutMs <= busy) {
      ctx.addIssue({
        code: "custom",
        path: ["acquireTimeoutMs"],
        message: `must be greater than busyTimeoutMs (${busy}); BEGIN IMMEDIATE blocks the event loop for up to that long, so an equal budget expires exactly when the wait succeeded`,
      });
    }
  });

async function guard(ctx: Context, fn: () => Promise<void>): Promise<Err<KestrelError> | null> {
  try {
    await fn();
    return null;
  } catch (cause) {
    const error = persistenceFailure(cause);
    if (error === null) throw cause;
    return ctx.fail(error);
  }
}

function correctedPayload(sent: Context): Context {
  const { value: payload, corrected } = correctTexts(sent.payload, "");
  return { ...noteCorrections(sent, corrected), payload };
}

/** The instance this module sets up. */
export interface PersistenceSqliteInstance extends PersistenceSqlite {
  /** `false` when `allowConcurrentProcesses` lets other processes open the file, `true` otherwise, `:memory:` included; outside the persistence contract, for a module that relies on being the only process on the store. */
  readonly exclusive: boolean;
}

const locks = new WeakMap<PersistenceSqlite, { lock: ProcessLock; loss: DatabaseLossState }>();

export default defineModule({
  name: "persistence/sqlite",
  provides: [PERSISTENCE],
  requires: [],
  configSchema,

  async setup(config, deps): Promise<PersistenceSqliteInstance> {
    const lock = lockDatabaseFile(config.file, "persistence/sqlite", config.allowConcurrentProcesses);
    try {
      const db = Object.assign(createPersistenceSqlite(config, { logger: deps.logger }), {
        exclusive: !config.allowConcurrentProcesses,
      });
      locks.set(db, { lock, loss: databaseLossState(config.file) });
      const exposure = exposureWarning(config.file);
      if (exposure !== null)
        logWarn(deps.logger, exposure.message, {
          module: "persistence/sqlite",
          code: exposure.code,
          hint: exposure.hint,
        });
      return db;
    } catch (err) {
      lock.release();
      throw err;
    }
  },

  teardown(db) {
    try {
      db.close();
    } finally {
      locks.get(db)?.lock.release();
    }
  },

  attach(_db, kestrel) {
    for (const warning of unmergedCorrections(kestrel.describe(), "persistence/sqlite")) kestrel.warn?.(warning);
  },

  atomicScope: (db, info, body) => db.scope(info, body),

  health: (db) => {
    const held = locks.get(db);
    return held === undefined
      ? db.health()
      : withoutRestartWhileUnsaved(held.loss, withLockHealth(held.lock, db.health()));
  },

  usage: (db) => db.usage(),

  steps: (db) => ({
    checkpoint: async (ctx: Context) => (await guard(ctx, () => db.checkpoint())) ?? ok(ctx),
    snapshot: stepFactory(
      (file: string) => async (ctx: Context) =>
        (await guard(ctx, () => db.snapshot(file))) ?? ok({ ...ctx, result: { file } }),
    ),
    createOne: stepFactory((collection: string) => async (sent: Context) => {
      const refusal = refusedSentFields({ ...sent, body: sent.payload }, collection, Object.keys(sent.payload));
      if (refusal !== undefined) return sent.fail(refusal);
      const ctx = correctedPayload(sent);
      const created = await db.createOne(collection, ctx.payload);
      if (isErr(created)) return ctx.fail(created.error);
      return ok({ ...ctx, result: withCorrections(ctx, created.value) });
    }),
    findOne: stepFactory((collection: string) => async (ctx: Context) => {
      const doc = await db.findOne(collection, { id: ctx.params.id });
      if (isErr(doc)) return ctx.fail(doc.error);
      if (doc.value === null) return ctx.fail("NOT_FOUND", `${collection}/${ctx.params.id ?? ""} not found`);
      return ok({ ...ctx, result: doc.value });
    }),
    findMany: stepFactory((collection: string) => async (ctx: Context) => {
      const page = await db.findMany(collection, {}, { withTotal: true });
      if (isErr(page)) return ctx.fail(page.error);
      return ok({ ...ctx, result: page.value });
    }),
    updateOne: stepFactory((collection: string) => async (sent: Context) => {
      const refusal = refusedSentFields({ ...sent, body: sent.payload }, collection, Object.keys(sent.payload));
      if (refusal !== undefined) return sent.fail(refusal);
      const ctx = correctedPayload(sent);
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const doc = await db.updateOne(collection, ctx.params.id, ctx.payload);
      if (isErr(doc)) return ctx.fail(doc.error);
      return ok({ ...ctx, result: withCorrections(ctx, doc.value) });
    }),
    deleteOne: stepFactory((collection: string) => async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const removed = await db.deleteOne(collection, ctx.params.id);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: { ok: true } });
    }),
  }),

  describe: () => ({
    checkpoint: {
      effect: "write",
      summary: "Fold the write-ahead log into the main database file",
      reads: [],
      writes: [],
    },
    snapshot: (file: string) => ({
      effect: "write" as const,
      summary: `Write a transactionally consistent copy of the database to ${file}`,
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
    }),
    createOne: (collection: string) => ({
      effect: "write" as const,
      summary: `Create one ${collection} document from the payload`,
      reads: [],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      input: { type: "object", additionalProperties: true },
      output: correctedOutput({ type: "object" }),
      errors: {
        400: 'a field the caller must not change (details.reason "kept-field", named in details.fields)',
        409: "a document with that id or a unique value already exists",
      },
    }),
    findOne: (collection: string) => ({
      effect: "read" as const,
      summary: `Read the ${collection} document named by params.id`,
      reads: ["params.id"],
      writes: ["result"],
      output: { type: "object" },
      errors: { 404: "no such document" },
    }),
    findMany: (collection: string) => ({
      effect: "read" as const,
      summary: `List every ${collection} document`,
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: { items: { type: "array", items: { type: "object" } }, total: { type: "number" } },
        required: ["items", "total"],
      },
    }),
    updateOne: (collection: string) => ({
      effect: "write" as const,
      summary: `Patch the ${collection} document named by params.id from the payload`,
      reads: ["params.id"],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      input: { type: "object", additionalProperties: true },
      output: correctedOutput({ type: "object" }),
      errors: {
        400: 'missing id, or a field the caller must not change (details.reason "kept-field", named in details.fields)',
        404: "no such document",
        409: "a unique value already exists",
      },
    }),
    deleteOne: (collection: string) => ({
      effect: "write" as const,
      summary: `Delete the ${collection} document named by params.id`,
      reads: ["params.id"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean", enum: [true] } }, required: ["ok"] },
      errors: { 400: "missing id" },
    }),
  }),
});
