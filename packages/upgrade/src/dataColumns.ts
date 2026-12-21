import { DatabaseSync } from "node:sqlite";
import { isErr } from "@michaelthielemann/kestrel/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { TableColumn } from "@michaelthielemann/kestrel-persistence-sqlite/impl";

/** What a table or column name has to look like before the `data` command puts it into a statement. */
export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The columns of `table` in the database `file`; `undefined` when the name is not an identifier or the table does not exist. */
export function existingColumns(file: string, table: string): Set<string> | undefined {
  if (!IDENTIFIER.test(table)) return undefined;
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    const exists = raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (exists === undefined) return undefined;
    const rows = boundaryCast<Array<{ name: string }>>(raw.prepare(`PRAGMA table_info("${table}")`).all(), "host");
    return new Set(rows.map((r) => r.name));
  } finally {
    raw.close();
  }
}

/** The columns of `table` with their declared type in the database `file`; `undefined` when the name is not an identifier or the table does not exist. */
export function existingColumnTypes(file: string, table: string): TableColumn[] | undefined {
  if (!IDENTIFIER.test(table)) return undefined;
  const raw = new DatabaseSync(file, { readOnly: true });
  try {
    const exists = raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (exists === undefined) return undefined;
    return boundaryCast<TableColumn[]>(raw.prepare(`PRAGMA table_info("${table}")`).all(), "host");
  } finally {
    raw.close();
  }
}

/** How many documents of `typeName` hold a value in `column`; `null` when the column cannot be read. */
export async function countColumn(db: Persistence, typeName: string, column: string): Promise<number | null> {
  try {
    const ensured = await db.ensureCollection(typeName, { [column]: "string" });
    if (isErr(ensured)) return null;
    const counted = await db.count(typeName, { [column]: { ne: null } });
    return isErr(counted) ? null : counted.value;
  } catch {
    return null;
  }
}
