import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import type { KestrelError, Result } from "./errors.ts";
import type { Filter, FindOptions, Page, PageWithoutTotal } from "./query.ts";

export type { Condition, Filter, FindOptions, Page, PageWithoutTotal } from "./query.ts";

/** What `Persistence.findMany` accepts beyond the shared query options. */
export interface FindManyOptions extends FindOptions {
  /** `true` counts every match and returns `total` with the page; `false` and an omitted value return the page without `total` and run no count. */
  withTotal?: boolean;
}

export type FieldType = "string" | "number" | "boolean" | "json";

/** `unique` makes the persistence reject a second document with the same non-null value (`CONFLICT`, `details.field`). */
export interface FieldDefinition {
  type: FieldType;
  unique?: boolean;
}

export type Schema = Record<string, FieldType | FieldDefinition>;

export interface Document {
  id: string;
  [field: string]: unknown;
}

export type NewDocument<T extends Document> = Omit<T, "id"> & { id?: string };

/** An ordered list of declared field names. A provider may use it to answer filters and sorts on a prefix of it faster. */
export type IndexDeclaration = readonly string[];

export interface CollectionOptions {
  /**
   * Secondary indexes of the collection. An index affects the cost of a query, not its result. A call that passes `indexes`
   * makes the list the complete set for the fields named in `schema`: an index that is not in the list goes away if
   * all its fields are in `schema`; `[]` declares that the collection has none. A call without `indexes` keeps every
   * index as it is. Naming `id`, a field outside `schema`, an empty list or a field twice within one list is a wiring
   * error (`throw`); two identical lists are one index.
   */
  indexes?: readonly IndexDeclaration[];
  /**
   * Fields outside `schema` that the caller has given up. The provider keeps their stored values and does not report
   * them as unexpected; declaring one in `schema` again makes the values readable again. A name that is also in
   * `schema` is a wiring error (`throw`); a name without a stored field is ignored.
   */
  retiredFields?: readonly string[];
}

export type PersistenceError = KestrelError<"CONFLICT" | "NOT_FOUND" | "TRANSIENT">;

export interface Persistence {
  ensureCollection(name: string, schema: Schema, options?: CollectionOptions): Promise<Result<void, PersistenceError>>;

  createOne<T extends Document>(collection: string, data: NewDocument<T>): Promise<Result<T, PersistenceError>>;
  createMany<T extends Document>(collection: string, data: NewDocument<T>[]): Promise<Result<T[], PersistenceError>>;

  findOne<T extends Document>(collection: string, filter: Filter): Promise<Result<T | null, PersistenceError>>;
  /**
   * The documents matching `filter`, one page of them when `options` limits it. The page carries `total`, the number of
   * every match and not only those on the page, only with `withTotal: true`; without it nothing is counted, which spares
   * a scan over a large collection when the caller only walks pages.
   */
  findMany<T extends Document>(collection: string, filter: Filter, options: FindManyOptions & { withTotal: true }): Promise<Result<Page<T>, PersistenceError>>;
  findMany<T extends Document>(collection: string, filter: Filter, options?: FindManyOptions & { withTotal?: false | undefined }): Promise<Result<PageWithoutTotal<T>, PersistenceError>>;
  findMany<T extends Document>(collection: string, filter: Filter, options?: FindManyOptions): Promise<Result<PageWithoutTotal<T> & { total?: number }, PersistenceError>>;
  count(collection: string, filter: Filter): Promise<Result<number, PersistenceError>>;

  updateOne<T extends Document>(collection: string, id: string, patch: Partial<Omit<T, "id">>): Promise<Result<T, PersistenceError>>;
  updateMany<T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>): Promise<Result<number, PersistenceError>>;

  deleteOne(collection: string, id: string): Promise<Result<void, PersistenceError>>;
  deleteMany(collection: string, filter: Filter): Promise<Result<number, PersistenceError>>;
}

export const PERSISTENCE = defineContract<Persistence>()("persistence@2", ["ensureCollection", "createOne", "createMany", "findOne", "findMany", "count", "updateOne", "updateMany", "deleteOne", "deleteMany"]);
