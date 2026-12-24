import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readdirSync, rmSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { databaseFilePath } from "@michaelthielemann/kestrel-contracts/helpers/private-file";

const OTHERS = 0o006;
const PASSWORDS = "a database file holds the password hashes of the accounts";

function statOf(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function isDatabaseFile(name: string, base: string): boolean {
  if (!name.startsWith(base)) return false;
  const rest = name.slice(base.length);
  if (rest === "" || rest === "-wal" || rest === "-shm") return true;
  return /^\.(?:previous-|detached-|moving-|restore)/.test(rest) && !/^\.restore-(?:marker|staged)/.test(rest);
}

function othersEnter(directory: string): boolean {
  for (let current = directory; ; current = dirname(current)) {
    const stats = statOf(current);
    if (stats === undefined || (stats.mode & 0o001) === 0) return false;
    if (dirname(current) === current) return true;
  }
}

function exposedFiles(path: string): string[] {
  const directory = dirname(path);
  if (!othersEnter(directory)) return [];
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    names = [basename(path)];
  }
  return names
    .filter((name) => isDatabaseFile(name, basename(path)))
    .sort()
    .map((name) => join(directory, name))
    .filter((file) => ((statOf(file)?.mode ?? 0) & OTHERS) !== 0);
}

function keepsPermissions(path: string): boolean {
  const probe = `${path}.permissions-${randomUUID()}`;
  try {
    const fd = openSync(probe, "wx", 0o600);
    try {
      return (fstatSync(fd).mode & 0o077) === 0;
    } finally {
      closeSync(fd);
      rmSync(probe, { force: true });
    }
  } catch {
    return true;
  }
}

const quoted = (path: string): string => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

/** A start warning about database files others can reach: `code` names the cause, `hint` the fix. */
export interface Exposure {
  code: "database-readable-by-others" | "database-permissions-not-kept";
  message: string;
  hint: string;
}

/**
 * The warning for database files that other users of the machine can read or write, or `null` when every one is out of
 * their reach, for a database in memory and on Windows.
 */
export function exposureWarning(file: string): Exposure | null {
  if (process.platform === "win32") return null;
  const path = databaseFilePath(file);
  const exposed = path === undefined ? [] : exposedFiles(path);
  if (path === undefined || exposed.length === 0) return null;
  const listed = exposed.join(", ");
  if (!keepsPermissions(path)) {
    return { code: "database-permissions-not-kept", message: `persistence/sqlite: other users can read ${listed}, since the file system of ${dirname(path)} keeps no file permissions; ${PASSWORDS}`, hint: "change the mount options of that file system, or move the database to one that keeps permissions" };
  }
  return { code: "database-readable-by-others", message: `persistence/sqlite: other users can read ${listed} (owner uid ${String(statOf(path)?.uid)}), since the files grant it and every directory above lets them in; ${PASSWORDS}`, hint: `chmod o-rwx ${exposed.map(quoted).join(" ")}` };
}
