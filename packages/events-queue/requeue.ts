import { customFailure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type {
  Document,
  Filter,
  Persistence,
  PersistenceError,
} from "@michaelthielemann/kestrel-contracts/persistence2";

/** Error code of a requeue refused because the row's abandoned run still goes on in this process. */
export const RUN_ALIVE = "RUN_ALIVE";
export const RUN_ALIVE_STATUS = 409;
export type RunAliveError = KestrelError<typeof RUN_ALIVE>;

const PAGE = 500;

export function runAliveFailure(id: string): Result<never, RunAliveError> {
  return err(
    customFailure(
      RUN_ALIVE,
      RUN_ALIVE_STATUS,
      `events/queue: the abandoned run of event "${id}" is still going, so it cannot be requeued yet`,
      { details: { reason: "run-alive", id } },
    ),
  );
}

/** Applies `patch` to every dead row of `collection` whose id is not in `live`; `skipped` counts the dead rows left out. */
export async function requeueDeadExceptLive<T extends Document>(
  db: Persistence,
  collection: string,
  live: ReadonlySet<string>,
  patch: Partial<Omit<T, "id">>,
): Promise<Result<{ retried: number; skipped: number }, PersistenceError>> {
  if (live.size === 0) {
    const all = await db.updateMany<T>(collection, { state: "dead" }, patch);
    return isErr(all) ? all : ok({ retried: all.value, skipped: 0 });
  }
  const ids: string[] = [];
  let skipped = 0;
  let lastId: string | undefined;
  for (;;) {
    const filter: Filter = lastId === undefined ? { state: "dead" } : { state: "dead", id: { gt: lastId } };
    const page = await db.findMany<T>(collection, filter, { sort: { id: "asc" }, limit: PAGE });
    if (isErr(page)) return page;
    for (const row of page.value.items) {
      if (live.has(row.id)) skipped++;
      else ids.push(row.id);
    }
    if (page.value.items.length < PAGE) break;
    lastId = page.value.items[page.value.items.length - 1]!.id;
  }
  let retried = 0;
  for (let i = 0; i < ids.length; i += PAGE) {
    const updated = await db.updateMany<T>(collection, { state: "dead", id: { in: ids.slice(i, i + PAGE) } }, patch);
    if (isErr(updated)) return updated;
    retried += updated.value;
  }
  return ok({ retried, skipped });
}
