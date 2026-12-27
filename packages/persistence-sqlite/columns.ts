import type { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/persistence2";
import { quote } from "./identifiers.ts";
import type { TableColumn } from "./schemaDrift.ts";

/** The columns `table`, a quoted name, has now. */
export const columnsOf = (db: DatabaseSync, table: string): TableColumn[] =>
  boundaryCast<TableColumn[]>(db.prepare(`PRAGMA table_info(${table})`).all(), "host");

/**
 * Adds each field of `definitions` that `existing` lacks as a column, and answers whether another process has added one
 * of them since `existing` was read, as two processes do that start with the same new field.
 */
export function addMissingColumns(
  db: DatabaseSync,
  table: string,
  definitions: Readonly<Record<string, FieldDefinition>>,
  existing: readonly TableColumn[],
  columnType: Readonly<Record<FieldType, string>>,
): boolean {
  const names = new Set(existing.map(({ name }) => name));
  let overtaken = false;
  for (const [field, { type }] of Object.entries(definitions)) {
    if (names.has(field)) continue;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${quote(field, "field")} ${columnType[type]}`);
    } catch (thrown) {
      if (!columnsOf(db, table).some(({ name }) => name === field)) throw thrown;
      overtaken = true;
    }
  }
  return overtaken;
}
