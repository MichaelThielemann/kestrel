import type { StatementSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { checkedUndeclared } from "@michaelthielemann/kestrel-contracts/helpers/persistence";
import type {
  FieldDefinition,
  Persistence,
  PersistenceError,
  StoredValue,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import { quote, uniqueIndexName } from "./identifiers.ts";
import { quoteExisting, type TableColumn } from "./schemaDrift.ts";

/** The connection as the calls on the columns outside a schema use it. */
export interface UndeclaredAccess {
  prepare: (sql: string) => StatementSync;
  run: <T>(read: () => T) => Result<T, PersistenceError>;
}

type Definitions = Readonly<Record<string, FieldDefinition>>;
type Calls = Pick<Persistence, "undeclaredFields" | "readUndeclared" | "takenUndeclared" | "writeUndeclared">;
type Routed = <T>(
  collection: string,
  call: () => Result<T, PersistenceError>,
  reads?: boolean,
) => Promise<Result<T, PersistenceError>>;

const missing = (collection: string, id: string): PersistenceError =>
  failure("NOT_FOUND", `persistence/sqlite: "${collection}/${id}" does not exist`);

function undeclaredColumns(
  { prepare, run }: UndeclaredAccess,
  collection: string,
  definitions: Definitions,
): Result<string[], PersistenceError> {
  return run(() =>
    boundaryCast<TableColumn[]>(prepare(`PRAGMA table_info(${quote(collection, "collection")})`).all(), "host")
      .map(({ name }) => name)
      .filter((name) => name !== "id" && !Object.hasOwn(definitions, name)),
  );
}

function undeclaredValues(
  access: UndeclaredAccess,
  collection: string,
  definitions: Definitions,
  id: string,
): Result<Record<string, StoredValue>, PersistenceError> {
  const columns = undeclaredColumns(access, collection, definitions);
  if (isErr(columns)) return columns;
  const listed = ['"id"', ...columns.value.map((name, i) => `${quoteExisting(name)} AS "c${i}"`)].join(", ");
  const row = access.run(() =>
    boundaryCast<Record<string, unknown> | undefined>(
      access.prepare(`SELECT ${listed} FROM ${quote(collection, "collection")} WHERE "id" = ?`).get(id),
      "host",
    ),
  );
  if (isErr(row)) return row;
  const { value: held } = row;
  if (held === undefined) return err(missing(collection, id));
  return ok(
    Object.fromEntries(
      columns.value.flatMap((name, i): Array<[string, StoredValue]> => {
        const value = held[`c${i}`];
        return typeof value === "string" || typeof value === "number" ? [[name, value]] : [];
      }),
    ),
  );
}

function takenColumns(
  access: UndeclaredAccess,
  collection: string,
  definitions: Definitions,
  id: string,
  values: Readonly<Record<string, StoredValue | null>>,
): Result<string[], PersistenceError> {
  const columns = undeclaredColumns(access, collection, definitions);
  if (isErr(columns)) return columns;
  const checked = checkedUndeclared("persistence/sqlite", collection, new Set(columns.value), values);
  if (isErr(checked)) return checked;
  return access.run(() =>
    Object.keys(values).filter((name) => {
      const index = access
        .prepare(`SELECT 1 FROM sqlite_master WHERE "type" = 'index' AND "name" = ?`)
        .get(uniqueIndexName(collection, name));
      return (
        index !== undefined &&
        access
          .prepare(
            `SELECT 1 FROM ${quote(collection, "collection")} WHERE ${quoteExisting(name)} = ? AND "id" <> ? LIMIT 1`,
          )
          .get(values[name] ?? null, id) !== undefined
      );
    }),
  );
}

function writeUndeclaredValues(
  access: UndeclaredAccess,
  collection: string,
  definitions: Definitions,
  id: string,
  values: Readonly<Record<string, StoredValue | null>>,
): Result<void, PersistenceError> {
  const columns = undeclaredColumns(access, collection, definitions);
  if (isErr(columns)) return columns;
  const checked = checkedUndeclared("persistence/sqlite", collection, new Set(columns.value), values);
  if (isErr(checked)) return checked;
  if (Object.keys(values).length === 0) {
    const held = undeclaredValues(access, collection, definitions, id);
    return isErr(held) ? held : ok();
  }
  const set = Object.keys(values)
    .map((name) => `${quoteExisting(name)} = ?`)
    .join(", ");
  const written = access.run(() =>
    Number(
      access
        .prepare(`UPDATE ${quote(collection, "collection")} SET ${set} WHERE "id" = ?`)
        .run(...Object.values(values), id).changes,
    ),
  );
  if (isErr(written)) return written;
  return written.value === 0 ? err(missing(collection, id)) : ok();
}

/** The calls of `persistence@2` on the columns outside a schema, each through `routed`. A value SQLite holds as a blob, which this provider never writes, is not among those that are read. */
export function undeclaredCalls(
  access: UndeclaredAccess,
  routed: Routed,
  definitionsOf: (collection: string) => Definitions,
): Calls {
  return {
    undeclaredFields: async (collection) =>
      routed(collection, () => undeclaredColumns(access, collection, definitionsOf(collection)), true),
    readUndeclared: async (collection, id) =>
      routed(collection, () => undeclaredValues(access, collection, definitionsOf(collection), id), true),
    takenUndeclared: async (collection, id, values) =>
      routed(collection, () => takenColumns(access, collection, definitionsOf(collection), id, values), true),
    writeUndeclared: async (collection, id, values) =>
      routed(collection, () => writeUndeclaredValues(access, collection, definitionsOf(collection), id, values)),
  };
}
