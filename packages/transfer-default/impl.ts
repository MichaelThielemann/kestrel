import { createHash, randomUUID } from "node:crypto";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { ownedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.owned";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence";
import type { TransferConfig } from "./config.ts";
import type { Manifest } from "./format.ts";
import { partSource, type Part } from "./source.ts";
import { stageArchive, stagedPrefix, stageJson, type StageOutcome } from "./staging.ts";
import { COLLECTIONS, ENTRIES, ENTRIES_SCHEMA, JOBS, JOBS_SCHEMA, type Counts, type JobRow, type Phase, type Refusal } from "./store.ts";

/** A job as a caller sees it: never the storage keys of its parts. */
export interface JobView {
  id: string;
  phase: Phase;
  size: number;
  received: number;
  parts: number;
  createdAt: number;
  expiresAt: number;
  failure: Refusal | null;
  manifest: unknown;
  counts: Counts | null;
}

/** What the module keeps: jobs, their upload parts and staged entries. */
export interface TransferDefault {
  config: TransferConfig;
  /** Opens an upload of `size` bytes for `userId`; `sha256` is the hex digest of the whole file. */
  createUpload(userId: string, size: number, sha256: string): Promise<Result<JobView, KestrelError>>;
  /** Appends part `index` of an upload; the last part checks the whole file against the declared digest. */
  appendPart(jobId: string, userId: string, index: number, data: Uint8Array): Promise<Result<JobView, KestrelError>>;
  /** Reads a received upload, refuses it or stages its entries; only the user who opened it may. */
  stage(jobId: string, userId: string): Promise<Result<JobView, KestrelError>>;
  /** The job, or `null`. */
  job(jobId: string): Promise<Result<JobView | null, KestrelError>>;
  /** Removes uploads past `uploadTtlSeconds` and staged jobs past `jobRetentionDays`, with their parts and staged files. */
  sweep(): Promise<Result<{ removed: number }, KestrelError>>;
}

const SHA256 = /^[0-9a-f]{64}$/;
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const DAY_MS = 86_400_000;
const OPEN: Phase[] = ["uploading", "uploaded"];
const SWEPT: Phase[] = [...OPEN, "staging", "staged", "failed"];

function viewOf(row: JobRow): JobView {
  return { id: row.id, phase: row.phase, size: row.size, received: row.received, parts: row.parts.length, createdAt: row.createdAt, expiresAt: row.expiresAt, failure: row.failure, manifest: row.manifest, counts: row.counts };
}

function withoutMembers(manifest: Manifest): Omit<Manifest, "members"> {
  return { format: manifest.format, formatVersion: manifest.formatVersion, kestrelVersion: manifest.kestrelVersion, createdAt: manifest.createdAt, areas: manifest.areas };
}

function refused(refusal: Refusal, code: "VALIDATION" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED" = "VALIDATION"): KestrelError {
  return failure(code, `transfer/default: ${refusal.message}`, { details: { ...refusal } });
}

/** Sets up the module's collections and returns its operations. */
export async function createTransferDefault(config: TransferConfig, deps: { db: Persistence; blobs: Blobstore; now?: () => number }): Promise<TransferDefault> {
  const db = ownedPersistence(deps.db, "transfer/default", COLLECTIONS);
  const blobs = deps.blobs;
  const now = deps.now ?? Date.now;
  for (const [name, schema] of [[JOBS, JOBS_SCHEMA], [ENTRIES, ENTRIES_SCHEMA]] as const) {
    const ensured = await db.ensureCollection(name, schema);
    if (isErr(ensured)) throw new Error(`transfer/default: cannot create ${name}: ${ensured.error.message}`);
  }

  const own = async (jobId: string, userId: string): Promise<Result<JobRow, KestrelError>> => {
    const row = await db.findOne<JobRow>(JOBS, { id: jobId });
    if (isErr(row)) return row;
    if (row.value === null || row.value.userId !== userId) return err(failure("NOT_FOUND", "transfer/default: no such upload"));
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

  const removeParts = (jobId: string): Promise<KestrelError | null> => removePrefix(`${config.prefix}uploads/${jobId}/`);

  const removeStaged = async (jobId: string): Promise<KestrelError | null> => {
    const removed = await removePrefix(stagedPrefix(config.prefix, jobId));
    if (removed !== null) return removed;
    const rows = await db.deleteMany(ENTRIES, { jobId });
    return isErr(rows) ? rows.error : null;
  };

  const fail = async (row: JobRow, refusal: Refusal): Promise<KestrelError | null> => {
    const removed = await removeParts(row.id);
    if (removed !== null) return removed;
    const updated = await db.updateOne<JobRow>(JOBS, row.id, { phase: "failed", parts: [], failure: refusal, updatedAt: now() });
    return isErr(updated) ? updated.error : null;
  };

  const checksumOf = async (parts: readonly Part[]): Promise<Result<string, KestrelError>> => {
    const hash = createHash("sha256");
    for (const part of parts) {
      const got = await blobs.get(part.key);
      if (isErr(got)) return got;
      if (got.value === null) return err(failure("TRANSIENT", "transfer/default: an upload part is missing from the blobstore"));
      hash.update(got.value);
    }
    return ok(hash.digest("hex"));
  };

  return {
    config,

    async createUpload(userId, size, sha256) {
      if (!Number.isInteger(size) || size <= 0) return err(failure("VALIDATION", "transfer/default: size must be a positive whole number of bytes"));
      if (!SHA256.test(sha256)) return err(failure("VALIDATION", "transfer/default: sha256 must be a lower-case hex SHA-256"));
      if (size > config.maxArchiveBytes) return err(refused({ reason: "limit", message: `an upload may be at most ${config.maxArchiveBytes} bytes`, limit: "maxArchiveBytes" }, "PAYLOAD_TOO_LARGE"));
      const open = await db.count(JOBS, { userId, phase: { in: OPEN } });
      if (isErr(open)) return open;
      if (open.value >= config.maxOpenUploads) return err(failure("CONFLICT", `transfer/default: at most ${config.maxOpenUploads} uploads may be open per user; stage or wait for the earlier ones`, { details: { reason: "limit", limit: "maxOpenUploads" } }));
      const at = now();
      const created = await db.createOne<JobRow>(JOBS, { id: randomUUID(), userId, phase: "uploading", size, sha256, received: 0, parts: [], createdAt: at, updatedAt: at, expiresAt: at + config.uploadTtlSeconds * 1000, failure: null, manifest: null, counts: null });
      return isErr(created) ? created : ok(viewOf(created.value));
    },

    async appendPart(jobId, userId, index, data) {
      const found = await own(jobId, userId);
      if (isErr(found)) return found;
      const row = found.value;
      if (row.phase !== "uploading") return err(failure("CONFLICT", "transfer/default: the upload takes no more parts", { details: { reason: "phase", phase: row.phase } }));
      if (index !== row.parts.length) return err(failure("CONFLICT", `transfer/default: part ${index} is out of order; the upload expects part ${row.parts.length}`, { details: { reason: "order", expected: row.parts.length } }));
      if (data.length === 0) return err(failure("VALIDATION", "transfer/default: an empty part"));
      if (index >= config.maxParts) return err(refused({ reason: "limit", message: `an upload may be sent in at most ${config.maxParts} parts`, limit: "maxParts" }, "PAYLOAD_TOO_LARGE"));
      if (row.received + data.length > row.size) return err(refused({ reason: "size", message: `the part goes past the declared size of ${row.size} bytes` }, "PAYLOAD_TOO_LARGE"));
      const key = `${config.prefix}uploads/${jobId}/${index}-${randomUUID()}`;
      const stored = await blobs.put(key, data);
      if (isErr(stored)) return stored;
      const received = row.received + data.length;
      const parts = [...row.parts, { key, size: data.length }];
      const claimed = await db.updateMany<JobRow>(JOBS, { id: jobId, phase: "uploading", received: row.received }, { parts, received, updatedAt: now() });
      if (isErr(claimed) || claimed.value !== 1) {
        await blobs.remove(key);
        return isErr(claimed) ? claimed : err(failure("CONFLICT", `transfer/default: part ${index} arrived twice`, { details: { reason: "order", expected: row.parts.length + 1 } }));
      }
      const next: JobRow = { ...row, parts, received };
      if (received < row.size) return ok(viewOf(next));
      const sum = await checksumOf(parts);
      if (isErr(sum)) return sum;
      if (sum.value !== row.sha256) {
        const refusal: Refusal = { reason: "checksum", message: "the upload does not match the SHA-256 it was opened with" };
        const failed = await fail(next, refusal);
        return err(failed ?? refused(refusal));
      }
      const done = await db.updateOne<JobRow>(JOBS, jobId, { phase: "uploaded", updatedAt: now() });
      return isErr(done) ? done : ok(viewOf(done.value));
    },

    async stage(jobId, userId) {
      const found = await own(jobId, userId);
      if (isErr(found)) return found;
      const row = found.value;
      const claimed = await db.updateMany<JobRow>(JOBS, { id: jobId, phase: "uploaded" }, { phase: "staging", updatedAt: now() });
      if (isErr(claimed)) return claimed;
      if (claimed.value !== 1) return err(failure("CONFLICT", "transfer/default: the upload is not complete, or it is staged already", { details: { reason: "phase", phase: row.phase } }));
      const source = partSource(blobs, row.parts);
      const head = await source.read(0, Math.min(4, source.size));
      let outcome: StageOutcome;
      if (!head.ok) outcome = { error: head.error };
      else if (ZIP_MAGIC.every((byte, at) => head.bytes[at] === byte)) outcome = await stageArchive({ db, blobs, jobId, config }, source);
      else outcome = await stageJson({ db, blobs, jobId, config }, source);
      if ("ok" in outcome) {
        const removed = await removeParts(jobId);
        if (removed !== null) return err(removed);
        const at = now();
        const staged = await db.updateOne<JobRow>(JOBS, jobId, { phase: "staged", parts: [], manifest: withoutMembers(outcome.manifest), counts: outcome.counts, updatedAt: at, expiresAt: at + config.jobRetentionDays * DAY_MS });
        return isErr(staged) ? staged : ok(viewOf(staged.value));
      }
      const cleaned = await removeStaged(jobId);
      if (cleaned !== null) return err(cleaned);
      if ("error" in outcome) {
        const reopened = await db.updateOne<JobRow>(JOBS, jobId, { phase: "uploaded", updatedAt: now() });
        return isErr(reopened) ? reopened : err(outcome.error);
      }
      const failed = await fail(row, outcome.refused);
      return err(failed ?? refused(outcome.refused, outcome.refused.reason === "unsupported" ? "UNSUPPORTED" : "VALIDATION"));
    },

    async job(jobId) {
      const row = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(row)) return row;
      return ok(row.value === null ? null : viewOf(row.value));
    },

    async sweep() {
      const at = now();
      const expired = await db.findMany<JobRow>(JOBS, { expiresAt: { lt: at }, phase: { in: SWEPT } }, { limit: 100, withTotal: false });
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
