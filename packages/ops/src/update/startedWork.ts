import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { STORAGE_VERSIONS } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { describeFailure, OpsError } from "../errors.ts";
import { fixedText, literal } from "../redact.ts";
import { SESSIONS_TABLE, settleDatabase, sharedTables, tables } from "../sqlite.ts";
import { instanceStateOf } from "./instanceStateTables.ts";
import { compareWritten } from "./written.ts";
import type { RehearsalCheck, StartedCopy, StartedWork, UpdateContext } from "./types.ts";

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const columnsOf = (db: DatabaseSync, schema: string, table: string): string[] => boundaryCast<Array<{ name: string }>>(db.prepare(`PRAGMA ${schema}.table_info(${quote(table)})`).all(), "host").map(({ name }) => name);

const has = (db: DatabaseSync, schema: string, table: string): boolean => tables(db, schema).includes(table);

function create(db: DatabaseSync, table: string): void {
  const made = db.prepare(`SELECT "sql" FROM "source".sqlite_master WHERE "tbl_name" = ? AND "sql" IS NOT NULL AND "type" IN ('table', 'index') ORDER BY "type" = 'index'`).all(table);
  for (const { sql } of boundaryCast<Array<{ sql: string }>>(made, "host")) db.exec(sql);
}

function replaceTable(db: DatabaseSync, table: string): void {
  db.exec(`DROP TABLE IF EXISTS main.${quote(table)}`);
  if (!has(db, "source", table)) return;
  create(db, table);
  db.exec(`INSERT INTO main.${quote(table)} SELECT * FROM "source".${quote(table)}`);
}

function replaceVersions(db: DatabaseSync, modules: readonly string[]): void {
  if (modules.length === 0 || !has(db, "source", STORAGE_VERSIONS)) return;
  if (!has(db, "main", STORAGE_VERSIONS)) create(db, STORAGE_VERSIONS);
  const own = columnsOf(db, "main", STORAGE_VERSIONS);
  const shared = columnsOf(db, "source", STORAGE_VERSIONS).filter((column) => own.includes(column)).map(quote).join(", ");
  const table = quote(STORAGE_VERSIONS);
  for (const module of modules) {
    db.prepare(`DELETE FROM main.${table} WHERE "module" = ?`).run(module);
    db.prepare(`INSERT INTO main.${table} (${shared}) SELECT ${shared} FROM "source".${table} WHERE "module" = ?`).run(module);
  }
}

function copyTables(into: string, from: string, names: readonly string[], modules: readonly string[] = []): void {
  const db = new DatabaseSync(into);
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare(`ATTACH DATABASE ? AS "source"`).run(from);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of names) replaceTable(db, table);
      replaceVersions(db, modules);
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

function changedVersions(before: string, after: string): string[] {
  const db = new DatabaseSync(after, { readOnly: true });
  try {
    db.prepare(`ATTACH DATABASE ? AS "before"`).run(before);
    const rows = (schema: string): Map<string, string> => {
      if (!has(db, schema, STORAGE_VERSIONS)) return new Map();
      const read = db.prepare(`SELECT * FROM ${quote(schema)}.${quote(STORAGE_VERSIONS)}`).all();
      return new Map(boundaryCast<Array<{ module: string }>>(read, "host").map((row) => [row.module, JSON.stringify(row)]));
    };
    const [old, now] = [rows("before"), rows("main")];
    return [...new Set([...old.keys(), ...now.keys()])].filter((module) => old.get(module) !== now.get(module)).sort();
  } finally {
    db.close();
  }
}

/**
 * The stored content in which the copy the release was started on differs from `database`, by the rule every rollback judges
 * with ({@link compareWritten}), and what of it an update can take over: the tables a module names as the result of its
 * own work, with that module's storage version. One table no module names is enough to take over nothing, since the
 * module that wrote it may have recorded its work as done elsewhere.
 */
export function workOf(ctx: Pick<UpdateContext, "host" | "env" | "out">, database: string, started: StartedCopy): StartedWork {
  const instanceState = instanceStateOf(ctx, database, started.named);
  settleDatabase(started.file);
  const wrote = compareWritten(started.file, database, 0, instanceState).content;
  const working = started.named.filter(({ settled }) => settled.length > 0);
  const named = [...new Set(working.flatMap(({ settled }) => settled))].filter((table) => table !== STORAGE_VERSIONS);
  const modules = working.map(({ module }) => module);
  const foreign = wrote.includes(STORAGE_VERSIONS) ? changedVersions(database, started.file).filter((module) => !modules.includes(module)) : [];
  const unnamed = [...wrote.filter((table) => table !== STORAGE_VERSIONS && !named.includes(table)), ...foreign.map((module) => `${STORAGE_VERSIONS} (${module})`)];
  return { file: started.file, instanceState, wrote, unnamed, takeOver: wrote.length > 0 && unnamed.length === 0 ? { tables: named, modules } : null };
}

/**
 * Copies what `work` lets the update take over into `database`, the database the checked start was given a copy of, and
 * returns the tables; every other table keeps its rows. It takes over nothing and says so when the start changed stored
 * content no module names.
 */
export function takeOver(ctx: Pick<UpdateContext, "out">, database: string, work: StartedWork): string[] {
  if (work.unnamed.length > 0) {
    const listed = work.unnamed.join(", ");
    ctx.out.warn(fixedText`the release changes ${literal(listed)} at its start, and no module of it names that as the result of its own work, so the deploy takes over nothing of what the start on the copy did: the started release does the work again, and when its verification fails, the run is held instead of going back on its own`, {
      hint: fixedText`let the module that writes it answer its tables in settled, or name a table that holds only instance state in its instanceState or in instanceStateTables of the ops hook`,
    });
  }
  if (work.takeOver === null) return [];
  const { tables: taken, modules } = work.takeOver;
  try {
    copyTables(database, work.file, taken, modules);
  } catch (cause) {
    throw new OpsError(fixedText`${literal(taken.join(", "))} of the copy the release was started on could not be taken over: ${describeFailure(cause)}`, 1, "take-over", { cause });
  }
  return taken;
}

/** The rehearsal check of `update prepare` that takes over `work` as the deploy does ({@link takeOver}), none when the start changed no stored content. */
export function rehearseTakeOver(ctx: Pick<UpdateContext, "out">, database: string, work: StartedWork): RehearsalCheck[] {
  if (work.wrote.length === 0) return [];
  const taken = takeOver(ctx, database, work);
  return [{ name: "take-over", ok: true, detail: taken.length > 0 ? `${taken.join(", ")} of the started copy` : `nothing, since no module names ${work.unnamed.join(", ")}` }];
}

/** Gives the instance state and the login sessions of `promoted`, a copy the release was started on, the rows of `before` again, the same database before that start. */
export function putBackState(promoted: string, before: string, instanceState: readonly string[]): void {
  settleDatabase(promoted);
  copyTables(promoted, before, [...instanceState, ...(sharedTables(promoted, before).has(SESSIONS_TABLE) ? [SESSIONS_TABLE] : [])]);
}
