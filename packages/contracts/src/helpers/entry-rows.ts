import { isDeepStrictEqual } from "node:util";
import { isErr, ok, type Result } from "../errors.ts";
import type { Document, NewDocument, Persistence, PersistenceError } from "../persistence2.ts";

const LONGEST_WAIT_MS = 50;

/** A persistence that may report whether other processes can open its store. */
export type Store = Persistence & { readonly exclusive?: boolean };

/** Whether other processes may work on the store. One that does not say so counts as shared. */
export const isShared = (db: Store): boolean => db.exclusive !== true;

const waitInRound = (round: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(LONGEST_WAIT_MS, 2 ** round)));

/** How many rows an entry holds, and whether the index still follows the rules they were written by. */
export interface Written {
  entries: number;
  own: boolean;
}

/** One entry of a derived index, for {@link replaceRows}. */
export interface EntryRows<T extends Document, E> {
  type: string;
  id: string;
  /** The rows the stored content of the entry stands for. */
  read: () => Promise<Result<Array<NewDocument<T>>, E>>;
  /** Whether the index follows the rules of this process, asked on a shared store alone; always when left out. */
  owned?: () => Promise<Result<boolean, PersistenceError>>;
  /** Names what a row stands for: a stored row that stands for the same as a read one stays as it is. Without it every row is replaced. */
  keyOf?: (row: T | NewDocument<T>) => string;
}

/**
 * Replaces the rows of one entry in `index`, named by `fromType` and `fromId`, by what `read` finds in its content, and
 * answers how many it holds then.
 *
 * It asks for the stored rows before the content and removes only those, so each one it removes is older than the
 * content it stores: rows another process stored for a newer content stay. When it has changed rows on a shared store it
 * looks again and starts over until it finds its own rows alone and the content they were read from, which leaves no row
 * of an older content and none twice.
 *
 * Between the question for the stored rows and their replacement it asks whether the index is still `owned`. If not, it
 * changes no row and answers so. A row of the configuration that has taken the index over is therefore never removed.
 */
export async function replaceRows<T extends Document, E>(
  db: Store,
  index: string,
  { type, id, read, owned, keyOf }: EntryRows<T, E>,
): Promise<Result<Written, E | PersistenceError>> {
  let own: { ids: ReadonlySet<string>; rows: Array<NewDocument<T>> } | null = null;
  for (let round = 0; ; round += 1) {
    if (round > 1) await waitInRound(round);
    const stored = await db.findMany<T>(index, { fromType: type, fromId: id });
    if (isErr(stored)) return stored;
    const found = stored.value.items;
    const still = owned !== undefined && isShared(db) ? await owned() : ok(true);
    if (isErr(still)) return still;
    const wanted = await read();
    if (isErr(wanted)) return wanted;
    const rows = wanted.value;
    const written = { entries: rows.length, own: still.value };
    if (!still.value) return ok(written);
    if (own !== null) {
      const ids: ReadonlySet<string> = own.ids;
      if (found.length === ids.size && found.every((row) => ids.has(row.id)) && isDeepStrictEqual(rows, own.rows))
        return ok(written);
    }
    const storedAs = new Map<string, string>(keyOf === undefined ? [] : found.map((row) => [keyOf(row), row.id]));
    const kept = new Set<string>(keyOf === undefined ? [] : rows.flatMap((row) => storedAs.get(keyOf(row)) ?? []));
    const missing = keyOf === undefined ? rows : rows.filter((row) => !storedAs.has(keyOf(row)));
    const gone = found.flatMap((row) => (kept.has(row.id) ? [] : [row.id]));
    const created = missing.length === 0 ? ok<T[]>([]) : await db.createMany<T>(index, missing);
    if (isErr(created)) return created;
    if (gone.length > 0) {
      const deleted = await db.deleteMany(index, { id: { in: gone } });
      if (isErr(deleted)) return deleted;
    }
    if (!isShared(db) || (missing.length === 0 && gone.length === 0)) return ok(written);
    own = { ids: new Set([...kept, ...created.value.map((row) => row.id)]), rows };
  }
}
