import {
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
  type Stats,
} from "node:fs";
import { dirname } from "node:path";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";

const OWNER = 0o600;
const GROUP = 0o060;
const CHUNK = 1024 * 1024;
const READ_ONLY_URI = /^file:[^#]*[?&]mode=(?:ro|rw)(?:[&#]|$)/;

function statOf(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function letsGroupWrite(path: string, created: Stats): boolean {
  const directory = statOf(dirname(path));
  return directory !== undefined && (directory.mode & 0o1020) === 0o020 && directory.gid === created.gid;
}

function groupBits(path: string, created: Stats, replaced: Stats | undefined): number {
  if (replaced !== undefined && replaced.gid === created.gid) return replaced.mode & GROUP;
  return letsGroupWrite(path, created) ? GROUP : 0;
}

function grant(fd: number, path: string, replaced: Stats | undefined): void {
  if (process.platform === "win32") return;
  try {
    const bits = groupBits(path, fstatSync(fd), replaced);
    if (bits !== 0) fchmodSync(fd, OWNER | bits);
  } catch {
    return;
  }
}

function create(path: string, replaced: Stats | undefined): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, "wx", OWNER);
  } catch {
    return undefined;
  }
  grant(fd, path, replaced);
  return fd;
}

/**
 * Creates the directory `path`, whose parent exists, for its owner only. The group gets it too where the parent lets
 * that group write. A directory that exists is left as it is, and a failure to create one throws as `mkdir` does.
 */
export function createPrivateDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (cause) {
    if (statOf(path)?.isDirectory() === true) return;
    throw cause;
  }
  if (process.platform === "win32") return;
  try {
    const created = statSync(path);
    if (letsGroupWrite(path, created)) chmodSync(path, 0o770 | (created.mode & 0o2000));
  } catch {
    return;
  }
}

/**
 * Creates the empty file `path` for its owner only, for SQLite or a write to fill. The group reads and writes it where
 * its directory lets that group write; others never get rights. A file that exists is neither opened nor changed, and a
 * failure is left to the write that follows, which names it. Windows has no such permissions.
 */
export function createPrivateFile(path: string): void {
  const fd = create(path, undefined);
  if (fd !== undefined) closeSync(fd);
}

/**
 * {@link createPrivateFile} for a file that takes the place of `replaces`: what is at `path` is removed first, and the
 * new file keeps the group rights of `replaces` when it has the same group.
 */
export function recreatePrivateFile(path: string, replaces: string = path): void {
  const replaced = statOf(replaces);
  rmSync(path, { force: true });
  const fd = create(path, replaced);
  if (fd !== undefined) closeSync(fd);
}

/** Gives the group of `path`, a file just written for its owner only, the rights {@link recreatePrivateFile} would. */
export function shareWithGroup(path: string, replaces: string): void {
  if (process.platform === "win32") return;
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return;
  }
  try {
    grant(fd, path, statOf(replaces));
  } finally {
    closeSync(fd);
  }
}

/** Removes a file left half written; a removal that fails is ignored, so the failure that led here stays the one reported. */
export function discardFile(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    return;
  }
}

/**
 * Copies `from` to a new file at `to` as {@link recreatePrivateFile} creates it, instead of with the permissions of
 * `from` as `copyFile` would. A copy that fails leaves no file at `to`. Neither file may have an open database connection in this process.
 */
export function copyPrivateFile(from: string, to: string, replaces: string = to): void {
  const source = openSync(from, "r");
  try {
    const replaced = statOf(replaces);
    rmSync(to, { force: true });
    const target = openSync(to, "wx", OWNER);
    let complete = false;
    try {
      try {
        grant(target, to, replaced);
        const chunk = Buffer.alloc(CHUNK);
        for (let read = readSync(source, chunk); read > 0; read = readSync(source, chunk)) {
          for (let written = 0; written < read;) written += writeSync(target, chunk, written, read - written);
        }
      } finally {
        closeSync(target);
      }
      complete = true;
    } finally {
      if (!complete) discardFile(to);
    }
  } finally {
    closeSync(source);
  }
}

/** The path SQLite opens for the database `file`, which may be a symlink or a `file:` URI; `undefined` for one in memory. */
export function databaseFilePath(file: string): string | undefined {
  return instanceLockFile(file)?.slice(0, -".instance-lock".length);
}

/** {@link createPrivateFile} for a database before its first connection, so its `-wal` and `-shm` get the same rights. */
export function createDatabaseFile(file: string): void {
  const path = databaseFilePath(file);
  if (path !== undefined && !READ_ONLY_URI.test(file)) createPrivateFile(path);
}
