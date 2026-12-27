import { err, failure, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Filter, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";

export type PathsError = KestrelError<"CONFLICT" | "VALIDATION" | "TRANSIENT">;

export const CHUNK = 500;

export class Abort extends Error {
  readonly error: PathsError;

  constructor(error: PathsError) {
    super(error.message);
    this.error = error;
  }
}

export function need<T>(result: Result<T, KestrelError>, from: string): T {
  if (result.ok) return result.value;
  if (result.error.code === "TRANSIENT")
    throw new Abort(failure("TRANSIENT", "site/default: could not read or write the paths", { cause: result.error }));
  throw new Error(`site/default: unexpected ${from} error ${result.error.code}: ${result.error.message}`);
}

export async function guarded<T>(body: () => Promise<T>): Promise<Result<T, PathsError>> {
  try {
    return ok(await body());
  } catch (e) {
    if (e instanceof Abort) return err(e.error);
    throw e;
  }
}

export function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += CHUNK) out.push(values.slice(i, i + CHUNK));
  return out;
}

/** Answers a function that runs what it is handed one after another, each once the one before has settled. */
export function createQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const next = last.then(work);
    last = next.catch(() => undefined);
    return next;
  };
}

/** Every document of `collection` that matches `filter`, in the order of their ids. */
export async function all<T extends Document>(db: Persistence, collection: string, filter: Filter = {}): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const last = out.at(-1);
    const page = need(
      await db.findMany<T>(collection, last === undefined ? filter : { ...filter, id: { gt: last.id } }, {
        sort: { id: "asc" },
        limit: CHUNK,
      }),
      "persistence@2",
    );
    out.push(...page.items);
    if (page.items.length < CHUNK) return out;
  }
}

export async function byIds<T extends Document>(
  db: Persistence,
  collection: string,
  ids: readonly string[],
): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunks(ids))
    out.push(
      ...need(await db.findMany<T>(collection, { id: { in: part } }, { limit: part.length }), "persistence@2").items,
    );
  return out;
}
