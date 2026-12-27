import type { Err } from "@michaelthielemann/kestrel/result";
import type { BlobInfo, Blobstore, BlobstoreError } from "../blobstore.ts";
import { err, failure, ok } from "../errors.ts";
import { storageFailure } from "../helpers/storage-reason.ts";

/** An in-memory `blobstore@1` whose IO a test can make fail. */
export interface FakeBlobstore extends Blobstore {
  /** Makes every call answer the failure a store answers for `cause`, until `recover`. Nothing is stored or removed meanwhile. */
  failWith(cause: unknown): void;
  /** Lets every call succeed again, on the blobs stored before the failure. */
  recover(): void;
}

/** An in-memory `blobstore@1` for tests: stores a copy of the bytes, reports sizes in bytes, lists the keys with a prefix sorted by key, and answers `NOT_FOUND` when `move` has no source. */
export function createFakeBlobstore(): FakeBlobstore {
  const blobs = new Map<string, Uint8Array>();
  let failing: { cause: unknown } | undefined;
  const failed = (
    action: "write" | "read" | "remove" | "move" | "list",
    key: string,
  ): Err<BlobstoreError> | undefined =>
    failing === undefined
      ? undefined
      : err(
          storageFailure(
            `blobstore/fake: could not ${action} the ${action === "list" ? "files" : "file"}`,
            failing.cause,
            { call: `${action} ${JSON.stringify(key)}` },
          ),
        );
  return {
    failWith(cause) {
      failing = { cause };
    },
    recover() {
      failing = undefined;
    },
    async put(key, data) {
      const refused = failed("write", key);
      if (refused !== undefined) return refused;
      blobs.set(key, new Uint8Array(data));
      return ok(undefined);
    },
    async get(key) {
      const refused = failed("read", key);
      if (refused !== undefined) return refused;
      const data = blobs.get(key);
      return ok(data === undefined ? null : new Uint8Array(data));
    },
    async remove(key) {
      const refused = failed("remove", key);
      if (refused !== undefined) return refused;
      blobs.delete(key);
      return ok(undefined);
    },
    async move(from, to) {
      const refused = failed("move", from);
      if (refused !== undefined) return refused;
      const data = blobs.get(from);
      if (data === undefined)
        return err(
          failure("NOT_FOUND", "blobstore/fake: the file to move was not found", {
            cause: new Error(`move ${JSON.stringify(from)}`),
          }),
        );
      blobs.delete(from);
      blobs.set(to, data);
      return ok(undefined);
    },
    async list(prefix) {
      const refused = failed("list", prefix);
      if (refused !== undefined) return refused;
      const infos: BlobInfo[] = [];
      for (const [key, data] of blobs) if (key.startsWith(prefix)) infos.push({ key, size: data.byteLength });
      return ok(infos.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)));
    },
  };
}
