import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type {
  Document,
  Filter,
  FindManyOptions,
  NewDocument,
  Page,
  PageWithoutTotal,
  Persistence,
  PersistenceError,
} from "../persistence2.ts";
import type { Result } from "../errors.ts";
import { isRecord } from "./guards.ts";
import { maskUnstorableCharacters } from "./text-characters.ts";

function row<T extends object>(data: T): T {
  if (!Object.values(data).some((value) => typeof value === "string" && maskUnstorableCharacters(value) !== value))
    return data;
  return boundaryCast<T>(
    Object.fromEntries(
      Object.entries(data).map(([field, value]) => [
        field,
        typeof value === "string" ? maskUnstorableCharacters(value) : value,
      ]),
    ),
    "host",
  );
}

function masked<T>(filter: T): T {
  if (typeof filter === "string") return boundaryCast<T>(maskUnstorableCharacters(filter), "host");
  if (Array.isArray(filter)) return boundaryCast<T>(filter.map(masked), "host");
  return isRecord(filter)
    ? boundaryCast<T>(Object.fromEntries(Object.entries(filter).map(([key, value]) => [key, masked(value)])), "host")
    : filter;
}

/**
 * A view of `db` for a module whose rows hold only what the server made or was named by a machine: ids, paths, keys,
 * the text of an error. A character a text column does not hold is written there as an escape, see
 * {@link maskUnstorableCharacters}, so such a value never makes the write fail; a filter looks for it in the same form.
 * What stands inside an object or a list is stored as it is. A text somebody typed does not go this way: it is
 * corrected in front of the write and its author is told, see `corrections.texts`. `exclusive` is passed on from a
 * persistence that reports whether other processes may open the store.
 */
export function maskedPersistence(
  db: Persistence & { readonly exclusive?: boolean },
): Persistence & { readonly exclusive?: boolean } {
  function findMany<T extends Document>(
    collection: string,
    filter: Filter,
    options: FindManyOptions & { withTotal: true },
  ): Promise<Result<Page<T>, PersistenceError>>;
  function findMany<T extends Document>(
    collection: string,
    filter: Filter,
    options?: FindManyOptions & { withTotal?: false | undefined },
  ): Promise<Result<PageWithoutTotal<T>, PersistenceError>>;
  function findMany<T extends Document>(
    collection: string,
    filter: Filter,
    options?: FindManyOptions,
  ): Promise<Result<PageWithoutTotal<T> & { total?: number }, PersistenceError>>;
  function findMany<T extends Document>(
    collection: string,
    filter: Filter,
    options?: FindManyOptions,
  ): Promise<Result<PageWithoutTotal<T> & { total?: number }, PersistenceError>> {
    return db.findMany<T>(collection, masked(filter), options);
  }
  return {
    ...(db.exclusive === undefined ? {} : { exclusive: db.exclusive }),
    ensureCollection: (name, schema, options) => db.ensureCollection(name, schema, options),
    createOne: <T extends Document>(collection: string, data: NewDocument<T>) => db.createOne<T>(collection, row(data)),
    createMany: <T extends Document>(collection: string, data: NewDocument<T>[]) =>
      db.createMany<T>(collection, data.map(row)),
    findOne: <T extends Document>(collection: string, filter: Filter) => db.findOne<T>(collection, masked(filter)),
    findMany,
    count: (collection, filter) => db.count(collection, masked(filter)),
    updateOne: <T extends Document>(collection: string, id: string, patch: Partial<Omit<T, "id">>) =>
      db.updateOne<T>(collection, maskUnstorableCharacters(id), row(patch)),
    updateMany: <T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>) =>
      db.updateMany<T>(collection, masked(filter), row(patch)),
    deleteOne: (collection, id) => db.deleteOne(collection, maskUnstorableCharacters(id)),
    deleteMany: (collection, filter) => db.deleteMany(collection, masked(filter)),
    undeclaredFields: (collection) => db.undeclaredFields(collection),
    readUndeclared: (collection, id) => db.readUndeclared(collection, maskUnstorableCharacters(id)),
    takenUndeclared: (collection, id, values) =>
      db.takenUndeclared(collection, maskUnstorableCharacters(id), row(values)),
    writeUndeclared: (collection, id, values) =>
      db.writeUndeclared(collection, maskUnstorableCharacters(id), row(values)),
  };
}
