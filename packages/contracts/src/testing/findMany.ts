import type { Result } from "../errors.ts";
import type {
  Document,
  Filter,
  FindManyOptions,
  Page,
  PageWithoutTotal,
  Persistence,
  PersistenceError,
} from "../persistence2.ts";

/**
 * A `Persistence["findMany"]` built from one function, for a test double that observes or intercepts reads. The function
 * answers with the loosest result of `findMany`, so a double that forwards `options` to another provider stays
 * assignable to `Persistence` without repeating its overloads.
 */
export function findManyOf(
  read: (
    collection: string,
    filter: Filter,
    options: FindManyOptions | undefined,
  ) => Promise<Result<PageWithoutTotal<Document> & { total?: number }, PersistenceError>>,
): Persistence["findMany"] {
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
  function findMany(
    collection: string,
    filter: Filter,
    options?: FindManyOptions,
  ): Promise<Result<PageWithoutTotal<Document> & { total?: number }, PersistenceError>> {
    return read(collection, filter, options);
  }
  return findMany;
}
