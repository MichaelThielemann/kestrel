import { open, type FileHandle } from "node:fs/promises";
import { openDatabaseFile } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { headOf, sameChecksum, type WalHead, type WalPosition } from "./logTail.ts";
import {
  FRAME_HEADER_SIZE,
  frameSize,
  parseFrameHeader,
  WAL_HEADER_SIZE,
  walChecksum,
  type WalChecksum,
} from "./wal.ts";
import type { CommittedLog, WalIndexFault } from "./walIndex.ts";

/** The answer of `PRAGMA wal_checkpoint(PASSIVE)`. */
export interface WalState {
  /** 1 when another connection held the checkpoint lock, or, for a blocking checkpoint, when it could not finish. */
  busy: number;
  /** How many frames the WAL holds, -1 when unknown. */
  log: number;
  /** How many of them are copied back into the database file, -1 when unknown. */
  checkpointed: number;
}

/** What {@link readSnapshot} reads from and reports to. */
export interface SnapshotSource {
  /** The database file. */
  file: string;
  /** Its WAL file. */
  walFile: string;
  /** Runs a passive checkpoint on a connection without a transaction, while the module's read transaction holds the WAL. */
  probe(): WalState;
  /** Reads how far the WAL is committed, or why its index does not tell, as for a moment while a writer updates it. */
  committed(): CommittedLog | WalIndexFault;
  /** The current time; read right after the probe the snapshot is taken at. */
  now(): number;
  /** True once the snapshot is to end without an image. */
  stopped(): boolean;
}

/** A snapshot image, the WAL position it holds every frame up to, and when it was taken. */
export interface SnapshotRead {
  /** The database file with every committed WAL frame up to `position` applied. */
  image: Uint8Array;
  /** The WAL position the image holds every frame up to; null when there is no valid WAL header. */
  position: WalPosition | null;
  /** When the WAL was probed, in epoch milliseconds. */
  at: number;
}

const CHUNK_BYTES = 1024 * 1024;
const ATTEMPTS = 10;
const BUSY_ATTEMPTS = 3;
const RETRY_MS = 20;

const u32 = (d: Uint8Array, at: number): number => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(at);

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Uint8Array | null> {
  const bytes = new Uint8Array(length);
  const { bytesRead } = await handle.read(bytes, 0, length, position);
  return bytesRead === length ? bytes : null;
}

async function openExisting(path: string): Promise<FileHandle | null> {
  try {
    return await open(path, "r");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return null;
    throw cause;
  }
}

async function frameAt(
  wal: FileHandle,
  head: WalHead,
  frame: number,
): Promise<{ commitSize: number; checksum: WalChecksum } | null> {
  const bytes = await readAt(wal, WAL_HEADER_SIZE + (frame - 1) * frameSize(head.header.pageSize), FRAME_HEADER_SIZE);
  if (bytes === null) return null;
  const info = parseFrameHeader(bytes, 0);
  if (info.salt1 !== head.header.salt1 || info.salt2 !== head.header.salt2) return null;
  return { commitSize: info.commitSize, checksum: [u32(bytes, 16), u32(bytes, 20)] };
}

async function copyFile(
  db: FileHandle,
  image: Uint8Array,
  bytes: number,
  source: SnapshotSource,
): Promise<"done" | "stopped" | "moved"> {
  for (let offset = 0; offset < bytes; offset += CHUNK_BYTES) {
    const length = Math.min(CHUNK_BYTES, bytes - offset);
    const { bytesRead } = await db.read(image, offset, length, offset);
    if (bytesRead < length) return "moved";
    if (source.stopped()) return "stopped";
  }
  return "done";
}

async function readImage(
  source: SnapshotSource,
  db: FileHandle,
  wal: FileHandle | null,
  attempt: number,
): Promise<SnapshotRead | "stopped" | "moved" | WalIndexFault> {
  const before = wal ? await readAt(wal, 0, WAL_HEADER_SIZE) : null;
  if (source.stopped()) return "stopped";
  const state = source.probe();
  const probed = state.busy === 0 && state.log >= 0;
  if (!probed && attempt < BUSY_ATTEMPTS) return "moved";
  const committed = source.committed();
  const at = source.now();
  if (typeof committed === "string") return committed;
  const { frames } = committed;
  const head = before === null ? null : headOf(before);
  if (frames === 0) {
    if (!sameBytes(before, wal ? await readAt(wal, 0, WAL_HEADER_SIZE) : null)) return "moved";
    const size = (await db.stat()).size;
    const image = new Uint8Array(size);
    const copied = await copyFile(db, image, size, source);
    if (copied !== "done") return copied;
    return { image, position: head ? { ...head, frame: 0 } : null, at };
  }
  if (wal === null || head === null) return "moved";
  const { pageSize, magic } = head.header;
  const size = frameSize(pageSize);
  const last = await frameAt(wal, head, frames);
  if (last === null || last.commitSize === 0) return "moved";
  let from = probed ? Math.min(Math.max(state.checkpointed, 0), frames) : 0;
  let base = from > 0 ? await frameAt(wal, head, from) : null;
  if (base === null || base.commitSize === 0) {
    from = 0;
    base = null;
  }
  if (!sameBytes(before, await readAt(wal, 0, WAL_HEADER_SIZE))) return "moved";
  const fileSize = (await db.stat()).size;
  if (base !== null && fileSize < base.commitSize * pageSize) {
    from = 0;
    base = null;
  }
  const finalLength = last.commitSize * pageSize;
  const image = new Uint8Array(finalLength);
  let length = base === null ? fileSize : base.commitSize * pageSize;
  const copied = await copyFile(db, image, Math.min(fileSize, length, finalLength), source);
  if (copied !== "done") return copied;
  let running: WalChecksum = base === null ? head.checksum : base.checksum;
  const perChunk = Math.max(1, Math.floor(CHUNK_BYTES / size));
  const chunk = new Uint8Array(perChunk * size);
  const view = new DataView(chunk.buffer);
  for (let frame = from; frame < frames;) {
    const count = Math.min(perChunk, frames - frame);
    const bytes = count * size;
    const { bytesRead } = await wal.read(chunk, 0, bytes, WAL_HEADER_SIZE + frame * size);
    if (bytesRead < bytes) return "moved";
    for (let offset = 0; offset < bytes; offset += size) {
      const info = parseFrameHeader(chunk, offset);
      running = walChecksum(
        magic,
        chunk.subarray(offset + FRAME_HEADER_SIZE, offset + size),
        walChecksum(magic, chunk.subarray(offset, offset + 8), running),
      );
      if (
        info.salt1 !== head.header.salt1 ||
        info.salt2 !== head.header.salt2 ||
        running[0] !== view.getUint32(offset + 16) ||
        running[1] !== view.getUint32(offset + 20)
      )
        return "moved";
      const to = (info.pageNumber - 1) * pageSize;
      if (info.pageNumber >= 1 && to + pageSize <= finalLength)
        image.set(chunk.subarray(offset + FRAME_HEADER_SIZE, offset + size), to);
      if (info.commitSize > 0) {
        const committed = info.commitSize * pageSize;
        if (committed < length) image.fill(0, committed, Math.min(length, finalLength));
        length = committed;
      }
    }
    frame += count;
    if (source.stopped()) return "stopped";
  }
  if (!sameChecksum(running, last.checksum)) return "moved";
  if (from < frames && !sameBytes(before, await readAt(wal, 0, WAL_HEADER_SIZE))) return "moved";
  return { image, position: { ...head, frame: frames, checksum: last.checksum }, at };
}

/**
 * Reads a snapshot of the database while the caller's read transaction holds the WAL, without blocking the event
 * loop on more than one chunk of 1 MiB at a time and with one buffer of the image's size. The WAL index tells how
 * many frames are committed and a passive checkpoint how many of them are copied back into the database file; the image is
 * the database file up to the size after the last copied frame, with the frames after it applied, which is what
 * the whole file with every committed frame applied holds. When another connection still holds the checkpoint lock
 * at the fourth try, every committed frame, from the first, is applied to the whole database file instead. Answers `"stopped"` once `source.stopped()` is true,
 * `"unsettled"` when the WAL kept starting over while it was read, and the fault of the WAL index when the last try
 * could not read from it how far the WAL is committed.
 */
export async function readSnapshot(
  source: SnapshotSource,
): Promise<SnapshotRead | "stopped" | "unsettled" | WalIndexFault> {
  let last: "moved" | WalIndexFault = "moved";
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (source.stopped()) return "stopped";
    const db = await openDatabaseFile(source.file);
    if (db === null) throw new Error(`replication/sqlite: ${source.file} is missing`);
    let read: Awaited<ReturnType<typeof readImage>>;
    try {
      const wal = await openExisting(source.walFile);
      try {
        read = await readImage(source, db.handle, wal, attempt);
      } finally {
        await wal?.close();
      }
    } finally {
      await db.release();
    }
    if (typeof read !== "string" || read === "stopped") return read;
    last = read;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
  return last === "moved" ? "unsettled" : last;
}
