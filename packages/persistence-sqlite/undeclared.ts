import type { StatementSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { checkedUndeclared } from "@michaelthielemann/kestrel-contracts/helpers/persistence";
import type { FieldDefinition, PersistenceError, StoredValue } from "@michaelthielemann/kestrel-contracts/persistence2";
import { quote } from "./identifiers.ts";
import { quoteExisting, type TableColumn } from "./schemaDrift.ts";

/** The connection as the calls on the columns outside a schema use it. */
export interface UndeclaredAccess {
  prepare: (sql: string) => StatementSync;
  run: <T>(read: () => T) => Result<T, PersistenceError>;
}

type Definitions = Readonly<Record<string, FieldDefinition>>;

const missing = (collection: string, id: string): PersistenceError => failure("NOT_FOUND", `persistence/sqlite: "${collection}/${id}" does not exist`);

/** The columns of the table that `definitions` do not name, in the order of the table. */
export function undeclaredColumns({ prepare, run }: UndeclaredAccess, collection: string, definitions: Definitions): Result<string[], PersistenceError> {
  return run(() =>
    boundaryCast<TableColumn[]>(prepare(`PRAGMA table_info(${quote(collection, "collection")})`).all(), "host")
      .map(({ name }) => name)
      .filter((name) => name !== "id" && !Object.hasOwn(definitions, name)),
  );
}

/** What the row `id` holds in its {@link undeclaredColumns}, as `readUndeclared` of `persistence@2` answers it. */
export function undeclaredValues(access: UndeclaredAccess, collection: string, definitions: Definitions, id: string): Result<Record<string, StoredValue>, PersistenceError> {
  const columns = undeclaredColumns(access, collection, definitions);
  if (isErr(columns)) return columns;
  const listed = ['"id"', ...columns.value.map((name, i) => `${quoteExisting(name)} AS "c${i}"`)].join(", ");
  const row = access.run(() => boundaryCast<Record<string, StoredValue | null> | undefined>(access.prepare(`SELECT ${listed} FROM ${quote(collection, "collection")} WHERE "id" = ?`).get(id), "host"));
  if (isErr(row)) return row;
  const { value: held } = row;
  if (held === undefined) return err(missing(collection, id));
  return ok(Object.fromEntries(columns.value.flatMap((name, i): Array<[string, StoredValue]> => {
    const value = held[`c${i}`];
    return value === null || value === undefined ? [] : [[name, value]];
  })));
}

/** Writes `values` into the {@link undeclaredColumns} of the row `id`, as `writeUndeclared` of `persistence@2` says. */
export function writeUndeclaredValues(access: UndeclaredAccess, collection: string, definitions: Definitions, id: string, values: Readonly<Record<string, StoredValue | null>>): Result<void, PersistenceError> {
  const columns = undeclaredColumns(access, collection, definitions);
  if (isErr(columns)) return columns;
  const checked = checkedUndeclared("persistence/sqlite", collection, new Set(columns.value), values);
  if (isErr(checked)) return checked;
  if (Object.keys(values).length === 0) {
    const held = undeclaredValues(access, collection, definitions, id);
    return isErr(held) ? held : ok();
  }
  const set = Object.keys(values).map((name) => `${quoteExisting(name)} = ?`).join(", ");
  const written = access.run(() => Number(access.prepare(`UPDATE ${quote(collection, "collection")} SET ${set} WHERE "id" = ?`).run(...Object.values(values), id).changes));
  if (isErr(written)) return written;
  return written.value === 0 ? err(missing(collection, id)) : ok();
}
