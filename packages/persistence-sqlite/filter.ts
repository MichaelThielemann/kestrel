import type { DatabaseSync } from "node:sqlite";
import type { FieldType, Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { quote } from "./identifiers.ts";
import { isCondition, isOperator, OPERATORS } from "./operators.ts";

/** A value as a column holds it. */
export type SqlValue = string | number | null;

const JSON_FORM = "kestrel_json_form";

/** `value` as the column of a field of `type` stores it. */
export function encode(type: FieldType | "id", value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "id":
    case "string":
      if (typeof value === "string") return value;
      if (typeof value === "number" || typeof value === "boolean") return String(value);
      throw new Error(`persistence/sqlite: expected a string, got ${typeof value}`);
    case "number":
      return Number(value);
    case "boolean":
      return value ? 1 : 0;
    case "json":
      return JSON.stringify(value);
  }
}

/** Gives `db` the SQL function with which {@link whereClause} compares a `json` field: the stored text in the notation {@link encode} writes, and a text that is no JSON as it is. */
export function defineJsonForm(db: DatabaseSync): void {
  db.function(JSON_FORM, { deterministic: true }, (stored) => {
    if (typeof stored !== "string") return stored;
    try {
      return JSON.stringify(JSON.parse(stored));
    } catch {
      return stored;
    }
  });
}

/**
 * The `WHERE` clause of `filter` with its parameters, empty for a filter without conditions. `eq`, `ne` and `in` compare the
 * value of a `json` field and not its text, which another program can have written in another notation.
 */
export function whereClause(
  filter: Filter,
  typeOf: (field: string) => FieldType | "id",
): { sql: string; params: SqlValue[] } {
  const clauses: string[] = [];
  const params: SqlValue[] = [];
  for (const [field, expected] of Object.entries(filter)) {
    const type = typeOf(field);
    const column = quote(field, "field");
    const compared = type === "json" ? `${JSON_FORM}(${column})` : column;
    const condition = isCondition(expected) ? expected : { eq: expected };
    for (const [op, value] of Object.entries(condition)) {
      if (op === "in") {
        const list = Array.isArray(value) ? value : [];
        if (list.length === 0) {
          clauses.push("0");
          continue;
        }
        clauses.push(`${compared} IN (${list.map(() => "?").join(", ")})`);
        params.push(...list.map((v) => encode(type, v)));
      } else if ((op === "eq" || op === "ne") && (value === null || value === undefined)) {
        clauses.push(`${column} IS ${op === "eq" ? "" : "NOT "}NULL`);
      } else {
        const side = op === "eq" || op === "ne" ? compared : column;
        clauses.push(`${side} ${isOperator(op) ? OPERATORS[op] : op} ?`);
        params.push(encode(op === "like" ? "string" : type, value));
      }
    }
  }
  return { sql: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, params };
}
