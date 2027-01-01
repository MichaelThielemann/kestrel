import type { ReplicationNote } from "./noteCodes.ts";
export { readSiteId, siteMarkerKey } from "./siteMarker.ts";
import { randomBytes } from "node:crypto";
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isDatabaseSaved } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { createDirectorySync } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import { createDatabaseFile } from "@michaelthielemann/kestrel-contracts/helpers/private-file";
import {
  markPreparedRestore,
  preparedRestoreFiles,
} from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import {
  storageFailure,
  storageReasonOf,
  wroteNothing,
} from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { openWalDatabase } from "@michaelthielemann/kestrel-contracts/helpers/wal-database";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, logWarn, silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { checksumDocument, checksumKey, signingOf, UNSIGNED_RESTORE, type Signing } from "./checksum.ts";
import { asFailure } from "./causes.ts";
import { copyBackOnWorker, prepareCopyBack, restartOnWorker, type CopyBack } from "./copyBack.ts";
import { discardDatabase, guardDatabaseFiles, shipAfterLoss, writeDurably } from "./databaseFiles.ts";
import { createListingCache, type SeenListing } from "./listingCache.ts";
import {
  newerGenerationIn,
  newestGeneration,
  unexpectedGeneration,
  type NewerGeneration,
  type NewerGenerationError,
  type SnapshotOptions,
} from "./newerGeneration.ts";
import {
  diverged,
  findTail,
  readTail,
  indexInvalid,
  sameLog,
  TailReader,
  type CommittedTail,
  type WalPosition,
} from "./logTail.ts";
import { markerKey, readSealed } from "./markers.ts";
import { applySegments, damagedImage, readVerified, SEGMENT_TARGET_BYTES, type Checks } from "./segmentReads.ts";
import { readSnapshot, type WalState } from "./snapshot.ts";
import { databasePath, removeLossNote, writeLossNote } from "./lossNote.ts";
import { watchOtherWriters } from "./otherWriters.ts";
import { whileKept, type Superseded } from "./supersedes.ts";
import { applySegment, FRAME_HEADER_SIZE, frameSize, WAL_HEADER_SIZE } from "./wal.ts";
import {
  generationAfter,
  generationTime,
  listReplica,
  orderKey,
  pad,
  restorableGenerations,
  segmentSeq,
  stamp,
  unstamp,
  type Point,
  type ReplicaListing,
} from "./listing.ts";
import { emptyWalHeader } from "./walHeader.ts";
import { SYNCED_PROOF_MS, syncedProofWriter } from "./syncedProof.ts";
import { measuredBytes, watchWriteBack, WriteBackError } from "./writeBack.ts";

export interface Config {
  file: string;
  prefix: string;
  checkpointBytes: number;
  checkpointSeconds: number;
  snapshotSeconds: number;
  retentionSeconds: number;
  restoreOnStart: boolean;
  /** Adds a note to the health once the database file is larger than this many bytes, measured after each successful sync. Default: not measured. */
  databaseSizeNoteBytes?: number | undefined;
  /** Names the site the replica belongs to; the module's start compares it with `<prefix>replica.json`, the instance itself ignores it. */
  siteId?: string | undefined;
  /** The secret that signs the checksum of every snapshot and segment written; set, a restore refuses an object whose checksum it did not sign unless `requireSignatures` is `false`. */
  signingKey?: string | undefined;
  /** With `signingKey`: `false` restores objects whose signature is missing or made with another key once their sha256 matched, with a warning, while a key is introduced or replaced. Default `true`. */
  requireSignatures?: boolean | undefined;
}

/** Tuning knobs of {@link createReplicationSqlite} that are not part of the module config. */
export interface ReplicationOptions {
  /** How often the WAL size is compared with `checkpointBytes` between syncs, in milliseconds. Default 1000. */
  checkIntervalMs?: number;
  /**
   * How many bytes of WAL frames not yet copied back into the database file a checkpoint leaves to a worker thread
   * before it copies back the rest itself. Default 8 MiB. 0 leaves any such frames to a worker thread, `Infinity`
   * copies them back on the event loop's thread; a negative number or `NaN` throws a `RangeError`.
   */
  copyBackBytes?: number;
  /** Receives the warning when another process is found writing to the same replica, and the messages about acknowledging a reported restore from a placed generation. Default: nothing is logged. */
  logger?: Logger;
  /**
   * A listing of the replica made before the instance was created, such as the one a start restored from: its
   * keys, and when it was made in epoch milliseconds. A key a later listing shows that this one does not counts
   * as written by another process, a WAL segment only when stamped after `at`. Default: the keys of the
   * instance's first listing, except the WAL segments stamped after the instance was created.
   */
  listedBefore?: { keys: Iterable<string>; at: number };
  /** The restore from a generation placed with `origin.json` that the start reported and that no `applied.json` acknowledges yet. Set, every complete sync of the first 24 hours also writes `synced.json`, see {@link SyncedProof}. */
  placedRestore?: PlacedRestore;
  /** Called once every `applied.json` of {@link ReplicationOptions.placedRestore} is written. */
  onAcknowledged?: () => void;
  /** The note, coded `empty-start`, that the health carries until the instance is closed because the start found nothing to restore. */
  startNote?: string;
  restoreNotes?: ReplicationNote[];
  /** The note, coded `earlier-loss`, that the health carries because an earlier process lost files of the database. */
  lossNote?: string;
  /**
   * The version of `@michaelthielemann/kestrel` the app runs, asked for each time `sealed.json` or `applied.json` is
   * written and recorded there as `kestrelVersion`. Default, or while it answers `undefined`: neither file names it.
   */
  kestrelVersion?: () => string | undefined;
}

/** A reported restore from a generation placed with `origin.json`, waiting for its `applied.json`. */
export interface PlacedRestore {
  /** What `applied.json` holds once it is written. */
  applied: Applied;
  /** The content of the generation's `origin.json`, copied into every generation this process starts before it writes `applied.json`, ahead of that generation's snapshot. */
  origin: string;
}

export {
  REPLICATION_NOTE_CODES,
  REPLICATION_NOTE_SCHEMA,
  type PlainNote,
  type ReplicaUncheckedNote,
  type ReplicaUnusedNote,
  type ReplicationNote,
  type ReplicationNoteCode,
  type RestorePreparedNote,
  type RestoreStartNote,
  type WriteBackFailedNote,
} from "./noteCodes.ts";

export interface Status {
  generation: string | null;
  lineage: number;
  shippedFrames: number;
  /** Everything committed before this time is in the replica, in epoch milliseconds; null before the first sync of the process that succeeded. A sync counts once it shipped every change, also when the write-ahead log could not be written back into the database file; read the notes beside it. */
  lastSyncAt: number | null;
  lastSnapshotAt: number | null;
  lastCheckpointAt: number | null;
  walBytes: number;
  /** How many WAL segments the current generation has written or queued since its snapshot; 0 without a generation. */
  segmentsSinceSnapshot: number;
  pendingRestore: string | null;
}

/** The content of `sealed.json`, written once by {@link Replication.seal} after the last frames of the generation are shipped. */
export interface Seal {
  /** The WAL lineage the replica's last frames belong to, the first number of a segment key. */
  lineage: number;
  /** How many frames of that lineage's WAL the replica holds, counted from the start of the WAL. */
  lastFrame: number;
  /** How many WAL segments the generation holds; their sequence numbers, the second number of a segment key, run from 0 to `segments - 1`. */
  segments: number;
  /** When the seal was written, in epoch milliseconds. */
  at: number;
  /** The version of `@michaelthielemann/kestrel` the sealing app ran; absent when the instance was given none, see {@link ReplicationOptions.kestrelVersion}. */
  kestrelVersion?: string;
}

/** The content of `origin.json`, written by whoever places a generation into the replica on purpose, such as a restore or an upgrade done while the process is stopped. Only `nonce` is read here. */
export interface Origin {
  /** Why the generation was placed. */
  kind: "restore" | "upgrade";
  /** What the placed database was made from, such as the id of a backup. */
  source: string;
  /** When the placement was requested, as ISO 8601. */
  requestedAt: string;
  /** A value unique to this placement, repeated in `applied.json`. */
  nonce: string;
}

/** The content of `applied.json`, written by the start that restored the database from a generation with `origin.json` and reported that restore. */
export interface Applied {
  /** The generation restored from. */
  generation: string;
  /** The `nonce` of its `origin.json`, or null when that file holds none. */
  nonce: string | null;
  /** The start of the boot that reported the restore, the value `replication.checkRestored` answers. */
  restoredAt: number;
  /** The version of `@michaelthielemann/kestrel` the acknowledging app ran; absent when the instance was given none, see {@link ReplicationOptions.kestrelVersion}. */
  kestrelVersion?: string;
}

export interface Replication {
  /**
   * Ships the new frames, then checkpoints and snapshots when due. The first sync, and the first one after the last
   * successful retention listing is five minutes old, lists the replica, notes another process writing into it and
   * removes the generations past retention; every other sync lists nothing and answers `pruned: 0`. When two such
   * listings show a newer, sealed generation of another process as the newest, it writes a snapshot over that one.
   */
  sync(): Promise<
    Result<
      { generation: string; shippedBytes: number; frames: number; checkpointed: boolean; pruned: number },
      BlobstoreError
    >
  >;
  /**
   * Ships every committed frame the replica lacks, then writes `sealed.json` into the current generation, once; a
   * later call answers the same seal. With a generation, it takes no checkpoint and no periodic snapshot, and
   * prunes nothing. Without a generation yet, it takes the first snapshot when the WAL holds committed frames or
   * another connection committed since the instance was created, and answers `null` without writing anything
   * otherwise; it runs a passive checkpoint to tell which, and the snapshot runs the passive checkpoint every
   * snapshot runs before it reads, first on a worker thread when the WAL file is `checkpointBytes` or larger.
   * After the seal it writes the `applied.json` files a sync would write.
   */
  seal(): Promise<Result<(Seal & { generation: string }) | null, BlobstoreError>>;
  /** Starts a new generation with a full snapshot, which a start on an empty disk then restores in place of any other. */
  snapshot(
    options?: SnapshotOptions,
  ): Promise<Result<{ generation: string; bytes: number }, BlobstoreError | NewerGenerationError>>;
  /** The restore points; a listing of this instance at most `LISTING_REUSE_MS` old, such as a sync's, answers while it wrote no snapshot or segment since. */
  points(): Promise<Result<Point[], BlobstoreError>>;
  prepareRestore(target: {
    generation?: string;
    at?: number;
  }): Promise<
    Result<
      { generation: string; at: number; file: string; restartRequired: true },
      KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">
    >
  >;
  status(): Promise<Status>;
  /** The generation a start on an empty disk takes when that is not the newest one of this process, by a listing at most a minute old; never waits longer than three seconds for the store. */
  newerGeneration(): Promise<NewerGeneration>;
  close(): void;
  /** The notes `health()` joins, each with its stable code, in the order `health()` lists them. Synchronous, no I/O. */
  notes(): ReplicationNote[];
  /** Synchronous, no I/O: reports a prepared restore informationally, since the instance keeps serving until a host restarts it to apply it. */
  health(): ModuleHealth;
  /**
   * Resolves once the WAL the file already held when the instance was created is copied back into the database
   * file on a worker thread, which happens when that WAL is `checkpointBytes` or larger; at once otherwise. A
   * commit on another connection before then may copy that WAL back itself, on its own thread.
   */
  settled(): Promise<void>;
  /**
   * Says that the reported restore of {@link ReplicationOptions.placedRestore} has been acted on: the next sync or
   * seal that starts afterwards and succeeds writes its `applied.json`, into the placed generation and into every
   * generation this process started meanwhile. Does nothing without a placed restore.
   */
  restoreHandled(): void;
  /**
   * Says that the process is stopping: the WAL is no longer checked between syncs, a snapshot that would start a
   * generation after the current one ends before it uploads anything, also while it still lists the replica, a
   * prune that is listing the replica or removing a generation ends there, and a sync ships the new frames and
   * skips the checkpoint, the periodic snapshot and the prune. A checkpoint already running, between syncs or in a
   * sync, ships the frames it has read and ends without copying anything back on the event loop's thread, once the
   * copy-back worker it started is done. A first snapshot, without a generation yet, still completes, since teardown
   * would have to take it anyway.
   */
  quiesce(): void;
}

/** Reads a generation's `origin.json`: its content and `nonce`, null when the file holds none or is not JSON; `NOT_FOUND` when the file is missing. */
export async function readOrigin(
  blobs: Blobstore,
  prefix: string,
  generation: string,
): Promise<Result<{ content: string; nonce: string | null }, BlobstoreError | KestrelError<"NOT_FOUND">>> {
  const blob = await blobs.get(markerKey(prefix, generation, "origin"));
  if (isErr(blob)) return blob;
  if (blob.value === null)
    return err(failure("NOT_FOUND", `replication/sqlite: ${markerKey(prefix, generation, "origin")} is missing`));
  const content = new TextDecoder().decode(blob.value);
  try {
    const parsed: unknown = JSON.parse(content);
    return ok({
      content,
      nonce:
        typeof parsed === "object" && parsed !== null && "nonce" in parsed && typeof parsed.nonce === "string"
          ? parsed.nonce
          : null,
    });
  } catch {
    return ok({ content, nonce: null });
  }
}

/** Reads the `nonce` of a generation's `origin.json`: null when the file holds none or is not JSON, `NOT_FOUND` when the file is missing. */
export async function readOriginNonce(
  blobs: Blobstore,
  prefix: string,
  generation: string,
): Promise<Result<string | null, BlobstoreError | KestrelError<"NOT_FOUND">>> {
  const origin = await readOrigin(blobs, prefix, generation);
  return isErr(origin) ? origin : ok(origin.value.nonce);
}

const SYNC_INTERVALS_BEHIND = 3;
const SHORTEST_CRON_INTERVAL_MS = 60_000;
const RETENTION_LISTING_MS = 5 * 60_000;
const SYNC_CALLS_KEPT = 5;
const SYNC_BEHIND_LOG =
  "replication/sqlite: no sync has succeeded for several sync intervals; changes since the last successful sync are lost if this disk is lost";
const SYNC_CAUGHT_UP_LOG = "replication/sqlite: syncs succeed again";

export function restoreMarker(file: string): string {
  return `${file}.restore`;
}

export {
  checksumDocument,
  checksumKey,
  signingOf,
  UNSIGNED_RESTORE,
  verifyChecksum,
  type ChecksumError,
  type Signing,
} from "./checksum.ts";
export { LISTING_REUSE_MS } from "./listingCache.ts";
export {
  listReplica,
  listSealedReplica,
  namedByTimeAlone,
  snapshotTime,
  unplacedNewerGenerations,
  type Point,
  type ReplicaListing,
  type SealedListingOptions,
} from "./listing.ts";
export { markerKey, type GenerationMarker } from "./markers.ts";
export type {
  NewerGeneration,
  NewerGenerationError,
  NewerGenerationFound,
  NewerGenerationUnknown,
  NoNewerGeneration,
  SnapshotOptions,
} from "./newerGeneration.ts";
export { SYNCED_PROOF_MS, type SyncedProof } from "./syncedProof.ts";

/** What {@link restoreFromBlobs} rebuilt. */
export interface RestoredReplica {
  generation: string;
  /** The time of the last segment applied, or of the snapshot when the generation has none, in epoch milliseconds. */
  at: number;
  /** How many WAL segments were applied. */
  segments: number;
  /** How many bytes of the snapshot and the segments were read. */
  bytes: number;
  /** The keys of the snapshot and segments read without a checksum next to them, which only `acceptMissingChecksums` lets through; every other one matched its checksum. */
  unverified: string[];
  /** The keys of the snapshot and segments restored without a valid signature, which only `signing.require: false` lets through. */
  unsigned: string[];
}

/** How {@link restoreFromBlobs} treats an object without a checksum or signature. */
export interface RestoreOptions {
  /** Restore a snapshot or segment that has no checksum next to it, as a release before 6.1 wrote it, and name it in `unverified`, instead of refusing it with `CONFLICT`. Ignored with `signing`. */
  acceptMissingChecksums?: boolean;
  /** Check the signature of every checksum with this key, see `verifyChecksum`. */
  signing?: Signing | undefined;
  /** The database that `outFile` is going to replace, whose group rights the restored file keeps. Default: `outFile`. */
  replaces?: string;
}

/**
 * Rebuilds the database at `target` into `outFile`, written as `<outFile>.part` and renamed only after it passed
 * `quick_check`: the newest generation with a snapshot at or before `target.at` unless `target.generation` names one.
 * `listed` and `sizes` take the points and sizes of a listing already made instead of listing again. Every object is
 * compared with its checksum before anything is written; one without a checksum is refused with `CONFLICT` unless
 * `options.acceptMissingChecksums` is set.
 *
 * The snapshot is read first, then the segments with at most 8 reads at once, applied strictly in key order. The
 * reads under way plus the segments read but not applied yet stay under 64 MiB: a read reserves the size its
 * listing shows, or 4 MiB where it shows none, until it ends, and the next segment starts whatever its size when
 * nothing is reserved. After the first failed read none starts; the reads under way end, and the error of the first
 * failed segment in key order is answered, or thrown when that read threw.
 *
 * With `target.at`, the segments are applied in key order up to the first one stamped after it, also when a later
 * one is stamped earlier again; a sequence number missing below that first later segment's, or below the highest
 * listed when none is stamped after the time, is answered with `NOT_FOUND` naming the generation and the missing
 * numbers, before anything is read. Segment times are whole seconds, stamped by the clock of the process that wrote
 * them. A disk or quota that fills while the image is written leaves no `.part` file and is answered with
 * `TRANSIENT`, not retryable, naming the image size and carrying `details.diskFull: true`, with the file in the `cause`
 * chain; every other failed write is thrown.
 */
export async function restoreFromBlobs(
  blobs: Blobstore,
  prefix: string,
  target: { generation?: string; at?: number },
  outFile: string,
  listed?: readonly Point[],
  sizes?: ReadonlyMap<string, number>,
  options: RestoreOptions = {},
): Promise<Result<RestoredReplica, KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">>> {
  let points: readonly Point[];
  let known = sizes;
  if (listed) points = listed;
  else {
    const fetched = await listReplica(blobs, prefix);
    if (isErr(fetched)) return fetched;
    points = fetched.value.points;
    known = fetched.value.sizes;
  }
  const until = target.at ?? Number.POSITIVE_INFINITY;
  const generation = target.generation ?? newestGeneration(points, until);
  if (!generation) return err(failure("NOT_FOUND", "replication/sqlite: no snapshot before the requested point"));
  const snapshot = points.find((p) => p.generation === generation && p.kind === "snapshot");
  if (!snapshot) return err(failure("NOT_FOUND", `replication/sqlite: generation ${generation} has no snapshot`));
  const wal = points
    .filter((x) => x.generation === generation && x.kind === "wal")
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  let segments = wal;
  if (target.at !== undefined) {
    const later = wal.findIndex((x) => x.at > until);
    segments = later < 0 ? wal : wal.slice(0, later);
    const shown = new Set(segments.map((x) => segmentSeq(x.key)));
    const bound = later < 0 ? Math.max(-1, ...shown) + 1 : segmentSeq(wal[later]?.key ?? "");
    const missing: number[] = [];
    for (let seq = 0; seq < bound; seq++) if (!shown.has(seq)) missing.push(seq);
    if (missing.length > 0)
      return err(
        failure(
          "NOT_FOUND",
          `replication/sqlite: generation ${generation} lacks WAL segment${missing.length > 1 ? "s" : ""} ${missing.join(", ")} up to ${new Date(until).toISOString()}, so its state at that time cannot be rebuilt`,
        ),
      );
  }
  const checks: Checks = {
    acceptMissing: options.acceptMissingChecksums === true,
    signing: options.signing,
    unverified: [],
    unsigned: [],
  };
  const blob = await readVerified(blobs, snapshot.key, checks);
  if (isErr(blob)) return blob;
  if (blob.value === null) return err(failure("NOT_FOUND", `replication/sqlite: snapshot ${snapshot.key} is missing`));
  let image = blob.value;
  const snapshotBytes = blob.value.byteLength;
  let at = snapshot.at;
  const applying = await applySegments(
    blobs,
    segments,
    known,
    (point, data) => {
      image = applySegment(image, data, point.key);
      at = point.at;
    },
    checks,
  );
  if (isErr(applying)) return applying;
  const part = partFile(outFile);
  try {
    createDirectorySync(dirname(outFile));
    writeDurably(part, image, options.replaces ?? outFile);
    const verdict = checkImage(part);
    if (verdict !== "ok") {
      discardDatabase(part);
      return err(damagedImage(generation, stamp(at), verdict));
    }
    renameSync(part, outFile);
  } catch (e) {
    discardDatabase(part);
    if (storageReasonOf(e) === "storage-full")
      return err(
        storageFailure(
          `replication/sqlite: could not write the restored image of generation ${generation} (${image.byteLength} bytes)`,
          e,
          { call: `write ${JSON.stringify(outFile)}`, details: { diskFull: true, bytes: image.byteLength } },
        ),
      );
    throw e;
  }
  return ok({
    generation,
    at,
    segments: applying.value.segments,
    bytes: snapshotBytes + applying.value.bytes,
    unverified: checks.unverified.sort(),
    unsigned: checks.unsigned.sort(),
  });
}

const partFile = (file: string): string => `${file}.part`;

function checkImage(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return boundaryCast<{ quick_check: string }>(db.prepare("PRAGMA quick_check").get(), "host").quick_check;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    db.close();
    for (const suffix of ["-wal", "-shm"]) rmSync(file + suffix, { force: true });
  }
}

const isBusy = (e: unknown): boolean =>
  typeof e === "object" && e !== null && "errcode" in e && typeof e.errcode === "number" && (e.errcode & 0xff) === 5;

const CLOSED = failure("TRANSIENT", "replication/sqlite: the replication was closed while it read the snapshot");
const CLOSED_DURING_SYNC = failure(
  "TRANSIENT",
  "replication/sqlite: the replication was closed while a sync was running",
);
const CLOSED_DURING_SEAL = failure(
  "TRANSIENT",
  "replication/sqlite: the replication was closed while a seal was running",
);
const STOPPING = failure(
  "TRANSIENT",
  "replication/sqlite: the process is stopping, so the snapshot was not taken; the generation before it stays current",
);

const SYNC_ENDED = "replication/sqlite: the sync ended early";
const COPY_BACK_ROUNDS = 4;
const COPY_BACK_BYTES = 8 * 1024 * 1024;

export function createReplicationSqlite(
  config: Config,
  store: Blobstore,
  now: () => number = Date.now,
  options: ReplicationOptions = {},
): Replication {
  const listing = createListingCache(store, config.prefix, now, (counted) => listReplica(counted, config.prefix));
  const blobs = listing.blobs;
  const copyBackBytes = options.copyBackBytes ?? COPY_BACK_BYTES;
  if (Number.isNaN(copyBackBytes) || copyBackBytes < 0)
    throw new RangeError(`replication/sqlite: copyBackBytes is ${String(copyBackBytes)}, but has to be 0 or more`);
  createDirectorySync(dirname(resolve(config.file)));
  const file = databasePath(config.file);
  const walFile = `${file}-wal`;
  const staged = restoreMarker(resolve(config.file));
  const stagedMarker = preparedRestoreFiles(resolve(config.file), "replication").marker;
  createDatabaseFile(config.file);
  const conn = openWalDatabase(file, { module: "replication/sqlite", waitMs: 5000, statementWaitMs: 0 });
  let holding = false;
  const holdRead = (): void => {
    conn.exec("BEGIN");
    conn.prepare("SELECT count(*) FROM sqlite_master").get();
    holding = true;
  };
  const release = (): void => {
    holding = false;
    conn.exec("COMMIT");
  };
  const writeLock = new DatabaseSync(file);
  const pageSize = boundaryCast<{ page_size: number }>(writeLock.prepare("PRAGMA page_size").get(), "host").page_size;
  const dataVersion = (): number =>
    boundaryCast<{ data_version: number }>(writeLock.prepare("PRAGMA data_version").get(), "host").data_version;
  const openedVersion = dataVersion();

  let generation: string | null = null;
  let lineage = 0;
  let cursor: WalPosition | null = null;
  let seq = 0;
  let lastSyncAt: number | null = null;
  let lastSyncError: KestrelError | null = null;
  let databaseBytes: number | null = null;
  let lag: { since: string; lastSyncAt: number | null } | null = null;
  const syncCalls: number[] = [];
  let lastSnapshotAt: number | null = null;
  let lastCheckpointAt: number | null = null;
  let restorePrepared: { generation: string; at: number } | null = null;
  let closed = false;
  let stopping = false;
  let reading = false;
  let pending: Array<{ key: string; data: Uint8Array; contentType?: string }> = [];
  let unanswered: { generation: string; snapshot: string; markers: string[] } | null = null;
  let snapshotOwed = false;
  const firstAttempts = new Set<string>();
  const onStop = new Set<() => void>();
  const logger = options.logger ?? silentLogger;
  const noteLoss = (): void =>
    writeLossNote(config.file, { prefix: config.prefix, generation, at: new Date(now()).toISOString() });
  const guard = guardDatabaseFiles(file, logger, noteLoss);
  const versionField = (): { kestrelVersion?: string } => {
    const version = options.kestrelVersion?.();
    return version === undefined ? {} : { kestrelVersion: version };
  };
  const startedAt = now();
  const others = watchOtherWriters(logger, config.retentionSeconds, startedAt, options.listedBefore);
  let newestListed = 0;
  let sealedAs: (Seal & { generation: string }) | null = null;
  let placedRestore = options.placedRestore ?? null;
  let handled = false;
  const unacknowledged: string[] = placedRestore ? [placedRestore.applied.generation] : [];

  const prove = syncedProofWriter(blobs, logger);
  const walBytes = (): number => (existsSync(walFile) ? statSync(walFile).size : 0);
  let settling = walBytes() >= config.checkpointBytes ? copyBackOnWorker(file) : null;
  void settling?.then(() => {
    settling = null;
  });
  let restarting: { cancel: () => void } | null = null;
  const writeBack = watchWriteBack({
    logger,
    now,
    walBytes: () => measuredBytes(walFile) ?? 0,
    shippedUntil: () => lastSyncAt,
    ignored: () => closed || guard.lost(),
    retryMs: options.checkIntervalMs ?? 1000,
  });
  const walState = (): WalState => writeBack.checkpoint(writeLock, "PASSIVE");
  const walContentBytes = (): number => {
    const { log } = walState();
    return log <= 0 ? 0 : WAL_HEADER_SIZE + log * frameSize(pageSize);
  };
  let segment = { place: "", at: 0 };
  const nextSegmentKey = (currentGeneration: string): string => {
    const place = `${config.prefix}gen/${currentGeneration}/wal/${pad(lineage, 6)}-${pad(seq, 6)}`;
    const at = Math.floor(now() / 1000) * 1000;
    segment = { place, at: place === segment.place ? Math.max(at, segment.at + 1000) : at };
    return `${place}-${stamp(segment.at)}.wal`;
  };

  const continueFrom = (at: WalPosition): WalPosition => {
    if (cursor === null || !sameLog(cursor.header, at.header)) lineage += 1;
    cursor = at;
    return at;
  };

  const abandonUnanswered = async (): Promise<Result<void, BlobstoreError>> => {
    const left = unanswered;
    if (left === null) return ok();
    const refused = (what: string, error: BlobstoreError): Result<never, BlobstoreError> =>
      err(
        failure(
          "TRANSIENT",
          `replication/sqlite: ${what}; no frames are shipped until it is, since a restore would pick its generation: ${error.message}`,
          { cause: error },
        ),
      );
    const marked = await blobs.put(
      markerKey(config.prefix, left.generation, "abandoned"),
      new TextEncoder().encode(JSON.stringify({ at: now() })),
      { contentType: "application/json" },
    );
    if (isErr(marked))
      return refused("the snapshot of an upload that failed is still to be marked as given up", marked.error);
    for (const key of [left.snapshot, checksumKey(left.snapshot)]) {
      const removed = await blobs.remove(key);
      if (isErr(removed)) return refused("the snapshot of an upload that failed is still to be removed", removed.error);
    }
    for (const marker of left.markers) await blobs.remove(marker);
    unanswered = null;
    return ok();
  };

  const removeLate = async (
    shown: ReplicaListing,
    removed: (key: string) => void = () => {},
  ): Promise<Result<void, BlobstoreError>> => {
    for (const key of shown.late ?? []) {
      if (stopping || closed) return ok();
      const gone = await blobs.remove(key);
      if (isErr(gone)) return gone;
      removed(key);
    }
    return ok();
  };

  const removeFirstAttempts = async (keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      if (isErr(await blobs.remove(key))) return;
      firstAttempts.delete(key);
    }
  };

  const flushPending = async (): Promise<Result<void, BlobstoreError>> => {
    const cleared = await abandonUnanswered();
    if (isErr(cleared)) return cleared;
    for (let next = pending[0]; next !== undefined; next = pending[0]) {
      const put = await blobs.put(next.key, next.data, { contentType: next.contentType ?? "application/octet-stream" });
      if (isErr(put)) return put;
      pending.shift();
    }
    return ok();
  };

  const signing = signingOf(config);
  const sumOf = (key: string, data: Uint8Array): Uint8Array =>
    checksumDocument(data, signing === undefined ? undefined : { signing, key });
  const putChecksum = (key: string, data: Uint8Array): Promise<Result<void, BlobstoreError>> =>
    blobs.put(checksumKey(key), sumOf(key, data), { contentType: "application/json" });

  const observe = (shown: ReplicaListing, at: number): string | null => {
    for (const listed of shown.generations ?? []) newestListed = Math.max(newestListed, generationTime(listed));
    listing.seen(shown, at);
    return others.observe(shown, at);
  };

  const unlessStopped = <T>(task: Promise<T>): Promise<T | "stopped"> => {
    if (stopping || closed) return Promise.resolve("stopped");
    return new Promise<T | "stopped">((resolve, reject) => {
      const stop = (): void => resolve("stopped");
      onStop.add(stop);
      task.then(
        (value) => {
          onStop.delete(stop);
          resolve(value);
        },
        (cause: unknown) => {
          onStop.delete(stop);
          reject(cause instanceof Error ? cause : new Error(String(cause)));
        },
      );
    });
  };
  const signalStop = (): void => {
    for (const stop of onStop) stop();
    onStop.clear();
  };

  let snapshotOrder = 0;
  let superseded: Superseded | null = null;
  const takeSnapshot = async <E = never>(
    over?: Superseded,
    agree?: (seen: SeenListing) => Promise<Result<unknown, E>>,
  ): Promise<Result<{ generation: string; bytes: number } | null, BlobstoreError | E>> => {
    if (guard.lost()) return err(loss.error());
    const cleared = await abandonUnanswered();
    if (isErr(cleared)) return cleared;
    const unlessHalted = <T>(task: Promise<T>): Promise<T | "stopped"> =>
      generation === null ? task : unlessStopped(task);
    const listedAt = now();
    const seen = await unlessHalted(listReplica(blobs, config.prefix));
    if (seen === "stopped") return ok(null);
    if (isErr(seen)) return seen;
    const due = observe(seen.value, listedAt);
    if (over !== undefined && due !== over.generation) return ok(null);
    const agreed = await agree?.({ listing: seen.value, at: listedAt });
    if (agreed !== undefined && isErr(agreed)) return agreed;
    await removeLate(seen.value);
    const arrived = seen.value.points.map((point) => point.key).filter((key) => firstAttempts.has(key));
    await removeFirstAttempts(arrived.slice(0, -1));
    const onlyCopy = !seen.value.points.some((point) => point.kind === "snapshot" && !firstAttempts.has(point.key));
    let passed = over ?? null;
    const ended = passed === null ? others.ended() : null;
    if (ended !== null) {
      const seal = await unlessHalted(readSealed(blobs, config.prefix, ended));
      if (seal === "stopped") return ok(null);
      passed = (isErr(seal) ? null : seal.value) ?? { generation: ended, sealedAt: null };
    }
    const named = passed ?? whileKept(superseded, seen.value, config.retentionSeconds, now());
    restarting?.cancel();
    if (settling) await settling;
    if (closed) return ok(null);
    const index = await guard.openIndex();
    if (isErr(index)) return guard.lost() ? err(loss.error()) : index;
    const halted = (): boolean => closed || (stopping && generation !== null);
    reading = true;
    let copyBack: CopyBack | null = null;
    try {
      if (!halted() && walBytes() >= config.checkpointBytes) copyBack = await prepareCopyBack(file);
      if (closed) return ok(null);
      if (!holding) holdRead();
      if (copyBack !== null && !halted()) {
        copyBack.start();
        await copyBack.done;
      }
      const read = await readSnapshot({
        file,
        walFile,
        probe: walState,
        committed: index.value.read,
        now,
        stopped: halted,
      });
      if (guard.lost()) return err(loss.error());
      if (read === "stopped") return ok(null);
      if (read === "unsettled")
        return err(
          failure(
            "TRANSIENT",
            "replication/sqlite: the WAL kept starting over while the snapshot read it; the next run tries again",
          ),
        );
      if (typeof read === "string") return err(indexInvalid(index.value.file, read));
      const { image, position, at } = read;
      snapshotOrder = Math.max(at, newestListed + 1, snapshotOrder + 1);
      const gen = `${stamp(snapshotOrder)}-${orderKey(snapshotOrder)}${orderKey(at)}${randomBytes(10).toString("hex")}`;
      others.own(gen);
      const originKey = placedRestore ? markerKey(config.prefix, gen, "origin") : null;
      if (placedRestore && originKey !== null) {
        const carried = await blobs.put(originKey, new TextEncoder().encode(placedRestore.origin), {
          contentType: "application/json",
        });
        if (isErr(carried)) return carried;
      }
      const snapshotKey = `${config.prefix}gen/${gen}/snapshot.db`;
      const namedKey = named === null ? null : markerKey(config.prefix, gen, "supersedes");
      const traced =
        namedKey === null
          ? ok()
          : await blobs.put(namedKey, new TextEncoder().encode(JSON.stringify(named)), {
              contentType: "application/json",
            });
      const summed = isErr(traced) ? traced : await putChecksum(snapshotKey, image);
      const put = isErr(summed)
        ? summed
        : await blobs.put(snapshotKey, image, { contentType: "application/vnd.sqlite3" });
      if (isErr(put)) {
        const markers = [originKey, namedKey].filter((key) => key !== null);
        const refused = !isErr(summed) && wroteNothing(put.error);
        if (refused && namedKey === null) return put;
        if (refused || isErr(summed)) {
          for (const key of [checksumKey(snapshotKey), ...markers]) if (isErr(await blobs.remove(key))) break;
          return put;
        }
        if (onlyCopy && generation === null) {
          firstAttempts.add(snapshotKey);
          return put;
        }
        unanswered = { generation: gen, snapshot: snapshotKey, markers };
        snapshotOwed = over === undefined;
        await abandonUnanswered();
        return put;
      }
      if (placedRestore) unacknowledged.push(gen);
      generation = gen;
      snapshotOwed = false;
      others.started(gen, passed);
      superseded = named;
      seq = 0;
      cursor = position === null ? null : { ...position };
      pending = [];
      lastSnapshotAt = at;
      await removeFirstAttempts([...firstAttempts]);
      return ok({ generation: gen, bytes: image.byteLength });
    } finally {
      copyBack?.cancel();
      reading = false;
      if (generation === null && holding && !closed) release();
    }
  };

  const startOver = async <T>(result: T): Promise<Result<T, BlobstoreError>> => {
    const error = diverged(cursor);
    logWarn(logger, error.message, { generation, ...errorData(error) });
    generation = null;
    const snap = await answered(
      "replication/sqlite: could not start a new generation, so the changes since the last sync are not in the replica",
      takeSnapshot,
    );
    if (isErr(snap)) return snap;
    return snap.value === null ? err(CLOSED) : ok(result);
  };

  const startOverAndShip = async (shipped: {
    bytes: number;
    frames: number;
  }): Promise<Result<{ bytes: number; frames: number }, BlobstoreError>> => {
    const started = await startOver(shipped);
    if (isErr(started)) return started;
    const rest = await shipNewFrames();
    return isErr(rest)
      ? rest
      : ok({ bytes: shipped.bytes + rest.value.bytes, frames: shipped.frames + rest.value.frames });
  };

  const shipNewFrames = async (): Promise<Result<{ bytes: number; frames: number }, BlobstoreError>> => {
    const currentGeneration = generation;
    if (currentGeneration === null) return ok({ bytes: 0, frames: 0 });
    const flushed = await flushPending();
    if (isErr(flushed)) return flushed;
    const handle = await guard.openWal(walFile);
    if (handle === null) return ok({ bytes: 0, frames: 0 });
    try {
      const index = await guard.openIndex();
      if (isErr(index)) return guard.lost() ? err(loss.error()) : index;
      const found = await findTail(cursor, index.value, handle);
      if (isErr(found)) return found;
      if (found.value === "nothing") return ok({ bytes: 0, frames: 0 });
      if (found.value === "diverged") return await startOverAndShip({ bytes: 0, frames: 0 });
      let at = continueFrom(found.value.at);
      const reader = new TailReader(found.value);
      const shipped = { bytes: 0, frames: 0 };
      const emit = async (): Promise<Result<void, BlobstoreError>> => {
        if (reader.scanner.committedFrames === 0) return ok();
        const checksum = reader.scanner.checksum;
        const taken = reader.scanner.takeSegment(at.headerBytes);
        const key = nextSegmentKey(currentGeneration);
        const summed = await putChecksum(key, taken.segment);
        if (isErr(summed)) return summed;
        const put = await blobs.put(key, taken.segment, { contentType: "application/octet-stream" });
        if (isErr(put)) return put;
        seq += 1;
        at = { ...at, frame: at.frame + taken.frames, checksum };
        cursor = at;
        shipped.bytes += taken.segment.byteLength;
        shipped.frames += taken.frames;
        return ok();
      };
      for (let wanted = reader.next(); wanted !== null; wanted = reader.next()) {
        reader.add((await handle.read(reader.buffer, 0, wanted.length, wanted.position)).bytesRead);
        if (reader.scanner.committedBytes < SEGMENT_TARGET_BYTES) continue;
        const emitted = await emit();
        if (isErr(emitted)) return emitted;
      }
      if (!reader.complete()) return await startOverAndShip(shipped);
      const emitted = await emit();
      return isErr(emitted) ? emitted : ok(shipped);
    } finally {
      await handle.close();
    }
  };

  const underWriteLock = <T>(task: () => T): T | "busy" => {
    try {
      writeLock.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if (isBusy(e)) return "busy";
      throw e;
    }
    try {
      return guard.lost() ? "busy" : task();
    } finally {
      writeLock.exec("ROLLBACK");
    }
  };

  const keepTail = (currentGeneration: string, tail: CommittedTail | "nothing"): { bytes: number; frames: number } => {
    if (tail === "nothing") return { bytes: 0, frames: 0 };
    const at = continueFrom(tail.at);
    if (tail.frames > 0) {
      const key = nextSegmentKey(currentGeneration);
      pending.push(
        { key: checksumKey(key), data: sumOf(key, tail.segment), contentType: "application/json" },
        { key, data: tail.segment },
      );
      seq += 1;
    }
    cursor = { ...at, frame: at.frame + tail.frames, checksum: tail.checksum };
    return { bytes: tail.frames > 0 ? tail.segment.byteLength : 0, frames: tail.frames };
  };

  const copyBackDue = (): boolean => {
    const state = walState();
    const uncopied =
      state.busy !== 0 || state.log < 0 ? 0 : (state.log - Math.max(0, state.checkpointed)) * frameSize(pageSize);
    return uncopied > 0 && uncopied >= copyBackBytes;
  };

  const checkpoint = async (): Promise<
    Result<{ done: boolean; failed: boolean; bytes: number; frames: number }, BlobstoreError>
  > => {
    const currentGeneration = generation;
    if (currentGeneration === null) return ok({ done: false, failed: false, bytes: 0, frames: 0 });
    const index = await guard.openIndex();
    if (isErr(index)) return guard.lost() ? ok({ done: false, failed: false, bytes: 0, frames: 0 }) : index;
    let bytes = 0;
    let frames = 0;
    let failed = false;
    const kept = (tail: CommittedTail | "nothing"): void => {
      const added = keepTail(currentGeneration, tail);
      bytes += added.bytes;
      frames += added.frames;
    };
    const ended = async (
      done: boolean,
    ): Promise<Result<{ done: boolean; failed: boolean; bytes: number; frames: number }, BlobstoreError>> => {
      if (done) lastCheckpointAt = now();
      const flushed = await flushPending();
      if (isErr(flushed)) return flushed;
      return ok({ done, failed, bytes, frames });
    };
    for (let round = 0; round < COPY_BACK_ROUNDS && !stopping && !guard.lost(); round++) {
      const due = writeBack.attempt(copyBackDue);
      failed = due === "failed";
      if (failed) return ended(false);
      if (due === false) break;
      const copyBack = await prepareCopyBack(file);
      if (closed) {
        copyBack?.cancel();
        return ok({ done: false, failed, bytes, frames });
      }
      if (copyBack === null) break;
      try {
        if (stopping) return ended(false);
        const tail = underWriteLock(() => {
          const read = readTail(cursor, index.value, walFile);
          if (isErr(read) || read.value === "diverged") return read;
          release();
          holdRead();
          copyBack.start();
          return read;
        });
        if (tail === "busy") return ended(false);
        if (isErr(tail)) return tail;
        if (tail.value === "diverged") return await startOver({ done: false, failed, bytes, frames });
        kept(tail.value);
        await copyBack.done;
      } finally {
        copyBack.cancel();
      }
      if (closed) return ok({ done: false, failed, bytes, frames });
    }
    if (stopping) return ended(false);
    const finished = underWriteLock(() => {
      const read = readTail(cursor, index.value, walFile);
      if (isErr(read)) return read;
      if (read.value === "diverged") return read.value;
      release();
      try {
        return ok({ tail: read.value, state: writeBack.attempt(() => writeBack.checkpoint(conn, "PASSIVE")) });
      } finally {
        holdRead();
      }
    });
    if (finished === "busy") return ended(false);
    if (finished === "diverged") return startOver({ done: false, failed, bytes, frames });
    if (isErr(finished)) return finished;
    const { tail, state } = finished.value;
    kept(tail);
    failed = state === "failed";
    return ended(state !== "failed" && state.busy === 0 && state.log === state.checkpointed);
  };

  let queue: Promise<unknown> = Promise.resolve();
  let queued = 0;
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    queued += 1;
    const run = queue.then(task).finally(() => {
      queued -= 1;
    });
    queue = run.catch(() => undefined);
    return run;
  };

  const maintain = async (): Promise<void> => {
    if (closed || stopping) return;
    const shipped = await shipNewFrames();
    if (isErr(shipped) || closed || stopping) return;
    await checkpoint();
  };
  const checkpointBeforeGeneration = (): void => {
    const state = walState();
    if (state.log <= 0 || WAL_HEADER_SIZE + state.log * frameSize(pageSize) < config.checkpointBytes) return;
    if (writeBack.checkpoint(writeLock, "RESTART").busy === 0) {
      lastCheckpointAt = now();
      return;
    }
    const retry = restartOnWorker(file);
    restarting = retry;
    const retried = retry.done.then((done) => {
      if (done && !closed) lastCheckpointAt = now();
      if (settling === retried) settling = null;
      if (restarting === retry) restarting = null;
    });
    settling = retried;
  };
  const timer = setInterval(() => {
    if (closed) return;
    if (guard.lost()) {
      loss.retry(exclusive);
      return;
    }
    if (stopping || sealedAs !== null) return;
    watchSyncLag();
    if (generation === null) {
      if (!reading && settling === null && writeBack.retryDue()) writeBack.attempt(checkpointBeforeGeneration);
      return;
    }
    if (queued > 0 || !writeBack.retryDue()) return;
    const size = writeBack.attempt(walContentBytes);
    if (size !== "failed" && size < config.checkpointBytes && !writeBack.failing()) return;
    exclusive(maintain).catch(() => undefined);
  }, options.checkIntervalMs ?? 1000);
  timer.unref();

  const wroteBack = (): boolean => {
    try {
      const { busy, log, checkpointed } = walState();
      return (
        busy === 0 &&
        log === checkpointed &&
        boundaryCast<{ quick_check: string }>(writeLock.prepare("PRAGMA quick_check").get(), "host").quick_check ===
          "ok"
      );
    } catch {
      return false;
    }
  };

  let retentionListedAt: number | null = null;
  const supersede = async (
    over: string,
  ): Promise<Result<{ generation: string; bytes: number } | null, BlobstoreError>> => {
    const seal = await unlessStopped(readSealed(blobs, config.prefix, over));
    if (seal !== "stopped" && isErr(seal)) return seal;
    return seal === "stopped" || seal.value === null ? ok(null) : takeSnapshot(seal.value);
  };
  const prune = async (): Promise<Result<{ removed: number; due: string | null }, BlobstoreError>> => {
    if (retentionListedAt !== null && now() - retentionListedAt < RETENTION_LISTING_MS)
      return ok({ removed: 0, due: null });
    const mark = listing.mark();
    const list = await unlessStopped(listReplica(blobs, config.prefix));
    if (list === "stopped") return ok({ removed: 0, due: null });
    if (isErr(list)) return list;
    retentionListedAt = mark.at;
    const removedPoints = new Set<string>();
    const due = observe(list.value, mark.at);
    const { points, markers } = list.value;
    const generations = [...(list.value.generations ?? [])].sort();
    const restorable = restorableGenerations(points);
    const cutoff = now() - config.retentionSeconds * 1000;
    let removed = 0;
    const cleared = await removeLate(list.value, (key) => {
      removedPoints.add(key);
      removed += 1;
    });
    if (isErr(cleared)) return cleared;
    for (const gen of generations) {
      const newest = Math.max(
        unstamp(gen.slice(0, 16)),
        ...points.filter((p) => p.generation === gen).map((p) => p.at),
      );
      const successorSnapshot = generationAfter(restorable, gen);
      if (newest >= cutoff || successorSnapshot === undefined || unstamp(successorSnapshot.slice(0, 16)) > cutoff)
        continue;
      const objects = points.filter((x) => x.generation === gen).map((p) => p.key);
      if (!restorable.includes(gen)) {
        const alone = await blobs.remove(checksumKey(`${config.prefix}gen/${gen}/snapshot.db`));
        if (isErr(alone)) return alone;
      }
      const keys = [
        ...objects,
        ...[...(markers.get(gen) ?? [])].map((marker) => markerKey(config.prefix, gen, marker)),
      ];
      for (const key of keys) {
        if (stopping) return ok({ removed, due: null });
        const removedSum = objects.includes(key) ? await blobs.remove(checksumKey(key)) : ok();
        if (isErr(removedSum)) return removedSum;
        const removedOne = await blobs.remove(key);
        if (isErr(removedOne)) return removedOne;
        if (objects.includes(key)) removedPoints.add(key);
        removed += 1;
      }
    }
    listing.remember(
      points.filter((p) => !removedPoints.has(p.key)),
      mark,
      removedPoints.size,
    );
    return ok({ removed, due });
  };

  const acknowledge = async (): Promise<void> => {
    const placed = placedRestore;
    if (placed === null) return;
    const content = new TextEncoder().encode(JSON.stringify({ ...placed.applied, ...versionField() }));
    while (unacknowledged.length > 0) {
      const next = unacknowledged[0] ?? "";
      const put = await blobs.put(markerKey(config.prefix, next, "applied"), content, {
        contentType: "application/json",
      });
      if (isErr(put)) {
        logWarn(
          logger,
          "replication/sqlite: could not write applied.json for the reported restore; the next sync tries again",
          { generation: next, ...errorData(put.error) },
        );
        return;
      }
      unacknowledged.shift();
    }
    placedRestore = null;
    logger.info("replication/sqlite: acknowledged the reported restore from a generation placed with origin.json", {
      generation: placed.applied.generation,
      nonce: placed.applied.nonce,
    });
    options.onAcknowledged?.();
  };

  let firstSync: "ahead" | "after-snapshot" | "done" = "ahead";
  const markFirstSync = async (snapshotTaken: boolean, frames: number): Promise<Result<void, BlobstoreError>> => {
    const current = generation;
    if (firstSync === "done" || current === null) return ok();
    if (frames > 0) {
      firstSync = "done";
      return ok();
    }
    if (snapshotTaken) {
      firstSync = "after-snapshot";
      return ok();
    }
    const header = cursor === null ? emptyWalHeader(pageSize) : cursor.headerBytes.slice(0, WAL_HEADER_SIZE);
    const key = nextSegmentKey(current);
    const summed = await putChecksum(key, header);
    if (isErr(summed)) return summed;
    const put = await blobs.put(key, header, { contentType: "application/octet-stream" });
    if (isErr(put)) return put;
    seq += 1;
    firstSync = "done";
    return ok();
  };

  const refusedAfterLoss = async (): Promise<Result<never, BlobstoreError>> => {
    await loss.save();
    return err(loss.error());
  };
  const skippedSnapshot = (cause: unknown): Result<null, BlobstoreError> => {
    if (cause instanceof WriteBackError) return guard.lost() ? err(loss.error()) : ok(null);
    throw cause;
  };
  const answered = async <T, E>(
    what: string,
    task: () => Promise<Result<T, E>>,
  ): Promise<Result<T, E | BlobstoreError>> => {
    try {
      return await task();
    } catch (cause) {
      if (cause instanceof WriteBackError) return err(guard.lost() ? loss.error() : cause.failure);
      if (storageReasonOf(cause) === "storage-unknown") throw cause;
      return err(storageFailure(what, cause));
    }
  };

  const unlessOvertaken = (seen: SeenListing): Promise<Result<void, "overtaken">> => {
    const newer = newerGenerationIn(seen, others);
    return Promise.resolve(newer.replicaChecked && newer.generation !== null ? err("overtaken") : ok());
  };

  const runSync = async (run: {
    started: boolean;
  }): Promise<
    Result<
      { generation: string; shippedBytes: number; frames: number; checkpointed: boolean; pruned: number },
      BlobstoreError
    >
  > => {
    run.started = true;
    if (guard.lost()) return refusedAfterLoss();
    const acknowledging = placedRestore !== null && handled;
    const snapshotTaken = generation === null;
    if (generation === null) {
      const snap = await takeSnapshot();
      if (isErr(snap)) return snap;
      if (snap.value === null) return err(CLOSED);
    }
    const [t, began] = [now(), performance.now()];
    const shipped = await shipNewFrames();
    if (isErr(shipped)) return shipped;
    const marked = await markFirstSync(snapshotTaken, shipped.value.frames);
    if (isErr(marked)) return marked;
    if (closed) return err(CLOSED_DURING_SYNC);
    let shippedBytes = shipped.value.bytes;
    let frames = shipped.value.frames;
    let checkpointed = false;
    const size = stopping ? 0 : writeBack.attempt(walContentBytes);
    let written = size !== "failed";
    const due = lastCheckpointAt === null ? t : t - lastCheckpointAt;
    if (
      !stopping &&
      size !== "failed" &&
      (size >= config.checkpointBytes || due >= config.checkpointSeconds * 1000 || writeBack.failing())
    ) {
      const result = await checkpoint();
      if (isErr(result)) return result;
      checkpointed = result.value.done;
      written = !result.value.failed;
      shippedBytes += result.value.bytes;
      frames += result.value.frames;
    }
    const snapshotDue = lastSnapshotAt !== null && t - lastSnapshotAt >= config.snapshotSeconds * 1000;
    if (written && !stopping && snapshotDue) {
      const snap = await takeSnapshot().catch(skippedSnapshot);
      if (isErr(snap)) return snap;
      written = snap.value !== null;
    } else if (written && !stopping && snapshotOwed) {
      const snap = await takeSnapshot(undefined, unlessOvertaken).catch(skippedSnapshot);
      if (!isErr(snap)) written = snap.value !== null;
      else if (snap.error === "overtaken") snapshotOwed = false;
      else return err(snap.error);
    }
    const pruned: Awaited<ReturnType<typeof prune>> = stopping ? ok({ removed: 0, due: null }) : await prune();
    if (isErr(pruned)) return pruned;
    const { removed, due: over } = pruned.value;
    if (over !== null && written && !stopping && sealedAs === null) {
      const snap = await supersede(over).catch(skippedSnapshot);
      if (isErr(snap)) return snap;
    }
    if (acknowledging) await acknowledge();
    if (closed) return err(CLOSED_DURING_SYNC);
    lastSyncAt = t;
    if (config.databaseSizeNoteBytes !== undefined) databaseBytes = measuredBytes(file) ?? databaseBytes;
    watchSyncLag();
    if (generation === null) throw new Error("replication/sqlite: sync ended without a generation");
    const proves =
      options.placedRestore !== undefined &&
      now() - startedAt < SYNCED_PROOF_MS &&
      written &&
      !stopping &&
      !(acknowledging && placedRestore !== null);
    if (proves)
      await prove(
        markerKey(config.prefix, generation, "synced"),
        { lineage, lastFrame: cursor?.frame ?? 0, segments: seq, at: t },
        began,
      );
    return ok({ generation, shippedBytes, frames, checkpointed, pruned: removed });
  };
  const sealNow = async (): Promise<Result<(Seal & { generation: string }) | null, BlobstoreError>> => {
    if (sealedAs !== null) return ok(sealedAs);
    if (closed) return err(CLOSED_DURING_SEAL);
    const lost = guard.lost();
    if (lost && generation === null)
      return err(failure("TRANSIENT", "replication/sqlite: this process has no snapshot in the replica yet"));
    if (lost && !guard.drained())
      return err(failure("TRANSIENT", "replication/sqlite: a write of this process is still open"));
    const acknowledging = placedRestore !== null && handled;
    if (generation === null) {
      const cleared = await abandonUnanswered();
      if (isErr(cleared)) return cleared;
      restarting?.cancel();
      if (settling) await settling;
      if (closed) return err(CLOSED_DURING_SEAL);
      if (walState().log === 0 && dataVersion() === openedVersion) return ok(null);
      const snap = await takeSnapshot();
      if (isErr(snap)) return snap;
      if (snap.value === null) return err(CLOSED);
    }
    const shipped = await shipNewFrames();
    if (isErr(shipped)) return shipped;
    const current = generation;
    if (current === null) throw new Error("replication/sqlite: seal ended without a generation");
    const seal: Seal = { lineage, lastFrame: cursor?.frame ?? 0, segments: seq, at: now(), ...versionField() };
    const put = await blobs.put(
      markerKey(config.prefix, current, "sealed"),
      new TextEncoder().encode(JSON.stringify(seal)),
      { contentType: "application/json" },
    );
    if (isErr(put)) return put;
    sealedAs = { generation: current, ...seal };
    if (acknowledging) await acknowledge();
    return ok(sealedAs);
  };

  const snapshotNow = async (
    expected?: string | null,
  ): Promise<Result<{ generation: string; bytes: number }, BlobstoreError | NewerGenerationError>> => {
    if (guard.lost()) return refusedAfterLoss();
    const shipped = expected === undefined ? await shipNewFrames() : null;
    if (shipped !== null && isErr(shipped)) return shipped;
    const agree = async (
      seen: SeenListing,
      named: string | null,
    ): Promise<Result<unknown, BlobstoreError | NewerGenerationError>> => {
      const refusal = unexpectedGeneration(newerGenerationIn(seen, others), named);
      return refusal === null ? shipNewFrames() : err(refusal);
    };
    const snap =
      expected === undefined ? await takeSnapshot() : await takeSnapshot(undefined, (seen) => agree(seen, expected));
    if (isErr(snap)) return snap;
    return snap.value === null ? err(closed ? CLOSED : STOPPING) : ok(snap.value);
  };

  const loss = shipAfterLoss(guard, logger, {
    file: resolve(config.file),
    retryMs: options.checkIntervalMs ?? 1000,
    unshippable: () => generation === null,
    prepared: () => restorePrepared !== null,
    seal: async () => {
      if (!guard.own.saved) sealedAs = null;
      return sealNow();
    },
  });

  let current: { run: { started: boolean }; result: ReturnType<typeof runSync> } | null = null;
  let followUp: ReturnType<typeof runSync> | null = null;
  const startSync = (): ReturnType<typeof runSync> => {
    const run = { started: false };
    const result = exclusive(() => answered(SYNC_ENDED, () => runSync(run)))
      .then(
        (outcome) => {
          lastSyncError = isErr(outcome) ? outcome.error : null;
          watchSyncLag();
          return outcome;
        },
        (cause: unknown) => {
          lastSyncError = asFailure(SYNC_ENDED, cause);
          watchSyncLag();
          throw cause;
        },
      )
      .finally(() => {
        if (current?.run === run) current = null;
      });
    current = { run, result };
    return result;
  };

  function watchSyncLag(): void {
    if (lag === null) {
      if (syncBehind() === null) return;
      lag = { since: new Date(lastSyncAt ?? startedAt).toISOString(), lastSyncAt };
      logWarn(logger, SYNC_BEHIND_LOG, {
        since: lag.since,
        lastSyncError: lastSyncError?.message ?? null,
        ...(lastSyncError === null ? {} : errorData(lastSyncError)),
      });
      return;
    }
    if (lastSyncAt === lag.lastSyncAt || syncBehind() !== null) return;
    logger.info(SYNC_CAUGHT_UP_LOG, { since: lag.since });
    lag = null;
  }

  const syncBehind = (): string | null => {
    const interval = Math.max(0, ...syncCalls.slice(1).map((at, i) => at - (syncCalls[i] ?? 0)));
    const since = lastSyncAt ?? startedAt;
    if (interval === 0 || now() - since < SYNC_INTERVALS_BEHIND * Math.max(interval, SHORTEST_CRON_INTERVAL_MS))
      return null;
    const parts = [
      lastSyncAt === null
        ? `replication/sqlite: no sync has succeeded since this process started at ${new Date(since).toISOString()}`
        : `replication/sqlite: no sync has succeeded since ${new Date(since).toISOString()}`,
    ];
    if (interval >= 1000) parts.push(`syncs are called about every ${Math.round(interval / 1000)} s`);
    if (current?.run.started === true) parts.push("a sync is still running");
    if (lastSyncError !== null) parts.push(`the last one failed: ${lastSyncError.message}`);
    parts.push(
      "a start on a fresh disk restores the replica as of the last successful sync and loses every change after it",
    );
    return parts.join("; ");
  };

  function notes(): ReplicationNote[] {
    const found: ReplicationNote[] = [];
    const lost = loss.report();
    if (lost !== null) found.push({ code: "wal-lost", text: lost });
    const unchecked = guard.checkFailure();
    if (unchecked !== null) found.push({ code: "files-check-failed", text: unchecked });
    if (restorePrepared !== null) {
      const text =
        "replication/sqlite: a restore is prepared; restart the process on this disk to apply it (a new instance on an empty disk never sees it)";
      found.push({
        code: "restore-prepared",
        text,
        deferred: false,
        preparedBy: "replication",
        preparedFile: staged,
        markerFile: stagedMarker,
        generation: restorePrepared.generation,
        restoreTo: restorePrepared.at,
      });
    }
    found.push(...(options.restoreNotes ?? []));
    if (options.startNote !== undefined) found.push({ code: "empty-start", text: options.startNote });
    if (options.lossNote !== undefined) found.push({ code: "earlier-loss", text: options.lossNote });
    const behind = syncBehind();
    if (behind !== null) found.push({ code: "sync-behind", text: behind });
    const unwritten = lost === null ? writeBack.note(startedAt, lastSyncError?.message ?? null) : null;
    if (unwritten !== null) found.push(unwritten);
    const other = others.note();
    if (other !== null) found.push(other);
    if (
      config.databaseSizeNoteBytes !== undefined &&
      databaseBytes !== null &&
      databaseBytes > config.databaseSizeNoteBytes
    )
      found.push({
        code: "database-size",
        text: `replication/sqlite: the database is ${databaseBytes} bytes, above databaseSizeNoteBytes (${config.databaseSizeNoteBytes}); every snapshot holds a full copy in memory`,
      });
    return found;
  }

  return {
    sync() {
      syncCalls.push(now());
      if (syncCalls.length > SYNC_CALLS_KEPT) syncCalls.shift();
      if (current && !current.run.started) return current.result;
      if (followUp) return followUp;
      if (!current) return startSync();
      const next = current.result
        .catch(() => undefined)
        .then(() => {
          followUp = null;
          return startSync();
        });
      followUp = next;
      return next;
    },
    snapshot: (options) =>
      exclusive(() =>
        answered("replication/sqlite: the snapshot ended early", () => snapshotNow(options?.expectedNewerGeneration)),
      ),
    seal: () =>
      exclusive(() =>
        guard.lost() ? loss.save() : answered("replication/sqlite: sealing the generation ended early", sealNow),
      ),
    points: listing.points,
    newerGeneration: async () => newerGenerationIn(await listing.latest(), others),
    prepareRestore: (target) =>
      exclusive(async () => {
        const shipped = await shipNewFrames();
        if (isErr(shipped)) return shipped;
        const out = staged;
        const result = await restoreFromBlobs(blobs, config.prefix, target, out, undefined, undefined, {
          signing,
          replaces: file,
        });
        if (!isErr(result) && result.value.unsigned.length > 0)
          logWarn(logger, UNSIGNED_RESTORE, {
            generation: result.value.generation,
            unsigned: result.value.unsigned.length,
          });
        if (isErr(result)) return result;
        markPreparedRestore(resolve(config.file));
        restorePrepared = { generation: result.value.generation, at: result.value.at };
        return ok({
          generation: result.value.generation,
          at: result.value.at,
          file: out,
          restartRequired: true as const,
        });
      }),
    async status() {
      return {
        generation,
        lineage,
        shippedFrames: cursor?.frame ?? 0,
        lastSyncAt,
        lastSnapshotAt,
        lastCheckpointAt,
        walBytes: walBytes(),
        segmentsSinceSnapshot: seq,
        pendingRestore: existsSync(staged) ? staged : null,
      };
    },
    notes,
    health(): ModuleHealth {
      const lost = loss.report();
      if (lost !== null) return { ok: false, restartRequired: isDatabaseSaved(guard.state), reason: lost };
      const list = notes();
      return list.length === 0 ? { ok: true } : { ok: true, note: list.map((note) => note.text).join("; ") };
    },
    restoreHandled() {
      handled = true;
    },
    settled: async () => {
      restarting?.cancel();
      if (settling) await settling;
    },
    quiesce() {
      stopping = true;
      restarting?.cancel();
      signalStop();
    },
    close() {
      closed = true;
      clearInterval(timer);
      restarting?.cancel();
      signalStop();
      if (holding) release();
      const writtenBack = guard.lost() && !guard.state.replaced && wroteBack();
      guard.close();
      conn.close();
      writeLock.close();
      if (writtenBack) removeLossNote(config.file);
    },
  };
}

export { FRAME_HEADER_SIZE };
