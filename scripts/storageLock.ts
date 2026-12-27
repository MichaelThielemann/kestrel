import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordStorageShapes } from "./storageRecord.ts";
import {
  checkStorage,
  LOCK_FILE,
  nextLock,
  parseLock,
  serializeLock,
  type MigrationRef,
  type Recording,
  type StorageLock,
} from "./storageShapes.ts";

/** The workspace root. */
export const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStorageFunction(value: unknown): value is () => unknown {
  return typeof value === "function";
}

function isMigrationRef(value: unknown): value is MigrationRef {
  return isRecord(value) && typeof value.id === "string" && typeof value.introducedIn === "string";
}

/** The version of `packages/core/package.json`. */
export function workspaceVersion(): string {
  const pkg: unknown = JSON.parse(readFileSync(join(workspace, "packages", "core", "package.json"), "utf8"));
  const version = isRecord(pkg) ? pkg.version : undefined;
  if (typeof version !== "string") throw new Error("packages/core/package.json has no version");
  return version;
}

/** The entry file of each workspace package's `./storage` export, by package directory. */
export function storageEntries(): Array<{ package: string; entry: string }> {
  return readdirSync(join(workspace, "packages"))
    .filter((dir) => existsSync(join(workspace, "packages", dir, "package.json")))
    .flatMap((dir) => {
      const pkg: unknown = JSON.parse(readFileSync(join(workspace, "packages", dir, "package.json"), "utf8"));
      const exports = isRecord(pkg) ? pkg.exports : undefined;
      const entry = isRecord(exports) ? exports["./storage"] : undefined;
      return typeof entry === "string" ? [{ package: dir, entry: join(workspace, "packages", dir, entry) }] : [];
    })
    .sort((a, b) => (a.package < b.package ? -1 : 1));
}

/** The storage migrations of every package's `./storage` export, by package directory. */
export async function storageMigrations(): Promise<Record<string, MigrationRef[]>> {
  const out: Record<string, MigrationRef[]> = {};
  for (const { package: dir, entry } of storageEntries()) {
    const mod: unknown = await import(pathToFileURL(entry).href);
    const storage = isRecord(mod) ? mod.storage : undefined;
    if (!isStorageFunction(storage)) throw new Error(`packages/${dir}: the ./storage export has no storage() function`);
    const described = storage();
    const migrations = isRecord(described) ? described.migrations : undefined;
    if (!Array.isArray(migrations) || !migrations.every(isMigrationRef))
      throw new Error(`packages/${dir}: storage() returned no migrations list`);
    out[dir] = migrations.map((m) => ({ id: m.id, introducedIn: m.introducedIn }));
  }
  return out;
}

export interface StorageCheckOptions {
  lockPath?: string;
  write?: boolean;
  recording?: Recording;
  version?: string;
  migrations?: Record<string, readonly MigrationRef[]>;
}

/** `lines` are the report; `ok` is false when the check fails or `--write` refused. */
export interface StorageCheckReport {
  ok: boolean;
  wrote: boolean;
  lines: string[];
}

function readLock(path: string): StorageLock | null {
  return existsSync(path) ? parseLock(readFileSync(path, "utf8")) : null;
}

/** Records the current storage shapes and checks them against the lock, or with `write` rewrites the lock when every change is justified. */
export async function runStorageCheck(options: StorageCheckOptions = {}): Promise<StorageCheckReport> {
  const lockPath = options.lockPath ?? join(workspace, LOCK_FILE);
  const recording = options.recording ?? (await recordStorageShapes());
  const version = options.version ?? workspaceVersion();
  const migrations = options.migrations ?? (await storageMigrations());
  const lock = readLock(lockPath);
  if (lock === null) {
    if (!options.write)
      return { ok: false, wrote: false, lines: [`${LOCK_FILE} is missing; run pnpm storage:check --write`] };
    writeFileSync(lockPath, serializeLock({ version, collections: recording, additive: [], migrated: [] }));
    return {
      ok: true,
      wrote: true,
      lines: [`wrote ${LOCK_FILE} (${Object.keys(recording).length} collections, ${version})`],
    };
  }
  const input = { lock, recording, workspaceVersion: version, migrations };
  const result = checkStorage(input);
  const justified = result.justified.map(
    (c) =>
      `justified: collection "${c.collection}" (${c.package}): ${c.kind}${c.field === undefined ? "" : ` "${c.field}"`} by ${c.justifiedBy}`,
  );
  if (options.write) {
    const next = nextLock(input);
    if ("refused" in next) return { ok: false, wrote: false, lines: [...next.refused, `${LOCK_FILE} was not written`] };
    writeFileSync(lockPath, serializeLock(next.lock));
    return {
      ok: true,
      wrote: true,
      lines: [...justified, `wrote ${LOCK_FILE} (${Object.keys(recording).length} collections, ${version})`],
    };
  }
  return {
    ok: result.ok,
    wrote: false,
    lines: [
      ...justified,
      ...result.problems,
      ...(result.ok ? [`${LOCK_FILE}: ${Object.keys(recording).length} collections match`] : []),
    ],
  };
}
