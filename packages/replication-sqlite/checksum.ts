import { createHash } from "node:crypto";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { failure } from "@michaelthielemann/kestrel/errors";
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

/**
 * Compares `data`, read from `key`, with the checksum stored next to it: `true` when they match, `false` when there is
 * no checksum, as for an object an older release wrote. A checksum that differs or cannot be read is answered with
 * `TRANSIENT`, naming both keys and carrying `details.checksumKey`.
 */
export async function verifyChecksum(blobs: Blobstore, key: string, data: Uint8Array): Promise<Result<boolean, BlobstoreError>> {
  const sumKey = checksumKey(key);
  const stored = await blobs.get(sumKey);
  if (isErr(stored)) return stored;
  if (stored.value === null) return ok(false);
  const expected = readChecksum(stored.value);
  const remedy = `restore another generation or point in time, or remove ${sumKey} to use ${key} without a check`;
  if (expected === null) return err(failure("TRANSIENT", `replication/sqlite: ${sumKey}, the checksum of ${key}, cannot be read, so it is not restored; ${remedy}`, { details: { key, checksumKey: sumKey } }));
  const actual = createHash("sha256").update(data).digest("hex");
  if (expected.sha256 === actual && expected.size === data.byteLength) return ok(true);
  return err(failure("TRANSIENT", `replication/sqlite: ${key} does not match its checksum ${sumKey} (${data.byteLength} bytes with sha256 ${actual}, expected ${expected.size} bytes with sha256 ${expected.sha256}): the object is damaged or its upload was cut off, so it is not restored; ${remedy}`, { details: { key, checksumKey: sumKey } }));
}
