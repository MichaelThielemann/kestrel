import { existsSync, mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** What {@link createFolder} and {@link createFolderSync} take beside the path. */
export interface FolderOptions {
  /** The permissions of every folder it creates, as `mkdir` takes them. */
  mode?: number;
}

const codeOf = (cause: unknown): unknown => (cause instanceof Error ? Reflect.get(cause, "code") : undefined);

function missingFolders(path: string): string[] {
  const missing: string[] = [];
  for (let folder = resolve(path); !existsSync(folder) && dirname(folder) !== folder; folder = dirname(folder)) missing.unshift(folder);
  return missing;
}

function unlessCreated(cause: unknown): void {
  if (codeOf(cause) !== "EEXIST") throw cause;
}

/**
 * Creates the folder `path` with every missing one above it and answers the first folder it created, `undefined` when
 * all of them exist. It is `mkdir` with `recursive`, except that an error names its cause: Node reports any cause but a
 * missing permission and a full disk, such as an exhausted quota or a read-only mount, as an `ENOENT`, which says that
 * the folder does not exist.
 */
export async function createFolder(path: string, options: FolderOptions = {}): Promise<string | undefined> {
  try {
    return await mkdir(path, { ...options, recursive: true });
  } catch (cause) {
    if (codeOf(cause) !== "ENOENT") throw cause;
    const missing = missingFolders(path);
    for (const folder of missing) await mkdir(folder, options).catch(unlessCreated);
    if (!existsSync(path)) throw cause;
    return missing[0];
  }
}

/** {@link createFolder} as a synchronous call. */
export function createFolderSync(path: string, options: FolderOptions = {}): string | undefined {
  try {
    return mkdirSync(path, { ...options, recursive: true });
  } catch (cause) {
    if (codeOf(cause) !== "ENOENT") throw cause;
    const missing = missingFolders(path);
    for (const folder of missing) {
      try {
        mkdirSync(folder, options);
      } catch (refused) {
        unlessCreated(refused);
      }
    }
    if (!existsSync(path)) throw cause;
    return missing[0];
  }
}
