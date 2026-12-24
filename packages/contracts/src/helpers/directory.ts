import { existsSync, mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** What {@link createDirectory} and {@link createDirectorySync} take beside the path. */
export interface DirectoryOptions {
  /** The permissions of every directory it creates, as `mkdir` takes them. */
  mode?: number;
}

const codeOf = (cause: unknown): unknown => (cause instanceof Error ? Reflect.get(cause, "code") : undefined);

function missingDirectories(path: string): string[] {
  const missing: string[] = [];
  for (let directory = resolve(path); !existsSync(directory) && dirname(directory) !== directory; directory = dirname(directory)) missing.unshift(directory);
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
 */
export async function createDirectory(path: string, options: DirectoryOptions = {}): Promise<string | undefined> {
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
