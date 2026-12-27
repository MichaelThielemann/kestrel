import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";

const gunzipAsync = promisify(gunzip);

const ENCODE_CHARS = 1 << 18;
const HASH_SLICE_BYTES = 1 << 20;

export function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function sha256(body: Uint8Array | string): string {
  return createHash("sha256").update(body).digest("hex");
}

export async function sha256InSlices(body: Uint8Array): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < body.byteLength; offset += HASH_SLICE_BYTES) {
    if (offset > 0) await nextTurn();
    hash.update(body.subarray(offset, offset + HASH_SLICE_BYTES));
  }
  return hash.digest("hex");
}

/** A stored file and its sha256 (hex), with `unpack` the content of a gzip file; `null` when there is none or it cannot be unpacked. */
export async function readHashed(
  blobs: Blobstore,
  key: string,
  unpack: boolean,
): Promise<Result<{ body: Uint8Array; hash: string } | null, KestrelError>> {
  const stored = await blobs.get(key);
  if (isErr(stored)) return stored.error.code === "NOT_FOUND" ? ok(null) : stored;
  if (stored.value === null) return ok(null);
  try {
    const body = unpack ? await gunzipAsync(stored.value) : stored.value;
    return ok({ body, hash: await sha256InSlices(body) });
  } catch {
    return ok(null);
  }
}

/** The hash {@link readHashed} answers. */
export async function hashOfStored(
  blobs: Blobstore,
  key: string,
  unpack: boolean,
): Promise<Result<string | null, KestrelError>> {
  const read = await readHashed(blobs, key, unpack);
  return isErr(read) ? read : ok(read.value?.hash ?? null);
}

export async function joined(parts: readonly Uint8Array[]): Promise<Uint8Array> {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    if (offset > 0) await nextTurn();
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The encoded bytes of a text given in pieces and their sha256 (hex), with a turn of the event loop between slices; `null` once `stopping` answers true. */
export async function encodePieces(
  pieces: Iterable<string>,
  stopping: () => boolean,
): Promise<{ parts: Uint8Array[]; hash: string } | null> {
  const encoder = new TextEncoder();
  const hash = createHash("sha256");
  const parts: Uint8Array[] = [];
  let pending: string[] = [];
  let pendingChars = 0;
  const flush = (): void => {
    const part = encoder.encode(pending.join(""));
    hash.update(part);
    parts.push(part);
    pending = [];
    pendingChars = 0;
  };
  for (const piece of pieces) {
    if (pendingChars >= ENCODE_CHARS) {
      flush();
      await nextTurn();
      if (stopping()) return null;
    }
    pending.push(piece);
    pendingChars += piece.length;
  }
  flush();
  return { parts, hash: hash.digest("hex") };
}
