import { open, stat, type FileHandle } from "node:fs/promises";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";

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
}

const HELD_KEY = Symbol.for("kestrel.databaseFiles");

const held = sharedHeld();

function sharedHeld(): HeldFiles {
  const existing: unknown = Reflect.get(globalThis, HELD_KEY);
  if (typeof existing === "object" && existing !== null && "byIdentity" in existing) return boundaryCast<HeldFiles>(existing, "host");
  const created: HeldFiles = { byIdentity: new Map(), spare: new Set() };
  Reflect.set(globalThis, HELD_KEY, created);
  return created;
}

const identityOf = (stats: { dev: bigint; ino: bigint }): string => `${stats.dev}:${stats.ino}`;

const isMissing = (cause: unknown): boolean => cause instanceof Error && "code" in cause && cause.code === "ENOENT";

async function isUnlinked(handle: FileHandle): Promise<boolean> {
  return (await handle.stat()).nlink === 0;
}

async function closeUnlinked(): Promise<void> {
  for (const [identity, opening] of [...held.byIdentity]) {
    const handle = await opening.catch(() => null);
    if (handle === null || !(await isUnlinked(handle).catch(() => false))) continue;
    if (held.byIdentity.get(identity) !== opening) continue;
    held.byIdentity.delete(identity);
    await handle.close();
  }
  for (const handle of [...held.spare]) {
    if ((await isUnlinked(handle).catch(() => false)) && held.spare.delete(handle)) await handle.close();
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
 * closes nothing, and a later call closes the handles of unlinked files. A worker thread closes the
 * handles it opened when it exits, so call this from the thread that lives as long as the
 * connections. On Windows, which has no such rule and cannot recreate a file while a handle of the
 * deleted one is open, `release` closes the handle. The `-wal` file carries no SQLite locks.
 */
export async function openDatabaseFile(path: string, platform: NodeJS.Platform = process.platform): Promise<DatabaseFileReader | null> {
  try {
    if (platform === "win32") {
      const handle = await open(path, "r");
      return { handle, release: () => handle.close() };
    }
    await closeUnlinked();
    const handle = await heldHandle(path);
    return { handle, release: () => Promise.resolve() };
  } catch (cause) {
    if (isMissing(cause)) return null;
    throw cause;
  }
}
