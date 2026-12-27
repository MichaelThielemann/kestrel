import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

/** What {@link createDirectory} and {@link createDirectorySync} take beside the path. */
export interface DirectoryOptions {
  /** The permissions of every directory it creates, as `mkdir` takes them. */
  mode?: number;
}

const codeOf = (cause: unknown): unknown => (cause instanceof Error ? Reflect.get(cause, "code") : undefined);

function refuseRemovedWorkingDirectory(path: string): void {
  if (isAbsolute(path)) return;
  try {
    realpathSync.native(".");
  } catch (cause) {
    if (codeOf(cause) !== "ENOENT") return;
    const message = `cannot create the directory "${path}": the working directory of this process no longer exists, so a relative path leads nowhere; restart the process in a directory that exists`;
    throw Object.assign(new Error(message, { cause }), { code: "ENOENT" });
  }
}

function missingDirectories(path: string): string[] {
  const missing: string[] = [];
  for (
    let directory = resolve(path);
    !existsSync(directory) && dirname(directory) !== directory;
    directory = dirname(directory)
  )
    missing.unshift(directory);
  return missing;
}

function unlessCreated(cause: unknown): void {
  if (codeOf(cause) !== "EEXIST") throw cause;
}

/**
 * Creates the directory `path` with every missing one above it and answers the first one that this call created,
 * `undefined` when it created none. A directory that another process creates in the meantime is never the answer. It is
 * `mkdir` with `recursive`, except that an error names its cause: Node reports any cause but a missing permission and a
 * full disk, such as an exhausted quota or a read-only mount, as an `ENOENT`, which says that the directory does not exist.
 * A relative `path` is refused where the working directory of the process was removed, because Node 22 never returns there.
 */
export async function createDirectory(path: string, options: DirectoryOptions = {}): Promise<string | undefined> {
  refuseRemovedWorkingDirectory(path);
  try {
    return await mkdir(path, { ...options, recursive: true });
  } catch (cause) {
    if (codeOf(cause) !== "ENOENT") throw cause;
    let first: string | undefined;
    for (const directory of missingDirectories(path)) {
      try {
        await mkdir(directory, options);
        first ??= directory;
      } catch (refused) {
        unlessCreated(refused);
      }
    }
    if (!existsSync(path)) throw cause;
    return first;
  }
}

/** {@link createDirectory} as a synchronous call. */
export function createDirectorySync(path: string, options: DirectoryOptions = {}): string | undefined {
  refuseRemovedWorkingDirectory(path);
  try {
    return mkdirSync(path, { ...options, recursive: true });
  } catch (cause) {
    if (codeOf(cause) !== "ENOENT") throw cause;
    let first: string | undefined;
    for (const directory of missingDirectories(path)) {
      try {
        mkdirSync(directory, options);
        first ??= directory;
      } catch (refused) {
        unlessCreated(refused);
      }
    }
    if (!existsSync(path)) throw cause;
    return first;
  }
}
