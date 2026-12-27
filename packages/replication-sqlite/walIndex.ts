import { endianness } from "node:os";
import { walChecksum, type WalChecksum } from "./wal.ts";

const COPY_BYTES = 48;
const COPY_CHECKSUM = 40;
const INITIALIZED = 12;
const FRAMES = 16;
const FRAME_CHECKSUM = 24;
const SALTS = 32;

/** The bytes at the start of a `-shm` file that hold the two copies of the header of the WAL index. */
export const WAL_INDEX_HEADER_SIZE = 2 * COPY_BYTES;

/**
 * How far SQLite committed the write-ahead log. The log file alone does not tell: a commit that fails after its
 * frames were written, for example because the `-shm` file could not grow on a full disk, is rolled back and leaves
 * them in the file, whole and with valid checksums, until a later write replaces them.
 */
export interface CommittedLog {
  /** How many frames from the start of the log are committed; 0 also once the log started over. */
  frames: number;
  /** The running checksum after the last of them; without meaning while `frames` is 0. */
  checksum: WalChecksum;
  /** The first salt of the log they are in, as in its header. */
  salt1: number;
  /** The second salt of the log they are in. */
  salt2: number;
}

/** Why the header of a WAL index does not tell how far the log is committed. */
export type WalIndexFault =
  | "it is shorter than its header"
  | "it was never set up"
  | "the two copies of its header differ"
  | "the checksum of its header does not fit";

/**
 * Reads the header of the WAL index, as SQLite does: only when both copies are the same and their checksum fits.
 * Otherwise answers why not, which is the case for a moment while a writer updates them.
 */
export function parseWalIndex(bytes: Uint8Array): CommittedLog | WalIndexFault {
  if (bytes.byteLength < WAL_INDEX_HEADER_SIZE) return "it is shorter than its header";
  for (let i = 0; i < COPY_BYTES; i++)
    if (bytes[i] !== bytes[COPY_BYTES + i]) return "the two copies of its header differ";
  if (bytes[INITIALIZED] === 0) return "it was never set up";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = endianness() === "LE";
  const sum = walChecksum(little ? 0 : 1, bytes.subarray(0, COPY_CHECKSUM), [0, 0]);
  if (sum[0] !== view.getUint32(COPY_CHECKSUM, little) || sum[1] !== view.getUint32(COPY_CHECKSUM + 4, little))
    return "the checksum of its header does not fit";
  return {
    frames: view.getUint32(FRAMES, little),
    checksum: [view.getUint32(FRAME_CHECKSUM, little), view.getUint32(FRAME_CHECKSUM + 4, little)],
    salt1: view.getUint32(SALTS),
    salt2: view.getUint32(SALTS + 4),
  };
}
