import { err, failure, ok } from "../errors.ts";
import type { BlobInfo, Blobstore } from "../blobstore.ts";

/** An in-memory `blobstore@1` for tests: stores a copy of the bytes, reports sizes in bytes, lists the keys with a prefix sorted by key, and answers `NOT_FOUND` when `move` has no source. */
export function createFakeBlobstore(): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
    async put(key, data) {
      blobs.set(key, new Uint8Array(data));
      return ok(undefined);
    },
    async get(key) {
      const data = blobs.get(key);
      return ok(data === undefined ? null : new Uint8Array(data));
    },
    async remove(key) {
      blobs.delete(key);
      return ok(undefined);
    },
    async move(from, to) {
      const data = blobs.get(from);
      if (data === undefined) return err(failure("NOT_FOUND", `blobstore/fake: ${JSON.stringify(from)} not found`));
      blobs.delete(from);
      blobs.set(to, data);
      return ok(undefined);
    },
    async list(prefix) {
      const infos: BlobInfo[] = [];
      for (const [key, data] of blobs) if (key.startsWith(prefix)) infos.push({ key, size: data.byteLength });
      return ok(infos.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)));
    },
  };
}
