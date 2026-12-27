import { closeSync, openSync, readSync } from "node:fs";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { customFailure, STATUS_OF, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, ok, type Result } from "@michaelthielemann/kestrel/result";
import {
  FrameScanner,
  frameSize,
  parseWalHeader,
  WAL_HEADER_SIZE,
  walHeaderChecksum,
  type WalChecksum,
  type WalHeader,
} from "./wal.ts";
import type { CommittedLog, WalIndexFault } from "./walIndex.ts";

/** The index of a write-ahead log. */
export interface WalIndexReader {
  /** The path of the `-shm` file, for the cause of a failure. */
  file: string;
  /** How far the log is committed, or why the index does not tell, as for a moment while a writer updates it. */
  read: () => CommittedLog | WalIndexFault;
}

/** Positional reads of a write-ahead log. */
export interface WalReader {
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

/** A place in the WAL: the header of its lineage, how many frames from its start, and the checksum after the last of them. */
export interface WalPosition {
  /** The 32 bytes of the WAL header. */
  headerBytes: Uint8Array;
  /** The parsed WAL header. */
  header: WalHeader;
  /** How many frames, counted from the start of the WAL. */
  frame: number;
  /** The running checksum after the last of those frames. */
  checksum: WalChecksum;
}

/** The start of a WAL. */
export type WalHead = Omit<WalPosition, "frame">;

/** The committed frames after a position. */
export interface LogTail {
  /** Where they start. */
  at: WalPosition;
  /** How many there are. */
  frames: number;
  /** The checksum after the last of them. */
  checksum: WalChecksum;
}

/** The committed frames after a position, read as one segment. */
export interface CommittedTail {
  /** Where they start. */
  at: WalPosition;
  /** The WAL header followed by the frames. */
  segment: Uint8Array;
  /** How many there are. */
  frames: number;
  /** The checksum after the last of them. */
  checksum: WalChecksum;
}

const READ_CHUNK_BYTES = 1024 * 1024;
const INDEX_ATTEMPTS = 20;
const INDEX_RETRY_MS = 5;
const DIVERGED_STATUS = 500;

const NOT_IN_THE_REPLICA =
  "so neither changes nor snapshots reach the replica, and a start on an empty disk loses the missing changes";
const OTHER_LOG = "it belongs to another log than the -wal file";

/** The failure of a database without the WAL index `file`: only the index tells which frames of the log are committed. */
export function indexMissing(file: string): KestrelError<"TRANSIENT"> {
  return customFailure(
    "TRANSIENT",
    STATUS_OF.TRANSIENT,
    `replication/sqlite: the database has no -shm file, which tells how far the write-ahead log is committed, ${NOT_IN_THE_REPLICA}`,
    {
      retryable: false,
      details: { reason: "wal-index-missing" },
      cause: new Error(`${file} does not exist`),
      hint: "put the database on a local disk, where SQLite can keep a write-ahead log",
    },
  );
}

/** The failure of a WAL index whose header does not become valid, with the reason of the last read. */
export function indexInvalid(file: string, fault: WalIndexFault | typeof OTHER_LOG): KestrelError<"TRANSIENT"> {
  return customFailure(
    "TRANSIENT",
    STATUS_OF.TRANSIENT,
    `replication/sqlite: the header of the -shm file, which tells how far the write-ahead log is committed, is not valid, ${NOT_IN_THE_REPLICA}`,
    {
      retryable: true,
      details: { reason: "wal-index-invalid" },
      cause: new Error(`${file}: ${fault}`),
      hint: "read or save something in the app, which makes SQLite rebuild it; keep other programs away from the database files",
    },
  );
}

/** What the log says when the write-ahead log does not go on after `shipped`, the position the replica holds. */
export function diverged(shipped: WalPosition | null): KestrelError<"REPLICA_DIVERGED"> {
  return customFailure(
    "REPLICA_DIVERGED",
    DIVERGED_STATUS,
    "replication/sqlite: the write-ahead log does not go on where the replica ends: a change in the replica was rolled back, or another program rewrote the log; a new generation starts, and the one before can hold changes the database never had or fail its check",
    {
      cause: new Error(`the log has no committed frame ${shipped?.frame ?? 0} with the checksum the replica ends with`),
      hint: "restore from the new generation, or to a point in time well before this line",
    },
  );
}

/** The start of the WAL `bytes` begins with; null when it is short, torn or no WAL. */
export function headOf(bytes: Uint8Array): WalHead | null {
  const header = parseWalHeader(bytes);
  const checksum = walHeaderChecksum(bytes);
  return header && checksum ? { headerBytes: bytes.slice(0, WAL_HEADER_SIZE), header, checksum } : null;
}

/** Whether two salt pairs are the same, so that both belong to one WAL between two starts. */
export function sameLog(a: { salt1: number; salt2: number }, b: { salt1: number; salt2: number }): boolean {
  return a.salt1 === b.salt1 && a.salt2 === b.salt2;
}

/** Whether two checksums are the same. */
export function sameChecksum(a: WalChecksum, b: WalChecksum): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/**
 * Finds what is committed after `position`. Read `committed` before `head`. `"nothing"` when there is no committed
 * frame, `"moved"` when the log started over between the two reads, and `"diverged"` when less is committed than
 * `position` holds, so that it holds a commit that was rolled back.
 */
export function tailAfter(
  position: WalPosition | null,
  committed: CommittedLog,
  head: WalHead | null,
): LogTail | "nothing" | "moved" | "diverged" {
  if (position !== null && sameLog(position.header, committed) && committed.frames < position.frame) return "diverged";
  if (committed.frames === 0) return "nothing";
  if (head === null || !sameLog(head.header, committed)) return "moved";
  const at = position !== null && sameLog(position.header, head.header) ? position : { ...head, frame: 0 };
  return { at, frames: committed.frames - at.frame, checksum: committed.checksum };
}

/** Reads a {@link LogTail} in chunks: read what `next()` asks for into `buffer` and pass the length to `add`, until `next()` answers null. */
export class TailReader {
  /** What `next()` asks to read goes here. */
  readonly buffer: Uint8Array;
  /** Collects the frames read. */
  readonly scanner: FrameScanner;
  private readonly tail: LogTail;
  private readonly size: number;
  private read = 0;
  private short = false;

  constructor(tail: LogTail) {
    this.tail = tail;
    this.size = frameSize(tail.at.header.pageSize);
    this.buffer = new Uint8Array(
      Math.max(1, Math.min(tail.frames, Math.floor(READ_CHUNK_BYTES / this.size))) * this.size,
    );
    this.scanner = new FrameScanner(tail.at.header, tail.at.checksum);
  }

  /** The next bytes to read from the log; null at the end of the tail, or once the log does not go on from its start. */
  next(): { length: number; position: number } | null {
    const left = this.tail.frames - this.read;
    if (left <= 0 || this.short || this.scanner.stopped) return null;
    return {
      length: Math.min(this.buffer.byteLength, left * this.size),
      position: WAL_HEADER_SIZE + (this.tail.at.frame + this.read) * this.size,
    };
  }

  /** Takes the `bytesRead` bytes the last read put into `buffer`. */
  add(bytesRead: number): void {
    const wanted = this.next()?.length ?? 0;
    const whole = Math.floor(bytesRead / this.size);
    this.scanner.push(this.buffer.subarray(0, whole * this.size));
    this.read += whole;
    this.short = bytesRead < wanted;
  }

  /** True once the frames read reach the end of the tail; false after the last read means that the log does not continue the position the tail starts at. */
  complete(): boolean {
    return this.read === this.tail.frames && sameChecksum(this.scanner.checksum, this.tail.checksum);
  }
}

/**
 * Looks for the committed frames after `position` in `wal`. Tries again for a moment while a writer updates the index
 * or the log starts over, and answers {@link indexInvalid} when that does not end.
 */
export async function findTail(
  position: WalPosition | null,
  index: WalIndexReader,
  wal: WalReader,
): Promise<Result<LogTail | "nothing" | "diverged", KestrelError<"TRANSIENT">>> {
  try {
    let fault: WalIndexFault | typeof OTHER_LOG = OTHER_LOG;
    for (let attempt = 0; attempt < INDEX_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, INDEX_RETRY_MS));
      const committed = index.read();
      fault = typeof committed === "string" ? committed : OTHER_LOG;
      if (typeof committed === "string") continue;
      const head = new Uint8Array(WAL_HEADER_SIZE);
      const { bytesRead } = await wal.read(head, 0, head.byteLength, 0);
      const tail = tailAfter(position, committed, headOf(head.subarray(0, bytesRead)));
      if (tail !== "moved") return ok(tail);
    }
    return err(indexInvalid(index.file, fault));
  } catch (cause) {
    return err(storageFailure(`replication/sqlite: could not read the write-ahead log, ${NOT_IN_THE_REPLICA}`, cause));
  }
}

/** Reads the committed frames after `position` at once. Call it while the write lock is held, so that nothing moves; {@link indexInvalid} when the index does not fit even so. */
export function readTail(
  position: WalPosition | null,
  index: WalIndexReader,
  walFile: string,
): Result<CommittedTail | "nothing" | "diverged", KestrelError<"TRANSIENT">> {
  const committed = index.read();
  if (typeof committed === "string") return err(indexInvalid(index.file, committed));
  const fd = openSync(walFile, "r");
  try {
    const head = new Uint8Array(WAL_HEADER_SIZE);
    const tail = tailAfter(position, committed, headOf(head.subarray(0, readSync(fd, head, 0, head.byteLength, 0))));
    if (tail === "moved") return err(indexInvalid(index.file, OTHER_LOG));
    if (typeof tail === "string") return ok(tail);
    const reader = new TailReader(tail);
    for (let wanted = reader.next(); wanted !== null; wanted = reader.next())
      reader.add(readSync(fd, reader.buffer, 0, wanted.length, wanted.position));
    return ok(
      reader.complete()
        ? { at: tail.at, ...reader.scanner.takeSegment(tail.at.headerBytes), checksum: reader.scanner.checksum }
        : "diverged",
    );
  } finally {
    closeSync(fd);
  }
}
