import { randomUUID } from "node:crypto";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { copyKeyOf, gzipBytes } from "./compress.ts";
import { encodePieces, hashOfStored, joined, readHashed, sha256 } from "./encoding.ts";

const KEPT_VERSIONS = 4;

/** A content an owned file has, or may have: its sha256 (hex), and what the writer noted about whose entries it holds. */
export interface OwnedFileVersion {
  hash: string;
  owners: string;
  /** Names the write that stores it; missing in what an earlier release recorded. */
  write?: string;
  /** When that write began, until it has ended. A process that is closed while it writes leaves it, so it counts for `claimTtlMs` only; a time further ahead than that comes from a wrong clock and does not count. */
  since?: number;
}

/** What is known to be stored in one owned file, the newest first. More than one version, or one whose write has not ended, means that nobody can tell which of them the file holds. A version without a hash stands for a removal. */
export type OwnedFileRecord = readonly OwnedFileVersion[];

/** What was stored per file name, shared by every process on the database and kept across restarts. */
export interface OwnedFileRecords {
  /** Every name with a record that is not empty. */
  all(): Promise<Result<ReadonlyMap<string, OwnedFileRecord>, KestrelError>>;
  read(name: string): Promise<Result<OwnedFileRecord, KestrelError>>;
  /** Replaces a record by what `change` makes of it and answers the result. `change` runs again whenever another process wrote the record in between, so nothing of either is lost. */
  update(name: string, change: (record: OwnedFileRecord) => OwnedFileRecord): Promise<Result<OwnedFileRecord, KestrelError>>;
}

export interface OwnedFilesConfig {
  /** The keys of the files start with it. */
  directory: string;
  contentType: string | ((name: string) => string);
  /** Writes a gzip copy `<name>.gz` next to every file. */
  precompress: boolean;
  /** How long a write that has not ended counts as one that may still store its bytes. */
  claimTtlMs: number;
}

export interface OwnedFilesDeps {
  blobs: Blobstore;
  logger: Logger;
  records: OwnedFileRecords;
  now(): number;
  /** Runs before the first gzip copy is written; a failure keeps the copy from being written. */
  copiesReady?: (() => Promise<Result<void, KestrelError>>) | undefined;
  /** Whether a gzip copy may be stored without `precompress`; without it one is always looked for. */
  copiesLeft?: () => Promise<Result<boolean, KestrelError>>;
  stopping(): boolean;
}

/** How often an export reads afresh and writes again, because another process wrote the same file meanwhile. */
export const WRITE_ROUNDS = 3;

/** What `put` did with a content. */
export interface OwnedFilePut {
  hash: string;
  bytes: number;
  stored: boolean;
  /** Another process wrote the file meanwhile, and its write is over: the file may hold either content, so the caller reads afresh and puts again. */
  again: boolean;
}

/** Which stored files `verify` compares with their records. */
export interface OwnedFilesCheck {
  /** Whether the configuration has an export write the file. */
  isWritten: (name: string) => boolean;
  /** Whether a content is one an export of this module writes under this name, for a file the configuration does not write. */
  isOwn: (name: string, body: Uint8Array) => boolean;
  /** Without them, every file of the directory and every recorded one. */
  names?: readonly string[];
}

/** Files one export writes under a directory: it overwrites them, and removes one only while the file holds what an export wrote. */
export interface OwnedFiles {
  keyOf(name: string): string;
  /** Runs one after another whatever is given the same `lane`. */
  locked<T>(run: () => Promise<T>, lane?: string): Promise<T>;
  /** The version this process knows the file to have while its record is still `record`, `undefined` while it has to read the file to tell. */
  held(name: string, record: OwnedFileRecord): OwnedFileVersion | undefined;
  hold(name: string, version: OwnedFileVersion, record: OwnedFileRecord): void;
  release(name: string): void;
  record(name: string): Promise<Result<OwnedFileRecord, KestrelError>>;
  /** Writes the file and its gzip copy unless both are known to hold this content; the copy is never older than the file. With `basis`, the record as it was before the content was read, it stores nothing and answers `again` once another process has written the file since. */
  put(name: string, pieces: Iterable<string>, owners: string, basis?: OwnedFileRecord): Promise<Result<OwnedFilePut, KestrelError>>;
  /** Whether the gzip copy is there; always `true` without `precompress`. */
  hasCopy(name: string): Promise<Result<boolean, KestrelError>>;
  /** Removes the gzip copy while its content is one of `record`. */
  removeOwnCopy(name: string, record: OwnedFileRecord): Promise<Result<void, KestrelError>>;
  /** Removes the file and its copy, each while its content is one that was recorded, and forgets the file once neither is there and no write can bring one back. What holds another content stays, with a warning. */
  removeOwned(name: string): Promise<Result<void, KestrelError>>;
  /** Removes the file and its copy whatever they hold, and forgets the file unless a write may still bring it back. For a name only this export writes. With `basis`, the record as it was before the caller decided, it removes nothing and answers `true` once another process has written the file since, and it does not remove a file again that it has already removed. */
  discard(name: string, basis?: OwnedFileRecord): Promise<Result<boolean, KestrelError>>;
  /** `removeOwned` for every recorded file that is not `kept`. */
  removeOthers(kept: (name: string) => boolean): Promise<Result<void, KestrelError>>;
  /** Reads every file and copy once per process, because a write that outlasted its claim is in no record. What it finds beside the record is added to it: the record of a written file then no longer tells what the file holds, so its export is due, and `removeOthers` removes one that is not written. */
  verify(check: OwnedFilesCheck): Promise<Result<void, KestrelError>>;
}

/** The answer of an export that ends because the process does. */
export function stoppedFailure(): KestrelError<"TRANSIENT"> {
  return failure("TRANSIENT", "delivery/static: the process is stopping, the export runs again after the restart");
}

/** Whether the file holds exactly the one version of its record. */
export function isCertain(record: OwnedFileRecord): boolean {
  return record.length === 1 && record[0]?.since === undefined;
}

/** One value for the names and hashes of a set of files, to compare what an export wrote with what `records` say is stored. */
export function filesDigest(hashes: Iterable<readonly [name: string, hash: string]>): string {
  return sha256([...hashes].map(([name, hash]) => `${name}:${hash}`).sort().join("\n"));
}

/** {@link filesDigest} of what `records` say is stored; `null` while one of them does not tell what its file holds. */
export function recordedDigest(records: Iterable<readonly [name: string, record: OwnedFileRecord]>): string | null {
  const known = [...records];
  return known.every(([, record]) => isCertain(record)) ? filesDigest(known.map(([name, record]) => [name, record[0]?.hash ?? ""])) : null;
}

/** What the outcome of an export that wrote nothing says about the files it left, so that it holds until one of them changes. */
export function leftAsTheyAre(records: Iterable<readonly [name: string, record: OwnedFileRecord]>): { files?: string } {
  const files = recordedDigest(records);
  return files === null ? {} : { files };
}

const isSame = (one: OwnedFileVersion, other: OwnedFileVersion): boolean => one.write === other.write && one.hash === other.hash && one.owners === other.owners;

function isUnchanged(before: OwnedFileRecord, now: OwnedFileRecord): boolean {
  return before.length === now.length && before.every((version, index) => {
    const other = now[index];
    return other !== undefined && isSame(version, other) && version.since === other.since;
  });
}

export function createOwnedFiles(config: OwnedFilesConfig, deps: OwnedFilesDeps): OwnedFiles {
  const { blobs, records } = deps;
  const known = new Map<string, { version: OwnedFileVersion; record: OwnedFileRecord }>();
  const lanes = new Map<string, Promise<void>>();
  const told = new Set<string>();
  const gone = new Set<string>();
  const keyOf = (name: string): string => `${config.directory}${name}`;
  const underWay = ({ since }: OwnedFileVersion): boolean => since !== undefined && Math.abs(deps.now() - since) < config.claimTtlMs;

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

  const held: OwnedFiles["held"] = (name, record) => {
    const last = known.get(name);
    return last !== undefined && isUnchanged(last.record, record) ? last.version : undefined;
  };

  const storedHashes = async (key: string): Promise<Result<Array<string | null>, KestrelError>> => {
    const file = await hashOfStored(blobs, key, false);
    if (isErr(file)) return file;
    const copy = await hashOfStored(blobs, copyKeyOf(key), true);
    return isErr(copy) ? copy : ok([file.value, copy.value]);
  };

  const copyKeysLeft = async (name: string): Promise<Result<string[], KestrelError>> => {
    const left = config.precompress || deps.copiesLeft === undefined ? ok(true) : await deps.copiesLeft();
    return isErr(left) ? left : ok(left.value ? [copyKeyOf(keyOf(name))] : []);
  };

  const store = async (name: string, body: Uint8Array, packed: Uint8Array | null): Promise<Result<void, KestrelError>> => {
    const key = keyOf(name);
    const copies = await copyKeysLeft(name);
    if (isErr(copies)) return copies;
    for (const copy of copies.value) {
      const copyGone = await blobs.remove(copy);
      if (isErr(copyGone)) return copyGone;
    }
    const stored = await blobs.put(key, body, { contentType: typeof config.contentType === "string" ? config.contentType : config.contentType(name) });
    if (isErr(stored) || packed === null) return stored;
    const copied = await blobs.put(copyKeyOf(key), packed, { contentType: "application/gzip" });
    if (isErr(copied)) await blobs.remove(copyKeyOf(key));
    return copied;
  };

  const put: OwnedFiles["put"] = async (name, pieces, owners, basis) => {
    const encoded = await encodePieces(pieces, () => deps.stopping());
    if (encoded === null) return err(stoppedFailure());
    const { hash } = encoded;
    const bytes = encoded.parts.reduce((sum, part) => sum + part.byteLength, 0);
    const recorded = await records.read(name);
    if (isErr(recorded)) return recorded;
    const before = recorded.value;
    if (basis !== undefined && !isUnchanged(basis, before)) return ok({ hash, bytes, stored: false, again: true });
    const current = held(name, before);
    known.delete(name);
    gone.delete(name);
    const version: OwnedFileVersion = { hash, owners, write: randomUUID() };
    if (current?.hash === hash && isCertain(before) && before[0]?.hash === hash) {
      const renamed = before[0].owners === owners ? ok(before) : await records.update(name, (record) => (isUnchanged(before, record) ? [version] : record));
      if (isErr(renamed)) return renamed;
      if (isCertain(renamed.value) && renamed.value[0]?.hash === hash) {
        known.set(name, { version: renamed.value[0], record: renamed.value });
        return ok({ hash, bytes, stored: false, again: false });
      }
    }
    const body = await joined(encoded.parts);
    const packed = config.precompress ? await gzipBytes(body) : null;
    if (packed !== null) {
      const ready = await deps.copiesReady?.();
      if (ready !== undefined && isErr(ready)) return ready;
    }
    let outdated: OwnedFileRecord = [];
    const over = before.filter((other) => !underWay(other));
    if (over.length >= KEPT_VERSIONS) {
      const there = await storedHashes(keyOf(name));
      if (isErr(there)) return there;
      outdated = over.filter((other) => !there.value.includes(other.hash));
    }
    let replaced: OwnedFileRecord = [];
    let overtaken = false;
    const noted = await records.update(name, (record) => {
      overtaken = basis !== undefined && !isUnchanged(basis, record);
      if (overtaken) return record;
      replaced = record.filter((other) => !underWay(other));
      return [{ ...version, since: deps.now() }, ...record.filter((other) => !outdated.some((left) => isSame(left, other)))];
    });
    if (isErr(noted)) return noted;
    if (overtaken) return ok({ hash, bytes, stored: false, again: true });
    const stored = await store(name, body, packed);
    if (isErr(stored)) {
      await records.update(name, (record) => record.map((other) => (other.write === version.write ? version : other)));
      return stored;
    }
    let mine = false;
    const settled = await records.update(name, (record) => {
      mine = record.some((other) => other.write === version.write);
      return [version, ...record.filter((other) => other.write !== version.write && !replaced.some((left) => isSame(left, other)))];
    });
    if (isErr(settled)) return settled;
    if (mine && isCertain(settled.value)) known.set(name, { version, record: settled.value });
    return ok({ hash, bytes, stored: true, again: settled.value.length > 1 && !settled.value.some(underWay) });
  };

  const hasCopy: OwnedFiles["hasCopy"] = async (name) => {
    if (!config.precompress) return ok(true);
    const key = copyKeyOf(keyOf(name));
    const listed = await blobs.list(key);
    return isErr(listed) ? listed : ok(listed.value.some((file) => file.key === key));
  };

  const removeOwnCopy: OwnedFiles["removeOwnCopy"] = async (name, record) => {
    const key = copyKeyOf(keyOf(name));
    const hash = await hashOfStored(blobs, key, true);
    if (isErr(hash)) return hash;
    if (!record.some((version) => version.hash === hash.value)) return ok();
    const removed = await removeKeys(name, [key], record, { basis: record, forgets: false });
    return isErr(removed) ? removed : ok();
  };

  const removeKeys = async (name: string, keys: readonly string[], seen: OwnedFileRecord, { basis, forgets }: { basis?: OwnedFileRecord | undefined; forgets: boolean }): Promise<Result<boolean, KestrelError>> => {
    known.delete(name);
    const ended: OwnedFileVersion = { hash: "", owners: "", write: randomUUID() };
    let overtaken = false;
    const noted = await records.update(name, (record) => {
      overtaken = basis !== undefined && !isUnchanged(basis, record);
      return overtaken ? record : [{ ...ended, since: deps.now() }, ...record.filter((other) => other.hash !== "" || underWay(other))];
    });
    if (isErr(noted)) return noted;
    if (overtaken) return ok(true);
    let removed: Result<void, KestrelError> = ok();
    for (const key of keys) if (!isErr(removed)) removed = await blobs.remove(key);
    const settled = await records.update(name, (record) => {
      if (isErr(removed)) return record.map((other) => (other.write === ended.write ? ended : other));
      const wasSeen = (other: OwnedFileVersion): boolean => seen.some((version) => isSame(version, other));
      const left = record.filter((other) => other.write !== ended.write && (underWay(other) || (other.hash !== "" && !(forgets && wasSeen(other)))));
      return left.some((other) => underWay(other) || !wasSeen(other)) ? [ended, ...left] : left;
    });
    if (isErr(removed)) return removed;
    return isErr(settled) ? settled : ok(false);
  };

  const discard: OwnedFiles["discard"] = async (name, basis) => {
    const recorded = await records.read(name);
    if (isErr(recorded)) return recorded;
    const seen = recorded.value;
    if (basis !== undefined && isUnchanged(basis, seen) && seen.length === 0 && gone.has(name)) return ok(false);
    const copies = await copyKeysLeft(name);
    if (isErr(copies)) return copies;
    const overtaken = await removeKeys(name, [...copies.value, keyOf(name)], seen, { basis, forgets: true });
    if (!isErr(overtaken) && !overtaken.value) gone.add(name);
    return overtaken;
  };

  const removeOwned: OwnedFiles["removeOwned"] = async (name) => {
    const recorded = await records.read(name);
    if (isErr(recorded)) return recorded;
    const seen = recorded.value;
    if (seen.length === 0) return ok();
    const key = keyOf(name);
    const stored = await storedHashes(key);
    if (isErr(stored)) return stored;
    const [file = null, copy = null] = stored.value;
    const isOwn = (hash: string | null): boolean => seen.some((version) => version.hash === hash);
    const own = [...(isOwn(copy) ? [copyKeyOf(key)] : []), ...(isOwn(file) ? [key] : [])];
    const foreign = file !== null && !isOwn(file) ? key : copy !== null && !isOwn(copy) ? copyKeyOf(key) : null;
    if (foreign === null || own.length > 0) {
      const removed = await removeKeys(name, own, seen, { basis: seen, forgets: foreign === null });
      if (isErr(removed)) return removed;
    }
    if (foreign === null) return ok();
    if (!told.has(foreign)) logWarn(deps.logger, `delivery/static: ${foreign} is no longer written, but it holds something no export recorded, so it stays; delete it unless it belongs to the site`, { key: foreign });
    told.add(foreign);
    return ok();
  };

  const removeOthers: OwnedFiles["removeOthers"] = async (kept) => {
    const recorded = await records.all();
    if (isErr(recorded)) return recorded;
    for (const name of recorded.value.keys()) {
      if (kept(name)) continue;
      const removed = await removeOwned(name);
      if (isErr(removed)) return removed;
    }
    return ok();
  };

  let verified = false;

  const everyName = async (recorded: Iterable<string>): Promise<Result<string[], KestrelError>> => {
    const listed = await blobs.list(config.directory);
    if (isErr(listed)) return listed;
    const copy = copyKeyOf("");
    const stored = listed.value.map(({ key }) => key.slice(config.directory.length, key.endsWith(copy) ? -copy.length : undefined));
    return ok([...new Set([...recorded, ...stored])]);
  };

  const strangeVersions = async (name: string, record: OwnedFileRecord, { isWritten, isOwn }: OwnedFilesCheck): Promise<Result<OwnedFileVersion[], KestrelError>> => {
    const file = await readHashed(blobs, keyOf(name), false);
    if (isErr(file)) return file;
    const copy = config.precompress || !isWritten(name) ? await readHashed(blobs, copyKeyOf(keyOf(name)), true) : ok(null);
    if (isErr(copy)) return copy;
    const stored = [file.value, copy.value].filter((read) => read !== null);
    const hashes = new Set(stored.filter(({ hash, body }) => !record.some((version) => version.hash === hash) && (isWritten(name) || isOwn(name, body))).map(({ hash }) => hash));
    const complete = stored.length === (config.precompress ? 2 : 1) && new Set(stored.map(({ hash }) => hash)).size === 1;
    if (hashes.size === 0 && isWritten(name) && isCertain(record) && !complete) hashes.add("");
    return ok([...hashes].map((hash) => ({ hash, owners: "", write: randomUUID() })));
  };

  const verify: OwnedFiles["verify"] = async (check) => {
    if (verified) return ok();
    const recorded = await records.all();
    if (isErr(recorded)) return recorded;
    const names = check.names === undefined ? await everyName(recorded.value.keys()) : ok(check.names);
    if (isErr(names)) return names;
    for (const name of names.value) {
      if (deps.stopping()) return err(stoppedFailure());
      const record = recorded.value.get(name) ?? [];
      if (record.some(underWay)) continue;
      const strange = await strangeVersions(name, record, check);
      if (isErr(strange)) return strange;
      if (strange.value.length === 0) continue;
      const noted = await records.update(name, (now) => (isUnchanged(record, now) ? [...now, ...strange.value] : now));
      if (isErr(noted)) return noted;
    }
    verified = true;
    return ok();
  };

  return {
    keyOf,
    locked,
    held,
    hold: (name, version, record) => void known.set(name, { version, record }),
    release: (name) => void known.delete(name),
    record: (name) => records.read(name),
    put,
    hasCopy,
    removeOwnCopy,
    discard,
    removeOwned,
    removeOthers,
    verify,
  };
}
