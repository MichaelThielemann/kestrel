import { existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createDirectorySync } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import {
  applyPreparedRestores,
  describeRestore,
  takeBackupStart,
} from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import {
  databaseLossState,
  withoutRestartWhileUnsaved,
  type DatabaseLossState,
} from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { requireLocalStartDatabase } from "@michaelthielemann/kestrel-contracts/helpers/local-start";
import {
  lockDatabaseFile,
  withLockHealth,
  type ProcessLock,
} from "@michaelthielemann/kestrel-contracts/helpers/process-lock";
import { markRestoredThisBoot, reportedRestoreAt } from "@michaelthielemann/kestrel-contracts/helpers/restore-sidecar";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Manifest } from "@michaelthielemann/kestrel";
import { first, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type Deps } from "@michaelthielemann/kestrel/defineModule";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import {
  createReplicationSqlite,
  listReplica,
  listSealedReplica,
  markerKey,
  namedByTimeAlone,
  readOrigin,
  restoreFromBlobs,
  signingOf,
  UNSIGNED_RESTORE,
  unplacedNewerGenerations,
  REPLICATION_NOTE_SCHEMA,
  type Config,
  type GenerationMarker,
  type ReplicationNote,
  type PlacedRestore,
  type Replication,
  type ReplicaListing,
  type ReplicationOptions,
} from "./impl.ts";
import { bootError } from "./causes.ts";
import { NEWER_GENERATION_SCHEMA } from "./newerGeneration.ts";
import { createLocalReplication } from "./localStart.ts";
import { checkSkippedRestore, unacknowledgedRestore, unusedReplicaNote } from "./restoreFreshness.ts";
import { segmentGapError } from "./segmentGap.ts";
import { databasePath, lossWarning, moveInto, removeLossNote } from "./lossNote.ts";
import { readSiteId, siteMarkerKey } from "./siteMarker.ts";
import { supersededNote } from "./supersedes.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

export const configSchema = z
  .object({
    file: z.string().min(1),
    prefix: z.string().default("replica/"),
    checkpointBytes: z
      .number()
      .int()
      .positive()
      .default(4 * 1024 * 1024),
    checkpointSeconds: z.number().int().positive().default(300),
    snapshotSeconds: z
      .number()
      .int()
      .positive()
      .default(24 * 3600),
    retentionSeconds: z
      .number()
      .int()
      .positive()
      .default(48 * 3600),
    restoreOnStart: z.boolean().default(true),
    databaseSizeNoteBytes: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Add a note to the health when the database file is larger than this many bytes, measured after each successful sync; health stays ok. Not set: the size is not measured",
      ),
    siteId: z
      .string()
      .min(1)
      .describe(
        "Names the site this replica belongs to. The start compares it with `<prefix>replica.json` and refuses to start when that names another site; a replica without the file gets it written. Give every environment its own value, and do not derive it from the credentials of the blobstore",
      ),
    allowConcurrentProcesses: z
      .boolean()
      .default(false)
      .describe("Let other processes open the file while this one runs, instead of refusing to start beside them"),
    requireSignatures: z
      .boolean()
      .default(true)
      .describe(
        "With signingKey: false restores snapshots and segments whose checksum carries no signature of the key or one of another key, once their SHA-256 matched, and logs a warning; for introducing or replacing the key. Without signingKey it has no effect",
      ),
    signingKey: z.string().min(32).optional().describe("secret"),
  })
  .strict();

/** A part of the blob store the module writes, by the prefix of its keys, and what the files there are to a backup. */
export interface BlobArea {
  prefix: string;
  /** `.*` for a prefix that does not end with `/`: every key that begins with it is part of the area. */
  rest?: ".*";
  /** `replica`: the generations of the database and the marker of its site. */
  role: "replica";
}

/** The parts of the blob store replication/sqlite writes with `input` as its config. A host names them in `blobAreas` of its `ops` hook. */
export function blobAreas(input: unknown): BlobArea[] {
  const { prefix } = z.object({ prefix: configSchema.shape.prefix }).parse(input);
  return [{ prefix, ...(prefix === "" || prefix.endsWith("/") ? {} : { rest: ".*" }), role: "replica" }];
}

const POINT = {
  type: "object",
  properties: {
    generation: { type: "string" },
    at: { type: "number" },
    kind: { type: "string", enum: ["snapshot", "wal"] },
    key: { type: "string" },
  },
  required: ["generation", "at", "kind", "key"],
};

export { REPLICATION_NOTE_CODES } from "./noteCodes.ts";
export type {
  NewerGeneration,
  NewerGenerationError,
  NewerGenerationFound,
  NewerGenerationUnknown,
  NoNewerGeneration,
  SnapshotOptions,
} from "./newerGeneration.ts";
export type {
  PlainNote,
  ReplicaUncheckedNote,
  ReplicaUnusedNote,
  ReplicationNote,
  ReplicationNoteCode,
  RestorePreparedNote,
  RestoreStartNote,
  WriteBackFailedNote,
} from "./noteCodes.ts";

type ReplicationInstance = Replication & {
  loss: DatabaseLossState;
  logger: Logger;
  lock: ProcessLock;
  reportedRestoreAt: () => number | null;
  reportRuns: Set<string> | null;
  useKestrelVersion: (version: string) => void;
  behindBackup: boolean;
};

const TEARDOWN_FAILED =
  "replication/sqlite: failed to ship pending WAL frames and seal the generation on teardown; the replica lacks the frames committed since the last sync until the next start takes a new snapshot, and the generation stays unsealed";

function unplacedGenerationsError(
  file: string,
  prefix: string,
  newest: string,
  generations: readonly string[],
): string {
  const one = generations.length === 1;
  const named = one ? `generation ${generations.join("")}` : `generations ${generations.join(", ")}`;
  return `replication/sqlite: refusing to restore ${file} from the replica: ${named} under ${prefix}gen/ ${one ? "is" : "are"} named by time alone without origin.json, yet sort${one ? "s" : ""} after ${newest}, the newest generation that this version wrote or that was placed with origin.json. A 5.x release, or another process writing to the same prefix, wrote ${one ? "it" : "them"}, and restoring the newest generation would start from that data. If that data is wanted, add an origin.json to ${prefix}gen/${generations.at(-1) ?? ""}/ and start again; otherwise move ${one ? "it" : "them"} out of ${prefix}gen/ to start from ${newest}.`;
}

function unlistedSegmentsError(
  file: string,
  prefix: string,
  generation: string,
  segments: number,
  missing: number,
): string {
  return `replication/sqlite: refusing to restore ${file} from generation ${generation}: its sealed.json names ${segments} WAL segments, but repeated listings of ${prefix}gen/${generation}/wal/ show only ${segments - missing}. The blobstore lists new keys late, or segments were removed. Start again once the listing shows them all; to restore from the listed segments alone, move ${prefix}gen/${generation}/sealed.json aside.`;
}

function missingChecksumError(file: string, key: unknown, message: string): string {
  if (typeof key !== "string") return message;
  const lastSegment = key.endsWith(".wal")
    ? `; when ${key} is the last segment of its generation, move it out of the replica to start from the generation without it, which drops the transactions that segment committed; try kestrel restore --at of kestrel-ops first, which rebuilds the generation as far as its checksums allow`
    : "";
  return `replication/sqlite: refusing to restore ${file} from the replica: ${key} has no checksum ${key}.sha256: a release before 6.1 wrote it, or 6.1 stopped right after uploading it. To start, let the update of kestrel-ops (\`kestrel update prepare\` and the deploy) rebuild the replica, which promotes a generation with checksums, or start this project on 6.1 once and call replication.snapshot there${lastSegment}. See "Restores need a checksum" in the upgrade guide`;
}

function aheadGenerationError(file: string, prefix: string, generation: string, takenAt: number, now: number): string {
  return `replication/sqlite: refusing to restore ${file} from generation ${generation}: its snapshot ${prefix}gen/${generation}/snapshot.db is stamped ${new Date(takenAt).toISOString()}, more than ${FUTURE_TOLERANCE_MS / 60_000} minutes after this machine's time ${new Date(now).toISOString()}. A process whose clock ran ahead wrote it, or the clock of this machine is behind. Check the clock of this machine and start again; if it is right, move ${prefix}gen/${generation}/ out of ${prefix}gen/ to start from the generation before it.`;
}

const FUTURE_TOLERANCE_MS = 5 * 60_000;

const rebuildFile = (file: string): string => `${file}.rebuilding`;

interface StartListing {
  keys: string[];
  at: number;
}

interface MissingFileRestore {
  listedBefore: StartListing;
  notes?: ReplicationNote[];
  placed?: PlacedRestore;
  empty?: true;
}

async function checkSiteMarker(config: Config & { siteId: string }, blobs: Blobstore, logger: Logger): Promise<void> {
  const key = siteMarkerKey(config.prefix);
  const blob = await blobs.get(key);
  if (isErr(blob)) throw bootError(blob.error);
  if (blob.value !== null) {
    const found = readSiteId(blob.value);
    if (found === config.siteId) return;
    const named = found === null ? "holds no readable siteId" : `names siteId ${JSON.stringify(found)}`;
    throw new KestrelBootError(
      "replication/sqlite",
      `${key} ${named}, but this process is configured with siteId ${JSON.stringify(config.siteId)}: the blobstore and prefix belong to another site, so the start restores nothing and writes nothing. Use the credentials and prefix of this site; after a deliberate move, such as a new domain, replace ${key} with ${JSON.stringify({ siteId: config.siteId })}.`,
      "invalid-module-config",
    );
  }
  const listing = await listReplica(blobs, config.prefix);
  if (isErr(listing)) throw bootError(listing.error);
  const put = await blobs.put(key, new TextEncoder().encode(JSON.stringify({ siteId: config.siteId })), {
    contentType: "application/json",
  });
  if (isErr(put)) throw bootError(put.error);
  const newest = listing.value.points.at(-1)?.generation;
  if (newest === undefined)
    logger.info(`replication/sqlite: wrote ${key} into the empty replica under ${config.prefix}gen/`, {
      siteId: config.siteId,
    });
  else
    logger.info(
      `replication/sqlite: the replica under ${config.prefix}gen/ holds generations but no ${key}; wrote it with this process's siteId, taking the replica over`,
      { siteId: config.siteId, newestGeneration: newest },
    );
}

const emptyStartNote = (prefix: string): string =>
  `replication/sqlite: the replica under ${prefix}gen/ held no snapshot at start, so the database started empty; that is expected on a first start. On any other start, check that the blobstore and prefix are the ones this environment wrote to: the first sync writes this empty database as the newest generation of the replica`;

function placedWithoutSnapshotError(file: string, prefix: string, generations: readonly string[]): string {
  const generation = generations.at(-1) ?? "";
  return `replication/sqlite: refusing to restore ${file} from the replica: repeated listings show origin.json in generation ${generation} under ${prefix}gen/, but no snapshot.db in it, and it sorts after the newest generation with a snapshot. The blobstore lists new keys late, or the placement wrote origin.json before its snapshot and did not finish. Start again once the listing shows ${prefix}gen/${generation}/snapshot.db; if the placement did not finish, move ${prefix}gen/${generation}/ out of ${prefix}gen/.`;
}

async function readsBack(blobs: Blobstore, key: string): Promise<boolean> {
  const blob = await blobs.get(key);
  if (isErr(blob)) throw bootError(blob.error);
  return blob.value !== null;
}

async function confirmedUnplaced(
  blobs: Blobstore,
  prefix: string,
  listing: ReplicaListing,
): Promise<ReturnType<typeof unplacedNewerGenerations>> {
  const unplaced = unplacedNewerGenerations(listing);
  if (unplaced.generations.length === 0) return unplaced;
  for (const generation of unplaced.generations) {
    if (await readsBack(blobs, markerKey(prefix, generation, "origin")))
      listing.markers.set(generation, (listing.markers.get(generation) ?? new Set<GenerationMarker>()).add("origin"));
  }
  return unplacedNewerGenerations(listing);
}

async function restoreMissingFile(
  config: Config,
  blobs: Blobstore,
  logger: Logger,
  bootStartedAt: number,
): Promise<MissingFileRestore> {
  const at = Date.now();
  const listed = await listSealedReplica(blobs, config.prefix);
  if (isErr(listed)) throw bootError(listed.error);
  const { listing, generation: newest, segments, missing, gaps, withoutSnapshot } = listed.value;
  const startListing = { listedBefore: { keys: listing.points.map((p) => p.key), at } };
  if (withoutSnapshot.length > 0)
    throw new Error(placedWithoutSnapshotError(config.file, config.prefix, withoutSnapshot));
  const unplaced = await confirmedUnplaced(blobs, config.prefix, listing);
  if (unplaced.newest !== null && unplaced.generations.length > 0)
    throw new Error(unplacedGenerationsError(config.file, config.prefix, unplaced.newest, unplaced.generations));
  if (newest !== null && segments !== null && missing > 0)
    throw new Error(unlistedSegmentsError(config.file, config.prefix, newest, segments, missing));
  if (newest !== null && gaps.length > 0)
    throw new KestrelBootError(
      "replication/sqlite",
      segmentGapError(config.file, config.prefix, newest, gaps, listing.points),
      "setup-failed",
    );
  if (!listing.points.some((p) => p.kind === "snapshot")) {
    logger.info("replication/sqlite: the replica holds no snapshot, so the database starts empty", {
      file: config.file,
      prefix: config.prefix,
    });
    return { ...startListing, empty: true };
  }
  const chosen = listing.points.find((p) => p.kind === "snapshot" && p.generation === newest);
  if (chosen !== undefined && chosen.at > at + FUTURE_TOLERANCE_MS)
    throw new Error(aheadGenerationError(config.file, config.prefix, chosen.generation, chosen.at, at));
  const rebuilt = rebuildFile(config.file);
  const restoreStartedAt = performance.now();
  const restored = await restoreFromBlobs(blobs, config.prefix, {}, rebuilt, listing.points, listing.sizes, {
    signing: signingOf(config),
  });
  if (isErr(restored)) {
    if (restored.error.details?.missing !== true) throw bootError(restored.error);
    throw new Error(missingChecksumError(config.file, restored.error.details.key, restored.error.message), {
      cause: restored.error,
    });
  }
  if (restored.value.unsigned.length > 0)
    logWarn(logger, UNSIGNED_RESTORE, {
      file: config.file,
      generation: restored.value.generation,
      unsigned: restored.value.unsigned.length,
    });
  const { generation, at: restoredAt, segments: appliedSegments, bytes } = restored.value;
  const measured: RestoreMeasure = {
    durationMs: Math.round(performance.now() - restoreStartedAt),
    segments: appliedSegments,
    bytes,
  };
  const recorded = await recordRebuild(
    config,
    blobs,
    logger,
    bootStartedAt,
    generation,
    listing.markers.get(generation)?.has("applied") === true,
    measured,
    { at: restoredAt, unsealed: generation === newest && segments === null },
  );
  const target = databasePath(config.file);
  createDirectorySync(dirname(target));
  for (const suffix of ["-wal", "-shm"]) rmSync(target + suffix, { force: true });
  moveInto(rebuilt, target);
  const superseded = await supersededNote(config, blobs, listing, generation, logger);
  return {
    ...startListing,
    ...(recorded === undefined ? {} : { placed: recorded }),
    notes: superseded === null ? [] : [superseded],
  };
}

interface RestoreMeasure {
  durationMs: number;
  segments: number;
  bytes: number;
}

async function recordRebuild(
  config: Config,
  blobs: Blobstore,
  logger: Logger,
  bootStartedAt: number,
  generation: string,
  acknowledged: boolean,
  measured: RestoreMeasure,
  restored: { at: number; unsealed: boolean },
): Promise<PlacedRestore | undefined> {
  const origin = await readOrigin(blobs, config.prefix, generation);
  if (isErr(origin) && origin.error.code === "NOT_FOUND") {
    markRestoredThisBoot(config.file, bootStartedAt);
    const at = new Date(restored.at).toISOString();
    logger.info("replication/sqlite: restored the database file from the newest generation of the replica", {
      file: config.file,
      generation,
      at,
      ...measured,
    });
    if (restored.unsealed && !namedByTimeAlone(generation))
      logWarn(
        logger,
        `replication/sqlite: the generation restored from has no sealed.json, so the process that wrote it may have stopped before it shipped its last changes; changes after ${at} can be missing`,
        { file: config.file, generation, at },
      );
    return undefined;
  }
  if (isErr(origin)) {
    markRestoredThisBoot(config.file, bootStartedAt, true);
    logWarn(
      logger,
      "replication/sqlite: restored from a generation that may carry origin.json but could not read that file, so the restore is reported and no applied.json acknowledges it",
      { file: config.file, generation, ...errorData(origin.error), ...measured },
    );
    return undefined;
  }
  if (acknowledged) {
    markRestoredThisBoot(config.file, bootStartedAt);
    logger.info(
      "replication/sqlite: restored from a generation placed with origin.json that an earlier start already reported",
      { file: config.file, generation, ...measured },
    );
    return undefined;
  }
  const placed: PlacedRestore = {
    applied: { generation, nonce: origin.value.nonce, restoredAt: bootStartedAt },
    origin: origin.value.content,
  };
  markRestoredThisBoot(config.file, bootStartedAt, true, {
    generation: placed.applied.generation,
    nonce: placed.applied.nonce,
    origin: placed.origin,
  });
  logger.info("replication/sqlite: restored from a generation placed with origin.json and reported the restore", {
    file: config.file,
    generation,
    nonce: origin.value.nonce,
    ...measured,
  });
  return placed;
}

function reportingSteps(manifest: Manifest): Set<string> {
  return new Set(
    manifest.pipelines.flatMap((pipeline) =>
      pipeline.steps
        .filter((step) => step.description.writes.includes("result._databaseRestoredAt"))
        .map((step) => step.spec),
    ),
  );
}

function startLocally(config: Config, deps: Deps, lock: ProcessLock): ReplicationInstance {
  requireLocalStartDatabase(config.file, "replication/sqlite");
  const replication = createLocalReplication(config);
  deps.logger.info(
    "replication/sqlite: local start, the database is neither restored from the replica nor replicated into it",
    { file: config.file },
  );
  return {
    ...replication,
    loss: databaseLossState(config.file),
    logger: deps.logger,
    lock,
    reportedRestoreAt: () => reportedRestoreAt(config.file),
    reportRuns: null,
    useKestrelVersion: () => {},
    behindBackup: false,
  };
}

async function start(config: Config & { siteId: string }, deps: Deps, lock: ProcessLock): Promise<ReplicationInstance> {
  const blobs = deps.get(BLOBSTORE);
  const bootStartedAt = deps.bootStartedAt ?? Date.now();
  await checkSiteMarker(config, blobs, deps.logger);
  const notes: ReplicationNote[] = [];
  const restores = await applyPreparedRestores(config.file, "replication", bootStartedAt, {
    log: (message, details) => logWarn(deps.logger, `replication/sqlite: ${message}`, details),
  });
  for (const source of ["replication", "backup"] as const) {
    const outcome = restores[source];
    const report = describeRestore(config.file, "replication", source, outcome);
    if (report === null) continue;
    const text = `replication/sqlite: ${report.message}`;
    const details =
      outcome.outcome === "applied"
        ? { file: outcome.file, previous: outcome.previous, key: outcome.key, size: outcome.size }
        : { file: config.file };
    if (report.level === "warn") logWarn(deps.logger, text, details);
    else deps.logger[report.level](text, details);
    if (report.facts !== undefined) notes.push({ ...report.facts, text });
  }
  const restoredFromMarker = restores.replication.outcome === "applied";
  const backup = config.restoreOnStart ? takeBackupStart(config.file, deps.bootStartedAt) : undefined;
  if (backup?.restoredFrom !== undefined && !restoredFromMarker) {
    const unused = await unusedReplicaNote(config, blobs, await backup.restoredFrom(), Date.now());
    if (unused !== null) {
      notes.push(unused.note);
      deps.logger.error(unused.note.text, {
        file: config.file,
        ...(unused.failed === undefined ? {} : errorData(unused.failed)),
      });
    }
  }
  let restore: MissingFileRestore | undefined;
  if (config.restoreOnStart) {
    if (!existsSync(config.file)) restore = await restoreMissingFile(config, blobs, deps.logger, bootStartedAt);
    else if (!restoredFromMarker) await checkSkippedRestore(config, blobs, deps.logger, bootStartedAt);
  }
  const placed = restore === undefined ? unacknowledgedRestore(config.file) : (restore.placed ?? null);
  let kestrelVersion: string | undefined;
  const options: ReplicationOptions = { logger: deps.logger, kestrelVersion: () => kestrelVersion };
  options.restoreNotes = [...notes, ...(restore?.notes ?? [])];
  if (restore !== undefined) options.listedBefore = restore.listedBefore;
  if (restore?.empty === true) options.startNote = emptyStartNote(config.prefix);
  if (restoredFromMarker || (restore !== undefined && restore.empty !== true)) removeLossNote(config.file);
  const earlierLoss = lossWarning(config.file, config.prefix, config.retentionSeconds);
  if (earlierLoss !== null) {
    logWarn(deps.logger, earlierLoss, { file: config.file });
    options.lossNote = earlierLoss;
  }
  if (placed !== null) {
    options.placedRestore = placed;
    options.onAcknowledged = () => {
      if (unacknowledgedRestore(config.file)?.applied.generation === placed.applied.generation)
        markRestoredThisBoot(config.file, placed.applied.restoredAt, true);
    };
  }
  const replication = createReplicationSqlite(config, blobs, Date.now, options);
  await replication.settled();
  const useKestrelVersion = (version: string): void => {
    kestrelVersion = version;
  };
  return {
    ...replication,
    loss: databaseLossState(config.file),
    logger: deps.logger,
    lock,
    reportedRestoreAt: () => reportedRestoreAt(config.file),
    reportRuns: placed === null ? null : new Set<string>(),
    useKestrelVersion,
    behindBackup: backup?.restoreOnStart === true,
  };
}

const RESTORE_ORDER =
  "backup-blobstore is set up before replication-sqlite on the same database file and both restore on start, so after a lost disk this server starts from the backup and not from the replica, which is usually newer";
const RESTORE_ORDER_FIX =
  "once a sync has filled the replica, list replication-sqlite before backup-blobstore in kestrel.config.modules; with an empty replica that order refuses to start after a lost disk";

export default defineModule({
  name: "replication/sqlite",
  provides: [],
  requires: [BLOBSTORE],
  before: [PERSISTENCE],
  configSchema,

  async setup(config, deps): Promise<ReplicationInstance> {
    const lock = lockDatabaseFile(config.file, "replication/sqlite", config.allowConcurrentProcesses);
    try {
      return deps.localStart === true ? startLocally(config, deps, lock) : await start(config, deps, lock);
    } catch (err) {
      lock.release();
      throw err;
    }
  },

  attach(replication, kestrel) {
    if (replication.behindBackup)
      kestrel.warn?.({ check: "restore-order", message: RESTORE_ORDER, hint: RESTORE_ORDER_FIX });
    const manifest = kestrel.describe();
    replication.useKestrelVersion(manifest.core.version);
    const runs = replication.reportRuns;
    if (runs === null) return;
    const reporting = reportingSteps(manifest);
    if (reporting.size === 0) {
      replication.restoreHandled();
      return;
    }
    return kestrel.observe({
      stepStart(event) {
        if (reporting.has(event.step)) runs.add(event.runId);
      },
      runEnd(event) {
        if (runs.delete(event.runId) && event.outcome === "ok") replication.restoreHandled();
      },
    });
  },

  health: (r) => withoutRestartWhileUnsaved(r.loss, withLockHealth(r.lock, r.health())),

  quiesce: (r) => r.quiesce(),

  async teardown(r) {
    try {
      const result = await r.seal();
      if (isErr(result)) r.logger.error(TEARDOWN_FAILED, errorData(result.error));
    } catch (err) {
      r.logger.error(TEARDOWN_FAILED, errorData(err));
    }
    try {
      r.close();
    } finally {
      r.lock.release();
    }
  },

  steps: (replication) => ({
    checkRestored: async (ctx: Context) => {
      const previous = isRecord(ctx.result) ? ctx.result : {};
      replication.reportRuns?.add(ctx.runId);
      return ok({ ...ctx, result: { ...previous, _databaseRestoredAt: replication.reportedRestoreAt() } });
    },
    sync: async (ctx: Context) => {
      const result = await replication.sync();
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },
    snapshot: async (ctx: Context) => {
      const expected = ctx.payload.expectedNewerGeneration;
      const result = await replication.snapshot(
        typeof expected === "string" || expected === null ? { expectedNewerGeneration: expected } : {},
      );
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },
    listPoints: async (ctx: Context) => {
      const result = await replication.points();
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },
    readStatus: async (ctx: Context) => {
      const newerGeneration = await replication.newerGeneration();
      const held = replication.lock.health();
      const own = replication.notes();
      const notes: ReplicationNote[] = held.ok
        ? [...own, ...(held.note === undefined ? [] : [{ code: "lock-check-failed" as const, text: held.note }])]
        : [{ code: "lock-lost", text: held.reason }, ...own.filter((entry) => entry.code === "wal-lost")];
      const note = notes.length === 0 ? null : notes.map((entry) => entry.text).join("; ");
      return ok({ ...ctx, result: { ...(await replication.status()), newerGeneration, note, notes } });
    },
    prepareRestore: async (ctx: Context) => {
      const target: { generation?: string; at?: number } = {};
      const generation = first(ctx.payload.generation);
      if (generation !== undefined) target.generation = generation;
      if (typeof ctx.payload.at === "number") target.at = ctx.payload.at;
      else {
        const at = first(ctx.payload.at);
        if (at !== undefined) {
          const parsed = Date.parse(at);
          if (!Number.isFinite(parsed))
            return ctx.fail(
              "VALIDATION",
              `invalid "at" value ${JSON.stringify(at)}: neither a number of epoch milliseconds nor an ISO 8601 date and time such as 2026-01-31T12:00:00Z`,
            );
          target.at = parsed;
        }
      }
      const result = await replication.prepareRestore(target);
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },
  }),

  describe: () => ({
    checkRestored: {
      effect: "read",
      summary:
        "When the latest restore of the file was a prepared restore, a restore of a missing file from a periodic backup or a rebuild of a missing file from a generation placed with origin.json, by this module or another one (adds `_databaseRestoredAt`, the start of the boot that wrote it or null, to the result)",
      reads: [],
      writes: ["result._databaseRestoredAt"],
      extendsOutput: {
        type: "object",
        properties: { _databaseRestoredAt: { type: ["number", "null"] } },
        required: ["_databaseRestoredAt"],
      },
    },
    sync: {
      effect: "write",
      summary: "Ship new WAL frames, checkpoint, snapshot and prune when due",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          generation: { type: "string" },
          shippedBytes: { type: "number" },
          frames: { type: "number" },
          checkpointed: { type: "boolean" },
          pruned: { type: "number" },
        },
        required: ["generation", "shippedBytes", "frames", "checkpointed", "pruned"],
      },
    },
    snapshot: {
      effect: "write",
      summary: "Start a new generation with a full snapshot",
      reads: [],
      writes: ["result"],
      input: {
        type: "object",
        additionalProperties: true,
        properties: {
          expectedNewerGeneration: {
            type: ["string", "null"],
            description:
              "`newerGeneration.generation` of `replication.readStatus` as the caller saw it; without it the snapshot is taken whatever the replica holds",
          },
        },
      },
      output: {
        type: "object",
        properties: { generation: { type: "string" }, bytes: { type: "number" } },
        required: ["generation", "bytes"],
      },
      errors: {
        409: "the replica holds a newer generation than the one expectedNewerGeneration names (`NEWER_GENERATION`, `details` with its `generation`, `at` and `origin`); nothing was written",
      },
    },
    listPoints: {
      effect: "read",
      summary: "Restore points (snapshots and WAL segments)",
      reads: [],
      writes: ["result"],
      output: { type: "array", items: POINT },
    },
    readStatus: {
      effect: "read",
      summary:
        "Replication status; `note` carries the same hint as the module health, null when there is none; `notes` lists the same hints one by one, each with a stable code and the facts of its text as fields",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          generation: { type: ["string", "null"] },
          lineage: { type: "number" },
          shippedFrames: { type: "number" },
          lastSyncAt: { type: ["number", "null"] },
          lastSnapshotAt: { type: ["number", "null"] },
          lastCheckpointAt: { type: ["number", "null"] },
          walBytes: { type: "number" },
          segmentsSinceSnapshot: {
            type: "number",
            description: "WAL segments written or queued since the last snapshot",
          },
          pendingRestore: { type: ["string", "null"] },
          newerGeneration: NEWER_GENERATION_SCHEMA,
          note: { type: ["string", "null"] },
          notes: { type: "array", items: REPLICATION_NOTE_SCHEMA },
        },
        required: [
          "generation",
          "lineage",
          "shippedFrames",
          "lastSyncAt",
          "lastSnapshotAt",
          "lastCheckpointAt",
          "walBytes",
          "segmentsSinceSnapshot",
          "pendingRestore",
          "newerGeneration",
          "note",
          "notes",
        ],
      },
    },
    prepareRestore: {
      effect: "write",
      summary:
        "Rebuild the database at a point in time next to the live file; applied on the next start on the same disk, lost on an ephemeral disk",
      reads: [],
      writes: ["result"],
      input: {
        type: "object",
        properties: {
          generation: { type: "string" },
          at: { type: ["number", "string"], description: "milliseconds or ISO-8601; default latest" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          generation: { type: "string" },
          at: { type: "number" },
          file: { type: "string" },
          restartRequired: { type: "boolean", enum: [true] },
        },
        required: ["generation", "at", "file", "restartRequired"],
      },
      errors: {
        400: 'invalid "at" value',
        404: "no snapshot before the requested point",
        409: "a snapshot or segment has no checksum, does not match it or, with signingKey, carries no valid signature",
      },
    },
  }),
});
