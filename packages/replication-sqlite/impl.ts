import type { ReplicationNote } from "./noteCodes.ts";
export { readSiteId, siteMarkerKey } from "./siteMarker.ts";
import { randomBytes } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isDatabaseSaved } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";
import { logWarn, silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { checksumDocument, checksumKey, signingOf, UNSIGNED_RESTORE, type Signing } from "./checksum.ts";
import { backfillAttempted, guardDatabaseFiles, shipAfterLoss } from "./databaseFiles.ts";
import { createListingCache } from "./listingCache.ts";
import { applySegments, readVerified, SEGMENT_TARGET_BYTES, type Checks } from "./segmentReads.ts";
import { readSnapshot, type WalState } from "./snapshot.ts";
import { COPY_BACK, RESTART } from "./workerScripts.ts";
import { applySegment, FRAME_HEADER_SIZE, FrameScanner, frameSize, parseWalHeader, WAL_HEADER_SIZE, walHeaderChecksum, type WalChecksum, type WalHeader } from "./wal.ts";
import { emptyWalHeader } from "./walHeader.ts";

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
  /** The restore from a generation placed with `origin.json` that the start reported and that no `applied.json` acknowledges yet. */
  placedRestore?: PlacedRestore;
  /** Called once every `applied.json` of {@link ReplicationOptions.placedRestore} is written. */
  onAcknowledged?: () => void;
  /** The note, coded `empty-start`, that the health carries until the instance is closed because the start found nothing to restore. */
  startNote?: string;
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

export interface Point {
  generation: string;
  at: number;
  kind: "snapshot" | "wal";
  key: string;
}

export { REPLICATION_NOTE_CODES, type ReplicationNote, type ReplicationNoteCode } from "./noteCodes.ts";

export interface Status {
  generation: string | null;
  lineage: number;
  shippedFrames: number;
  lastSyncAt: number | null;
  lastSnapshotAt: number | null;
  lastCheckpointAt: number | null;
  walBytes: number;
  /** How many WAL segments the current generation has written or queued since its snapshot; 0 without a generation. */
  segmentsSinceSnapshot: number;
  pendingRestore: string | null;
}

/** A file next to a generation's snapshot under `<prefix>gen/<generation>/`: `origin.json`, `applied.json` or `sealed.json`. */
export type GenerationMarker = "origin" | "applied" | "sealed";

/** What one listing of `<prefix>gen/` shows: the restore points and, per generation, the marker files next to them. */
export interface ReplicaListing {
  points: Point[];
  markers: Map<string, Set<GenerationMarker>>;
  /** The size in bytes the store listed for each key of `points`. */
  sizes?: Map<string, number>;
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
   * removes the generations past retention; every other sync lists nothing and answers `pruned: 0`.
   */
  sync(): Promise<Result<{ generation: string; shippedBytes: number; frames: number; checkpointed: boolean; pruned: number }, BlobstoreError>>;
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
  snapshot(): Promise<Result<{ generation: string; bytes: number }, BlobstoreError>>;
  /** The restore points; a listing of this instance at most `LISTING_REUSE_MS` old, such as a sync's, answers while it wrote no snapshot or segment since. */
  points(): Promise<Result<Point[], BlobstoreError>>;
  prepareRestore(target: { generation?: string; at?: number }): Promise<Result<{ generation: string; at: number; file: string; restartRequired: true }, KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">>>;
  status(): Promise<Status>;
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

const pad = (n: number, w: number): string => String(n).padStart(w, "0");
const stamp = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
const unstamp = (s: string): number => Date.parse(s.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
const orderKey = (ms: number): string => ms.toString(16).padStart(12, "0");
const TIME_ONLY = /^\d{8}T\d{6}Z$/;

/** Whether a generation is named by its time alone, the way a 5.x release and a placement name it, without the order key this version appends. */
export function namedByTimeAlone(generation: string): boolean {
  return TIME_ONLY.test(generation);
}
const generationTime = (generation: string): number => {
  const order = /^[0-9a-f]{12}/.exec(generation.slice(17))?.[0];
  const time = unstamp(generation.slice(0, 16));
  return order === undefined ? time : Math.max(time, Number.parseInt(order, 16));
};
/** The time the snapshot of `generation` was taken, read from its name, in epoch milliseconds: the time a restore to a point in time compares with. */
export function snapshotTime(generation: string): number {
  const parts = /^([0-9a-f]{12})([0-9a-f]{12})/.exec(generation.slice(17));
  const time = unstamp(generation.slice(0, 16));
  if (!parts) return time;
  const order = Number.parseInt(parts[1] ?? "", 16);
  const taken = Number.parseInt(parts[2] ?? "", 16);
  return order >= time && order < time + 1000 && taken <= order ? taken : time;
}

/** The key of a marker file of `generation`. */
export function markerKey(prefix: string, generation: string, marker: GenerationMarker): string {
  return `${prefix}gen/${generation}/${marker}.json`;
}

/**
 * The generations a start must not restore from: named by their time alone, without `origin.json`, and sorting
 * after `newest`, the newest generation that is named with an order key or carries `origin.json`. Both are empty
 * when the replica holds no generation of either kind, as a replica written only by 5.x releases does.
 */
export function unplacedNewerGenerations(listing: ReplicaListing): { newest: string | null; generations: string[] } {
  const generations = [...new Set(listing.points.filter((p) => p.kind === "snapshot").map((p) => p.generation))].sort();
  const newest = generations.filter((g) => !TIME_ONLY.test(g) || listing.markers.get(g)?.has("origin") === true).at(-1) ?? null;
  return { newest, generations: newest === null ? [] : generations.filter((g) => g > newest) };
}

/** Reads a generation's `origin.json`: its content and `nonce`, null when the file holds none or is not JSON; `NOT_FOUND` when the file is missing. */
export async function readOrigin(blobs: Blobstore, prefix: string, generation: string): Promise<Result<{ content: string; nonce: string | null }, BlobstoreError | KestrelError<"NOT_FOUND">>> {
  const blob = await blobs.get(markerKey(prefix, generation, "origin"));
  if (isErr(blob)) return blob;
  if (blob.value === null) return err(failure("NOT_FOUND", `replication/sqlite: ${markerKey(prefix, generation, "origin")} is missing`));
  const content = new TextDecoder().decode(blob.value);
  try {
    const parsed: unknown = JSON.parse(content);
    return ok({ content, nonce: typeof parsed === "object" && parsed !== null && "nonce" in parsed && typeof parsed.nonce === "string" ? parsed.nonce : null });
  } catch {
    return ok({ content, nonce: null });
  }
}

/** Reads the `nonce` of a generation's `origin.json`: null when the file holds none or is not JSON, `NOT_FOUND` when the file is missing. */
export async function readOriginNonce(blobs: Blobstore, prefix: string, generation: string): Promise<Result<string | null, BlobstoreError | KestrelError<"NOT_FOUND">>> {
  const origin = await readOrigin(blobs, prefix, generation);
  return isErr(origin) ? origin : ok(origin.value.nonce);
}

function measuredBytes(file: string): number | null {
  try {
    return statSync(file, { throwIfNoEntry: false })?.size ?? null;
  } catch {
    return null;
  }
}

const SYNC_INTERVALS_BEHIND = 3;
const RETENTION_LISTING_MS = 5 * 60_000;
const SYNC_CALLS_KEPT = 5;
const SYNC_BEHIND_LOG = "replication/sqlite: no sync has succeeded for several sync intervals; changes since the last successful sync are lost if this disk is lost";
const SYNC_CAUGHT_UP_LOG = "replication/sqlite: syncs succeed again";

export function restoreMarker(file: string): string {
  return `${file}.restore`;
}

function databasePath(file: string): string {
  const absolute = resolve(file);
  return instanceLockFile(absolute)?.slice(0, -".instance-lock".length) ?? absolute;
}

/** Moves a database rebuilt by `prepareRestore` into place; `beforeSwap` runs before the old file is removed, while the restore can still be applied again. */
export function applyPendingRestore(file: string, beforeSwap: () => void = () => {}): boolean {
  const restored = restoreMarker(file);
  removeImage(partFile(restored));
  if (!existsSync(restored)) return false;
  beforeSwap();
  const target = databasePath(file);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(target + suffix, { force: true });
  try {
    renameSync(restored, target);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "EXDEV")) throw e;
    copyFileSync(restored, target);
    rmSync(restored);
  }
  return true;
}

export { checksumDocument, checksumKey, signingOf, UNSIGNED_RESTORE, verifyChecksum, type ChecksumError, type Signing } from "./checksum.ts";
export { LISTING_REUSE_MS } from "./listingCache.ts";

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
 * `TRANSIENT`, naming the image size and the directory and carrying `details.diskFull: true`; every other failed
 * write is thrown.
 */
export async function restoreFromBlobs(blobs: Blobstore, prefix: string, target: { generation?: string; at?: number }, outFile: string, listed?: readonly Point[], sizes?: ReadonlyMap<string, number>, options: RestoreOptions = {}): Promise<Result<RestoredReplica, KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">>> {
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
  const generation = target.generation ?? [...new Set(points.filter((p) => p.kind === "snapshot" && p.at <= until).map((p) => p.generation))].sort().at(-1);
  if (!generation) return err(failure("NOT_FOUND", "replication/sqlite: no snapshot before the requested point"));
  const snapshot = points.find((p) => p.generation === generation && p.kind === "snapshot");
  if (!snapshot) return err(failure("NOT_FOUND", `replication/sqlite: generation ${generation} has no snapshot`));
  const wal = points.filter((x) => x.generation === generation && x.kind === "wal").sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  let segments = wal;
  if (target.at !== undefined) {
    const later = wal.findIndex((x) => x.at > until);
    segments = later < 0 ? wal : wal.slice(0, later);
    const shown = new Set(segments.map((x) => segmentSeq(x.key)));
    const bound = later < 0 ? Math.max(-1, ...shown) + 1 : segmentSeq(wal[later]?.key ?? "");
    const missing: number[] = [];
    for (let seq = 0; seq < bound; seq++) if (!shown.has(seq)) missing.push(seq);
    if (missing.length > 0) return err(failure("NOT_FOUND", `replication/sqlite: generation ${generation} lacks WAL segment${missing.length > 1 ? "s" : ""} ${missing.join(", ")} up to ${new Date(until).toISOString()}, so its state at that time cannot be rebuilt`));
  }
  const checks: Checks = { acceptMissing: options.acceptMissingChecksums === true, signing: options.signing, unverified: [], unsigned: [] };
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
      image = applySegment(image, data);
      at = point.at;
    },
    checks,
  );
  if (isErr(applying)) return applying;
  mkdirSync(dirname(outFile), { recursive: true });
  const part = partFile(outFile);
  try {
    writeDurably(part, image);
    const verdict = checkImage(part);
    if (verdict !== "ok") {
      removeImage(part);
      return err(failure("TRANSIENT", `replication/sqlite: restored image of generation ${generation} (up to ${stamp(at)}) failed quick_check: ${verdict}`));
    }
    renameSync(part, outFile);
  } catch (e) {
    removeImage(part);
    if (isDiskFull(e)) return err(failure("TRANSIENT", `replication/sqlite: no space left to write the restored image of generation ${generation} (${image.byteLength} bytes) to ${dirname(outFile)}; free space there and restore again`, { details: { diskFull: true, bytes: image.byteLength, directory: dirname(outFile) }, cause: e }));
    throw e;
  }
  return ok({ generation, at, segments: applying.value.segments, bytes: snapshotBytes + applying.value.bytes, unverified: checks.unverified.sort(), unsigned: checks.unsigned.sort() });
}

const isDiskFull = (e: unknown): boolean => e instanceof Error && "code" in e && (e.code === "ENOSPC" || e.code === "EDQUOT");

const partFile = (file: string): string => `${file}.part`;

function removeImage(file: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
}

function writeDurably(file: string, data: Uint8Array): void {
  writeFileSync(file, data);
  const fd = openSync(file, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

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

const isMarker = (name: string | undefined): name is GenerationMarker => name === "origin" || name === "applied" || name === "sealed";

/** Lists `<prefix>gen/` once: every snapshot and WAL segment as a {@link Point}, and the marker files of each generation. */
export async function listReplica(blobs: Blobstore, prefix: string): Promise<Result<ReplicaListing, BlobstoreError>> {
  const list = await blobs.list(`${prefix}gen/`);
  if (isErr(list)) return list;
  const points: Point[] = [];
  const markers = new Map<string, Set<GenerationMarker>>();
  const sizes = new Map<string, number>();
  for (const info of list.value) {
    const m = /gen\/(\d{8}T\d{6}Z(?:-[0-9a-f]+)?)\/(snapshot\.db|wal\/(\d+)-(\d+)-([0-9TZ]+)\.wal|(origin|applied|sealed)\.json)$/.exec(info.key);
    if (!m) continue;
    const generation = m[1] ?? "";
    const marker = m[6];
    if (isMarker(marker)) markers.set(generation, (markers.get(generation) ?? new Set<GenerationMarker>()).add(marker));
    else {
      points.push(m[2] === "snapshot.db" ? { generation, at: snapshotTime(generation), kind: "snapshot", key: info.key } : { generation, at: unstamp(m[5] ?? ""), kind: "wal", key: info.key });
      sizes.set(info.key, info.size);
    }
  }
  points.sort((a, b) => a.generation.localeCompare(b.generation) || (a.kind === "snapshot" ? -1 : b.kind === "snapshot" ? 1 : a.key.localeCompare(b.key)));
  return ok({ points, markers, sizes });
}

/** How {@link listSealedReplica} waits for a listing that lags behind a seal. */
export interface SealedListingOptions {
  /** How many listings at most. Default 10. */
  attempts?: number;
  /** Milliseconds between two listings. Default 500. */
  delayMs?: number;
  /** Waits between two listings. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

async function readSealedSegments(blobs: Blobstore, prefix: string, generation: string): Promise<Result<number | null, BlobstoreError>> {
  const blob = await blobs.get(markerKey(prefix, generation, "sealed"));
  if (isErr(blob)) return blob;
  if (blob.value === null) return ok(null);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(blob.value));
    return ok(typeof parsed === "object" && parsed !== null && "segments" in parsed && Number.isSafeInteger(parsed.segments) && typeof parsed.segments === "number" && parsed.segments >= 0 ? parsed.segments : null);
  } catch {
    return ok(null);
  }
}

const segmentSeq = (key: string): number => Number(/\/wal\/\d+-(\d+)-[0-9TZ]+\.wal$/.exec(key)?.[1] ?? Number.NaN);

/**
 * Lists the replica, and lists it again, up to `attempts` listings, while the listing of the newest generation
 * with a snapshot lacks a WAL segment its `sealed.json` names or, without a seal, a sequence number below the
 * highest it shows, or while a generation named by its time alone that sorts after it shows `origin.json` but
 * no snapshot. The seal is read from the blobstore whether or not a listing shows it, once per generation, and
 * again when a later listing shows a seal the read did not find.
 * `missing` is how many of the sequence numbers `0` to `segments - 1` the last listing still lacks: 0 when it
 * shows them all or when the generation has no seal. `gaps` names the sequence numbers below the highest one the
 * last listing shows that it lacks, for a generation without a seal; empty with a seal. `withoutSnapshot` names the generations named by their
 * time alone after the newest one with a snapshot that the last listing shows with `origin.json` alone; a
 * generation named with an order key that shows `origin.json` alone is one whose process stopped while it
 * started it, and counts nowhere.
 */
export async function listSealedReplica(blobs: Blobstore, prefix: string, options: SealedListingOptions = {}): Promise<Result<{ listing: ReplicaListing; generation: string | null; segments: number | null; missing: number; gaps: number[]; withoutSnapshot: string[] }, BlobstoreError>> {
  const attempts = Math.max(1, options.attempts ?? 10);
  const delayMs = options.delayMs ?? 500;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const seals = new Map<string, number | null>();
  for (let attempt = 1; ; attempt++) {
    const listed = await listReplica(blobs, prefix);
    if (isErr(listed)) return listed;
    const listing = listed.value;
    const generation = [...new Set(listing.points.filter((p) => p.kind === "snapshot").map((p) => p.generation))].sort().at(-1) ?? null;
    let segments: number | null = null;
    if (generation !== null) {
      if (!seals.has(generation) || (seals.get(generation) === null && listing.markers.get(generation)?.has("sealed") === true)) {
        const read = await readSealedSegments(blobs, prefix, generation);
        if (isErr(read)) return read;
        seals.set(generation, read.value);
      }
      segments = seals.get(generation) ?? null;
    }
    const shown = new Set(listing.points.filter((p) => p.generation === generation && p.kind === "wal").map((p) => segmentSeq(p.key)));
    let missing = 0;
    for (let seq = 0; segments !== null && seq < segments; seq++) if (!shown.has(seq)) missing += 1;
    const gaps = segments === null ? Array.from({ length: Math.max(0, ...shown) }, (_, seq) => seq).filter((seq) => !shown.has(seq)) : [];
    const withSnapshot = new Set(listing.points.filter((p) => p.kind === "snapshot").map((p) => p.generation));
    const withoutSnapshot = [...listing.markers].filter(([g, markers]) => TIME_ONLY.test(g) && markers.has("origin") && !withSnapshot.has(g) && (generation === null || g > generation)).map(([g]) => g).sort();
    if ((missing === 0 && gaps.length === 0 && withoutSnapshot.length === 0) || attempt >= attempts) return ok({ listing, generation, segments, missing, gaps, withoutSnapshot });
    await sleep(delayMs);
  }
}

async function listPoints(blobs: Blobstore, prefix: string): Promise<Result<Point[], BlobstoreError>> {
  const listing = await listReplica(blobs, prefix);
  if (isErr(listing)) return listing;
  return ok(listing.value.points);
}

const READ_CHUNK_BYTES = 1024 * 1024;

interface WalCursor {
  headerBytes: Uint8Array;
  header: WalHeader;
  frame: number;
  checksum: WalChecksum;
}

type WalHead = Omit<WalCursor, "frame">;

function readHead(bytes: Uint8Array, length: number): WalHead | null {
  if (length < WAL_HEADER_SIZE) return null;
  const header = parseWalHeader(bytes);
  const checksum = walHeaderChecksum(bytes);
  return header && checksum ? { headerBytes: bytes.slice(0, WAL_HEADER_SIZE), header, checksum } : null;
}

const isBusy = (e: unknown): boolean => typeof e === "object" && e !== null && "errcode" in e && typeof e.errcode === "number" && (e.errcode & 0xff) === 5;

const CLOSED = failure("TRANSIENT", "replication/sqlite: the replication was closed while it read the snapshot");
const CLOSED_DURING_SYNC = failure("TRANSIENT", "replication/sqlite: the replication was closed while a sync was running");
const CLOSED_DURING_SEAL = failure("TRANSIENT", "replication/sqlite: the replication was closed while a seal was running");
const STOPPING = failure("TRANSIENT", "replication/sqlite: the process is stopping, so the snapshot was not taken; the generation before it stays current");

const COPY_BACK_ROUNDS = 4;
const COPY_BACK_BYTES = 8 * 1024 * 1024;

const chunkBytes = (header: WalHeader): number => Math.max(1, Math.floor(READ_CHUNK_BYTES / frameSize(header.pageSize))) * frameSize(header.pageSize);

const RUN = 1;
const CANCEL = 2;
const CHECKPOINTING = 1;
const RETURNED = 2;
const START_WAIT_MS = 50;
const START_POLL_MS = 0.05;

interface CopyBack {
  start(): void;
  cancel(): void;
  done: Promise<void>;
}

async function prepareCopyBack(file: string): Promise<CopyBack | null> {
  const attempted = await backfillAttempted(file);
  const signal = new Int32Array(new SharedArrayBuffer(8));
  let worker: Worker;
  try {
    worker = new Worker(COPY_BACK, { eval: true, workerData: { file, signal: signal.buffer }, execArgv: ["--disable-warning=ExperimentalWarning"] });
  } catch {
    await attempted?.release();
    return null;
  }
  const done = new Promise<void>((resolve) => {
    worker.once("error", () => resolve());
    worker.once("exit", () => resolve());
  }).then(() => attempted?.release());
  const wake = (command: number): boolean => {
    if (Atomics.compareExchange(signal, 0, 0, command) !== 0) return false;
    Atomics.notify(signal, 0);
    return true;
  };
  const copyBack: CopyBack = {
    start: () => {
      const before = attempted?.read() ?? null;
      if (!wake(RUN)) return;
      const deadline = performance.now() + START_WAIT_MS;
      for (let state = Atomics.load(signal, 1); state !== RETURNED && performance.now() < deadline; state = Atomics.load(signal, 1)) {
        if (state === CHECKPOINTING && (before === null || attempted?.read() !== before)) return;
        Atomics.wait(signal, 1, state, state === CHECKPOINTING ? START_POLL_MS : Math.max(0, deadline - performance.now()));
      }
    },
    cancel: () => {
      wake(CANCEL);
    },
    done,
  };
  return new Promise<CopyBack | null>((resolve) => {
    worker.once("message", () => resolve(copyBack));
    void done.then(() => resolve(null));
  });
}

const RESTART_RETRY_MS = 1000;
const RESTART_PROBE_MS = 0.5;

function restartOnWorker(file: string): { done: Promise<boolean>; cancel: () => void } {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const cancel = (): void => {
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  };
  let worker: Worker;
  try {
    worker = new Worker(RESTART, { eval: true, workerData: { file, signal: signal.buffer, ms: RESTART_RETRY_MS, probeMs: RESTART_PROBE_MS }, execArgv: ["--disable-warning=ExperimentalWarning"] });
  } catch {
    return { done: Promise.resolve(false), cancel };
  }
  const done = new Promise<boolean>((resolve) => {
    worker.once("message", (restarted: unknown) => resolve(restarted === true));
    worker.once("error", () => resolve(false));
    worker.once("exit", () => resolve(false));
  });
  return { done, cancel };
}

async function copyBackOnWorker(file: string): Promise<void> {
  const copyBack = await prepareCopyBack(file);
  if (copyBack === null) return;
  copyBack.start();
  await copyBack.done;
}

export function createReplicationSqlite(config: Config, store: Blobstore, now: () => number = Date.now, options: ReplicationOptions = {}): Replication {
  const listing = createListingCache(store, config.prefix, now, (counted) => listPoints(counted, config.prefix));
  const blobs = listing.blobs;
  const copyBackBytes = options.copyBackBytes ?? COPY_BACK_BYTES;
  if (Number.isNaN(copyBackBytes) || copyBackBytes < 0) throw new RangeError(`replication/sqlite: copyBackBytes is ${String(copyBackBytes)}, but has to be 0 or more`);
  mkdirSync(dirname(resolve(config.file)), { recursive: true });
  const file = databasePath(config.file);
  const walFile = `${file}-wal`;
  const staged = restoreMarker(resolve(config.file));
  const conn = new DatabaseSync(file);
  conn.exec("PRAGMA journal_mode = WAL");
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
  const dataVersion = (): number => boundaryCast<{ data_version: number }>(writeLock.prepare("PRAGMA data_version").get(), "host").data_version;
  const openedVersion = dataVersion();

  let generation: string | null = null;
  let lineage = 0;
  let cursor: WalCursor | null = null;
  let seq = 0;
  let lastSyncAt: number | null = null;
  let lastSyncError: string | null = null;
  let databaseBytes: number | null = null;
  let lag: { since: string; lastSyncAt: number | null } | null = null;
  const syncCalls: number[] = [];
  let lastSnapshotAt: number | null = null;
  let lastCheckpointAt: number | null = null;
  let restorePrepared = false;
  let closed = false;
  let stopping = false;
  let reading = false;
  let pending: Array<{ key: string; data: Uint8Array; contentType?: string }> = [];
  let orphan: { snapshot: string; origin: string | null } | null = null;
  const onStop = new Set<() => void>();
  const logger = options.logger ?? silentLogger;
  const guard = guardDatabaseFiles(file, logger);
  const versionField = (): { kestrelVersion?: string } => {
    const version = options.kestrelVersion?.();
    return version === undefined ? {} : { kestrelVersion: version };
  };
  const startedAt = now();
  const own = new Set<string>();
  let newestListed = 0;
  let known: Set<string> | null = options.listedBefore ? new Set(options.listedBefore.keys) : null;
  const since = options.listedBefore?.at ?? startedAt;
  let otherWriter: { key: string; seenAt: number } | null = null;
  let sealedAs: (Seal & { generation: string }) | null = null;
  let placedRestore = options.placedRestore ?? null;
  let handled = false;
  const unacknowledged: string[] = placedRestore ? [placedRestore.applied.generation] : [];

  const walBytes = (): number => (existsSync(walFile) ? statSync(walFile).size : 0);
  let settling = walBytes() >= config.checkpointBytes ? copyBackOnWorker(file) : null;
  void settling?.then(() => {
    settling = null;
  });
  let restarting: { cancel: () => void } | null = null;
  const walState = (): WalState => boundaryCast<WalState | undefined>(writeLock.prepare("PRAGMA wal_checkpoint(PASSIVE)").get(), "host") ?? { busy: 1, log: -1, checkpointed: -1 };
  const walContentBytes = (): number => {
    const { log } = walState();
    return log <= 0 ? 0 : WAL_HEADER_SIZE + log * frameSize(pageSize);
  };
  const segmentKey = (currentGeneration: string, at: number): string => `${config.prefix}gen/${currentGeneration}/wal/${pad(lineage, 6)}-${pad(seq, 6)}-${stamp(at)}.wal`;

  const continueFrom = (head: WalHead): WalCursor => {
    if (!cursor || cursor.header.salt1 !== head.header.salt1 || cursor.header.salt2 !== head.header.salt2) {
      lineage += 1;
      cursor = { ...head, frame: 0 };
    }
    return cursor;
  };

  const readCommittedSync = (locate: (head: WalHead) => WalCursor): { at: WalCursor; segment: Uint8Array; frames: number; checksum: WalChecksum } | null => {
    if (guard.lost() || !existsSync(walFile)) return null;
    const fd = openSync(walFile, "r");
    try {
      const headBytes = new Uint8Array(WAL_HEADER_SIZE);
      const head = readHead(headBytes, readSync(fd, headBytes, 0, WAL_HEADER_SIZE, 0));
      if (!head) return null;
      const at = locate(head);
      const size = frameSize(at.header.pageSize);
      const chunk = chunkBytes(at.header);
      const buffer = new Uint8Array(chunk);
      const scanner = new FrameScanner(at.header, at.checksum);
      for (let offset = WAL_HEADER_SIZE + at.frame * size; !scanner.stopped; ) {
        const read = readSync(fd, buffer, 0, chunk, offset);
        const whole = Math.floor(read / size) * size;
        scanner.push(buffer.subarray(0, whole));
        offset += whole;
        if (read < chunk) break;
      }
      return { at, ...scanner.takeSegment(at.headerBytes), checksum: scanner.checksum };
    } finally {
      closeSync(fd);
    }
  };

  const removeOrphan = async (): Promise<Result<void, BlobstoreError>> => {
    const left = orphan;
    if (left === null) return ok();
    const removed = await blobs.remove(left.snapshot);
    if (isErr(removed)) return err(failure("TRANSIENT", `replication/sqlite: ${left.snapshot}, the snapshot of an upload that failed, is still to be removed; no frames are shipped until it is, since a restore would pick its generation: ${removed.error.message}`));
    await blobs.remove(checksumKey(left.snapshot));
    if (left.origin !== null) await blobs.remove(left.origin);
    orphan = null;
    return ok();
  };

  const flushPending = async (): Promise<Result<void, BlobstoreError>> => {
    const cleared = await removeOrphan();
    if (isErr(cleared)) return cleared;
    for (let next = pending[0]; next !== undefined; next = pending[0]) {
      const put = await blobs.put(next.key, next.data, { contentType: next.contentType ?? "application/octet-stream" });
      if (isErr(put)) return put;
      pending.shift();
    }
    return ok();
  };

  const signing = signingOf(config);
  const sumOf = (key: string, data: Uint8Array): Uint8Array => checksumDocument(data, signing === undefined ? undefined : { signing, key });
  const putChecksum = (key: string, data: Uint8Array): Promise<Result<void, BlobstoreError>> => blobs.put(checksumKey(key), sumOf(key, data), { contentType: "application/json" });

  const observe = (listing: ReplicaListing): void => {
    for (const listed of new Set([...listing.points.map((p) => p.generation), ...listing.markers.keys()])) newestListed = Math.max(newestListed, generationTime(listed));
    known ??= new Set(listing.points.filter((p) => p.kind === "snapshot" || p.at <= since).map((p) => p.key));
    if (otherWriter !== null) return;
    const baseline = known;
    const found = listing.points.find((p) => !own.has(p.generation) && !baseline.has(p.key) && !(TIME_ONLY.test(p.generation) && listing.markers.get(p.generation)?.has("origin") === true) && (p.kind === "snapshot" || p.at > since));
    if (!found) return;
    otherWriter = { key: found.key, seenAt: now() };
    logWarn(logger, "replication/sqlite: another process writes to this replica; only one process may replicate a database to a prefix", { key: found.key, generation: found.generation });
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
  const takeSnapshot = async (listed?: ReplicaListing): Promise<Result<{ generation: string; bytes: number } | null, BlobstoreError>> => {
    if (guard.lost()) return err(loss.error());
    const cleared = await removeOrphan();
    if (isErr(cleared)) return cleared;
    if (listed) observe(listed);
    else {
      const listing = generation === null ? await listReplica(blobs, config.prefix) : await unlessStopped(listReplica(blobs, config.prefix));
      if (listing === "stopped") return ok(null);
      if (isErr(listing)) return listing;
      observe(listing.value);
    }
    restarting?.cancel();
    if (settling) await settling;
    if (closed) return ok(null);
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
      const read = await readSnapshot({ file, walFile, probe: walState, now, stopped: halted });
      if (guard.lost()) return err(loss.error());
      if (read === "stopped") return ok(null);
      if (read === "unsettled") return err(failure("TRANSIENT", "replication/sqlite: the WAL kept starting over while the snapshot read it; the next run tries again"));
      const { image, position, at } = read;
      snapshotOrder = Math.max(at, newestListed + 1, snapshotOrder + 1);
      const gen = `${stamp(snapshotOrder)}-${orderKey(snapshotOrder)}${orderKey(at)}${randomBytes(10).toString("hex")}`;
      own.add(gen);
      const originKey = placedRestore ? markerKey(config.prefix, gen, "origin") : null;
      if (placedRestore && originKey !== null) {
        const carried = await blobs.put(originKey, new TextEncoder().encode(placedRestore.origin), { contentType: "application/json" });
        if (isErr(carried)) return carried;
      }
      const snapshotKey = `${config.prefix}gen/${gen}/snapshot.db`;
      const summed = await putChecksum(snapshotKey, image);
      const put = isErr(summed) ? summed : await blobs.put(snapshotKey, image, { contentType: "application/vnd.sqlite3" });
      if (isErr(put)) {
        orphan = { snapshot: snapshotKey, origin: originKey };
        await removeOrphan();
        return put;
      }
      if (placedRestore) unacknowledged.push(gen);
      generation = gen;
      seq = 0;
      cursor = position === null ? null : { ...position };
      pending = [];
      lastSnapshotAt = at;
      return ok({ generation: gen, bytes: image.byteLength });
    } finally {
      copyBack?.cancel();
      reading = false;
      if (generation === null && holding && !closed) release();
    }
  };

  const shipNewFrames = async (): Promise<Result<{ bytes: number; frames: number }, BlobstoreError>> => {
    const currentGeneration = generation;
    if (currentGeneration === null) return ok({ bytes: 0, frames: 0 });
    const flushed = await flushPending();
    if (isErr(flushed)) return flushed;
    const handle = await guard.openWal(walFile);
    if (handle === null) return ok({ bytes: 0, frames: 0 });
    try {
      const headBytes = new Uint8Array(WAL_HEADER_SIZE);
      const head = readHead(headBytes, (await handle.read(headBytes, 0, WAL_HEADER_SIZE, 0)).bytesRead);
      if (!head) return ok({ bytes: 0, frames: 0 });
      let at = continueFrom(head);
      const size = frameSize(at.header.pageSize);
      const chunk = chunkBytes(at.header);
      const buffer = new Uint8Array(chunk);
      const scanner = new FrameScanner(at.header, at.checksum);
      let bytes = 0;
      let frames = 0;
      const emit = async (): Promise<Result<void, BlobstoreError>> => {
        if (scanner.committedFrames === 0) return ok();
        const checksum = scanner.checksum;
        const taken = scanner.takeSegment(at.headerBytes);
        const key = segmentKey(currentGeneration, now());
        const summed = await putChecksum(key, taken.segment);
        if (isErr(summed)) return summed;
        const put = await blobs.put(key, taken.segment, { contentType: "application/octet-stream" });
        if (isErr(put)) return put;
        seq += 1;
        at = { ...at, frame: at.frame + taken.frames, checksum };
        cursor = at;
        bytes += taken.segment.byteLength;
        frames += taken.frames;
        return ok();
      };
      for (let offset = WAL_HEADER_SIZE + at.frame * size; !scanner.stopped; ) {
        const { bytesRead } = await handle.read(buffer, 0, chunk, offset);
        const whole = Math.floor(bytesRead / size) * size;
        scanner.push(buffer.subarray(0, whole));
        offset += whole;
        if (scanner.committedBytes >= SEGMENT_TARGET_BYTES) {
          const emitted = await emit();
          if (isErr(emitted)) return emitted;
        }
        if (bytesRead < chunk) break;
      }
      const emitted = await emit();
      if (isErr(emitted)) return emitted;
      return ok({ bytes, frames });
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

  const keepTail = (currentGeneration: string, tail: ReturnType<typeof readCommittedSync>): { bytes: number; frames: number } => {
    if (!tail) return { bytes: 0, frames: 0 };
    if (tail.frames > 0) {
      const key = segmentKey(currentGeneration, now());
      pending.push({ key: checksumKey(key), data: sumOf(key, tail.segment), contentType: "application/json" }, { key, data: tail.segment });
      seq += 1;
    }
    cursor = { ...tail.at, frame: tail.at.frame + tail.frames, checksum: tail.checksum };
    return { bytes: tail.frames > 0 ? tail.segment.byteLength : 0, frames: tail.frames };
  };

  const copyBackDue = (): boolean => {
    const state = walState();
    const uncopied = state.busy !== 0 || state.log < 0 ? 0 : (state.log - Math.max(0, state.checkpointed)) * frameSize(pageSize);
    return uncopied > 0 && uncopied >= copyBackBytes;
  };

  const checkpoint = async (): Promise<Result<{ done: boolean; bytes: number; frames: number }, BlobstoreError>> => {
    const currentGeneration = generation;
    if (currentGeneration === null) return ok({ done: false, bytes: 0, frames: 0 });
    let bytes = 0;
    let frames = 0;
    const kept = (tail: ReturnType<typeof readCommittedSync>): void => {
      const added = keepTail(currentGeneration, tail);
      bytes += added.bytes;
      frames += added.frames;
    };
    const ended = async (done: boolean): Promise<Result<{ done: boolean; bytes: number; frames: number }, BlobstoreError>> => {
      if (done) lastCheckpointAt = now();
      const flushed = await flushPending();
      if (isErr(flushed)) return flushed;
      return ok({ done, bytes, frames });
    };
    for (let round = 0; round < COPY_BACK_ROUNDS && !stopping && !guard.lost() && copyBackDue(); round++) {
      const copyBack = await prepareCopyBack(file);
      if (closed) {
        copyBack?.cancel();
        return ok({ done: false, bytes, frames });
      }
      if (copyBack === null) break;
      try {
        if (stopping) return ended(false);
        const tail = underWriteLock(() => {
          const read = readCommittedSync(continueFrom);
          release();
          holdRead();
          copyBack.start();
          return read;
        });
        if (tail === "busy") return ended(false);
        kept(tail);
        await copyBack.done;
      } finally {
        copyBack.cancel();
      }
      if (closed) return ok({ done: false, bytes, frames });
    }
    if (stopping) return ended(false);
    const finished = underWriteLock(() => {
      const tail = readCommittedSync(continueFrom);
      release();
      try {
        const row = boundaryCast<WalState | undefined>(conn.prepare("PRAGMA wal_checkpoint(PASSIVE)").get(), "host");
        return { tail, done: row !== undefined && row.busy === 0 && row.log === row.checkpointed };
      } finally {
        holdRead();
      }
    });
    if (finished === "busy") return ended(false);
    kept(finished.tail);
    return ended(finished.done);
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
    const restarted = boundaryCast<WalState | undefined>(writeLock.prepare("PRAGMA wal_checkpoint(RESTART)").get(), "host");
    if (restarted?.busy === 0) {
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
      if (!reading && settling === null) checkpointBeforeGeneration();
      return;
    }
    if (queued > 0) return;
    if (walContentBytes() < config.checkpointBytes) return;
    exclusive(maintain).catch(() => undefined);
  }, options.checkIntervalMs ?? 1000);
  timer.unref();

  let retentionListedAt: number | null = null;
  const prune = async (): Promise<Result<number, BlobstoreError>> => {
    if (retentionListedAt !== null && now() - retentionListedAt < RETENTION_LISTING_MS) return ok(0);
    const mark = listing.mark();
    const list = await unlessStopped(listReplica(blobs, config.prefix));
    if (list === "stopped") return ok(0);
    if (isErr(list)) return list;
    retentionListedAt = mark.at;
    const removedPoints = new Set<string>();
    observe(list.value);
    const { points, markers } = list.value;
    const generations = [...new Set([...points.map((p) => p.generation), ...markers.keys()])].sort();
    const cutoff = now() - config.retentionSeconds * 1000;
    let removed = 0;
    for (const gen of generations.slice(0, -1)) {
      const newest = Math.max(unstamp(gen.slice(0, 16)), ...points.filter((p) => p.generation === gen).map((p) => p.at));
      const successorSnapshot = generations[generations.indexOf(gen) + 1];
      if (newest >= cutoff || successorSnapshot === undefined || unstamp(successorSnapshot.slice(0, 16)) > cutoff) continue;
      const objects = points.filter((x) => x.generation === gen).map((p) => p.key);
      const keys = [...objects, ...[...(markers.get(gen) ?? [])].map((marker) => markerKey(config.prefix, gen, marker))];
      for (const key of keys) {
        if (stopping) return ok(removed);
        const removedSum = objects.includes(key) ? await blobs.remove(checksumKey(key)) : ok();
        if (isErr(removedSum)) return removedSum;
        const removedOne = await blobs.remove(key);
        if (isErr(removedOne)) return removedOne;
        if (objects.includes(key)) removedPoints.add(key);
        removed += 1;
      }
    }
    listing.remember(points.filter((p) => !removedPoints.has(p.key)), mark, removedPoints.size);
    return ok(removed);
  };

  const acknowledge = async (): Promise<void> => {
    const placed = placedRestore;
    if (placed === null) return;
    const content = new TextEncoder().encode(JSON.stringify({ ...placed.applied, ...versionField() }));
    while (unacknowledged.length > 0) {
      const next = unacknowledged[0] ?? "";
      const put = await blobs.put(markerKey(config.prefix, next, "applied"), content, { contentType: "application/json" });
      if (isErr(put)) {
        logWarn(logger, "replication/sqlite: could not write applied.json for the reported restore; the next sync tries again", { generation: next, error: put.error.message });
        return;
      }
      unacknowledged.shift();
    }
    placedRestore = null;
    logger.info("replication/sqlite: acknowledged the reported restore from a generation placed with origin.json", { generation: placed.applied.generation, nonce: placed.applied.nonce });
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
    const key = segmentKey(current, now());
    const summed = await putChecksum(key, header);
    if (isErr(summed)) return summed;
    const put = await blobs.put(key, header, { contentType: "application/octet-stream" });
    if (isErr(put)) return put;
    seq += 1;
    firstSync = "done";
    return ok();
  };

  const runSync = async (run: { started: boolean }): Promise<Result<{ generation: string; shippedBytes: number; frames: number; checkpointed: boolean; pruned: number }, BlobstoreError>> => {
    run.started = true;
    if (guard.lost()) {
      await loss.save();
      return err(loss.error());
    }
    const acknowledging = placedRestore !== null && handled;
    const snapshotTaken = generation === null;
    if (generation === null) {
      const listing = await listReplica(blobs, config.prefix);
      if (isErr(listing)) return listing;
      const snap = await takeSnapshot(listing.value);
      if (isErr(snap)) return snap;
      if (snap.value === null) return err(CLOSED);
    }
    const t = now();
    const shipped = await shipNewFrames();
    if (isErr(shipped)) return shipped;
    const marked = await markFirstSync(snapshotTaken, shipped.value.frames);
    if (isErr(marked)) return marked;
    if (closed) return err(CLOSED_DURING_SYNC);
    let shippedBytes = shipped.value.bytes;
    let frames = shipped.value.frames;
    let checkpointed = false;
    const due = lastCheckpointAt === null ? t : t - lastCheckpointAt;
    if (!stopping && (walContentBytes() >= config.checkpointBytes || due >= config.checkpointSeconds * 1000)) {
      const result = await checkpoint();
      if (isErr(result)) return result;
      checkpointed = result.value.done;
      shippedBytes += result.value.bytes;
      frames += result.value.frames;
    }
    if (!stopping && lastSnapshotAt !== null && t - lastSnapshotAt >= config.snapshotSeconds * 1000) {
      const snap = await takeSnapshot();
      if (isErr(snap)) return snap;
    }
    const pruned = stopping ? ok(0) : await prune();
    if (isErr(pruned)) return pruned;
    if (acknowledging) await acknowledge();
    if (closed) return err(CLOSED_DURING_SYNC);
    lastSyncAt = t;
    if (config.databaseSizeNoteBytes !== undefined) databaseBytes = measuredBytes(file) ?? databaseBytes;
    watchSyncLag();
    if (generation === null) throw new Error("replication/sqlite: sync ended without a generation");
    return ok({ generation, shippedBytes, frames, checkpointed, pruned: pruned.value });
  };
  const sealNow = async (): Promise<Result<(Seal & { generation: string }) | null, BlobstoreError>> => {
    if (sealedAs !== null) return ok(sealedAs);
    if (closed) return err(CLOSED_DURING_SEAL);
    const lost = guard.lost();
    if (lost && generation === null) return err(failure("TRANSIENT", "replication/sqlite: this process has no snapshot in the replica yet"));
    if (lost && !guard.drained()) return err(failure("TRANSIENT", "replication/sqlite: a write of this process is still open"));
    const acknowledging = placedRestore !== null && handled;
    if (generation === null) {
      const cleared = await removeOrphan();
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
    const put = await blobs.put(markerKey(config.prefix, current, "sealed"), new TextEncoder().encode(JSON.stringify(seal)), { contentType: "application/json" });
    if (isErr(put)) return put;
    sealedAs = { generation: current, ...seal };
    if (acknowledging) await acknowledge();
    return ok(sealedAs);
  };

  const stageSealed = async (seal: Seal & { generation: string }): Promise<Result<void, BlobstoreError>> => {
    const listed = await listReplica(blobs, config.prefix);
    if (isErr(listed)) return listed;
    const shown = new Set(listed.value.points.filter((p) => p.generation === seal.generation && p.kind === "wal").map((p) => segmentSeq(p.key)));
    if (shown.size < seal.segments) return err(failure("TRANSIENT", "replication/sqlite: the listing does not show every segment of the sealed generation yet"));
    const restored = await restoreFromBlobs(blobs, config.prefix, { generation: seal.generation }, staged, listed.value.points, listed.value.sizes, { signing });
    if (isErr(restored)) return err(failure("TRANSIENT", `replication/sqlite: could not stage the sealed generation next to the database: ${restored.error.message}`, { cause: restored.error }));
    restorePrepared = true;
    return ok();
  };

  const loss = shipAfterLoss(guard, file, staged, logger, async () => {
    if (guard.own.saved) return sealNow();
    sealedAs = null;
    const sealed = await sealNow();
    if (isErr(sealed) || sealed.value === null) return sealed;
    const kept = await stageSealed(sealed.value);
    return isErr(kept) ? kept : sealed;
  });

  let current: { run: { started: boolean }; result: ReturnType<typeof runSync> } | null = null;
  let followUp: ReturnType<typeof runSync> | null = null;
  const startSync = (): ReturnType<typeof runSync> => {
    const run = { started: false };
    const result = exclusive(() => runSync(run))
      .then(
        (outcome) => {
          lastSyncError = isErr(outcome) ? outcome.error.message : null;
          watchSyncLag();
          return outcome;
        },
        (cause: unknown) => {
          lastSyncError = cause instanceof Error ? cause.message : String(cause);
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
      logWarn(logger, SYNC_BEHIND_LOG, { since: lag.since, lastSyncError });
      return;
    }
    if (lastSyncAt === lag.lastSyncAt || syncBehind() !== null) return;
    logger.info(SYNC_CAUGHT_UP_LOG, { since: lag.since });
    lag = null;
  }

  const syncBehind = (): string | null => {
    if (syncCalls.length < 2) return null;
    let interval = 0;
    for (let i = 1; i < syncCalls.length; i++) interval = Math.max(interval, (syncCalls[i] ?? 0) - (syncCalls[i - 1] ?? 0));
    const since = lastSyncAt ?? startedAt;
    if (interval <= 0 || now() - since < SYNC_INTERVALS_BEHIND * interval) return null;
    const parts = [lastSyncAt === null ? `replication/sqlite: no sync has succeeded since this process started at ${new Date(since).toISOString()}` : `replication/sqlite: no sync has succeeded since ${new Date(since).toISOString()}`, `syncs are called about every ${Math.round(interval / 1000)} s`];
    if (current?.run.started === true) parts.push("a sync is still running");
    if (lastSyncError !== null) parts.push(`the last one failed: ${lastSyncError}`);
    parts.push("a start on a fresh disk restores the replica as of the last successful sync");
    return parts.join("; ");
  };

  function notes(): ReplicationNote[] {
    const found: ReplicationNote[] = [];
    const lost = loss.report();
    if (lost !== null) found.push({ code: "wal-lost", text: lost });
    const unchecked = guard.checkFailure();
    if (unchecked !== null) found.push({ code: "files-check-failed", text: unchecked });
    if (restorePrepared) found.push({ code: "restore-prepared", text: "replication/sqlite: a restore is prepared; restart the process on this disk to apply it (a new instance on an empty disk never sees it)" });
    if (options.startNote !== undefined) found.push({ code: "empty-start", text: options.startNote });
    const behind = syncBehind();
    if (behind !== null) found.push({ code: "sync-behind", text: behind });
    if (otherWriter !== null) found.push({ code: "other-writer", text: `replication/sqlite: another process writes to this replica (${otherWriter.key}, seen ${new Date(otherWriter.seenAt).toISOString()}); stop it, then run replication.snapshot here so the next restore starts from this process's data` });
    if (config.databaseSizeNoteBytes !== undefined && databaseBytes !== null && databaseBytes > config.databaseSizeNoteBytes) found.push({ code: "database-size", text: `replication/sqlite: the database is ${databaseBytes} bytes, above databaseSizeNoteBytes (${config.databaseSizeNoteBytes}); every snapshot holds a full copy in memory` });
    return found;
  }

  return {
    sync() {
      syncCalls.push(now());
      if (syncCalls.length > SYNC_CALLS_KEPT) syncCalls.shift();
      if (current && !current.run.started) return current.result;
      if (followUp) return followUp;
      if (!current) return startSync();
      const next = current.result.catch(() => undefined).then(() => {
        followUp = null;
        return startSync();
      });
      followUp = next;
      return next;
    },
    snapshot: () =>
      exclusive(async (): Promise<Result<{ generation: string; bytes: number }, BlobstoreError>> => {
        const shipped = await shipNewFrames();
        if (isErr(shipped)) return shipped;
        const snap = await takeSnapshot();
        if (isErr(snap)) return snap;
        return snap.value === null ? err(closed ? CLOSED : STOPPING) : ok(snap.value);
      }),
    seal: () => exclusive(() => (guard.lost() ? loss.save() : sealNow())),
    points: listing.points,
    prepareRestore: (target) =>
      exclusive(async () => {
        const shipped = await shipNewFrames();
        if (isErr(shipped)) return shipped;
        const out = staged;
        const result = await restoreFromBlobs(blobs, config.prefix, target, out, undefined, undefined, { signing });
        if (!isErr(result) && result.value.unsigned.length > 0) logWarn(logger, UNSIGNED_RESTORE, { generation: result.value.generation, unsigned: result.value.unsigned.length });
        if (isErr(result)) return result;
        restorePrepared = true;
        return ok({ generation: result.value.generation, at: result.value.at, file: out, restartRequired: true as const });
      }),
    async status() {
      return { generation, lineage, shippedFrames: cursor?.frame ?? 0, lastSyncAt, lastSnapshotAt, lastCheckpointAt, walBytes: walBytes(), segmentsSinceSnapshot: seq, pendingRestore: existsSync(staged) ? staged : null };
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
      guard.close();
      conn.close();
      writeLock.close();
    },
  };
}

export { FRAME_HEADER_SIZE };
