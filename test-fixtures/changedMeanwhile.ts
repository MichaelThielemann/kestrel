import type { Persistence } from "../packages/contracts/src/persistence2.ts";
import { findManyOf } from "../packages/contracts/src/testing/findMany.ts";

export interface ChangedMeanwhile<P extends Persistence> {
  /** The store to run on: it answers like the given one and changes `collection` once, behind the first full page. */
  db: P;
  /** The ids the run read and another process deleted right after. */
  gone: string[];
  /** Lets the change happen in the next run; reads before that see a store nobody else writes to. */
  start(): void;
}

/** A store in which another process deletes the first two rows a run has read, and does `create`, as soon as the run has read its first full page of `collection`. */
export function changedMeanwhile<P extends Persistence>(db: P, collection: string, create: () => Promise<unknown> = async () => undefined): ChangedMeanwhile<P> {
  const gone: string[] = [];
  let waiting = false;
  const findMany = findManyOf(async (name, filter, options) => {
    const page = await db.findMany(name, filter, options);
    const limit = options?.limit ?? 0;
    if (!waiting || name !== collection || !page.ok || limit < 3 || page.value.items.length < limit) return page;
    waiting = false;
    for (const { id } of page.value.items.slice(0, 2)) {
      gone.push(id);
      await db.deleteOne(collection, id);
    }
    await create();
    return page;
  });
  return { db: { ...db, findMany }, gone, start: () => void (waiting = true) };
}
