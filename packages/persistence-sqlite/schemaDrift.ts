import type { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import type { FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/persistence";

export interface TableColumn {
  name: string;
  type: string;
}

function quoteExisting(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Compares an existing table with the schema `ensureCollection` was given and logs what it will not repair:
 * a column whose stored type differs from the declared one, and a column outside the schema that still holds
 * values. Nothing is changed and nothing fails; `string` and `json` share the `TEXT` type and cannot be told apart.
 */
export function warnSchemaDrift(
  db: DatabaseSync,
  logger: Logger,
  collection: string,
  table: string,
  definitions: Record<string, FieldDefinition>,
  existing: TableColumn[],
  columnType: Record<FieldType, string>,
): void {
  const stored = new Map(existing.map((column) => [column.name, column.type]));
  for (const [field, { type }] of Object.entries(definitions)) {
    const storedType = stored.get(field);
    const declared = columnType[type];
    if (storedType === undefined || storedType.toUpperCase() === declared) continue;
    logWarn(logger, `persistence/sqlite: "${collection}.${field}" is declared as ${declared} but stored as ${storedType || "an untyped column"}; the column is not converted, so existing values keep their stored type. To change a field's type, add a new field and move the values over`, {
      collection,
      field,
      stored: storedType,
      declared,
    });
  }

  const orphans = existing.map((column) => column.name).filter((name) => name !== "id" && !(name in definitions));
  if (orphans.length === 0) return;
  const counts = boundaryCast<Record<string, number>>(
    db.prepare(`SELECT ${orphans.map((name, i) => `COUNT(${quoteExisting(name)}) AS "c${i}"`).join(", ")} FROM ${table}`).get(),
    "host",
  );
  orphans.forEach((column, i) => {
    const values = counts[`c${i}`] ?? 0;
    if (values === 0) return;
    logWarn(logger, `persistence/sqlite: column "${collection}.${column}" is not part of the schema but holds ${values} value${values === 1 ? "" : "s"}; it is left untouched and its data stays available for a rollback. If the field was renamed, add the new field, copy the values over and only then remove the old one`, {
      collection,
      column,
      values,
    });
  });
}
