import { readFileSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import {
  heartbeatLockFile,
  instanceLockFile,
  type InstanceLock,
  type InstanceLockOptions,
} from "@michaelthielemann/kestrel/instanceLock";
import { createDirectorySync } from "./directory.ts";

interface HolderRecord {
  instanceId: string;
  pid: number;
  host: string;
  startedAt: string;
}

interface Holder {
  lockPath: string;
  record: HolderRecord;
  identity: string;
  connection: DatabaseSync | undefined;
  refs: number;
  lost: string | undefined;
  note: string | undefined;
  timer: ReturnType<typeof setInterval> | undefined;
  health: () => ModuleHealth;
  onExit: () => void;
}

interface ExitWatch {
  listener: (() => void) | undefined;
}

const DEFAULT_OPT_OUT = "allowConcurrentProcesses: true";
const HEARTBEAT_DEFAULT_TTL_MS = 60_000;
const ATTEMPTS = 5;
const BUSY_WAIT_MS = 250;
const BUSY_PAUSE_MS = 10;
const CHECK_MS = 5_000;
const INCOMPLETE_RECORD = "ERR_INCOMPLETE_HOLDER_RECORD";
const HOLDERS_KEY = Symbol.for("kestrel.instanceLocks");
const EXIT_KEY = Symbol.for("kestrel.instanceLocks.exit");

const holders = sharedHolders();
const exitWatch = sharedExitWatch();

const UNLOCKED: InstanceLock = {
  release() {},
  health: () => ({ ok: true }),
};

function sharedHolders(): Map<string, Holder> {
  const existing: unknown = Reflect.get(globalThis, HOLDERS_KEY);
  if (existing instanceof Map) return boundaryCast<Map<string, Holder>>(existing, "host");
  const created = new Map<string, Holder>();
  Reflect.set(globalThis, HOLDERS_KEY, created);
  return created;
}

function sharedExitWatch(): ExitWatch {
  const existing: unknown = Reflect.get(globalThis, EXIT_KEY);
  if (typeof existing === "object" && existing !== null && "listener" in existing)
    return boundaryCast<ExitWatch>(existing, "host");
  const created: ExitWatch = { listener: undefined };
  Reflect.set(globalThis, EXIT_KEY, created);
  return created;
}

function watchExit(): void {
  if (exitWatch.listener !== undefined) return;
  const listener = (): void => {
    for (const holder of [...holders.values()]) holder.onExit();
  };
  exitWatch.listener = listener;
  process.on("exit", listener);
}

function unwatchExitWhenIdle(): void {
  if (holders.size > 0 || exitWatch.listener === undefined) return;
  process.off("exit", exitWatch.listener);
  exitWatch.listener = undefined;
}

/**
 * Takes the lock that keeps a second process off the same database file. The operating system
 * holds the lock: a `BEGIN EXCLUSIVE` on a separate SQLite file next to the database (see
 * `instanceLockFile`), never a row inside the database, so it cannot travel with a replica,
 * snapshot or restore. It ends with the process, so a process that was killed leaves nothing
 * to wait for: the next start takes the lock at once. The holder's host, PID and start time are
 * recorded beside the lock file as `<lock file>.info` for the refusal. The lock needs a local
 * disk, as the write-ahead log of the database does. An in-memory or temporary database takes no lock:
 * `:memory:`, the empty name, and a `file:` URI with the path `:memory:`, an empty path,
 * `mode=memory` or `vfs=memdb`.
 *
 * A lock that another process holds makes the call throw a `KestrelBootError` with code
 * `instance-locked` after at most a quarter of a second, so that two processes that start at the
 * same moment do not refuse each other; the reason names the `optOut` setting and the host, PID and start
 * time of the holder. So does a heartbeat lock file `<file>.instance` of Kestrel 6 whose last
 * heartbeat is younger than its TTL: a process of that version does not see this lock, so none
 * may run beside it. A lock file that is no SQLite database makes it throw `instance-locked` as well, naming the file and
 * saying to delete it when no process uses the database. A lock file that this process cannot write throws it too:
 * SQLite opens such a file read-only, where the transaction keeps nobody off, so the lock counts as taken only once a
 * write inside the transaction succeeded. Nothing is committed.
 *
 * Several holders in one process share one lock, also across copies of this module. A lock taken
 * in one worker thread is not shared with another: the second one is refused, naming this process.
 * The last holder to call `release()` removes the lock file and the holder record. A process that
 * ends through the end of its event loop, `process.exit()` or an uncaught exception does the same
 * on exit.
 *
 * Reading, copying or writing the lock file from inside the holding process, and deleting or
 * replacing it from anywhere, voids the operating system's lock without any signal to the holder.
 * A check every 5 s on an unref'd timer, cleared with the last release, finds a deleted or replaced
 * file and a holder record that is missing or names another instance; `health()` answers the
 * check's result without I/O, so it reports `restartRequired` at the next check. The check writes
 * nothing. Nothing in the process may open the lock file.
 *
 * Only a file that does not exist counts as missing. While the lock is held, a lock file or holder
 * record that cannot be read, or a holder record that is incomplete, leaves the lock held: `health()`
 * stays `ok: true` with a `note` that names the cause and the fix, and the check goes on. At the start,
 * a heartbeat lock file of Kestrel 6 that exists or may exist and cannot be read, a lock file that
 * cannot be opened and a holder record that cannot be written each throw `instance-locked`.
 */
export function acquireInstanceLock(file: string, opts: InstanceLockOptions): InstanceLock {
  const lockPath = instanceLockFile(file);
  if (lockPath === undefined) return UNLOCKED;
  const current = holders.get(lockPath);
  if (current !== undefined) {
    refresh(current);
    if (current.lost !== undefined) discard(current);
  }
  const existing = holders.get(lockPath);
  const holder = existing ?? take(file, lockPath, opts);
  holder.refs++;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      holder.refs--;
      if (holder.refs === 0) drop(holder);
    },
    health: holder.health,
  };
}

function infoPath(lockPath: string): string {
  return `${lockPath}.info`;
}

function take(file: string, lockPath: string, opts: InstanceLockOptions): Holder {
  const legacy = heartbeatLockFile(file);
  if (legacy !== undefined) refuseHeartbeatLock(file, legacy, opts);
  createDirectorySync(dirname(lockPath));
  const { connection, identity } = lockExclusively(file, lockPath, opts);
  const record: HolderRecord = {
    instanceId: randomUUID(),
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
  };
  try {
    writeFileSync(infoPath(lockPath), JSON.stringify(record));
  } catch (err) {
    closeQuietly(connection);
    throw unrecordable(file, lockPath, opts, err);
  }
  const holder: Holder = {
    lockPath,
    record,
    identity,
    connection,
    refs: 0,
    lost: undefined,
    note: undefined,
    timer: undefined,
    health: () => healthOf(holder),
    onExit: () => drop(holder),
  };
  holder.timer = setInterval(() => refresh(holder), CHECK_MS);
  holder.timer.unref();
  holders.set(lockPath, holder);
  watchExit();
  return holder;
}

function identityOf(stats: Stats): string {
  return `${stats.dev}:${stats.ino}`;
}

function statIdentity(path: string): string | undefined {
  try {
    return identityOf(statSync(path));
  } catch (err) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
}

function lockExclusively(
  file: string,
  lockPath: string,
  opts: InstanceLockOptions,
): { connection: DatabaseSync; identity: string } {
  const deadline = performance.now() + BUSY_WAIT_MS;
  for (let replaced = 0; replaced < ATTEMPTS;) {
    const before = startIdentity(file, lockPath, opts);
    const connection = openLockFile(file, lockPath, opts);
    const opened = startIdentity(file, lockPath, opts, connection);
    try {
      connection.exec("PRAGMA journal_mode = MEMORY");
      connection.exec("BEGIN EXCLUSIVE");
      connection.exec("PRAGMA user_version = 1");
    } catch (err) {
      closeQuietly(connection);
      if (!isBusy(err)) throw unusable(file, lockPath, opts, err);
      if (performance.now() >= deadline)
        throw new KestrelBootError(
          opts.module,
          refusal(file, lockPath, opts.optOut ?? DEFAULT_OPT_OUT),
          "instance-locked",
        );
      pause(BUSY_PAUSE_MS + Math.random() * BUSY_PAUSE_MS);
      continue;
    }
    const locked = startIdentity(file, lockPath, opts, connection);
    if (locked !== undefined && locked === opened && (before === undefined || before === opened))
      return { connection, identity: locked };
    closeQuietly(connection);
    replaced++;
  }
  throw new KestrelBootError(
    opts.module,
    `${file}: could not take the instance lock ${lockPath} because other processes kept replacing it; retry once they have settled.`,
    "instance-locked",
  );
}

function startIdentity(
  file: string,
  lockPath: string,
  opts: InstanceLockOptions,
  connection?: DatabaseSync,
): string | undefined {
  try {
    return statIdentity(lockPath);
  } catch (err) {
    if (connection !== undefined) closeQuietly(connection);
    throw new KestrelBootError(
      opts.module,
      `${file}: the instance lock file ${unreadable(lockPath, err)}`,
      "instance-locked",
    );
  }
}

function openLockFile(file: string, lockPath: string, opts: InstanceLockOptions): DatabaseSync {
  try {
    return new DatabaseSync(lockPath, { timeout: 0 });
  } catch (err) {
    throw new KestrelBootError(
      opts.module,
      `${file}: the instance lock file ${lockPath} cannot be opened (${messageOf(err)}). Give the user this process runs as read and write access to it and its directory, or delete it if no process uses the database.`,
      "instance-locked",
    );
  }
}

function unrecordable(file: string, lockPath: string, opts: InstanceLockOptions, err: unknown): KestrelBootError {
  return new KestrelBootError(
    opts.module,
    `${file}: the holder record ${infoPath(lockPath)} of the instance lock cannot be written (${messageOf(err)}). ${remedy(infoPath(lockPath), errorCode(err), "write")}`,
    "instance-locked",
  );
}

function unusable(file: string, lockPath: string, opts: InstanceLockOptions, err: unknown): KestrelBootError {
  const cause = messageOf(err);
  return new KestrelBootError(
    opts.module,
    `${file}: the instance lock file ${lockPath} cannot be used as a lock (${cause}). If no process uses the database, delete ${lockPath} and ${infoPath(lockPath)}; the next start creates them anew.`,
    "instance-locked",
  );
}

function isBusy(err: unknown): boolean {
  return typeof err === "object" && err !== null && "errcode" in err && err.errcode === 5;
}

function closeQuietly(connection: DatabaseSync): void {
  try {
    connection.close();
  } catch {
    return;
  }
}

function healthOf(holder: Holder): ModuleHealth {
  if (holder.lost !== undefined) return lostHealth(holder);
  return holder.note === undefined ? { ok: true } : { ok: true, note: holder.note };
}

function refresh(holder: Holder): void {
  if (holder.lost !== undefined) return;
  let reading = holder.lockPath;
  try {
    const now = statIdentity(holder.lockPath);
    if (now === undefined) lose(holder, "was deleted");
    else if (now !== holder.identity) lose(holder, "was replaced by another file");
    else {
      reading = infoPath(holder.lockPath);
      checkRecord(holder);
    }
    holder.note = undefined;
  } catch (err) {
    holder.note = `the instance lock ${holder.lockPath} still counts as held but could not be checked: ${unreadable(reading, err)}`;
  }
}

function checkRecord(holder: Holder): void {
  const seen = readRecord(infoPath(holder.lockPath));
  if (seen === undefined) lose(holder, "has no holder record any more");
  else if (seen.instanceId !== holder.record.instanceId)
    lose(holder, `is recorded as held by host "${seen.host}", pid ${seen.pid} (started ${seen.startedAt})`);
}

function lose(holder: Holder, what: string): void {
  holder.lost = `the instance lock ${holder.lockPath} ${what}`;
  stop(holder);
}

function stop(holder: Holder): void {
  if (holder.timer !== undefined) clearInterval(holder.timer);
  holder.timer = undefined;
}

function lostHealth(holder: Holder): ModuleHealth {
  return {
    ok: false,
    restartRequired: true,
    reason: `${holder.lost ?? ""}; this process no longer holds the database alone`,
  };
}

function discard(holder: Holder): void {
  stop(holder);
  holders.delete(holder.lockPath);
  if (holder.connection !== undefined) closeQuietly(holder.connection);
  holder.connection = undefined;
  unwatchExitWhenIdle();
}

function drop(holder: Holder): void {
  const connection = holder.connection;
  if (connection === undefined) return;
  stop(holder);
  refresh(holder);
  const lost = holder.lost !== undefined;
  if (holders.get(holder.lockPath) === holder) holders.delete(holder.lockPath);
  holder.connection = undefined;
  unwatchExitWhenIdle();
  if (lost) {
    closeQuietly(connection);
    return;
  }
  const removedInfo = removeQuietly(infoPath(holder.lockPath));
  const removed = removeQuietly(holder.lockPath);
  closeQuietly(connection);
  if (!removed) removeQuietly(holder.lockPath);
  if (!removedInfo) removeQuietly(infoPath(holder.lockPath));
}

function removeQuietly(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

function readRecord(path: string): HolderRecord | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
  const record = parseRecord(raw);
  if (record !== undefined) return record;
  throw Object.assign(new Error("it holds no complete holder record"), { code: INCOMPLETE_RECORD });
}

function parseRecord(raw: string): HolderRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("instanceId" in value && "pid" in value && "host" in value && "startedAt" in value)
  )
    return undefined;
  const { instanceId, pid, host, startedAt } = value;
  if (
    typeof instanceId !== "string" ||
    typeof host !== "string" ||
    typeof startedAt !== "string" ||
    typeof pid !== "number" ||
    !Number.isInteger(pid)
  )
    return undefined;
  return { instanceId, pid, host, startedAt };
}

function unreadable(path: string, err: unknown): string {
  return `${path} cannot be read (${messageOf(err)}). ${remedy(path, errorCode(err), "read")}`;
}

function remedy(path: string, code: unknown, access: "read" | "write"): string {
  switch (code) {
    case "EACCES":
    case "EPERM":
      return `Give the user this process runs as ${access} access to ${path} and its directory.`;
    case "EMFILE":
    case "ENFILE":
      return "Raise the limit of open files (ulimit -n) for this process.";
    case "EISDIR":
      return `Remove the directory at ${path} and restart this process.`;
    case "ENOTDIR":
      return `Make every part of the path before ${basename(path)} a directory.`;
    case "ELOOP":
      return `Remove the symbolic link in the path ${path} that leads back to itself.`;
    case "ENOSPC":
    case "EDQUOT":
      return `Free disk space where ${path} lies.`;
    case "EROFS":
      return `Make the file system of ${path} writable.`;
    case INCOMPLETE_RECORD:
      return "Restart this process, which writes the record anew.";
    default:
      return `Check ${path} and the disk it is on.`;
  }
}

function refusal(file: string, lockPath: string, optOut: string): string {
  const advice = `Stop that process, or set ${optOut} to run several processes on this database on purpose.`;
  const unrecorded = `${file} is in use by another process that has not recorded its host and PID (lock file ${lockPath}). ${advice}`;
  let seen: HolderRecord | undefined;
  try {
    seen = readRecord(infoPath(lockPath));
  } catch (err) {
    if (errorCode(err) === INCOMPLETE_RECORD) return unrecorded;
    return `${file} is in use by another process (lock file ${lockPath}), and who holds it is unknown: ${unreadable(infoPath(lockPath), err)} ${advice}`;
  }
  if (seen === undefined) return unrecorded;
  const sameProcess =
    seen.pid === process.pid && seen.host === hostname()
      ? " This is this process: the lock is held by another worker thread or through another route."
      : "";
  return `${file} is in use by another process: host "${seen.host}", pid ${seen.pid}, started ${seen.startedAt} (lock file ${lockPath}).${sameProcess} ${advice}`;
}

function refuseHeartbeatLock(file: string, legacyPath: string, opts: InstanceLockOptions): void {
  const optOut = opts.optOut ?? DEFAULT_OPT_OUT;
  let raw: string;
  let mtimeMs: number;
  try {
    raw = readFileSync(legacyPath, "utf8");
    mtimeMs = statSync(legacyPath).mtimeMs;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return;
    throw new KestrelBootError(
      opts.module,
      `${file}: whether a process of Kestrel 6 uses this database is unknown, because its heartbeat lock file ${unreadable(legacyPath, err)} Set ${optOut} to run several processes on this database on purpose.`,
      "instance-locked",
    );
  }
  const advice = `A process of Kestrel 6 does not see the lock of this version: stop it, or delete ${legacyPath} once no process uses the database. Set ${optOut} to run several processes on this database on purpose.`;
  const seen = readHeartbeat(raw);
  if (seen === undefined) {
    if (Date.now() - mtimeMs > HEARTBEAT_DEFAULT_TTL_MS) return;
    throw new KestrelBootError(
      opts.module,
      `${file} is locked by ${legacyPath}, a heartbeat lock file of Kestrel 6 that is unreadable and was written within the last ${HEARTBEAT_DEFAULT_TTL_MS / 1000} s. ${advice}`,
      "instance-locked",
    );
  }
  const expiry = Date.parse(seen.heartbeatAt) + seen.ttlMs;
  if (!(Date.now() <= expiry)) return;
  throw new KestrelBootError(
    opts.module,
    `${file} is in use by a process of Kestrel 6: host "${seen.host}", pid ${seen.pid}, started ${seen.startedAt}, last heartbeat ${seen.heartbeatAt} (lock file ${legacyPath}); the file counts as abandoned from ${new Date(expiry).toISOString()} if no further heartbeat follows. ${advice}`,
    "instance-locked",
  );
}

interface Heartbeat {
  host: string;
  pid: number;
  startedAt: string;
  heartbeatAt: string;
  ttlMs: number;
}

function readHeartbeat(raw: string): Heartbeat | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("host" in value && "pid" in value && "startedAt" in value && "heartbeatAt" in value && "ttlMs" in value)
  )
    return undefined;
  const { host, pid, startedAt, heartbeatAt, ttlMs } = value;
  if (
    typeof host !== "string" ||
    typeof startedAt !== "string" ||
    typeof heartbeatAt !== "string" ||
    typeof pid !== "number" ||
    typeof ttlMs !== "number"
  )
    return undefined;
  if (Number.isNaN(Date.parse(heartbeatAt)) || !Number.isFinite(ttlMs) || ttlMs <= 0) return undefined;
  return { host, pid, startedAt, heartbeatAt, ttlMs };
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): unknown {
  return typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
}
