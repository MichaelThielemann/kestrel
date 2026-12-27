import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr } from "@michaelthielemann/kestrel/result";
import { UPLOAD_AGAIN_HINT } from "./hints.ts";
import type { ByteSource } from "./zip.ts";

/** The failure for a stored part that is gone (`bytes` `null`) or not the size it was written with. */
export function brokenPart(
  what: string,
  bytes: Uint8Array | null,
  size: number,
  effect: string,
  hint: string,
): KestrelError {
  const found =
    bytes === null ? "is missing from the blobstore" : `has ${bytes.length} instead of ${size} bytes in the blobstore`;
  return failure("TRANSIENT", `transfer/default: ${what} ${found}, so ${effect}`, {
    details: { reason: "part-missing" },
    hint,
  });
}

/** One stored part of an upload, in order. */
export interface Part {
  key: string;
  size: number;
}

/** The parts of an upload read as one sequence of bytes, holding at most one part in memory besides the bytes asked for. */
export function partSource(blobs: Blobstore, parts: readonly Part[]): ByteSource {
  const starts: number[] = [];
  let size = 0;
  for (const part of parts) {
    starts.push(size);
    size += part.size;
  }
  let cached: { index: number; bytes: Uint8Array } | null = null;
  return {
    size,
    async read(offset, length) {
      if (offset < 0 || length < 0 || offset + length > size)
        return {
          ok: false,
          error: failure(
            "INTERNAL",
            `transfer/default: read past the end of the upload (${offset}+${length} of ${size})`,
          ),
        };
      const out = new Uint8Array(length);
      let written = 0;
      for (let index = 0; index < parts.length && written < length; index++) {
        const start = starts[index] ?? 0;
        const part = parts[index];
        if (part === undefined || start + part.size <= offset + written) continue;
        if (cached?.index !== index) {
          const got = await blobs.get(part.key);
          if (isErr(got)) return { ok: false, error: got.error };
          if (got.value === null || got.value.length !== part.size)
            return {
              ok: false,
              error: brokenPart(
                `part ${index} of the upload`,
                got.value,
                part.size,
                "the file cannot be read",
                UPLOAD_AGAIN_HINT,
              ),
            };
          cached = { index, bytes: got.value };
        }
        const from = offset + written - start;
        const take = Math.min(part.size - from, length - written);
        out.set(cached.bytes.subarray(from, from + take), written);
        written += take;
      }
      return { ok: true, bytes: out };
    },
  };
}
