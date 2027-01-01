import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { openDatabaseFile } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { recreatePrivateFile } from "@michaelthielemann/kestrel-contracts/helpers/private-file";
import { createDirectory } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import {
  DATABASE_MARKER_LINE,
  preparedRestoreFiles,
} from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { logWarn, silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { bootError, inconsistentCopy, unreadable, unwritable } from "./failures.ts";

export interface Config {
  file: string;
  /** The file `backup()` uploads, a snapshot written by `persistence.snapshot:<path>`. Without it, or naming `file` itself, `backup()` uploads `file` and refuses while `<file>-wal` holds data. */
  source?: string | undefined;
  key: string;
  restoreOnStart: boolean;
  versions: number;
  /** The secret that signs the checksum of every backup and version written; set, a restore refuses a backup whose checksum it did not sign unless `requireSignatures` is `false`. */
  signingKey?: string | undefined;
  /** With `signingKey`: `false` restores a backup whose signature is missing or made with another key once its sha256 matched, with a warning, while a key is introduced or replaced. Default `true`. */
  requireSignatures?: boolean | undefined;
}

export interface Backup {
  /** `INTERNAL` when `source` is missing or names `file` and `<file>-wal` holds data, since the file alone is then not a consistent copy of the database, and when there is no file to upload (`details.reason: "source-missing"`); `TRANSIENT` with the storage reason when the disk refuses to read it. Nothing is uploaded then. A call waits for the ones before it. */
  backup(): Promise<
    Result<{ key: string; size: number; versions: string[] }, BlobstoreError | KestrelError<"INTERNAL">>
  >;
  /** A backup without a checksum, such as one a release before 6.1 wrote, or one that does not match its checksum on a second read either is refused with `CONFLICT`; one that changed while it was read with `TRANSIENT`. `key` itself also passes with the checksum of any kept version; when a version named after a later time than that one matches its own checksum, that version is staged instead. When `key` passes with neither, the newest version is staged if it holds the state the checksum of `key` names and matches its own; with `versions: 0` never. `key` of the answer names a version staged instead, and a warning says that the states differ. */
  prepareRestore(
    key?: string,
  ): Promise<
    Result<
      { prepared: true; key: string; size: number; file: string },
      KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">
    >
  >;
  /** Downloads the latest backup when the file is missing, or the version {@link Backup.prepareRestore} describes, which `key` of the answer then names; `beforeCommit` runs after the download, before the download takes the place of the file. Throws, leaving no file, when the backup is refused; the error names how to repair the store without a running app. */
  restoreWhenMissing(beforeCommit?: () => void): Promise<{ restored: boolean; key: string; size: number }>;
  versions(): Promise<Result<string[], BlobstoreError>>;
  key: string;
}

export function versionKey(key: string, at: number): string {
  return `${key}.${new Date(at).toISOString().replace(/[:.]/g, "-")}`;
}

const VERSION_REST = String.raw`\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z`;

/** What follows the backup key in the keys this module writes, as a regular expression: nothing, `-sha256` of a checksum, and the time of a version. */
export const KEY_REST = `(-sha256)?(${VERSION_REST})?`;

const VERSION = new RegExp(`^${VERSION_REST}$`);

const versionTime = (key: string, version: string): string =>
  version.slice(key.length + 1).replace(/T(\d\d)-(\d\d)-(\d\d)-/, "T$1:$2:$3.");

const isVersionOf = (key: string, found: string): boolean =>
  found.startsWith(key) && VERSION.test(found.slice(key.length));

/** Whether `found` is the backup `key` itself or one of its versions, not a checksum or a file of somebody else beside them. */
export const isBackupOf = (key: string, found: string): boolean => found === key || isVersionOf(key, found);

async function versionsOf(blobs: Blobstore, key: string): Promise<Result<string[], BlobstoreError>> {
  const listed = await blobs.list(`${key}.`);
  if (isErr(listed)) return listed;
  return ok(
    listed.value
      .map((blob) => blob.key)
      .filter((found) => isVersionOf(key, found))
      .sort()
      .reverse(),
  );
}

/**
 * The key of the checksum of `objectKey`, the backup key `key` itself or one of its versions: `<key>-sha256` followed
 * by the rest of `objectKey`, outside the `<key>.` prefix the versions are listed by. It holds
 * `{ "sha256": <hex>, "size": <bytes> }`.
 */
export function checksumKey(key: string, objectKey: string): string {
  if (objectKey !== key && !objectKey.startsWith(`${key}.`))
    throw new Error(`backup/blobstore: key ${JSON.stringify(objectKey)} is not a backup of ${key}`);
  return `${key}-sha256${objectKey.slice(key.length)}`;
}

type Comparison =
  | "match"
  | "missing"
  | "unreadable"
  | { unsigned: "missing" | "mismatch" }
  | { expected: { sha256: string; size: number }; actual: string };

type Vouched = { passed: string; newer: string[] };

const isVouched = (found: Comparison | Vouched): found is Vouched => typeof found === "object" && "passed" in found;

const startRemedy = (key: string, versions: number): string => {
  const legacy =
    "A backup that a release before 6.1 wrote has no checksum at all: start that project on 6.1 once and call backup.run there, or start with the file in place";
  if (versions > 0)
    return `To start, copy the newest version ${key}.<time> that matches its checksum over ${key}, and its checksum ${key}-sha256.<time> over ${key}-sha256. Keep a copy of ${key} before that and compare the content of both, since it can hold another state. ${legacy}`;
  return `With versions: 0 no version of ${key} exists to copy. ${key} can be an older backup whose upload arrived late, which no check in the store shows: download it and look at its newest entries. If it is the backup you want, check it with SQLite's integrity_check, then write {"sha256": <hex of the file>, "size": <bytes>} over ${key}-sha256; or put the file in place yourself. Do not start with restoreOnStart off and an empty database to run backup.run: that replaces the only backup. ${legacy}`;
};

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

const signatureOf = (signingKey: string, key: string, objectKey: string, digest: string, size: number): string =>
  createHmac("sha256", signingKey)
    .update(`kestrel-backup-object-1\n${objectKey.slice(key.length)}\n${digest}\n${size}`)
    .digest("hex");

/**
 * The content of the checksum of `data`; with `signed` it also holds `hmac`, the signature under `signed.signingKey`
 * of `signed.objectKey` without the backup key `signed.key` in front, the sha256 and the size.
 */
export function checksumDocument(
  data: Uint8Array,
  signed?: { signingKey: string; key: string; objectKey: string },
): Uint8Array {
  const digest = sha256(data);
  const hmac =
    signed === undefined
      ? {}
      : { hmac: signatureOf(signed.signingKey, signed.key, signed.objectKey, digest, data.byteLength) };
  return new TextEncoder().encode(JSON.stringify({ sha256: digest, size: data.byteLength, ...hmac }));
}

interface StoredChecksum {
  sha256: string;
  size: number;
  hmac?: string;
}

function readChecksum(data: Uint8Array): StoredChecksum | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(data));
    if (typeof parsed !== "object" || parsed === null || !("sha256" in parsed) || !("size" in parsed)) return null;
    if (typeof parsed.sha256 !== "string" || typeof parsed.size !== "number") return null;
    const hmac: unknown = "hmac" in parsed ? parsed.hmac : undefined;
    return { sha256: parsed.sha256, size: parsed.size, ...(typeof hmac === "string" ? { hmac } : {}) };
  } catch {
    return null;
  }
}

function signedBy(signingKey: string, key: string, objectKey: string, stored: StoredChecksum): boolean {
  if (stored.hmac === undefined) return false;
  const expected = Buffer.from(signatureOf(signingKey, key, objectKey, stored.sha256, stored.size), "utf8");
  const found = Buffer.from(stored.hmac, "utf8");
  return found.byteLength === expected.byteLength && timingSafeEqual(found, expected);
}

const UNSIGNED_RESTORE =
  "backup/blobstore: restored a backup whose checksum carries no signature of signingKey, as requireSignatures: false allows while a key is introduced or replaced; set requireSignatures back to true once backup.run wrote a backup signed with the key";

const STATES_DIFFER =
  "backup/blobstore: the latest backup and the newest kept version hold different states, as after an upload that failed and arrived later or two processes that back up at the same time, so the version was restored; names and clocks do not prove which state is the right one, so compare the content of both; the kept version named in `holds` has the state of the latest backup: to use it, call backup.restore with its key and restart on the same disk, or copy it and its checksum over the latest backup and its checksum and start again on an empty disk; the next backup.run replaces the latest backup";

const UNKNOWN_LATEST =
  "backup/blobstore: the latest backup matches neither its checksum nor a kept version, as after damage, an upload that failed and arrived later or two processes that back up at the same time, so the newest kept version was restored, whose state is the one the checksum of the latest backup names; the next backup.run replaces the latest backup: keep a copy of the latest backup and compare the content of both when something is missing";

const NEWEST_DIFFERS =
  "backup/blobstore: restored the latest backup, but the newest kept version holds another state, as after two processes that backed up at the same time, uploads that failed and arrived later, a backup.run that stopped after it wrote the version, or another version copied over the latest backup; names and clocks do not prove which state is the right one, so compare the content of both; if that version is the one you want, call backup.restore with its key and restart on the same disk, or copy it and its checksum over the latest backup and its checksum and start again on an empty disk";

const VERSION_AHEAD =
  "backup/blobstore: a version in the store is named after a time ahead of the clock of this server, so this one is named right after it and carries a wrong time in backup.listVersions; check the clock of every server that backs up here; when they are right, move the versions named after a time to come and their checksums out of the store and restart the server";

const NOTICEABLY_AHEAD_MS = 60_000;

export function pendingRestoreFile(file: string): string {
  return preparedRestoreFiles(file, "backup").prepared;
}

export function restoreMarker(file: string): string {
  return preparedRestoreFiles(file, "backup").marker;
}

const isDatabaseContent = (data: Uint8Array): boolean =>
  Buffer.from(data.subarray(0, 16)).toString("latin1") === "SQLite format 3\0";

/** The time of `restored`, a kept copy of `key`; for `key` itself the time in the name of its newest kept copy, when that copy holds what `key` holds; null otherwise. */
export async function backupTime(blobs: Blobstore, key: string, restored = key): Promise<string | null> {
  if (isVersionOf(key, restored)) return versionTime(key, restored);
  const listed = await versionsOf(blobs, key);
  if (isErr(listed)) return null;
  const digestOf = async (objectKey: string): Promise<string | null> => {
    const stored = await blobs.get(checksumKey(key, objectKey));
    return isErr(stored) || stored.value === null ? null : (readChecksum(stored.value)?.sha256 ?? null);
  };
  const newest = listed.value[0];
  if (newest === undefined || (await digestOf(newest)) !== (await digestOf(key))) return null;
  return versionTime(key, newest);
}

export function createBackupBlobstore(
  config: Config,
  blobs: Blobstore,
  now: () => number = Date.now,
  logger: Logger = silentLogger,
): Backup {
  const signingKey = config.signingKey;
  const versions = (): Promise<Result<string[], BlobstoreError>> => versionsOf(blobs, config.key);

  const assertOwnKey = (key: string): void => {
    if (key !== config.key && !key.startsWith(`${config.key}.`))
      throw new Error(`backup/blobstore: key ${JSON.stringify(key)} is not a backup of ${config.key}`);
  };

  const compare = async (key: string, data: Uint8Array): Promise<Result<Comparison, BlobstoreError>> => {
    const stored = await blobs.get(checksumKey(config.key, key));
    if (isErr(stored)) return stored;
    if (stored.value === null) return ok("missing");
    const expected = readChecksum(stored.value);
    if (expected === null) return ok("unreadable");
    const actual = sha256(data);
    if (expected.sha256 !== actual || expected.size !== data.byteLength) return ok({ expected, actual });
    if (signingKey !== undefined && !signedBy(signingKey, config.key, key, expected))
      return ok({ unsigned: expected.hmac === undefined ? "missing" : "mismatch" });
    return ok("match");
  };

  const check = async (key: string, data: Uint8Array): Promise<Result<Comparison | Vouched, BlobstoreError>> => {
    let own = await compare(key, data);
    if (isErr(own)) return own;
    if (own.value === "missing") own = await compare(key, data);
    if (isErr(own) || own.value === "match" || key !== config.key) return own;
    const listed = await versions();
    if (isErr(listed)) return listed;
    for (const [index, version] of listed.value.entries()) {
      const asVersion = await compare(version, data);
      if (isErr(asVersion)) return asVersion;
      if (asVersion.value === "match") return ok({ passed: version, newer: listed.value.slice(0, index) });
    }
    return own;
  };

  const newerCopy = async (
    passed: string,
    newer: readonly string[],
  ): Promise<Result<{ key: string; data: Uint8Array } | null, BlobstoreError>> => {
    for (const version of newer) {
      const copy = await blobs.get(version);
      if (isErr(copy)) return copy;
      if (copy.value === null) continue;
      const compared = await compare(version, copy.value);
      if (isErr(compared)) return compared;
      if (compared.value !== "match") continue;
      logWarn(logger, STATES_DIFFER, { key: config.key, holds: passed, restored: version });
      return ok({ key: version, data: copy.value });
    }
    return ok(null);
  };

  const copyNamedByChecksum = async (
    digest: string,
  ): Promise<Result<{ key: string; data: Uint8Array } | null, BlobstoreError>> => {
    if (config.versions === 0) return ok(null);
    const listed = await versions();
    if (isErr(listed)) return listed;
    const newest = listed.value[0];
    if (newest === undefined) return ok(null);
    const copy = await blobs.get(newest);
    if (isErr(copy)) return copy;
    if (copy.value === null || sha256(copy.value) !== digest) return ok(null);
    const compared = await compare(newest, copy.value);
    if (isErr(compared)) return compared;
    if (compared.value !== "match") return ok(null);
    logWarn(logger, UNKNOWN_LATEST, { key: config.key, restored: newest });
    return ok({ key: newest, data: copy.value });
  };

  const warnWhenNewestDiffers = async (data: Uint8Array): Promise<void> => {
    if (config.versions === 0) return;
    const listed = await versions();
    const newest = isErr(listed) ? undefined : listed.value[0];
    if (newest === undefined) return;
    const compared = await compare(newest, data);
    if (isErr(compared) || typeof compared.value !== "object" || !("expected" in compared.value)) return;
    logWarn(logger, NEWEST_DIFFERS, { key: config.key, newest, checksumKey: checksumKey(config.key, newest) });
  };

  const verify = async (
    key: string,
    data: Uint8Array,
    remedy: string,
  ): Promise<Result<{ key: string; data: Uint8Array }, KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">>> => {
    const sumKey = checksumKey(config.key, key);
    const details = { key, checksumKey: sumKey };
    const first = await check(key, data);
    if (isErr(first)) return first;
    if (first.value === "match") {
      if (key === config.key) await warnWhenNewestDiffers(data);
      return ok({ key, data });
    }
    if (isVouched(first.value)) {
      const newer = await newerCopy(first.value.passed, first.value.newer);
      return isErr(newer) ? newer : ok(newer.value ?? { key, data });
    }
    if (typeof first.value === "object" && "unsigned" in first.value && config.requireSignatures === false) {
      logWarn(logger, UNSIGNED_RESTORE, { key, checksumKey: sumKey });
      return ok({ key, data });
    }
    const again = await blobs.get(key);
    if (isErr(again)) return again;
    const second = again.value === null ? null : await check(key, again.value);
    if (second !== null && isErr(second)) return second;
    if (
      second === null ||
      second.value === "match" ||
      isVouched(second.value) ||
      (second.value === "missing" && first.value !== "missing")
    )
      return err(
        failure(
          "TRANSIENT",
          `backup/blobstore: ${key} or its checksum ${sumKey} changed while it was read, as a backup running at the same time does; restore again`,
          { details },
        ),
      );
    const found = second.value;
    if (typeof found === "object" && "unsigned" in found)
      return err(
        failure(
          "CONFLICT",
          `backup/blobstore: ${sumKey}, the checksum of ${key}, ${found.unsigned === "missing" ? "carries no signature" : "carries a signature that does not match the signing key"}, so it is not restored: the backup was written without signingKey or with another key, or changed by someone without it. ${remedy}. While a new key is introduced, set requireSignatures: false until backup.run wrote a backup signed with it`,
          { details: { ...details, signature: found.unsigned } },
        ),
      );
    if (found === "missing")
      return err(
        failure(
          "CONFLICT",
          `backup/blobstore: ${key} has no checksum ${sumKey}, so it is not restored. A release before 6.1 wrote it, or the backup that uploaded it stopped before it wrote the checksum. ${remedy}`,
          { details: { ...details, missing: true } },
        ),
      );
    if (found === "unreadable")
      return err(
        failure(
          "CONFLICT",
          `backup/blobstore: ${sumKey}, the checksum of ${key}, cannot be read, so ${key} is not restored. ${remedy}`,
          { details },
        ),
      );
    if (key === config.key) {
      const named = await copyNamedByChecksum(found.expected.sha256);
      if (isErr(named)) return named;
      if (named.value !== null) return ok(named.value);
    }
    return err(
      failure(
        "CONFLICT",
        `backup/blobstore: ${key} does not match its checksum ${sumKey} (${again.value?.byteLength ?? 0} bytes with sha256 ${found.actual}, expected ${found.expected.size} bytes with sha256 ${found.expected.sha256}): the backup is damaged, its upload was cut off, two processes backed up at the same time, or an upload that had failed arrived later, so it is not restored. ${remedy}`,
        { details },
      ),
    );
  };

  const download = async (
    key: string,
    destination: string,
    remedy: string,
    beforeCommit: () => void = () => {},
  ): Promise<
    Result<
      { key: string; size: number; database: boolean } | null,
      KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">
    >
  > => {
    const blob = await blobs.get(key);
    if (isErr(blob)) return blob;
    if (blob.value === null) return ok(null);
    const verified = await verify(key, blob.value, remedy);
    if (isErr(verified)) return verified;
    const { key: taken, data } = verified.value;
    const part = `${destination}.part`;
    try {
      await createDirectory(dirname(destination));
      recreatePrivateFile(part, config.file);
      await writeFile(part, data);
      beforeCommit();
      await rename(part, destination);
    } catch (cause) {
      const refused = unwritable(destination, cause);
      await rm(part, { force: true }).catch(() => {});
      if (refused === null) throw cause;
      return err(refused);
    }
    return ok({ key: taken, size: data.byteLength, database: isDatabaseContent(data) });
  };

  const putChecksum = (key: string, data: Uint8Array): Promise<Result<void, BlobstoreError>> =>
    blobs.put(
      checksumKey(config.key, key),
      checksumDocument(data, signingKey === undefined ? undefined : { signingKey, key: config.key, objectKey: key }),
      { contentType: "application/json" },
    );

  const putAfterChecksum = async (key: string, data: Uint8Array): Promise<Result<void, BlobstoreError>> => {
    const summed = await putChecksum(key, data);
    if (isErr(summed)) return summed;
    return blobs.put(key, data, { contentType: "application/octet-stream" });
  };

  const removeWithChecksum = async (key: string): Promise<Result<void, BlobstoreError>> => {
    const removedSum = await blobs.remove(checksumKey(config.key, key));
    if (isErr(removedSum)) return removedSum;
    return blobs.remove(key);
  };

  let lastVersionAt = 0;
  const nextVersion = async (): Promise<string> => {
    const listed = await versions();
    const newest = isErr(listed) ? undefined : listed.value[0];
    const stored = newest === undefined ? 0 : Date.parse(versionTime(config.key, newest));
    const clock = now();
    lastVersionAt = Math.max(clock, stored + 1, lastVersionAt + 1);
    if (lastVersionAt - clock > NOTICEABLY_AHEAD_MS)
      logWarn(logger, VERSION_AHEAD, {
        version: versionKey(config.key, lastVersionAt),
        after: newest ?? null,
        clock: new Date(clock).toISOString(),
      });
    return versionKey(config.key, lastVersionAt);
  };

  let lastRun: Promise<unknown> = Promise.resolve();
  const runBackup: Backup["backup"] = async () => {
    if (config.source === undefined || resolve(config.source) === resolve(config.file)) {
      const wal = `${config.file}-wal`;
      const pending = await readable(wal, false, () => sizeOf(wal));
      if (isErr(pending)) return pending;
      if (pending.value > 0) return err(inconsistentCopy(wal, pending.value));
    }
    const source = config.source ?? config.file;
    const read = await readable(source, config.source !== undefined, async () =>
      (await sameFile(source, config.file)) ? readDatabase(source) : new Uint8Array(await readFile(source)),
    );
    if (isErr(read)) return read;
    const data = read.value;
    if (config.versions > 0) {
      const putVersion = await putAfterChecksum(await nextVersion(), data);
      if (isErr(putVersion)) return putVersion;
    }
    const put = await blobs.put(config.key, data, { contentType: "application/octet-stream" });
    if (isErr(put)) return put;
    const summed = await putChecksum(config.key, data);
    if (isErr(summed)) return summed;
    if (config.versions > 0) {
      const before = await versions();
      if (isErr(before)) return before;
      for (const key of before.value.slice(config.versions)) {
        const removed = await removeWithChecksum(key);
        if (isErr(removed)) return removed;
      }
    }
    const after = await versions();
    if (isErr(after)) return after;
    return ok({ key: config.key, size: data.byteLength, versions: after.value });
  };

  return {
    key: config.key,
    backup() {
      const run = lastRun.then(runBackup);
      lastRun = run.catch(() => undefined);
      return run;
    },
    async prepareRestore(key = config.key) {
      assertOwnKey(key);
      const pending = pendingRestoreFile(config.file);
      const downloaded = await download(
        key,
        pending,
        "Restore another version, or run backup.run again to write a new backup",
      );
      if (isErr(downloaded)) return downloaded;
      if (downloaded.value === null) return err(failure("NOT_FOUND", `no backup at ${key}`));
      await writeFile(
        restoreMarker(config.file),
        downloaded.value.database ? `${downloaded.value.key}\n${DATABASE_MARKER_LINE}` : downloaded.value.key,
      );
      return ok({ prepared: true as const, key: downloaded.value.key, size: downloaded.value.size, file: pending });
    },
    async restoreWhenMissing(beforeCommit) {
      if (await exists(config.file)) return { restored: false, key: config.key, size: 0 };
      const downloaded = await download(
        config.key,
        config.file,
        startRemedy(config.key, config.versions),
        beforeCommit,
      );
      if (isErr(downloaded)) throw bootError(downloaded.error, config.file);
      if (downloaded.value === null) return { restored: false, key: config.key, size: 0 };
      return { restored: true, key: downloaded.value.key, size: downloaded.value.size };
    },
    versions,
  };
}

async function sameFile(a: string, b: string): Promise<boolean> {
  if (resolve(a) === resolve(b)) return true;
  if (!(await exists(a)) || !(await exists(b))) return false;
  const [first, second] = await Promise.all([stat(a, { bigint: true }), stat(b, { bigint: true })]);
  return first.dev === second.dev && first.ino === second.ino;
}

async function readDatabase(file: string): Promise<Uint8Array> {
  const reader = await openDatabaseFile(file);
  if (reader === null) throw Object.assign(new Error(`${file} is missing`), { code: "ENOENT" });
  try {
    const data = new Uint8Array((await reader.handle.stat()).size);
    for (let offset = 0; offset < data.byteLength;) {
      const { bytesRead } = await reader.handle.read(data, offset, data.byteLength - offset, offset);
      if (bytesRead === 0) return data.subarray(0, offset);
      offset += bytesRead;
    }
    return data;
  } finally {
    await reader.release();
  }
}

function isErrno(cause: unknown): cause is NodeJS.ErrnoException {
  return cause instanceof Error;
}

async function readable<T>(
  file: string,
  fromSource: boolean,
  read: () => Promise<T>,
): Promise<Result<T, KestrelError<"INTERNAL" | "TRANSIENT">>> {
  try {
    return ok(await read());
  } catch (cause) {
    return err(unreadable(file, cause, fromSource));
  }
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch (err) {
    if (isErrno(err) && err.code === "ENOENT") return 0;
    throw err;
  }
}

export async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (err) {
    if (isErrno(err) && err.code === "ENOENT") return false;
    throw err;
  }
}
