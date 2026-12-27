import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BootInput } from "@michaelthielemann/kestrel";
import { createDirectorySync } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import { describeThrown } from "./thrown.ts";

const PERSISTENCE_SQLITE = "@michaelthielemann/kestrel-persistence-sqlite";

function quoted(path: string): string {
  return `'${path.replaceAll("'", "''")}'`;
}

/** The file the sandboxed `persistence-sqlite` entry of `input` opens, or why the project has none. */
export function sandboxedDatabaseFile(input: BootInput): { ok: true; file: string } | { ok: false; message: string } {
  const entry = input.config.modules.find(
    (candidate) => (candidate.use.split(/[?#]/)[0] ?? candidate.use) === PERSISTENCE_SQLITE,
  );
  if (entry === undefined)
    return { ok: false, message: `--db needs the project's persistence to be ${PERSISTENCE_SQLITE}` };
  const config: unknown = entry.config;
  const file = typeof config === "object" && config !== null && "file" in config ? config.file : undefined;
  if (typeof file !== "string" || file === "" || file === ":memory:" || file.startsWith("file:"))
    return { ok: false, message: `--db needs ${PERSISTENCE_SQLITE} to be configured with a database file` };
  return { ok: true, file };
}

/** Whether `path` is a file. */
export function isFile(path: string): boolean {
  try {
    return statSync(resolve(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Copies the database at `source` to `target`. The file and its write-ahead log are copied aside first and compacted
 * from there with `VACUUM INTO`, so nothing is opened, locked or created next to the source; the copy holds the
 * committed content including what the log has not checkpointed yet.
 */
export function copyDatabase(source: string, target: string): void {
  try {
    copyCompacted(resolve(source), target);
  } catch (cause) {
    const { message, hint } = describeThrown(`copying the database ${resolve(source)} to ${dirname(target)}`, cause);
    throw new Error(
      `${message}; nothing was checked, and the database is unchanged${hint === undefined ? "" : `\nhint: ${hint}`}`,
      { cause },
    );
  }
}

function copyCompacted(from: string, target: string): void {
  createDirectorySync(dirname(target));
  const aside = mkdtempSync(join(dirname(target), ".source-"));
  try {
    const copy = join(aside, "source.db");
    copyFileSync(from, copy);
    if (existsSync(`${from}-wal`)) copyFileSync(`${from}-wal`, `${copy}-wal`);
    const db = new DatabaseSync(copy);
    try {
      db.exec(`VACUUM INTO ${quoted(target)}`);
    } finally {
      db.close();
    }
  } finally {
    rmSync(aside, { recursive: true, force: true });
  }
}
