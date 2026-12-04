import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { failure } from "@michaelthielemann/kestrel/errors";
import { isErr } from "@michaelthielemann/kestrel/result";
import type { ByteSource } from "./zip.ts";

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
      if (offset < 0 || length < 0 || offset + length > size) return { ok: false, error: failure("INTERNAL", `transfer/default: read past the end of the upload (${offset}+${length} of ${size})`) };
      const out = new Uint8Array(length);
      let written = 0;
      for (let index = 0; index < parts.length && written < length; index++) {
        const start = starts[index] ?? 0;
        const part = parts[index];
        if (part === undefined || start + part.size <= offset + written) continue;
        if (cached?.index !== index) {
          const got = await blobs.get(part.key);
          if (isErr(got)) return { ok: false, error: got.error };
          if (got.value === null || got.value.length !== part.size) return { ok: false, error: failure("TRANSIENT", "transfer/default: an upload part is missing from the blobstore") };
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
