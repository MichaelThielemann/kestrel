import { createHash, randomUUID } from "node:crypto";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { ownedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.owned";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { TransferConfig } from "./config.ts";
import type { ExportRoute, NotChecked } from "./derive.ts";
import { createControl, stopBlocking, type Control } from "./control.ts";
import { createExporter, type Exporter } from "./exports.ts";
import { createScheduler, type Scheduler, type SchedulerDeps } from "./jobs.ts";
import type { BrokenSummary, IncompleteSummary, OverwriteSummary, UndeclaredSummary } from "./plan.ts";
import { chosenBlockFields } from "./hidden-blocks.ts";
import type { Manifest } from "./format.ts";
import { LIMIT_HINTS, OPEN_UPLOADS_HINT, UPLOAD_AGAIN_HINT } from "./hints.ts";
import { changedMeanwhile, notStageable, wrongPhase } from "./phase.ts";
import { brokenPart, partSource, type Part } from "./source.ts";
import { missingStagedFiles } from "./stagedFiles.ts";
import { stageArchive, stagedPrefix, stageJson, type StageOutcome } from "./staging.ts";
import {
  COLLECTIONS,
  ENTRIES,
  ENTRIES_INDEXES,
  ENTRIES_SCHEMA,
  JOBS,
  OPEN,
  JOBS_SCHEMA,
  UNCHECKED,
  type ConflictMode,
  type Counts,
  type JobKind,
  type JobRow,
  type Mode,
  type Phase,
  type Refusal,
  type Summary,
} from "./store.ts";
import { raiseFailed } from "./failed-event.ts";

/** A job as a caller sees it: never the storage keys of its parts. */
export interface JobView {
  id: string;
  /** Whether the job takes a file in or writes one out. */
  kind: JobKind;
  phase: Phase;
  size: number;
  received: number;
  parts: number;
  createdAt: number;
  expiresAt: number;
  failure: Refusal | null;
  manifest: unknown;
  counts: Counts | null;
  mode: Mode | null;
  conflictMode: ConflictMode | null;
  includeBroken: boolean;
  /** Whether the creator agreed that an overwrite removes the hidden blocks of stored documents that the file lacks. */
  removeHiddenBlocks: boolean;
  /** Whether the creator agreed that an overwrite deletes what the stored documents hold and the site no longer declares. */
  removeUndeclared: boolean;
  /** After the check pass of a file that marks collections as lacking hidden blocks: per such collection, how many entries would overwrite a stored document that has hidden blocks in a marked field. */
  hiddenBlocks: Record<string, number> | null;
  /** Whether the job leaves hidden blocks out of the block fields its routes name: an export started with `omitHiddenBlocks`, or an import whose check pass was started with it. */
  omitHiddenBlocks: boolean;
  /**
   * Per collection, the block fields `omitHiddenBlocks` applies to, as the server resolves it for its refusal: for an
   * import once staged, the `json` fields of the file's collections that their export routes name in `blockFields`;
   * for an export, the `blockFields` of its chosen collections, resolved when it started. An empty object means `omitHiddenBlocks` is refused;
   * `null` before an import is staged.
   */
  omittableBlockFields: Record<string, string[]> | null;
  wave: number | null;
  /** While an import runs its waves: the current wave as the `current`-th of the `total` waves it planned; `null` before it planned, in the relink pass that may follow, in every other phase and for an export. */
  step: { current: number; total: number } | null;
  /** Per area, the entries per check status (after the check pass) or per outcome (once finished). */
  summary: Summary | null;
  /** After the check pass of an import: how many entries an import with `conflictMode` `overwrite` writes over stored ones, per choice of `includeBroken` and `removeHiddenBlocks`, in total and per area; `null` before it and for an export. */
  overwrite: OverwriteSummary | null;
  /** After the check pass of an import: how many entries an import without `includeBroken` skips with reason `broken-reference` (references to nothing), per `conflictMode`, in total and per area; `null` before it and for an export. */
  broken: BrokenSummary | null;
  /** After the check pass of an import: how many entries it leaves out or writes offline because a required field is empty, per choice of `includeBroken` and `removeHiddenBlocks` and per `conflictMode`, in total and per area; `null` before it and for an export. */
  incomplete: IncompleteSummary | null;
  /** After the check pass of an import: what an import with `removeUndeclared` deletes of stored documents and leaves out of entries of the file because the site does not declare it, and the numbers of `overwrite`, `broken` and `incomplete` with the option, without which it leaves these entries as they are; `null` before it, for an export and when nothing is lost. */
  undeclared: UndeclaredSummary | null;
  /** In phase `checked`: how many entries the check pass found conflicting, changed or invalid; `null` in every other phase and for an export. */
  blocking: number | null;
  /** In phase `checked`: whether `transfer.confirm` with `conflictMode` `stop` refuses to start (`blocking` above 0); `null` in every other phase and for an export. */
  stopBlocked: boolean | null;
  finishedAt: number | null;
  /** The sha256 digest of the file: as declared for an upload, as written for a finished export; `null` before an export is written. */
  sha256: string | null;
  /** How many entries the job has and how many of them ended their current pass (none while the import is planned), or for an export how many of its reads are done; absent before staging. */
  progress?: { total: number; settled: number };
  /** The steps of the save pipelines the check pass does not run, because they are not known to write nothing. */
  notChecked: NotChecked[];
}

/** A job that has not ended yet, as every caller the route's permission admits sees it. */
export interface RunningJob {
  id: string;
  kind: JobKind;
  phase: Phase;
  createdAt: number;
  /** Whether the caller created the job. */
  mine: boolean;
}

/** What the module learns from the booted instance when it attaches. */
export interface Attached {
  /** The collections whose import pipeline rewrites references. */
  remapped: Set<string>;
  notChecked: NotChecked[];
  /** Per export pipeline, the most items one call of its read steps answers; absent when none of them limits it. */
  chunks: Map<string, number>;
  /** Per export pipeline whose read runs `site.omitHiddenBlocks`, the fields that step leaves the hidden blocks out of. */
  omittedByRead: Map<string, string[]>;
  kestrelVersion: string;
}

/** What the module keeps: jobs, their upload parts and staged entries. */
export interface TransferDefault {
  config: TransferConfig;
  /** Opens an upload of `size` bytes for `userId`; `sha256` is the hex digest of the whole file. While the user has an upload of the same size and digest open, that one is the answer, kept for another `uploadTtlSeconds`: `parts` and `received` say where it goes on. */
  createUpload(userId: string, size: number, sha256: string): Promise<Result<JobView, KestrelError>>;
  /** Appends part `index` of an upload; the last part checks the whole file against the declared digest. */
  appendPart(jobId: string, userId: string, index: number, data: Uint8Array): Promise<Result<JobView, KestrelError>>;
  /** Reads a received upload, refuses it or stages its entries; only the user who opened it may. */
  stage(jobId: string, userId: string): Promise<Result<JobView, KestrelError>>;
  /** The job, or `null`; with `kind`, also `null` for a job of the other kind. */
  job(jobId: string, kind?: JobKind): Promise<Result<JobView | null, KestrelError>>;
  /** Why `userId` may not read the report of `jobId`, or `null`: anyone may for an import, only the user who started it for an export, whose report names accounts and files. */
  reportRefusal(jobId: string, userId: string | undefined, kind?: JobKind): Promise<KestrelError | null>;
  /** The jobs that have not ended yet (every phase but finished, failed and cancelled), oldest first, at most {@link RUNNING_LIMIT}; with `kind`, only jobs of that kind; `mine` marks those created by `userId`. */
  running(userId: string, kind?: JobKind): Promise<Result<{ items: RunningJob[]; total: number }, KestrelError>>;
  /** Removes uploads past `uploadTtlSeconds`, exports past `exportTtlSeconds` and jobs past `jobRetentionDays`, with their parts and staged files. */
  sweep(): Promise<Result<{ removed: number }, KestrelError>>;
  /** Starts the check pass of the caller's staged or checked job in `mode`; `omitHiddenBlocks` drops the hidden blocks of the incoming documents from the block fields their export routes name. */
  check(jobId: string, userId: string, mode: Mode, omitHiddenBlocks?: boolean): Promise<Result<JobView, KestrelError>>;
  /** Confirms the caller's checked job and starts its import; `removeHiddenBlocks` lets an overwrite remove stored hidden blocks the file lacks, `removeUndeclared` lets the import leave out what entries of the file hold and the site does not declare, and an overwrite delete such parts of stored documents. */
  confirm(
    jobId: string,
    userId: string,
    conflictMode: ConflictMode,
    includeBroken: boolean,
    removeHiddenBlocks?: boolean,
    removeUndeclared?: boolean,
  ): Promise<Result<JobView, KestrelError>>;
  /** Cancels a job; entries already written stay, and an open upload loses its parts. With `kind`, a job of the other kind is not found, exactly like an unknown id. */
  cancel(jobId: string, kind?: JobKind): Promise<Result<JobView, KestrelError>>;
  /** Schedules the failed entries of the caller's finished job again. */
  retry(jobId: string, userId: string): Promise<Result<JobView, KestrelError>>;
  /** The scheduler of the check pass, the import and the relink pass. */
  scheduler: Scheduler;
  /** What callers do with a job: check, confirm, cancel, retry, read its report. */
  control: Control;
  /** The exports: started, read chunk by chunk, packed and downloaded in parts. */
  exporter: Exporter;
  /** Filled when the module attaches. */
  attached: Attached;
}

const SHA256 = /^[0-9a-f]{64}$/;
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const DAY_MS = 86_400_000;
const SWEPT: Phase[] = [...OPEN, "staging", "staged", "failed", "checked", "finished", "cancelled"];
const RUNNING: Phase[] = [
  ...OPEN,
  "staging",
  "staged",
  "checking",
  "checked",
  "importing",
  "relinking",
  "exporting",
  "packing",
];

/** The most jobs {@link TransferDefault.running} lists. */
export const RUNNING_LIMIT = 100;

function isCheckedImport(row: JobRow): boolean {
  return row.kind === "import" && row.phase === "checked";
}

function isPlanned(row: JobRow): boolean {
  return row.phase !== "importing" || row.planned;
}

function stepOf(row: JobRow): JobView["step"] {
  if (row.kind !== "import" || row.phase !== "importing" || row.wave === null || !row.waves) return null;
  const index = row.waves.indexOf(row.wave);
  return index < 0 ? null : { current: index + 1, total: row.waves.length };
}

function omittableOf(row: JobRow, exports: readonly ExportRoute[]): Record<string, string[]> | null {
  if (row.kind === "export") return row.plan === null ? null : (row.plan.omittableBlockFields ?? {});
  return row.manifest === null ? null : Object.fromEntries(chosenBlockFields(row.manifest, exports));
}

function viewOf(row: JobRow, exports: readonly ExportRoute[], notChecked: NotChecked[] = []): JobView {
  return {
    id: row.id,
    kind: row.kind,
    phase: row.phase,
    size: row.size,
    received: row.received,
    parts: row.parts.length,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    failure: row.failure,
    manifest: row.manifest,
    counts: row.counts,
    mode: row.mode,
    conflictMode: row.conflictMode,
    includeBroken: row.includeBroken,
    removeHiddenBlocks: row.removeHiddenBlocks === true,
    removeUndeclared: row.removeUndeclared === true,
    hiddenBlocks: row.hiddenBlocks ?? null,
    omitHiddenBlocks: (row.omitHiddenBlockFields ?? null) !== null || row.plan?.omitHiddenBlocks === true,
    omittableBlockFields: omittableOf(row, exports),
    wave: row.wave,
    step: stepOf(row),
    summary: row.summary,
    overwrite: row.overwrite ?? null,
    broken: row.broken ?? null,
    incomplete: row.incomplete ?? null,
    undeclared: row.undeclared ?? null,
    blocking: isCheckedImport(row) ? stopBlocking(row.summary) : null,
    stopBlocked: isCheckedImport(row) ? stopBlocking(row.summary) > 0 : null,
    finishedAt: row.finishedAt,
    sha256: row.sha256 === "" ? null : row.sha256,
    notChecked,
  };
}

function withoutMembers(manifest: Manifest): Omit<Manifest, "members"> {
  return {
    format: manifest.format,
    formatVersion: manifest.formatVersion,
    kestrelVersion: manifest.kestrelVersion,
    createdAt: manifest.createdAt,
    areas: manifest.areas,
  };
}

function refused(
  refusal: Refusal,
  code: "VALIDATION" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED" = "VALIDATION",
): KestrelError {
  const hint = refusal.limit === undefined ? undefined : LIMIT_HINTS[refusal.limit];
  return failure(code, `transfer/default: ${refusal.message}`, {
    details: { ...refusal },
    ...(hint === undefined ? {} : { hint }),
  });
}

/** Sets up the module's collections and returns its operations. */
export async function createTransferDefault(
  config: TransferConfig,
  deps: Omit<SchedulerDeps, "now"> & { db: Persistence; blobs: Blobstore; now?: () => number },
): Promise<TransferDefault> {
  const db = ownedPersistence(deps.db, "transfer/default", COLLECTIONS);
  const blobs = deps.blobs;
  const now = deps.now ?? Date.now;
  const attached: Attached = {
    remapped: new Set(),
    notChecked: [],
    chunks: new Map(),
    omittedByRead: new Map(),
    kestrelVersion: "unknown",
  };
  const scheduler = createScheduler(config, { ...deps, db, now }, { remapped: () => attached.remapped });
  const exporter = createExporter(
    config,
    { ...deps, db, now },
    {
      chunkOf: (pipeline) => attached.chunks.get(pipeline) ?? null,
      omittedByRead: (pipeline) => attached.omittedByRead.get(pipeline) ?? [],
      kestrelVersion: () => attached.kestrelVersion,
    },
  );
  const view = async (row: Result<JobRow, KestrelError>): Promise<Result<JobView, KestrelError>> =>
    isErr(row) ? row : ok(viewOf(row.value, config.exports, attached.notChecked));
  const started = (row: Result<JobRow, KestrelError>): Promise<Result<JobView, KestrelError>> => {
    if (!isErr(row)) scheduler.nudge(row.value.id);
    return view(row);
  };
  for (const [name, schema, options] of [
    [JOBS, JOBS_SCHEMA, undefined],
    [ENTRIES, ENTRIES_SCHEMA, { indexes: ENTRIES_INDEXES }],
  ] as const) {
    const ensured = await db.ensureCollection(name, schema, options);
    if (isErr(ensured)) throw new Error(`transfer/default: cannot create ${name}: ${ensured.error.message}`);
  }

  const own = async (jobId: string, userId: string): Promise<Result<JobRow, KestrelError>> => {
    const row = await db.findOne<JobRow>(JOBS, { id: jobId });
    if (isErr(row)) return row;
    if (row.value === null || row.value.userId !== userId)
      return err(failure("NOT_FOUND", "transfer/default: no such upload"));
    return ok(row.value);
  };

  const removeKeys = async (keys: readonly string[]): Promise<KestrelError | null> => {
    for (const key of keys) {
      const removed = await blobs.remove(key);
      if (isErr(removed)) return removed.error;
    }
    return null;
  };

  const removePrefix = async (prefix: string): Promise<KestrelError | null> => {
    const listed = await blobs.list(prefix);
    if (isErr(listed)) return listed.error;
    return removeKeys(listed.value.map((blob) => blob.key));
  };

  const removeParts = (jobId: string): Promise<KestrelError | null> =>
    removePrefix(`${config.prefix}uploads/${jobId}/`);

  const removeStaged = async (jobId: string): Promise<KestrelError | null> => {
    const removed = await removePrefix(stagedPrefix(config.prefix, jobId));
    if (removed !== null) return removed;
    const rows = await db.deleteMany(ENTRIES, { jobId });
    return isErr(rows) ? rows.error : null;
  };

  const fail = async (row: JobRow, phase: Phase, refusal: Refusal): Promise<KestrelError | null> => {
    const removed = await removeParts(row.id);
    if (removed !== null) return removed;
    const updated = await db.updateMany<JobRow>(
      JOBS,
      { id: row.id, phase },
      { phase: "failed", parts: [], failure: refusal, updatedAt: now() },
    );
    if (isErr(updated)) return updated.error;
    if (updated.value === 1) await raiseFailed(deps.events, deps.logger, row, refusal.reason);
    return null;
  };

  const failWithoutFiles = async (row: JobRow): Promise<KestrelError | null> => {
    const found = await missingStagedFiles(db, blobs, config.prefix, row.id);
    if (isErr(found)) return found.error;
    if (found.value === null) return null;
    const failed = await fail(row, row.phase, found.value);
    if (failed !== null) return failed;
    const after = await db.findOne<JobRow>(JOBS, { id: row.id });
    if (isErr(after)) return after.error;
    if (after.value?.failure?.reason !== found.value.reason) {
      const changed = await changedMeanwhile(db, row.id, "this request changed nothing");
      if (isErr(changed)) return changed.error;
    }
    return failure("CONFLICT", `transfer/default: ${found.value.message}`, {
      details: { reason: found.value.reason },
      hint: UPLOAD_AGAIN_HINT,
    });
  };

  const control = createControl(config, { db, now, logger: deps.logger, removeParts, failWithoutFiles });

  const checksumOf = async (parts: readonly Part[]): Promise<Result<string, KestrelError>> => {
    const hash = createHash("sha256");
    for (const [index, part] of parts.entries()) {
      const got = await blobs.get(part.key);
      if (isErr(got)) return got;
      if (got.value === null)
        return err(
          brokenPart(
            `part ${index} of the upload`,
            null,
            part.size,
            "the file cannot be compared with its SHA-256",
            UPLOAD_AGAIN_HINT,
          ),
        );
      hash.update(got.value);
    }
    return ok(hash.digest("hex"));
  };

  const compare = async (row: JobRow): Promise<Result<JobRow, KestrelError>> => {
    const sum = await checksumOf(row.parts);
    if (!isErr(sum) && sum.value !== row.sha256) {
      const refusal: Refusal = {
        reason: "checksum",
        message: "the upload does not match the SHA-256 it was opened with",
      };
      const failed = await fail(row, "uploading", refusal);
      return err(failed ?? refused(refusal));
    }
    if (!isErr(sum)) {
      const done = await db.updateMany<JobRow>(
        JOBS,
        { id: row.id, phase: "uploading" },
        { phase: "uploaded", updatedAt: now() },
      );
      if (isErr(done)) return done;
    }
    const after = await db.findOne<JobRow>(JOBS, { id: row.id });
    if (isErr(after)) return after;
    if (after.value === null || !OPEN.includes(after.value.phase))
      return changedMeanwhile(db, row.id, "this request changed nothing");
    return isErr(sum) ? sum : ok(after.value);
  };

  const hasEveryPart = async (row: JobRow): Promise<Result<boolean, KestrelError>> => {
    if (row.parts.length === 0) return ok(true);
    const listed = await blobs.list(`${config.prefix}uploads/${row.id}/`);
    if (isErr(listed)) return listed;
    const sizes = new Map(listed.value.map((blob) => [blob.key, blob.size]));
    return ok(row.parts.every((part) => sizes.get(part.key) === part.size));
  };

  const takeUp = async (userId: string, size: number, sha256: string): Promise<Result<JobRow | null, KestrelError>> => {
    const same = await db.findMany<JobRow>(
      JOBS,
      { userId, phase: { in: OPEN }, size, sha256, expiresAt: { gt: now() } },
      { sort: { received: "desc" } },
    );
    if (isErr(same)) return same;
    for (const row of same.value.items) {
      const whole = await hasEveryPart(row);
      if (isErr(whole)) return whole;
      if (!whole.value) {
        const dropped = await control.discardUpload(row.id);
        if (isErr(dropped)) return dropped;
        continue;
      }
      const at = now();
      const kept: Pick<JobRow, "updatedAt" | "expiresAt"> = {
        updatedAt: at,
        expiresAt: at + config.uploadTtlSeconds * 1000,
      };
      const claimed = await db.updateMany<JobRow>(JOBS, { id: row.id, phase: row.phase }, kept);
      if (isErr(claimed)) return claimed;
      if (claimed.value !== 1) continue;
      return row.phase === "uploading" && row.received === row.size
        ? compare({ ...row, ...kept })
        : ok({ ...row, ...kept });
    }
    return ok(null);
  };

  return {
    config,
    scheduler,
    control,
    exporter,
    attached,
    check: async (jobId, userId, mode, omitHiddenBlocks = false) =>
      started(await control.check(jobId, userId, mode, omitHiddenBlocks)),
    confirm: async (jobId, userId, conflictMode, includeBroken, removeHiddenBlocks = false, removeUndeclared = false) =>
      started(await control.confirm(jobId, userId, conflictMode, includeBroken, removeHiddenBlocks, removeUndeclared)),
    cancel: async (jobId, kind) => started(await control.cancel(jobId, kind)),
    retry: async (jobId, userId) => started(await control.retry(jobId, userId)),

    async createUpload(userId, size, sha256) {
      if (!Number.isInteger(size) || size <= 0)
        return err(failure("VALIDATION", "transfer/default: size must be a positive whole number of bytes"));
      if (!SHA256.test(sha256))
        return err(failure("VALIDATION", "transfer/default: sha256 must be a lower-case hex SHA-256"));
      if (size > config.maxArchiveBytes)
        return err(
          refused(
            {
              reason: "limit",
              message: `an upload may be at most ${config.maxArchiveBytes} bytes`,
              limit: "maxArchiveBytes",
            },
            "PAYLOAD_TOO_LARGE",
          ),
        );
      const again = await takeUp(userId, size, sha256);
      if (isErr(again)) return again;
      if (again.value !== null) return ok(viewOf(again.value, config.exports));
      const open = await db.findMany<JobRow>(
        JOBS,
        { userId, phase: { in: OPEN } },
        { sort: { createdAt: "asc" }, limit: RUNNING_LIMIT, withTotal: true },
      );
      if (isErr(open)) return open;
      if (open.value.total >= config.maxOpenUploads) {
        const message = `transfer/default: this account has ${open.value.total} open ${open.value.total === 1 ? "upload" : "uploads"}, and the site allows ${config.maxOpenUploads} at once, so no other was opened`;
        const uploads = open.value.items.map((row) => ({
          id: row.id,
          size: row.size,
          received: row.received,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
        }));
        return err(
          failure("CONFLICT", message, {
            details: { reason: "too-many-uploads", limit: "maxOpenUploads", uploads },
            hint: OPEN_UPLOADS_HINT,
          }),
        );
      }
      const at = now();
      const created = await db.createOne<JobRow>(JOBS, {
        id: randomUUID(),
        userId,
        phase: "uploading",
        size,
        sha256,
        received: 0,
        parts: [],
        createdAt: at,
        updatedAt: at,
        expiresAt: at + config.uploadTtlSeconds * 1000,
        failure: null,
        manifest: null,
        counts: null,
        ...UNCHECKED,
      });
      return isErr(created) ? created : ok(viewOf(created.value, config.exports));
    },

    async appendPart(jobId, userId, index, data) {
      const found = await own(jobId, userId);
      if (isErr(found)) return found;
      const row = found.value;
      if (row.phase !== "uploading")
        return err(wrongPhase(row, `the job is in phase ${row.phase} and takes no more parts`));
      if (index !== row.parts.length)
        return err(
          failure(
            "CONFLICT",
            `transfer/default: part ${index} is out of order; the upload expects part ${row.parts.length}`,
            { details: { reason: "order", expected: row.parts.length } },
          ),
        );
      if (data.length === 0) return err(failure("VALIDATION", "transfer/default: an empty part"));
      if (index >= config.maxParts)
        return err(
          refused(
            {
              reason: "limit",
              message: `an upload may be sent in at most ${config.maxParts} parts`,
              limit: "maxParts",
            },
            "PAYLOAD_TOO_LARGE",
          ),
        );
      if (row.received + data.length > row.size)
        return err(
          refused(
            { reason: "size", message: `the part goes past the declared size of ${row.size} bytes` },
            "PAYLOAD_TOO_LARGE",
          ),
        );
      const key = `${config.prefix}uploads/${jobId}/${index}-${randomUUID()}`;
      const stored = await blobs.put(key, data);
      if (isErr(stored)) return stored;
      const received = row.received + data.length;
      const parts = [...row.parts, { key, size: data.length }];
      const claimed = await db.updateMany<JobRow>(
        JOBS,
        { id: jobId, phase: "uploading", received: row.received },
        { parts, received, updatedAt: now() },
      );
      if (isErr(claimed) || claimed.value !== 1) {
        await blobs.remove(key);
        if (isErr(claimed)) return claimed;
        const after = await own(jobId, userId);
        if (isErr(after)) return after;
        if (after.value.phase !== "uploading") return changedMeanwhile(db, jobId, "this part was not kept");
        return err(
          failure("CONFLICT", `transfer/default: part ${index} arrived twice`, {
            details: { reason: "order", expected: after.value.parts.length },
          }),
        );
      }
      const next: JobRow = { ...row, parts, received };
      if (received < row.size) return ok(viewOf(next, config.exports));
      const done = await compare(next);
      return isErr(done) ? done : ok(viewOf(done.value, config.exports));
    },

    async stage(jobId, userId) {
      const found = await own(jobId, userId);
      if (isErr(found)) return found;
      const row = found.value;
      const claimedAt = now();
      const claimed = await db.updateMany<JobRow>(
        JOBS,
        { id: jobId, phase: "uploaded" },
        { phase: "staging", updatedAt: claimedAt, expiresAt: claimedAt + config.uploadTtlSeconds * 1000 },
      );
      if (isErr(claimed)) return claimed;
      if (claimed.value !== 1)
        return row.phase === "uploaded"
          ? changedMeanwhile(db, jobId, "this request changed nothing")
          : err(notStageable(row));
      const source = partSource(blobs, row.parts);
      const head = await source.read(0, Math.min(4, source.size));
      const stage = { db, blobs, jobId, config, defaultLocale: deps.content?.model().defaultLocale };
      let outcome: StageOutcome;
      if (!head.ok) outcome = { error: head.error };
      else if (ZIP_MAGIC.every((byte, at) => head.bytes[at] === byte)) outcome = await stageArchive(stage, source);
      else outcome = await stageJson(stage, source);
      if ("ok" in outcome) {
        const removed = await removeParts(jobId);
        if (removed !== null) return err(removed);
        const at = now();
        const staged = await db.updateOne<JobRow>(JOBS, jobId, {
          phase: "staged",
          parts: [],
          manifest: withoutMembers(outcome.manifest),
          counts: outcome.counts,
          updatedAt: at,
          expiresAt: at + config.jobRetentionDays * DAY_MS,
        });
        return isErr(staged) ? staged : ok(viewOf(staged.value, config.exports));
      }
      const cleaned = await removeStaged(jobId);
      if (cleaned !== null) return err(cleaned);
      if ("error" in outcome) {
        const reopened = await db.updateOne<JobRow>(JOBS, jobId, { phase: "uploaded", updatedAt: now() });
        return isErr(reopened) ? reopened : err(outcome.error);
      }
      const failed = await fail(row, "staging", outcome.refused);
      return err(
        failed ?? refused(outcome.refused, outcome.refused.reason === "unsupported" ? "UNSUPPORTED" : "VALIDATION"),
      );
    },

    async reportRefusal(jobId, userId, kind) {
      const row = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(row)) return row.error;
      if (row.value === null || (kind !== undefined && row.value.kind !== kind))
        return failure("NOT_FOUND", "transfer/default: no such job");
      if (row.value.kind === "export" && row.value.userId !== userId)
        return failure("FORBIDDEN", "transfer/default: only the user who started the export can read its report", {
          details: { reason: "creator" },
        });
      return null;
    },

    async job(jobId, kind) {
      const row = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(row)) return row;
      if (row.value === null || (kind !== undefined && row.value.kind !== kind)) return ok(null);
      const plan = row.value.plan;
      if (row.value.kind === "export" && plan !== null)
        return ok({
          ...viewOf(row.value, config.exports, attached.notChecked),
          progress: { total: plan.tasks.length, settled: Math.min(plan.task, plan.tasks.length) },
        });
      if (row.value.counts === null) return ok(viewOf(row.value, config.exports, attached.notChecked));
      const progress = await control.progress(jobId);
      return isErr(progress)
        ? progress
        : ok({
            ...viewOf(row.value, config.exports, attached.notChecked),
            progress: isPlanned(row.value) ? progress.value : { ...progress.value, settled: 0 },
          });
    },

    async running(userId, kind) {
      const page = await db.findMany<JobRow>(
        JOBS,
        { phase: { in: RUNNING }, ...(kind === undefined ? {} : { kind }) },
        { sort: { createdAt: "asc" }, limit: RUNNING_LIMIT, withTotal: true },
      );
      if (isErr(page)) return page;
      return ok({
        items: page.value.items.map((row) => ({
          id: row.id,
          kind: row.kind,
          phase: row.phase,
          createdAt: row.createdAt,
          mine: row.userId === userId,
        })),
        total: page.value.total,
      });
    },

    async sweep() {
      const stale = await exporter.expire();
      if (isErr(stale)) return stale;
      const at = now();
      const expired = await db.findMany<JobRow>(JOBS, { expiresAt: { lt: at }, phase: { in: SWEPT } }, { limit: 100 });
      if (isErr(expired)) return expired;
      let removed = 0;
      for (const row of expired.value.items) {
        const parts = await removeParts(row.id);
        if (parts !== null) return err(parts);
        const staged = await removeStaged(row.id);
        if (staged !== null) return err(staged);
        const deleted = await db.deleteOne(JOBS, row.id);
        if (isErr(deleted)) return deleted;
        removed++;
      }
      return ok({ removed });
    },
  };
}
