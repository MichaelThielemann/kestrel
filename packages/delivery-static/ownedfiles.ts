import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { copyKeyOf, gzipBytes } from "./compress.ts";
import { encodePieces, hashOfStored, joined } from "./encoding.ts";

const KEPT_VERSIONS = 4;

/** A content an owned file has, or may have after a write that was cut off: its sha256 (hex), and what the writer noted about whose entries it holds. */
export interface OwnedFileVersion {
  hash: string;
  owners: string;
}

/** What this module may have stored in one owned file, the newest first; more than one while a write is under way or was cut off. */
export type OwnedFileRecord = readonly OwnedFileVersion[];

/** What this module stored per file name, kept across restarts. */
export interface OwnedFileRecords {
  names(): Promise<Result<string[], KestrelError>>;
  read(name: string): Promise<Result<OwnedFileRecord, KestrelError>>;
  write(name: string, record: OwnedFileRecord): Promise<Result<void, KestrelError>>;
}

export interface OwnedFilesConfig {
  /** The keys of the files start with it. */
  directory: string;
  contentType: string;
  /** Writes a gzip copy `<name>.gz` next to every file. */
  precompress: boolean;
}

export interface OwnedFilesDeps {
  blobs: Blobstore;
  records: OwnedFileRecords;
  /** Runs before the first gzip copy is written; a failure keeps the copy from being written. */
  copiesReady?: (() => Promise<Result<void, KestrelError>>) | undefined;
  stopping(): boolean;
}

/** Files one export writes under a directory: it overwrites them, and removes one only while the file holds what it wrote. */
export interface OwnedFiles {
  keyOf(name: string): string;
  /** Runs one after another whatever is given the same `lane`. */
  locked<T>(run: () => Promise<T>, lane?: string): Promise<T>;
  /** The version this process knows the file to have, `undefined` while it has to read the file to tell. */
  held(name: string): OwnedFileVersion | undefined;
  hold(name: string, version: OwnedFileVersion): void;
  release(name: string): void;
  record(name: string): Promise<Result<OwnedFileRecord, KestrelError>>;
  /** Writes the file and its gzip copy unless both are known to hold this content; the copy is never older than the file. */
  put(name: string, pieces: Iterable<string>, owners: string): Promise<Result<{ stored: boolean; bytes: number }, KestrelError>>;
  /** Whether the gzip copy is there; always `true` without `precompress`. */
  hasCopy(name: string): Promise<Result<boolean, KestrelError>>;
  /** Removes the gzip copy while its content is one of `record`. */
  removeOwnCopy(name: string, record: OwnedFileRecord): Promise<Result<void, KestrelError>>;
  /** Removes the file and its copy, each while its content is one this module recorded, and forgets the file. */
  removeOwned(name: string): Promise<Result<void, KestrelError>>;
  /** `removeOwned` for every recorded file that is not `kept`; once it succeeded, a later call does nothing. */
  removeOthers(kept: (name: string) => boolean): Promise<Result<void, KestrelError>>;
}

/** The answer of an export that ends because the process does. */
export function stoppedFailure(): KestrelError<"TRANSIENT"> {
  return failure("TRANSIENT", "delivery/static: the process is stopping, the export runs again after the restart");
}

export function createOwnedFiles(config: OwnedFilesConfig, deps: OwnedFilesDeps): OwnedFiles {
  const { blobs, records } = deps;
  const known = new Map<string, OwnedFileVersion>();
  const lanes = new Map<string, Promise<void>>();
  let othersGone = false;
  const keyOf = (name: string): string => `${config.directory}${name}`;

  const locked: OwnedFiles["locked"] = (run, lane = "") => {
    const result = (lanes.get(lane) ?? Promise.resolve()).then(run);
    lanes.set(
      lane,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  };

  const storedHashes = async (key: string): Promise<Result<Array<string | null>, KestrelError>> => {
    const file = await hashOfStored(blobs, key, false);
    if (isErr(file)) return file;
    const copy = await hashOfStored(blobs, copyKeyOf(key), true);
    return isErr(copy) ? copy : ok([file.value, copy.value]);
  };

  const removeIfOwn = async (key: string, unpack: boolean, record: OwnedFileRecord): Promise<Result<void, KestrelError>> => {
    const hash = await hashOfStored(blobs, key, unpack);
    if (isErr(hash)) return hash;
    return record.some((version) => version.hash === hash.value) ? blobs.remove(key) : ok();
  };

  const put: OwnedFiles["put"] = async (name, pieces, owners) => {
    const encoded = await encodePieces(pieces, () => deps.stopping());
    if (encoded === null) return err(stoppedFailure());
    const { hash } = encoded;
    const bytes = encoded.parts.reduce((sum, part) => sum + part.byteLength, 0);
    const recorded = await records.read(name);
    if (isErr(recorded)) return recorded;
    const [last, ...older] = recorded.value;
    const before = known.get(name);
    known.delete(name);
    const version: OwnedFileVersion = { hash, owners };
    const settle = async (): Promise<Result<void, KestrelError>> => {
      const settled = await records.write(name, [version]);
      if (!isErr(settled)) known.set(name, version);
      return settled;
    };
    if (before?.hash === hash && last?.hash === hash && older.length === 0) {
      if (last.owners !== owners) {
        const settled = await settle();
        return isErr(settled) ? settled : ok({ stored: false, bytes });
      }
      known.set(name, before);
      return ok({ stored: false, bytes });
    }
    const body = await joined(encoded.parts);
    const packed = config.precompress ? await gzipBytes(body) : null;
    if (packed !== null) {
      const ready = await deps.copiesReady?.();
      if (ready !== undefined && isErr(ready)) return ready;
    }
    const key = keyOf(name);
    let others: OwnedFileRecord = recorded.value.filter((other) => other.hash !== hash);
    if (others.length >= KEPT_VERSIONS) {
      const current = await storedHashes(key);
      if (isErr(current)) return current;
      others = others.filter((other) => current.value.includes(other.hash));
    }
    const noted = await records.write(name, [version, ...others]);
    if (isErr(noted)) return noted;
    const copyGone = await blobs.remove(copyKeyOf(key));
    if (isErr(copyGone)) return copyGone;
    const stored = await blobs.put(key, body, { contentType: config.contentType });
    if (isErr(stored)) return stored;
    if (packed !== null) {
      const copied = await blobs.put(copyKeyOf(key), packed, { contentType: "application/gzip" });
      if (isErr(copied)) {
        await blobs.remove(copyKeyOf(key));
        return copied;
      }
    }
    const settled = await settle();
    return isErr(settled) ? settled : ok({ stored: true, bytes });
  };

  const hasCopy: OwnedFiles["hasCopy"] = async (name) => {
    if (!config.precompress) return ok(true);
    const key = copyKeyOf(keyOf(name));
    const listed = await blobs.list(key);
    return isErr(listed) ? listed : ok(listed.value.some((file) => file.key === key));
  };

  const removeOwnCopy: OwnedFiles["removeOwnCopy"] = (name, record) => removeIfOwn(copyKeyOf(keyOf(name)), true, record);

  const removeOwned: OwnedFiles["removeOwned"] = async (name) => {
    const record = await records.read(name);
    if (isErr(record)) return record;
    if (record.value.length === 0) return ok();
    known.delete(name);
    const copyGone = await removeOwnCopy(name, record.value);
    if (isErr(copyGone)) return copyGone;
    const fileGone = await removeIfOwn(keyOf(name), false, record.value);
    if (isErr(fileGone)) return fileGone;
    return records.write(name, []);
  };

  const removeOthers: OwnedFiles["removeOthers"] = async (kept) => {
    if (othersGone) return ok();
    const recorded = await records.names();
    if (isErr(recorded)) return recorded;
    for (const name of recorded.value) {
      if (kept(name)) continue;
      const removed = await removeOwned(name);
      if (isErr(removed)) return removed;
    }
    othersGone = true;
    return ok();
  };

  return {
    keyOf,
    locked,
    held: (name) => known.get(name),
    hold: (name, version) => void known.set(name, version),
    release: (name) => void known.delete(name),
    record: (name) => records.read(name),
    put,
    hasCopy,
    removeOwnCopy,
    removeOwned,
    removeOthers,
  };
}
