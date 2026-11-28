import type { Document, Filter, Persistence, PersistenceError } from "../persistence.ts";
import { err, failure, isErr, ok, type KestrelError, type Result } from "../errors.ts";

export interface EachPageOptions {
  /** Narrows the rows; a filter that names `id` is refused with `VALIDATION`, because the helper uses `id` as the cursor. */
  filter?: Filter;
  /** The most rows per page; a page that comes back with fewer ends the walk. */
  pageSize: number;
  /** Starts at the first row whose `id` is at least this value instead of at the first row. */
  from?: string;
}

/**
 * Visits the rows of `collection` that match `options.filter` page by page, in `id` order, with one `id`
 * condition per page (`id >= from` for the first page when `from` is given, then `id > last`) and no count over the
 * matches. `visit` receives each page and answers `"stop"` to end the walk early; any other answer continues it.
 * A persistence error, or an error `visit` returns, ends the walk and comes back unchanged.
 */
export async function eachPage<T extends Document, E = PersistenceError>(
  db: Pick<Persistence, "findMany">,
  collection: string,
  options: EachPageOptions,
  visit: (items: T[]) => Promise<Result<"stop" | void, E>> | Result<"stop" | void, E>,
): Promise<Result<void, PersistenceError | KestrelError<"VALIDATION"> | E>> {
  const base = options.filter ?? {};
  if ("id" in base) return err(failure("VALIDATION", "eachPage: the filter must not name id, which pages the walk"));
  let cursor: Filter | undefined = options.from === undefined ? undefined : { id: { gte: options.from } };
  for (;;) {
    const page = await db.findMany<T>(collection, cursor === undefined ? base : { ...base, ...cursor }, { sort: { id: "asc" }, limit: options.pageSize, withTotal: false });
    if (isErr(page)) return err(page.error);
    const visited = await visit(page.value.items);
    if (isErr(visited)) return err(visited.error);
    const last = page.value.items.at(-1);
    if (visited.value === "stop" || page.value.items.length < options.pageSize || last === undefined) return ok();
    cursor = { id: { gt: last.id } };
  }
}
