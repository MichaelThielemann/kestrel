import { open, stat, type FileHandle } from "node:fs/promises";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";

/** A read handle on a database file or its `-shm` file, see {@link openDatabaseFile}. */
export interface DatabaseFileReader {
  /** Shared with every other reader of the same file: read with an explicit position and never close it. */
  handle: FileHandle;
  /** Gives the handle back; call it when done reading. */
  release(): Promise<void>;
}

interface HeldFiles {
  byIdentity: Map<string, Promise<FileHandle>>;
  spare: Set<FileHandle>;
  readers?: Map<FileHandle, number>;
}

const HELD_KEY = Symbol.for("kestrel.databaseFiles");

const held = sharedHeld();

function sharedHeld(): HeldFiles {
  const existing: unknown = Reflect.get(globalThis, HELD_KEY);
  if (typeof existing === "object" && existing !== null && "byIdentity" in existing)
    return boundaryCast<HeldFiles>(existing, "host");
  const created: HeldFiles = { byIdentity: new Map(), spare: new Set() };
  Reflect.set(globalThis, HELD_KEY, created);
  return created;
}

const readers = (held.readers ??= new Map());

const identityOf = (stats: { dev: bigint; ino: bigint }): string => `${stats.dev}:${stats.ino}`;

const isMissing = (cause: unknown): boolean => cause instanceof Error && "code" in cause && cause.code === "ENOENT";

async function isUnlinked(handle: FileHandle): Promise<boolean> {
  return (await handle.stat()).nlink === 0;
}

function readerOf(handle: FileHandle): DatabaseFileReader {
  readers.set(handle, (readers.get(handle) ?? 0) + 1);
  let reading = true;
  return {
    handle,
    release: () => {
      const left = (readers.get(handle) ?? 0) - 1;
      if (reading && left > 0) readers.set(handle, left);
      else if (reading) readers.delete(handle);
      reading = false;
      return Promise.resolve();
    },
  };
}

async function closeUnlinked(): Promise<void> {
  for (const [identity, opening] of [...held.byIdentity]) {
    const handle = await opening.catch(() => null);
    if (handle === null || !(await isUnlinked(handle).catch(() => false))) continue;
    if (held.byIdentity.get(identity) !== opening || readers.has(handle)) continue;
    held.byIdentity.delete(identity);
    await handle.close();
  }
  for (const handle of [...held.spare]) {
    if ((await isUnlinked(handle).catch(() => false)) && !readers.has(handle) && held.spare.delete(handle))
      await handle.close();
  }
}

async function heldHandle(path: string): Promise<FileHandle> {
  const identity = identityOf(await stat(path, { bigint: true }));
  const known = held.byIdentity.get(identity);
  if (known !== undefined) return known;
  const opening = open(path, "r");
  held.byIdentity.set(identity, opening);
  let handle: FileHandle;
  try {
    handle = await opening;
  } catch (cause) {
    held.byIdentity.delete(identity);
    throw cause;
  }
  const opened = identityOf(await handle.stat({ bigint: true }));
  if (opened === identity) return handle;
  held.byIdentity.delete(identity);
  if (held.byIdentity.has(opened)) held.spare.add(handle);
  else held.byIdentity.set(opened, opening);
  return heldHandle(path);
}

/**
 * Opens a database file, or its `-shm` file, for reading in a process that may hold a SQLite
 * connection on it; `null` when the file is missing. POSIX drops every `fcntl` lock a process holds
 * on a file as soon as it closes any descriptor of that file, SQLite's locks included, after which
 * another process closing the database deletes the write-ahead log under this one. So every such
 * read has to go through here: one handle per file stays open until the file is unlinked, `release`
 * closes nothing, and a later call closes the handles of unlinked files that were all given back, so a
 * reader that keeps its own can read a file that was removed under the process. A worker thread closes the
 * handles it opened when it exits, so call this from the thread that lives as long as the
 * connections. On Windows, which has no such rule and cannot recreate a file while a handle of the
 * deleted one is open, `release` closes the handle. The `-wal` file carries no SQLite locks.
 */
export async function openDatabaseFile(path: string): Promise<DatabaseFileReader | null> {
  try {
    if (process.platform === "win32") {
      const handle = await open(path, "r");
      return { handle, release: () => handle.close() };
    }
    await closeUnlinked();
    return readerOf(await heldHandle(path));
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
}

/** What this process knows about a database whose files were removed or replaced under it, see {@link databaseLossState}. */
export interface DatabaseLossState {
  /** What happened, or null while nothing did. A module that writes to the database refuses while it is set. */
  lost: string | null;
  /** True once the database file itself was removed or replaced, so reads answer with data nobody else sees either. */
  replaced: boolean;
  /** Where the `-wal` and `-shm` of this process are once the database file beside them is another: their name without that ending, else null. */
  detachedLog: string | null;
  /** One entry for each part of the process that saves what was committed elsewhere, `saved` once it did; each keeps a connection on the database for as long as its entry is here. */
  savers: Set<{ saved: boolean }>;
  /** True while one of them holds the write lock of the database. */
  fenced: boolean;
}

const LOSS_KEY = Symbol.for("kestrel.databaseLoss");

function sharedLosses(): Map<string, DatabaseLossState> {
  const existing: unknown = Reflect.get(globalThis, LOSS_KEY);
  if (existing instanceof Map) return boundaryCast<Map<string, DatabaseLossState>>(existing, "host");
  const created = new Map<string, DatabaseLossState>();
  Reflect.set(globalThis, LOSS_KEY, created);
  return created;
}

/**
 * The record every module of this process shares for the database `file`. It resolves the path, so
 * ask for it once and keep it. A name that is no file, such as `:memory:`, gets a record of its own.
 */
export function databaseLossState(file: string): DatabaseLossState {
  const key = instanceLockFile(file);
  const losses = sharedLosses();
  const known = key === undefined ? undefined : losses.get(key);
  if (known !== undefined) return known;
  const created: DatabaseLossState = {
    lost: null,
    replaced: false,
    detachedLog: null,
    savers: new Set(),
    fenced: false,
  };
  if (key !== undefined) losses.set(key, created);
  return created;
}

/** Whether everything committed to the database is saved, so that a restart loses nothing. */
export function isDatabaseSaved(state: DatabaseLossState): boolean {
  return [...state.savers].every((saver) => saver.saved);
}

/** `health` without `restartRequired` while writes of a lost database are not saved yet: a restart would discard them. */
export function withoutRestartWhileUnsaved(state: DatabaseLossState, health: ModuleHealth): ModuleHealth {
  return !health.ok && state.lost !== null && !isDatabaseSaved(state) ? { ...health, restartRequired: false } : health;
}
