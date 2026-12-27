import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, rmSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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

const STAMP = String.raw`\d{8}T\d{9}Z`;
const LOG = "(?:-wal|-shm)?";
const COPY_ENDINGS = new RegExp(
  `^(?:|-wal|-shm|\\.part${LOG}|\\.(?:restore|restore-pending|restore-incoming|rebuilding)(?:\\.part)?${LOG}|\\.restore\\.[0-9a-f]{8}\\.part|\\.restore-(?:rejected|superseded)-${STAMP}|\\.previous-${STAMP}${LOG}|\\.(?:detached|moving)-${STAMP}-wal)$`,
);

const isDatabaseFile = (name: string, base: string): boolean =>
  name.startsWith(base) && COPY_ENDINGS.test(name.slice(base.length));

function othersEnter(directory: string): boolean {
  for (let current = directory; ; current = dirname(current)) {
    const stats = statOf(current);
    if (stats === undefined || (stats.mode & 0o001) === 0) return false;
    if (dirname(current) === current) return true;
  }
}

function openToOthers(file: string): Stats | undefined {
  try {
    const stats = lstatSync(file, { throwIfNoEntry: false });
    return stats !== undefined && !stats.isSymbolicLink() && (stats.mode & OTHERS) !== 0 ? stats : undefined;
  } catch {
    return undefined;
  }
}

function exposedBeside(database: string): string[] {
  const directory = dirname(database);
  if (!othersEnter(directory)) return [];
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    names = [basename(database)];
  }
  return names.filter((name) => isDatabaseFile(name, basename(database))).map((name) => join(directory, name));
}

function exposedFiles(file: string, path: string): string[] {
  const places = new Set(file.startsWith("file:") ? [path] : [path, resolve(file)]);
  const found = new Map<string, string>();
  for (const name of [...places].flatMap(exposedBeside)) {
    const stats = openToOthers(name);
    if (stats === undefined) continue;
    const identity = `${String(stats.dev)}:${String(stats.ino)}`;
    if (!found.has(identity)) found.set(identity, name);
  }
  return [...found.values()].sort();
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
  const exposed = path === undefined ? [] : exposedFiles(file, path);
  const [first] = exposed;
  if (path === undefined || first === undefined) return null;
  const listed = exposed.join(", ");
  if (!keepsPermissions(first)) {
    return {
      code: "database-permissions-not-kept",
      message: `persistence/sqlite: other users can read ${listed}, since the file system of ${dirname(first)} keeps no file permissions; ${PASSWORDS}`,
      hint: "change the mount options of that file system, or move the database to one that keeps permissions",
    };
  }
  return {
    code: "database-readable-by-others",
    message: `persistence/sqlite: other users can read ${listed} (owner uid ${String(statOf(first)?.uid)}), since the files grant it and every directory above lets them in; ${PASSWORDS}`,
    hint: `chmod o-rwx ${exposed.map(quoted).join(" ")}`,
  };
}
