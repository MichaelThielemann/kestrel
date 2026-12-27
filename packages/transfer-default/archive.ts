import { createHash, randomUUID } from "node:crypto";
import { Zip, ZipDeflate, ZipPassThrough, type ZipInputFile } from "fflate";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Part } from "./source.ts";

/** A finished archive: its parts in the blobstore, in order, its size and its sha256 digest. */
export interface WrittenArchive {
  parts: Part[];
  size: number;
  sha256: string;
}

/** One member being written: its bytes are pushed in order, then it is ended; the digest and size count the uncompressed bytes. */
export interface MemberWriter {
  push(chunk: Uint8Array): Promise<Result<void, KestrelError>>;
  end(): Promise<Result<{ sha256: string; bytes: number }, KestrelError>>;
}

/**
 * Writes a ZIP archive member by member into blobs of `partBytes` under `prefix`, compressing while it writes, so that
 * no more than one part and the chunk being pushed are held in memory. JSON members are deflated; media files are
 * stored as they are.
 */
export function createArchiveWriter(blobs: Blobstore, prefix: string, partBytes: number) {
  const hash = createHash("sha256");
  const parts: Part[] = [];
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let size = 0;
  let broken: Error | null = null;
  const zip = new Zip((error, data) => {
    if (error !== null) {
      broken = error;
      return;
    }
    hash.update(data);
    size += data.length;
    buffered.push(data);
    bufferedBytes += data.length;
  });

  const take = (length: number): Uint8Array => {
    const out = new Uint8Array(length);
    let at = 0;
    const rest: Uint8Array[] = [];
    for (const chunk of buffered) {
      if (at >= length) {
        rest.push(chunk);
        continue;
      }
      const used = Math.min(chunk.length, length - at);
      out.set(chunk.subarray(0, used), at);
      at += used;
      if (used < chunk.length) rest.push(chunk.subarray(used));
    }
    buffered = rest;
    bufferedBytes -= length;
    return out;
  };

  const flush = async (all: boolean): Promise<Result<void, KestrelError>> => {
    if (broken !== null)
      return err(
        failure(
          "INTERNAL",
          "transfer/default: compressing the archive of an export failed, so its file was not written",
          { cause: broken },
        ),
      );
    while (bufferedBytes >= partBytes || (all && bufferedBytes > 0)) {
      const data = take(Math.min(partBytes, bufferedBytes));
      const key = `${prefix}${parts.length}-${randomUUID()}`;
      const stored = await blobs.put(key, data);
      if (isErr(stored)) return stored;
      parts.push({ key, size: data.length });
    }
    return ok(undefined);
  };

  return {
    /** Opens the member `name`; the previous member must be ended first. */
    member(name: string, compress: boolean): MemberWriter {
      const file: ZipInputFile & { push(chunk: Uint8Array, final?: boolean): void } = compress
        ? new ZipDeflate(name, { level: 6 })
        : new ZipPassThrough(name);
      const digest = createHash("sha256");
      let bytes = 0;
      zip.add(file);
      return {
        async push(chunk) {
          digest.update(chunk);
          bytes += chunk.length;
          file.push(chunk, false);
          return flush(false);
        },
        async end() {
          file.push(new Uint8Array(0), true);
          const flushed = await flush(false);
          return isErr(flushed) ? flushed : ok({ sha256: digest.digest("hex"), bytes });
        },
      };
    },

    /** Writes the central directory and the last part. */
    async finish(): Promise<Result<WrittenArchive, KestrelError>> {
      zip.end();
      const flushed = await flush(true);
      return isErr(flushed) ? flushed : ok({ parts, size, sha256: hash.digest("hex") });
    },

    /** The parts written so far, for removal when the archive is abandoned. */
    written(): readonly Part[] {
      return parts;
    },
  };
}

/** The writer {@link createArchiveWriter} builds. */
export type ArchiveWriter = ReturnType<typeof createArchiveWriter>;
