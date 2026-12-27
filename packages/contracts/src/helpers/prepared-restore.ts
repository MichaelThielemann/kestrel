import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";
import { databaseLossState, openDatabaseFile } from "./database-file.ts";
import { copyPrivateFile } from "./private-file.ts";
import { markRestoredThisBoot } from "./restore-sidecar.ts";
import { storageErrorText } from "./storage-reason.ts";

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
    .filter(
      (name) =>
        name.startsWith(prefix) &&
        name.endsWith(ending) &&
        /^\d{8}T\d{9}Z$/.test(name.slice(prefix.length, name.length - ending.length)),
    )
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
      return db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
        .get() === undefined
        ? "it holds no table"
        : null;
    } finally {
      db.close();
    }
  } catch (cause) {
    const code: unknown = cause instanceof Error && "errcode" in cause ? cause.errcode : undefined;
    if (cause instanceof Error && typeof code === "number" && !SQLITE_ENVIRONMENT.has(code & 0xff))
      return cause.message;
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
    if (sizeOf(prepared) !== null)
      throw new Error(
        `${unlisted} and the prepared restore ${prepared} is not applied; allow reading the folder or remove ${prepared}`,
        { cause },
      );
    log(unlisted, { file: target });
  }
}

function copyBeside(prepared: string, target: string): string {
  const incoming = `${target}.restore-incoming`;
  try {
    copyPrivateFile(prepared, incoming, target);
    sync(incoming);
  } catch (cause) {
    rmSync(incoming, { force: true });
    throw new Error(
      `cannot copy the prepared restore ${prepared} to ${dirname(target)}, which needs ${String(sizeOf(prepared))} bytes there: ${storageErrorText(cause)}`,
      { cause },
    );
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
export function applyPreparedRestore(
  file: string,
  prepared: string,
  options: PreparedRestoreOptions = {},
): PreparedRestoreOutcome {
  const target = linkTarget(file);
  const log: Log = options.log ?? (() => {});
  if (databaseLossState(file).savers.size > 0) {
    if (sizeOf(prepared) === null) return { outcome: "none" };
    if (sizeOf(target) === null)
      throw new Error(
        `the prepared restore ${prepared} is waiting, but there is no database at ${target} while this process has it open; stop the process and start it again`,
      );
    return { outcome: "deferred" };
  }
  settle(target, prepared, log);
  if (sizeOf(prepared) === null) return { outcome: "none" };
  const reason = faultOf(prepared, options.databaseOnly ?? true);
  if (reason !== null) {
    if (!sizeOf(target))
      throw new Error(
        `the prepared restore ${prepared} is not usable (${reason}) and there is no database at ${target} to start on; replace ${prepared} or remove it`,
      );
    const rejected = `${resolve(file)}.restore-rejected-`;
    const setAside = rejected + freeStamp(rejected);
    renameSync(prepared, setAside);
    prune(resolve(file), ".restore-rejected-", log);
    return { outcome: "rejected", reason, setAside };
  }
  sync(prepared);
  const incoming =
    statSync(dirname(prepared)).dev === statSync(dirname(target)).dev ? prepared : copyBeside(prepared, target);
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
 * What a start did with a prepared restore. `key` and `size` name the backup of an applied restore of
 * `backup`. `superseded`: the restore `replication` had prepared took its place, and the prepared file
 * of `backup` is at `setAside`.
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

/** The prepared restore of `module` next to `file`, and the marker that says kestrel staged it for this file. */
export function preparedRestoreFiles(file: string, module: RestoreModule): { prepared: string; marker: string } {
  return module === "replication"
    ? { prepared: `${file}.restore`, marker: `${file}.restore-staged` }
    : { prepared: `${file}.restore-pending`, marker: `${file}.restore-marker` };
}

/** Says that `replication.prepareRestore` staged the prepared file of `replication` next to `file` for that file. */
export function markPreparedRestore(file: string): void {
  const { marker } = preparedRestoreFiles(file, "replication");
  writeFileSync(`${marker}.tmp`, resolve(file));
  sync(`${marker}.tmp`);
  renameSync(`${marker}.tmp`, marker);
}

function isStagedFor(file: string, module: RestoreModule): boolean {
  const { prepared, marker } = preparedRestoreFiles(file, module);
  if (sizeOf(prepared) === null || sizeOf(marker) === null) return false;
  if (module === "backup") return true;
  return instanceLockFile(readFileSync(marker, "utf8")) === instanceLockFile(resolve(file));
}

/** Whether `replication.prepareRestore` has a restore of `file` waiting, which the next start applies in place of one of `backup`. */
export function hasOutrankingRestore(file: string): boolean {
  return isStagedFor(file, "replication");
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
 * Applies the restore `module` prepared for `file` as {@link applyPreparedRestore} does, as the setup
 * of that module does. One of `backup` needs its marker, without which it is left alone; it has to be a
 * database when the marker says so or `file` is one. A `deferred` one keeps its prepared file and marker.
 */
export async function applyModuleRestore(
  file: string,
  module: RestoreModule,
  options: ModuleRestoreOptions = {},
): Promise<ModuleRestoreOutcome> {
  const { prepared, marker } = preparedRestoreFiles(file, module);
  if (module === "replication") {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${prepared}.part${suffix}`, { force: true });
    const replica = applyPreparedRestore(file, prepared, options);
    if (replica.outcome !== "deferred") rmSync(marker, { force: true });
    if (replica.outcome === "applied") rmSync(`${resolve(file)}.lost`, { force: true });
    return replica;
  }
  const size = sizeOf(prepared);
  if (size === null) applyPreparedRestore(file, prepared, options.log === undefined ? {} : { log: options.log });
  if (size === null || sizeOf(marker) === null) {
    rmSync(marker, { force: true });
    return { outcome: "none" };
  }
  const [key = "", content] = readFileSync(marker, "utf8").trim().split("\n");
  const result = applyPreparedRestore(file, prepared, {
    ...options,
    databaseOnly: content === DATABASE_MARKER_LINE || (await holdsDatabase(file)),
  });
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
  log(`the restore prepared by replication replaces the one prepared by backup, which is at ${setAside}`, {
    file,
    setAside,
  });
  return { outcome: "superseded", setAside };
}

/**
 * Applies, at the start of the boot `bootStartedAt` and before `module` opens a connection on `file`,
 * the restore `module` prepared and the one of the other module when its marker shows that it was
 * staged for `file`, records the restore in the `restoreSidecar`, and answers what happened to each.
 * With both prepared, the one of `replication` is applied and the one of `backup` set aside, unless
 * the former fails its check.
 */
export async function applyPreparedRestores(
  file: string,
  module: RestoreModule,
  bootStartedAt: number,
  options: ModuleRestoreOptions = {},
): Promise<Record<RestoreModule, ModuleRestoreOutcome>> {
  const log: Log = options.log ?? (() => {});
  const record = (): void => markRestoredThisBoot(file, bootStartedAt, true);
  const apply = (of: RestoreModule, beforeSwap: () => void): Promise<ModuleRestoreOutcome> =>
    applyModuleRestore(file, of, { log, beforeSwap });
  const done: Record<RestoreModule, ModuleRestoreOutcome> = {
    replication: { outcome: "none" },
    backup: { outcome: "none" },
  };
  const other: RestoreModule = module === "replication" ? "backup" : "replication";
  const eligible = (of: RestoreModule): boolean => of === module || isStagedFor(file, of);
  for (const owner of ["replication", "backup"] as const) {
    const { prepared, marker } = preparedRestoreFiles(file, owner);
    if (sizeOf(prepared) === null) rmSync(marker, { force: true });
  }
  if (databaseLossState(file).savers.size > 0) {
    if (sizeOf(linkTarget(file)) === null && eligible(other)) await apply(other, record);
    done[module] = await apply(module, record);
    return done;
  }
  const replica = preparedRestoreFiles(file, "replication").prepared;
  const backupFirst =
    sizeOf(linkTarget(file)) === null &&
    eligible("replication") &&
    sizeOf(replica) !== null &&
    faultOf(replica, true) !== null;
  for (const next of backupFirst ? (["backup", "replication"] as const) : (["replication", "backup"] as const)) {
    if (!eligible(next) || done[next].outcome !== "none") continue;
    done[next] = await apply(next, () => {
      if (next === "replication") done.backup = setAsideBackupRestore(file, log) ?? done.backup;
      record();
    });
  }
  return done;
}

/** A restore of the other module was applied in place of a database that is kept. */
export interface RestoreReplacedDatabase {
  code: "restore-applied";
  replacedDatabase: true;
  /** The database file, which now holds the restored data. */
  file: string;
  /** Where the database that was there is kept. */
  previousFile: string;
}

/** A restore of the other module was applied where no database was. */
export interface RestoreFilledMissing {
  code: "restore-applied";
  replacedDatabase: false;
  /** The database file, which now holds the restored data. */
  file: string;
}

/** A restore of `backup` was not applied, because one of `replication` was prepared too. */
export interface RestoreSuperseded {
  code: "restore-superseded";
  /** Where the file that was not applied is kept. */
  setAsideFile: string;
}

/** A prepared file failed its check, so the start goes on with the database that was there. */
export interface RestoreRejected {
  code: "restore-rejected";
  /** The module that prepared the file. */
  preparedBy: RestoreModule;
  /** Where the rejected file is kept. */
  setAsideFile: string;
}

/** A prepared restore was put off at the start, because something else in the process had the database open. */
export interface RestoreDeferred {
  code: "restore-prepared";
  deferred: true;
  /** The module that prepared the restore. */
  preparedBy: RestoreModule;
  /** The prepared file, which a later start applies. */
  preparedFile: string;
  /** The file that says the prepared file belongs to this database; deleting both discards the restore. */
  markerFile: string;
}

/** The facts of a {@link RestoreReport} that the health of a module notes too, told apart by `code`. */
export type RestoreFacts =
  RestoreReplacedDatabase | RestoreFilledMissing | RestoreSuperseded | RestoreRejected | RestoreDeferred;

/** One line a module logs about a restore it dealt with; `facts` marks one that its health notes too. */
export interface RestoreReport {
  level: "info" | "warn" | "error";
  message: string;
  facts?: RestoreFacts;
}

/** What the module `applier` that dealt with the restore `source` prepared for `file` says about `outcome`; null when there is nothing to say. */
export function describeRestore(
  file: string,
  applier: RestoreModule,
  source: RestoreModule,
  outcome: ModuleRestoreOutcome,
): RestoreReport | null {
  const { prepared, marker } = preparedRestoreFiles(file, source);
  const name = source === "replication" ? "replication-sqlite" : "backup-blobstore";
  const until = "This note goes away with the next start";
  switch (outcome.outcome) {
    case "none":
      return null;
    case "applied": {
      const what = source === "replication" ? "applied the prepared restore" : "applied pending restore";
      if (source === applier) return { level: "info", message: `${what} of ${name}` };
      const replaced =
        outcome.previous === null
          ? "there was no database before"
          : `the database that was there is kept as ${outcome.previous}`;
      const facts: RestoreFacts =
        outcome.previous === null
          ? { code: "restore-applied", replacedDatabase: false, file: outcome.file }
          : { code: "restore-applied", replacedDatabase: true, file: outcome.file, previousFile: outcome.previous };
      return {
        level: "warn",
        facts,
        message: `${what} of ${name}, which this module did not stage itself: it replaced ${outcome.file}, and ${replaced}. ${until}`,
      };
    }
    case "rejected":
      return {
        level: "error",
        facts: { code: "restore-rejected", preparedBy: source, setAsideFile: outcome.setAside },
        message: `the prepared restore ${prepared} of ${name} failed its check (${outcome.reason}) and was not applied; this start uses ${file}, and the rejected file is ${outcome.setAside}. ${until}`,
      };
    case "superseded":
      return {
        level: "warn",
        facts: { code: "restore-superseded", setAsideFile: outcome.setAside },
        message: `a restore of replication-sqlite and one of ${name} were both prepared for ${file}; the one of replication-sqlite was applied, and the one of ${name} was not, it is kept at ${outcome.setAside}. ${until}`,
      };
    case "deferred":
      return {
        level: "warn",
        facts: {
          code: "restore-prepared",
          deferred: true,
          preparedBy: source,
          preparedFile: prepared,
          markerFile: marker,
        },
        message: `the prepared restore ${prepared} of ${name} is waiting and was not applied, because something else in this process already has ${file} open. Everything written until it is applied will be replaced by it; the replaced database is then kept as ${file}.previous-<time>. To discard the restore, delete ${prepared} and ${marker}. If replication-sqlite and backup-blobstore name the database by different paths, such as a symbolic link and its target, use the same path in both`,
      };
  }
}

interface RestoreModules {
  backupStarts: Map<string, { boot: number | undefined; start: BackupStart }>;
}

const MODULES_KEY = Symbol.for("kestrel.preparedRestores");

function restoreModules(): RestoreModules {
  const existing: unknown = Reflect.get(globalThis, MODULES_KEY);
  if (typeof existing === "object" && existing !== null && "backupStarts" in existing)
    return boundaryCast<RestoreModules>(existing, "host");
  const created: RestoreModules = { backupStarts: new Map() };
  Reflect.set(globalThis, MODULES_KEY, created);
  return created;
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
