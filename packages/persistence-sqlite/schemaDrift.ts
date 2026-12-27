import type { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { FieldDefinition, FieldType, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";

export interface TableColumn {
  name: string;
  type: string;
}

/** A column of an existing table whose stored type SQLite compares and sorts differently from the declared one. */
export interface IncompatibleColumn {
  field: string;
  stored: string;
  declared: string;
}

function comparesAs(columnType: string): "text" | "number" | null {
  const type = columnType.toUpperCase();
  if (type.includes("INT")) return "number";
  if (type.includes("CHAR") || type.includes("CLOB") || type.includes("TEXT")) return "text";
  if (type === "" || type.includes("BLOB")) return null;
  return "number";
}

/**
 * The declared fields whose existing column has a type of the other comparison class, text against numbers, by
 * SQLite's affinity rules: values of both types would mix in one column, compare and sort by type first. A column
 * without a type, and a different type of the same class, such as `INTEGER` for `REAL`, is not listed.
 */
export function incompatibleColumns(
  definitions: Record<string, FieldDefinition>,
  existing: TableColumn[],
  columnType: Record<FieldType, string>,
): IncompatibleColumn[] {
  const stored = new Map(existing.map((column) => [column.name, column.type]));
  return Object.entries(definitions).flatMap(([field, { type }]) => {
    const storedType = stored.get(field);
    const declared = columnType[type];
    if (storedType === undefined) return [];
    const was = comparesAs(storedType);
    const is = comparesAs(declared);
    return was !== null && is !== null && was !== is ? [{ field, stored: storedType, declared }] : [];
  });
}

/** The `CONFLICT` that `ensureCollection` answers for the columns {@link incompatibleColumns} lists. */
export function incompatibleError(collection: string, columns: IncompatibleColumn[]): PersistenceError {
  const named = columns
    .map((c) => `"${collection}.${c.field}" is declared as ${c.declared} but stored as ${c.stored}`)
    .join("; ");
  return failure(
    "CONFLICT",
    `persistence/sqlite: ${named}. SQLite compares and sorts text and numbers in one column by type first, so the collection is not opened and the table is left as it is. Declare the field with its stored type again; to change the type, add a new field, move the values over with a migration and only then remove the old one`,
    { details: { collection, columns } },
  );
}

/** `identifier` in double quotes for a statement, whatever characters it has; for a name that was read from the table. */
export function quoteExisting(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Compares an existing table with the schema `ensureCollection` was given and logs what it will not repair:
 * a column whose stored type differs from the declared one, and a column outside the schema that still holds
 * values, unless the caller listed it as retired. Nothing is changed and nothing fails; `string` and `json` share the `TEXT` type and cannot be told apart.
 */
export function warnSchemaDrift(
  db: DatabaseSync,
  logger: Logger,
  collection: string,
  table: string,
  definitions: Record<string, FieldDefinition>,
  existing: TableColumn[],
  columnType: Record<FieldType, string>,
  retired: ReadonlySet<string> = new Set(),
): void {
  const stored = new Map(existing.map((column) => [column.name, column.type]));
  for (const [field, { type }] of Object.entries(definitions)) {
    const storedType = stored.get(field);
    const declared = columnType[type];
    if (storedType === undefined || storedType.toUpperCase() === declared) continue;
    logWarn(
      logger,
      `persistence/sqlite: "${collection}.${field}" is declared as ${declared} but stored as ${storedType || "an untyped column"}; the column is not converted, so existing values keep their stored type. To change a field's type, add a new field and move the values over`,
      {
        collection,
        field,
        stored: storedType,
        declared,
      },
    );
  }

  const orphans = existing
    .map((column) => column.name)
    .filter((name) => name !== "id" && !(name in definitions) && !retired.has(name));
  if (orphans.length === 0) return;
  const counts = boundaryCast<Record<string, number>>(
    db
      .prepare(
        `SELECT ${orphans.map((name, i) => `COUNT(${quoteExisting(name)}) AS "c${i}"`).join(", ")} FROM ${table}`,
      )
      .get(),
    "host",
  );
  orphans.forEach((column, i) => {
    const values = counts[`c${i}`] ?? 0;
    if (values === 0) return;
    logWarn(
      logger,
      `persistence/sqlite: column "${collection}.${column}" is not part of the schema but holds ${values} value${values === 1 ? "" : "s"}; it is left untouched and its data stays available for a rollback. If the field was renamed, add the new field, copy the values over and only then remove the old one`,
      {
        collection,
        column,
        values,
      },
    );
  });
}
