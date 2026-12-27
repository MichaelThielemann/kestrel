import { readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { ModuleHealth } from "./defineModule.ts";

/** Options for `acquireInstanceLock` of `@michaelthielemann/kestrel-contracts/helpers/instance-lock`. */
export interface InstanceLockOptions {
  /** The module taking the lock, named as `KestrelBootError.module` when another process holds it. */
  module: string;
  /** The setting that lets several processes share the database on purpose, quoted in the refusal. Default `allowConcurrentProcesses: true`. */
  optOut?: string;
}

/** One holder's share of the instance lock on a database file. */
export interface InstanceLock {
  /**
   * Gives up this holder's share. The lock and its holder record are removed and the operating
   * system lock is released with the last share in the process. Calling it again does nothing, and
   * it never throws.
   */
  release(): void;
  /**
   * The lock's state, synchronous and without I/O: the answer of the latest check. A check runs every
   * 5 s on an unref'd timer, which the last `release()` clears, and writes nothing. `ok: false` with
   * `restartRequired: true` once a check found the lock file deleted or replaced, or the holder
   * record missing or naming another instance: this process no longer holds the database alone and
   * has to restart. A lock that could not be checked stays `ok: true` and carries a `note`.
   */
  health(): ModuleHealth;
}

const MEMORY = ":memory:";
const URI_SCHEME = "file:";
const MAX_LINK_HOPS = 40;

/**
 * The lock file for a database file: the file's real path with `.instance-lock` appended, resolved
 * through symlinks, including ones whose target does not exist yet, so that every spelling of
 * one database names the same lock before and after the database file is created. Each `..`
 * applies as the system opens the file: on Windows to the name as written, elsewhere to the
 * directory a symlink leads to. A SQLite `file:` URI names the lock of the file in its path.
 * `undefined` for a name that takes no lock: an in-memory or temporary database. The lock file
 * is a SQLite database that no process reads or writes except to take its lock, and the holder
 * record sits beside it as `<lock file>.info`. Neither belongs in a replica, snapshot or backup
 * of the database.
 */
export function instanceLockFile(file: string): string | undefined {
  const path = databasePath(file);
  return path === undefined ? undefined : `${canonicalPath(path)}.instance-lock`;
}

/**
 * The heartbeat lock file `<file>.instance` that Kestrel 6 wrote for a database file, in the same
 * place as {@link instanceLockFile}. `undefined` for a name that takes no lock.
 */
export function heartbeatLockFile(file: string): string | undefined {
  const path = databasePath(file);
  return path === undefined ? undefined : `${canonicalPath(path)}.instance`;
}

function databasePath(file: string): string | undefined {
  if (file === "" || file === MEMORY) return undefined;
  if (!file.startsWith(URI_SCHEME)) return file;
  const rest = file.slice(URI_SCHEME.length);
  const end = rest.search(/[?#]/);
  const query = end === -1 ? "" : rest.slice(end + 1).split("#")[0];
  let path = end === -1 ? rest : rest.slice(0, end);
  if (path.startsWith("//")) {
    const slash = path.indexOf("/", 2);
    path = slash === -1 ? "" : path.slice(slash);
  }
  path = decoded(path);
  if (process.platform === "win32" && /^\/[A-Za-z]:/.test(path)) path = path.slice(1);
  const params = new URLSearchParams(query);
  if (
    path === "" ||
    path === MEMORY ||
    params.getAll("mode").at(-1) === "memory" ||
    params.getAll("vfs").at(-1) === "memdb"
  )
    return undefined;
  return path;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function canonicalPath(file: string): string {
  const absolute = isAbsolute(file) ? file : `${process.cwd()}${sep}${file}`;
  try {
    return realpathSync.native(absolute);
  } catch {
    return physicalPath(absolute);
  }
}

function physicalPath(absolute: string): string {
  return process.platform === "win32" ? windowsPhysicalPath(absolute) : posixPhysicalPath(absolute);
}

function windowsPhysicalPath(absolute: string): string {
  let path = resolve(absolute);
  for (let hops = 0; hops < MAX_LINK_HOPS; hops++) {
    const followed = followFirstLink(path);
    if (followed === undefined) return path;
    path = followed;
  }
  return path;
}

function followFirstLink(path: string): string | undefined {
  const { root } = parse(path);
  const parts = path
    .slice(root.length)
    .split(sep)
    .filter((part) => part !== "");
  let current = root;
  for (const [index, part] of parts.entries()) {
    const next = join(current, part);
    const target = linkTarget(next);
    if (target !== undefined) return resolve(current, target, ...parts.slice(index + 1));
    current = next;
  }
  return undefined;
}

function posixPhysicalPath(absolute: string): string {
  let current = parse(absolute).root;
  const pending = absolute.slice(current.length).split(sep).reverse();
  let hops = 0;
  for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const path = join(current, part);
    const target = hops < MAX_LINK_HOPS ? linkTarget(path) : undefined;
    if (target === undefined) {
      current = path;
      continue;
    }
    hops++;
    const root = isAbsolute(target) ? parse(target).root : "";
    if (root !== "") current = root;
    pending.push(...target.slice(root.length).split(sep).reverse());
  }
  return current;
}

function linkTarget(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}
