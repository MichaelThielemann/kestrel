import { closeSync, copyFileSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";
import { databaseLossState, openDatabaseFile } from "./database-file.ts";
import { markRestoredThisBoot } from "./restore-sidecar.ts";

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
 * answers `deferred`, or `none` without a prepared file; it throws when there is a prepared file and no
 * database.
 */
export function applyPreparedRestore(file: string, prepared: string, options: PreparedRestoreOptions = {}): PreparedRestoreOutcome {
  const target = linkTarget(file);
  const log: Log = options.log ?? (() => {});
  if (databaseLossState(file).savers.size > 0) {
    if (sizeOf(prepared) === null) return { outcome: "none" };
    if (sizeOf(target) === null) throw new Error(`the prepared restore ${prepared} is waiting, but there is no database at ${target} while this process has it open; stop the process and start it again`);
    return { outcome: "deferred" };
  }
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

/** A module that prepares restores of a database file: `replication/sqlite` or `backup/blobstore`. */
export type RestoreModule = "replication" | "backup";

/**
 * What a start did with the restore one module had prepared. `key` and `size` name the backup of an
 * applied restore of `backup`. `superseded`: the restore `replication` had prepared took its place, and
 * the prepared file of `backup` is at `setAside`.
 */
export type ModuleRestoreOutcome =
  | Exclude<PreparedRestoreOutcome, { outcome: "applied" }>
  | { outcome: "applied"; file: string; previous: string | null; key?: string; size?: number }
  | { outcome: "superseded"; setAside: string };

/** How {@link applyModuleRestore} and {@link applyPreparedRestores} treat what was prepared. */
export interface ModuleRestoreOptions {
  /** Runs once a prepared file passed its check, before the database is moved. */
  beforeSwap?: () => void;
  /** As `log` of {@link PreparedRestoreOptions}; also gets a line for a prepared file that is set aside. */
  log?: (message: string, details: Record<string, unknown>) => void;
}

/** The line of the marker of `backup` that says the prepared file has to be a database. */
export const DATABASE_MARKER_LINE = "sqlite";

/** The prepared restore of `module` next to `file`, and for `backup` the marker without which it is none. */
export function preparedRestoreFiles(file: string, module: "backup"): { prepared: string; marker: string };
export function preparedRestoreFiles(file: string, module: RestoreModule): { prepared: string; marker: string | null };
export function preparedRestoreFiles(file: string, module: RestoreModule): { prepared: string; marker: string | null } {
  return module === "replication" ? { prepared: `${file}.restore`, marker: null } : { prepared: `${file}.restore-pending`, marker: `${file}.restore-marker` };
}

interface RestoreModules {
  loaded: Set<RestoreModule>;
  reports: Map<string, ModuleRestoreOutcome>;
  backupStarts: Map<string, { boot: number | undefined; start: BackupStart }>;
}

const MODULES_KEY = Symbol.for("kestrel.preparedRestores");

function restoreModules(): RestoreModules {
  const existing: unknown = Reflect.get(globalThis, MODULES_KEY);
  if (typeof existing === "object" && existing !== null && "loaded" in existing) return boundaryCast<RestoreModules>(existing, "host");
  const created: RestoreModules = { loaded: new Set(), reports: new Map(), backupStarts: new Map() };
  Reflect.set(globalThis, MODULES_KEY, created);
  return created;
}

/** Says that `module` is loaded in this process, so that {@link applyPreparedRestores} of the other one applies its restores too. */
export function announceRestoreModule(module: RestoreModule): void {
  restoreModules().loaded.add(module);
}

/** Whether `replication` is loaded and has a restore of `file` prepared, which the next start applies in place of one of `backup`. */
export function hasOutrankingRestore(file: string): boolean {
  return restoreModules().loaded.has("replication") && sizeOf(preparedRestoreFiles(file, "replication").prepared) !== null;
}

async function holdsDatabase(file: string): Promise<boolean> {
  const reader = await openDatabaseFile(file);
  if (reader === null) return false;
  try {
    const head = new Uint8Array(MAGIC.length);
    await reader.handle.read(head, 0, head.length, 0);
    return Buffer.from(head).toString("latin1") === MAGIC;
  } finally {
    await reader.release();
  }
}

/**
 * Applies the restore `module` prepared for `file` as {@link applyPreparedRestore} does. One of
 * `backup` needs its marker, without which it is left alone; it has to be a database when the marker
 * says so or `file` is one. A `deferred` one keeps its prepared file and marker.
 */
export async function applyModuleRestore(file: string, module: RestoreModule, options: ModuleRestoreOptions = {}): Promise<ModuleRestoreOutcome> {
  const { prepared, marker } = preparedRestoreFiles(file, module);
  if (marker === null) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${prepared}.part${suffix}`, { force: true });
    return applyPreparedRestore(file, prepared, options);
  }
  const size = sizeOf(prepared);
  if (size === null) applyPreparedRestore(file, prepared, options.log === undefined ? {} : { log: options.log });
  if (size === null || sizeOf(marker) === null) {
    rmSync(marker, { force: true });
    return { outcome: "none" };
  }
  const [key = "", content] = readFileSync(marker, "utf8").trim().split("\n");
  const result = applyPreparedRestore(file, prepared, { ...options, databaseOnly: content === DATABASE_MARKER_LINE || (await holdsDatabase(file)) });
  if (result.outcome !== "deferred") rmSync(marker, { force: true });
  return result.outcome === "applied" ? { ...result, key, size } : result;
}

function setAsideBackupRestore(file: string, log: Log): ModuleRestoreOutcome | null {
  const { prepared, marker } = preparedRestoreFiles(file, "backup");
  if (sizeOf(prepared) === null || sizeOf(marker) === null) return null;
  const superseded = `${resolve(file)}.restore-superseded-`;
  const setAside = superseded + freeStamp(superseded);
  renameSync(prepared, setAside);
  rmSync(marker, { force: true });
  log(`the restore prepared by replication replaces the one prepared by backup, which is at ${setAside}`, { file, setAside });
  return { outcome: "superseded", setAside };
}

/**
 * Applies, at the start of the boot `bootStartedAt` and before `module` opens a connection on `file`,
 * the restores prepared by `module` and by the other module that {@link announceRestoreModule} named,
 * records the restore in the `restoreSidecar`, and answers what happened to the one of `module`; the
 * other module gets its answer from its own call. With both prepared, the one of `replication` is
 * applied and the one of `backup` set aside, unless the former fails its check.
 */
export async function applyPreparedRestores(file: string, module: RestoreModule, bootStartedAt: number, options: ModuleRestoreOptions = {}): Promise<ModuleRestoreOutcome> {
  const { loaded, reports } = restoreModules();
  const report = (of: RestoreModule): string => `${instanceLockFile(file) ?? file}\n${String(bootStartedAt)}\n${of}`;
  const earlier = reports.get(report(module));
  if (earlier !== undefined) {
    reports.delete(report(module));
    return earlier;
  }
  const log: Log = options.log ?? (() => {});
  const record = (): void => markRestoredThisBoot(file, bootStartedAt, true);
  const apply = (of: RestoreModule, beforeSwap: () => void): Promise<ModuleRestoreOutcome> => applyModuleRestore(file, of, { log, beforeSwap });
  const other: RestoreModule = module === "replication" ? "backup" : "replication";
  if (!loaded.has(other)) return apply(module, record);
  if (databaseLossState(file).savers.size > 0) {
    if (sizeOf(linkTarget(file)) === null) await apply(other, record);
    return apply(module, record);
  }
  const replica = preparedRestoreFiles(file, "replication").prepared;
  const backupFirst = sizeOf(linkTarget(file)) === null && sizeOf(replica) !== null && faultOf(replica, true) !== null;
  const done = new Map<RestoreModule, ModuleRestoreOutcome>();
  for (const next of backupFirst ? (["backup", "replication"] as const) : (["replication", "backup"] as const)) {
    if (done.has(next)) continue;
    done.set(next, await apply(next, () => {
      const superseded = next === "replication" ? setAsideBackupRestore(file, log) : null;
      if (superseded !== null) done.set("backup", superseded);
      record();
    }));
  }
  const theirs = done.get(other);
  if (theirs !== undefined && theirs.outcome !== "none") reports.set(report(other), theirs);
  return done.get(module) ?? { outcome: "none" };
}

/** What `backup` tells a module set up after it about its start on a file. */
export interface BackupStart {
  restoreOnStart: boolean;
  /** Set when this start filled the missing file from the backup; answers when that data was backed up, or null where the store does not say. */
  restoredFrom?: () => Promise<string | null>;
}

/** Keeps the start of `backup` on `file` in the boot `boot` for {@link takeBackupStart}; the returned function drops it. */
export function recordBackupStart(file: string, boot: number | undefined, start: BackupStart): () => void {
  const key = instanceLockFile(file) ?? file;
  restoreModules().backupStarts.set(key, { boot, start });
  return () => void restoreModules().backupStarts.delete(key);
}

/** The start `backup` recorded on `file` earlier in the boot `boot`, dropping it; undefined when `backup` was not set up before. */
export function takeBackupStart(file: string, boot: number | undefined): BackupStart | undefined {
  const key = instanceLockFile(file) ?? file;
  const found = restoreModules().backupStarts.get(key);
  restoreModules().backupStarts.delete(key);
  return found !== undefined && found.boot === boot ? found.start : undefined;
}
