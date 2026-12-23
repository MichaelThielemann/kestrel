import { closeSync, copyFileSync, fsyncSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { databaseLossState } from "./database-file.ts";

/** How {@link applyPreparedRestore} treats what was prepared. */
export interface PreparedRestoreOptions {
  /** `false` also takes a non-empty file that is no SQLite database, for a `file` that is none either. Default `true`. */
  databaseOnly?: boolean;
  /** Runs once the prepared file passed its check, before the database is moved; a stop after it applies the restore again. */
  beforeSwap?: () => void;
  /** Gets a line for every replaced or rejected database that is removed, and one for a folder that cannot be listed. */
  log?: (message: string, details: Record<string, unknown>) => void;
}

/**
 * What {@link applyPreparedRestore} did. `file` is where the database is, the target of a symlink, and
 * `previous` the name of the one it took the place of, null without one. A prepared file that fails its
 * check is at `setAside` and the database is untouched. `deferred` leaves the prepared file and the
 * database as they are, because this process has the database open.
 */
export type PreparedRestoreOutcome =
  | { outcome: "none" }
  | { outcome: "deferred" }
  | { outcome: "applied"; file: string; previous: string | null }
  | { outcome: "rejected"; reason: string; setAside: string };

const KEPT = 3;
const MAGIC = "SQLite format 3\0";
const SQLITE_ENVIRONMENT = new Set([3, 7, 10, 13, 14, 23]);

type Log = NonNullable<PreparedRestoreOptions["log"]>;

const sizeOf = (path: string): number | null => statSync(path, { throwIfNoEntry: false })?.size ?? null;

function freeStamp(prefix: string): string {
  for (let at = Date.now(); ; at++) {
    const time = new Date(at).toISOString().replace(/[-:.]/g, "");
    if (sizeOf(prefix + time) === null) return time;
  }
}

function linkTarget(file: string): string {
  let path = resolve(file);
  for (let hops = 0; hops < 40; hops++) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
    path = resolve(realpathSync(dirname(path)), readlinkSync(path));
  }
  throw new Error(`too many symbolic links at ${file}`);
}

function stamped(target: string, infix: string, ending: string): string[] {
  const prefix = `${basename(target)}${infix}`;
  let names: string[];
  try {
    names = readdirSync(dirname(target));
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return [];
    throw cause;
  }
  return names
    .filter((name) => name.startsWith(prefix) && name.endsWith(ending) && /^\d{8}T\d{9}Z$/.test(name.slice(prefix.length, name.length - ending.length)))
    .sort()
    .map((name) => join(dirname(target), name));
}

function sync(path: string): void {
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function settleMovedLog(target: string): void {
  for (const moving of stamped(target, ".moving-", "-wal")) {
    const previous = `${target}.previous-${moving.slice(`${target}.moving-`.length, -"-wal".length)}`;
    renameSync(moving, sizeOf(previous) === null ? `${target}-wal` : `${previous}-wal`);
  }
}

function hasMagic(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(MAGIC.length);
    readSync(fd, head, 0, head.length, 0);
    return head.toString("latin1") === MAGIC;
  } finally {
    closeSync(fd);
  }
}

function databaseFault(path: string): string | null {
  const url = pathToFileURL(path);
  url.searchParams.set("immutable", "1");
  try {
    const db = new DatabaseSync(url, { readOnly: true });
    try {
      const verdict = db.prepare("PRAGMA quick_check(1)").get()?.["quick_check"];
      if (verdict !== "ok") return `quick_check: ${String(verdict)}`;
      return db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get() === undefined ? "it holds no table" : null;
    } finally {
      db.close();
    }
  } catch (cause) {
    const code: unknown = cause instanceof Error && "errcode" in cause ? cause.errcode : undefined;
    if (cause instanceof Error && typeof code === "number" && !SQLITE_ENVIRONMENT.has(code & 0xff)) return cause.message;
    throw cause;
  }
}

function faultOf(prepared: string, databaseOnly: boolean): string | null {
  if (sizeOf(prepared) === 0) return "it is empty";
  if (!hasMagic(prepared)) return databaseOnly ? "it is not a SQLite database" : null;
  return databaseFault(prepared);
}

function prune(target: string, infix: string, log: Log): void {
  for (const old of stamped(target, infix, "").slice(0, -KEPT)) {
    for (const suffix of ["-wal", "-shm", ""]) rmSync(old + suffix, { force: true });
    log(`removed ${old}, since the newest ${KEPT} of its kind are kept`, { file: old });
  }
}

function settle(target: string, prepared: string, log: Log): void {
  try {
    settleMovedLog(target);
  } catch (cause) {
    const code: unknown = cause instanceof Error && "code" in cause ? cause.code : undefined;
    if (code !== "EACCES" && code !== "EPERM") throw cause;
    const unlisted = `cannot list ${dirname(target)}, so an interrupted restore of ${target} cannot be recognized`;
    if (sizeOf(prepared) !== null) throw new Error(`${unlisted} and the prepared restore ${prepared} is not applied; allow reading the folder or remove ${prepared}`, { cause });
    log(unlisted, { file: target });
  }
}

function copyBeside(prepared: string, target: string): string {
  const incoming = `${target}.restore-incoming`;
  try {
    copyFileSync(prepared, incoming);
    sync(incoming);
  } catch (cause) {
    rmSync(incoming, { force: true });
    throw new Error(`cannot copy the prepared restore ${prepared} to ${dirname(target)}, which needs ${String(sizeOf(prepared))} bytes there: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  return incoming;
}

/**
 * Puts `prepared` in place of the database `file` at a start, before any connection on it is open;
 * a symlinked `file` is followed. The prepared file is checked first: it has to pass `quick_check`
 * and hold a table. One that fails gets the name `<file>.restore-rejected-<time>`; while there is no
 * database to start on instead, this throws and leaves it where it is. The database it takes the
 * place of keeps its content as `<target>.previous-<time>`, its `-wal` with it; the newest three such
 * files are kept, and as many rejected ones. A stop at any point leaves a state the next call
 * completes. A folder that cannot be listed only throws while something is prepared. While an entry of
 * `databaseLossState(file).savers` shows that this process has the database open, it moves nothing and
 * answers `deferred`, or `none` without a prepared file.
 */
export function applyPreparedRestore(file: string, prepared: string, options: PreparedRestoreOptions = {}): PreparedRestoreOutcome {
  const target = linkTarget(file);
  const log: Log = options.log ?? (() => {});
  if (databaseLossState(file).savers.size > 0) return sizeOf(prepared) === null ? { outcome: "none" } : { outcome: "deferred" };
  settle(target, prepared, log);
  if (sizeOf(prepared) === null) return { outcome: "none" };
  const reason = faultOf(prepared, options.databaseOnly ?? true);
  if (reason !== null) {
    if (!sizeOf(target)) throw new Error(`the prepared restore ${prepared} is not usable (${reason}) and there is no database at ${target} to start on; replace ${prepared} or remove it`);
    const rejected = `${resolve(file)}.restore-rejected-`;
    const setAside = rejected + freeStamp(rejected);
    renameSync(prepared, setAside);
    prune(resolve(file), ".restore-rejected-", log);
    return { outcome: "rejected", reason, setAside };
  }
  sync(prepared);
  const incoming = statSync(dirname(prepared)).dev === statSync(dirname(target)).dev ? prepared : copyBeside(prepared, target);
  options.beforeSwap?.();
  const time = freeStamp(`${target}.previous-`);
  let previous: string | null = null;
  if (sizeOf(target) === null) {
    if (sizeOf(`${target}-wal`) !== null) renameSync(`${target}-wal`, `${target}.detached-${time}-wal`);
    rmSync(`${target}-shm`, { force: true });
  } else {
    previous = `${target}.previous-${time}`;
    const hasLog = sizeOf(`${target}-wal`) !== null;
    if (hasLog) renameSync(`${target}-wal`, `${target}.moving-${time}-wal`);
    rmSync(`${target}-shm`, { force: true });
    renameSync(target, previous);
    if (hasLog) renameSync(`${target}.moving-${time}-wal`, `${previous}-wal`);
  }
  renameSync(incoming, target);
  if (incoming !== prepared) rmSync(prepared);
  prune(target, ".previous-", log);
  return { outcome: "applied", file: target, previous };
}
