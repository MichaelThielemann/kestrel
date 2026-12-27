import { randomBytes } from "node:crypto";
import { lstat, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { BlobInfo, Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createDirectory } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import { createPrivateDirectory, shareWithGroup } from "@michaelthielemann/kestrel-contracts/helpers/private-file";
import { storageFailure, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { failure } from "@michaelthielemann/kestrel/errors";
import { type Err, err, ok } from "@michaelthielemann/kestrel/result";

export interface Config {
  root: string;
  /** Files whose key starts with one of these, and the directories newly created at or below them, are for their owner only, or for the group too as `recreatePrivateFile` decides; existing ones stay as they are and a `move` keeps the permissions of the file. */
  privatePrefixes?: readonly string[] | undefined;
}

const LEGACY_META = ".meta.json";
const TMP_SUFFIX = ".kestrel-tmp";

export function assertKey(key: string): void {
  if (
    key === "" ||
    key.startsWith("/") ||
    key.split("/").some((part) => part === "" || part === "." || part === "..") ||
    key.endsWith(LEGACY_META) ||
    key.endsWith(TMP_SUFFIX)
  ) {
    throw new Error(`blobstore/filesystem: invalid key ${JSON.stringify(key)}`);
  }
}

function isErrno(cause: unknown): cause is NodeJS.ErrnoException {
  return cause instanceof Error;
}

function errno(cause: unknown): string | undefined {
  return isErrno(cause) ? cause.code : undefined;
}

const SYSTEM_ERROR = /^E[A-Z0-9]+$/;

function isSystemError(cause: unknown): boolean {
  return isErrno(cause) && (typeof cause.errno === "number" || SYSTEM_ERROR.test(cause.code ?? ""));
}

function failedOrRethrow(
  action: "write" | "read" | "remove" | "move" | "list",
  key: string,
  cause: unknown,
): Err<BlobstoreError> {
  if (!isSystemError(cause)) throw cause;
  return err(
    storageFailure(`blobstore/filesystem: could not ${action} the ${action === "list" ? "files" : "file"}`, cause, {
      call: `${action} ${JSON.stringify(key)}`,
    }),
  );
}

const nameTooLong = (cause: unknown): boolean =>
  isSystemError(cause) && storageReasonOf(cause) === "storage-name-too-long";

const moveSourceMissing = (from: string, cause: unknown): Err<BlobstoreError> =>
  err(
    failure("NOT_FOUND", "blobstore/filesystem: the file to move was not found", {
      cause: new Error(`move ${JSON.stringify(from)}`, { cause }),
    }),
  );

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (cause) {
    if (errno(cause) === "ENOENT") return false;
    throw cause;
  }
}

async function sizeUnlessGone(path: string): Promise<number | null> {
  try {
    return (await stat(path)).size;
  } catch (cause) {
    if (errno(cause) === "ENOENT" && !(await exists(path))) return null;
    throw cause;
  }
}

async function inFolder(create: () => Promise<unknown>, write: () => Promise<void>): Promise<void> {
  const attempt = async (): Promise<void> => {
    await create();
    await write();
  };
  try {
    await attempt();
  } catch (cause) {
    if (errno(cause) !== "ENOENT") throw cause;
    await attempt();
  }
}

async function walkFiles(
  dir: string,
  visit: (path: string, name: string) => Promise<void>,
  accepts: (name: string) => boolean = () => true,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (cause) {
    if (errno(cause) === "ENOENT") return;
    throw cause;
  }
  for (const entry of entries) {
    if (!accepts(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walkFiles(path, visit);
    else await visit(path, entry.name);
  }
}

function splitPrefix(prefix: string): { directories: string[]; partial: string } | null {
  if (prefix.includes("\0")) return null;
  const cut = prefix.lastIndexOf("/");
  const directories = cut === -1 ? [] : prefix.slice(0, cut).split("/");
  if (directories.some((part) => part === "" || part === "." || part === "..")) return null;
  return { directories, partial: prefix.slice(cut + 1) };
}

async function isRealDirectoryChain(root: string, directories: string[]): Promise<boolean> {
  let current = root;
  for (const [index, name] of directories.entries()) {
    current = join(current, name);
    try {
      if (!(await lstat(current)).isDirectory()) return false;
    } catch (cause) {
      const code = errno(cause);
      if (code === "ENOENT" || code === "ENAMETOOLONG" || (code === "ENOTDIR" && index > 0)) return false;
      throw cause;
    }
  }
  return true;
}

export function createBlobstoreFilesystem(config: Config): Blobstore {
  const root = resolve(config.root);
  const pathOf = (key: string): string => {
    assertKey(key);
    const path = resolve(root, key);
    if (!path.startsWith(root + sep)) throw new Error(`blobstore/filesystem: key ${JSON.stringify(key)} escapes root`);
    return path;
  };

  const isPrivate = (key: string): boolean => config.privatePrefixes?.some((prefix) => key.startsWith(prefix)) === true;
  const createFolderOf = async (key: string): Promise<void> => {
    const folders = key.split("/").slice(0, -1);
    const first = folders.findIndex((_, index) => isPrivate(`${folders.slice(0, index + 1).join("/")}/`));
    if (first === -1) {
      await createDirectory(dirname(resolve(root, key)));
      return;
    }
    await createDirectory(resolve(root, ...folders.slice(0, first)));
    for (let depth = first + 1; depth <= folders.length; depth++)
      createPrivateDirectory(resolve(root, ...folders.slice(0, depth)));
  };

  const PRUNABLE = new Set(["ENOTEMPTY", "ENOENT", "EBUSY", "EEXIST"]);
  const prune = async (dir: string): Promise<void> => {
    let current = dir;
    while (dirname(current).startsWith(root + sep)) {
      try {
        await rmdir(current);
      } catch (cause) {
        if (!nameTooLong(cause)) {
          if (PRUNABLE.has(errno(cause) ?? "")) return;
          throw cause;
        }
      }
      current = dirname(current);
    }
  };

  const pruneRefused = async (path: string, cause: unknown): Promise<void> => {
    if (nameTooLong(cause)) await prune(dirname(path)).catch(() => undefined);
  };

  return {
    async put(key, data) {
      const path = pathOf(key);
      const tmp = join(dirname(path), `.${randomBytes(12).toString("hex")}${TMP_SUFFIX}`);
      try {
        await inFolder(
          () => createFolderOf(key),
          async () => {
            if (isPrivate(key)) {
              await writeFile(tmp, data, { mode: 0o600 });
              shareWithGroup(tmp, path);
            } else {
              await writeFile(tmp, data);
            }
            await rename(tmp, path);
          },
        );
        return ok();
      } catch (cause) {
        await rm(tmp, { force: true }).catch(() => undefined);
        await pruneRefused(path, cause);
        return failedOrRethrow("write", key, cause);
      }
    },
    async get(key) {
      const path = pathOf(key);
      try {
        return ok(new Uint8Array(await readFile(path)));
      } catch (cause) {
        if (errno(cause) === "ENOENT" || nameTooLong(cause)) return ok(null);
        return failedOrRethrow("read", key, cause);
      }
    },
    async remove(key) {
      const path = pathOf(key);
      try {
        await rm(path, { force: true });
        await prune(dirname(path));
        return ok();
      } catch (cause) {
        if (!nameTooLong(cause)) return failedOrRethrow("remove", key, cause);
        await pruneRefused(path, cause);
        return ok();
      }
    },
    async move(from, to) {
      const source = pathOf(from);
      const target = pathOf(to);
      try {
        await stat(source);
      } catch (cause) {
        if (errno(cause) === "ENOENT") return moveSourceMissing(from, cause);
        return failedOrRethrow("move", from, cause);
      }
      try {
        await inFolder(
          () => createFolderOf(to),
          () => rename(source, target),
        );
        await prune(dirname(source));
        return ok();
      } catch (cause) {
        if (errno(cause) === "ENOENT" && !(await exists(source).catch(() => true)))
          return moveSourceMissing(from, cause);
        await pruneRefused(target, cause);
        return failedOrRethrow("move", from, cause);
      }
    },
    async list(prefix) {
      const parts = splitPrefix(prefix);
      if (parts === null) return ok([]);
      const start = resolve(root, ...parts.directories);
      if (relative(root, start).split(sep).join("/") !== parts.directories.join("/")) return ok([]);
      try {
        if (!(await isRealDirectoryChain(root, parts.directories))) return ok([]);
        const out: BlobInfo[] = [];
        await walkFiles(
          start,
          async (path, name) => {
            if (name.endsWith(LEGACY_META) || name.endsWith(TMP_SUFFIX)) return;
            const size = await sizeUnlessGone(path);
            if (size !== null) out.push({ key: relative(root, path).split(sep).join("/"), size });
          },
          (name) => name.startsWith(parts.partial),
        );
        return ok(out.sort((a, b) => a.key.localeCompare(b.key)));
      } catch (cause) {
        return failedOrRethrow("list", prefix, cause);
      }
    },
  };
}
