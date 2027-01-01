import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { customFailure, failure, STATUS_OF, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { verifyChecksum, type ChecksumError, type Signing } from "./checksum.ts";
import type { Point } from "./listing.ts";

/** The size a WAL segment is cut at, and the size a read reserves for a segment whose listing shows none. */
export const SEGMENT_TARGET_BYTES = 4 * 1024 * 1024;

const RESTORE_PARALLEL_READS = 8;
const RESTORE_PRELOAD_BYTES = 64 * 1024 * 1024;

type SegmentFault = { error: KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT"> } | { thrown: unknown };

interface SegmentRead {
  point: Point;
  reserved: number;
  data: Uint8Array | null;
  fault: SegmentFault | null;
  settled: Promise<void>;
}

/** What a restore checks every object against, and the keys of those it let through without a checksum or signature. */
export type Checks = { acceptMissing: boolean; signing: Signing | undefined; unverified: string[]; unsigned: string[] };

/** Reads `key` and compares it with its checksum under `checks`; `null` when the object is missing. */
export async function readVerified(
  blobs: Blobstore,
  key: string,
  checks: Checks,
): Promise<Result<Uint8Array | null, ChecksumError>> {
  const blob = await blobs.get(key);
  if (isErr(blob) || blob.value === null) return blob;
  const verified = await verifyChecksum(blobs, key, blob.value, {
    acceptMissing: checks.acceptMissing,
    signing: checks.signing,
    onUnsigned: (unsigned) => checks.unsigned.push(unsigned),
  });
  if (isErr(verified)) return verified;
  if (!verified.value) checks.unverified.push(key);
  return blob;
}

/** Reads `segments` with at most 8 reads at once and hands them to `apply` in key order, see `restoreFromBlobs`. */
export async function applySegments(
  blobs: Blobstore,
  segments: readonly Point[],
  sizes: ReadonlyMap<string, number> | undefined,
  apply: (point: Point, data: Uint8Array) => void,
  checks: Checks,
): Promise<Result<{ segments: number; bytes: number }, KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">>> {
  const reads: SegmentRead[] = [];
  let applied = 0;
  let running = 0;
  let reserved = 0;
  let bytes = 0;
  let halted = false;
  const pump = (): void => {
    while (!halted && reads.length < segments.length && running < RESTORE_PARALLEL_READS) {
      const point = segments[reads.length];
      if (point === undefined) return;
      const reserve = sizes?.get(point.key) ?? SEGMENT_TARGET_BYTES;
      if (reads.length > applied && reserved + reserve > RESTORE_PRELOAD_BYTES) return;
      const read: SegmentRead = { point, reserved: reserve, data: null, fault: null, settled: Promise.resolve() };
      reads.push(read);
      running += 1;
      reserved += reserve;
      const finish = (): void => {
        running -= 1;
        if (read.fault !== null) halted = true;
        pump();
      };
      read.settled = readVerified(blobs, point.key, checks).then(
        (segment) => {
          if (isErr(segment)) read.fault = { error: segment.error };
          else if (segment.value === null)
            read.fault = { error: failure("NOT_FOUND", `replication/sqlite: segment ${point.key} is missing`) };
          else {
            read.data = segment.value;
            reserved += segment.value.byteLength - read.reserved;
            read.reserved = segment.value.byteLength;
          }
          finish();
        },
        (thrown: unknown) => {
          read.fault = { thrown };
          finish();
        },
      );
    }
  };
  try {
    while (applied < segments.length && !halted) {
      pump();
      const head = reads[applied];
      if (head === undefined) break;
      await head.settled;
      if (head.data === null) break;
      apply(head.point, head.data);
      bytes += head.data.byteLength;
      reserved -= head.reserved;
      head.data = null;
      applied += 1;
    }
  } finally {
    halted = true;
    await Promise.all(reads.map((read) => read.settled));
  }
  const failed = reads.find((read) => read.fault !== null)?.fault;
  if (failed === undefined || failed === null) return ok({ segments: applied, bytes });
  if ("thrown" in failed) throw failed.thrown;
  return err(failed.error);
}

/** The failure of a database rebuilt from `generation` up to `upTo` that SQLite finds damaged; `verdict` is what `quick_check` answered. */
export function damagedImage(generation: string, upTo: string, verdict: string): KestrelError<"TRANSIENT"> {
  return customFailure(
    "TRANSIENT",
    STATUS_OF.TRANSIENT,
    `replication/sqlite: the database rebuilt from generation ${generation} up to ${upTo} fails SQLite's quick_check, so nothing was restored: the replica holds a change the database rolled back, as 6.x shipped it after a full disk, or damaged pages`,
    {
      retryable: false,
      details: { reason: "restored-image-damaged" },
      cause: new Error(`quick_check: ${verdict}`),
      hint: "go back to a time before the damage, which loses what was saved after it: kestrel restore --at <time>, restoreFromBlobs with at, or a backup",
    },
  );
}
