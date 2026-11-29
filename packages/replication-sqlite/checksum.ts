import { createHash } from "node:crypto";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";

/** The key of the checksum of a snapshot or WAL segment: `<key>.sha256`, which no listing of the replica reads as a snapshot or a segment. It holds `{ "sha256": <hex>, "size": <bytes> }`. */
export function checksumKey(key: string): string {
  return `${key}.sha256`;
}

/** The content of the checksum of `data`. */
export function checksumDocument(data: Uint8Array): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ sha256: createHash("sha256").update(data).digest("hex"), size: data.byteLength }));
}

function readChecksum(data: Uint8Array): { sha256: string; size: number } | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(data));
    if (typeof parsed !== "object" || parsed === null || !("sha256" in parsed) || !("size" in parsed)) return null;
    return typeof parsed.sha256 === "string" && typeof parsed.size === "number" ? { sha256: parsed.sha256, size: parsed.size } : null;
  } catch {
    return null;
  }
}

type Comparison = { kind: "match" | "missing" | "unreadable" } | { kind: "mismatch"; expected: { sha256: string; size: number }; actual: string };

async function compare(blobs: Blobstore, key: string, data: Uint8Array): Promise<Result<Comparison, BlobstoreError>> {
  const stored = await blobs.get(checksumKey(key));
  if (isErr(stored)) return stored;
  if (stored.value === null) return ok({ kind: "missing" });
  const expected = readChecksum(stored.value);
  if (expected === null) return ok({ kind: "unreadable" });
  const actual = createHash("sha256").update(data).digest("hex");
  return ok(expected.sha256 === actual && expected.size === data.byteLength ? { kind: "match" } : { kind: "mismatch", expected, actual });
}

/** The errors of {@link verifyChecksum}: `CONFLICT` for an object that does not match its checksum, `TRANSIENT` for one that changed while it was read, or a failed read. */
export type ChecksumError = KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">;

/**
 * Compares `data`, read from `key`, with the checksum stored next to it: `true` when they match, `false` when there is
 * no checksum, as for an object an older release wrote. A checksum that differs or cannot be read is read again
 * together with the object: when the second reads match, or show no checksum, the object changed while it was read
 * and the answer is `TRANSIENT`; otherwise it is `CONFLICT`. Both name the two keys and carry `details.checksumKey`.
 */
export async function verifyChecksum(blobs: Blobstore, key: string, data: Uint8Array): Promise<Result<boolean, ChecksumError>> {
  const first = await compare(blobs, key, data);
  if (isErr(first)) return first;
  if (first.value.kind === "match") return ok(true);
  if (first.value.kind === "missing") return ok(false);
  const sumKey = checksumKey(key);
  const details = { key, checksumKey: sumKey };
  const again = await blobs.get(key);
  if (isErr(again)) return again;
  const second = again.value === null ? null : await compare(blobs, key, again.value);
  if (second !== null && isErr(second)) return second;
  if (second === null || second.value.kind === "match" || second.value.kind === "missing") return err(failure("TRANSIENT", `replication/sqlite: ${key} or its checksum ${sumKey} changed while it was read; restore again`, { details }));
  const remedy = `restore another generation or point in time, or remove ${sumKey} to use ${key} without a check`;
  const found = second.value;
  if (found.kind !== "mismatch") return err(failure("CONFLICT", `replication/sqlite: ${sumKey}, the checksum of ${key}, cannot be read, so it is not restored; ${remedy}`, { details }));
  return err(failure("CONFLICT", `replication/sqlite: ${key} does not match its checksum ${sumKey} (${again.value?.byteLength ?? 0} bytes with sha256 ${found.actual}, expected ${found.expected.size} bytes with sha256 ${found.expected.sha256}): the object is damaged or its upload was cut off, so it is not restored; ${remedy}`, { details }));
}
