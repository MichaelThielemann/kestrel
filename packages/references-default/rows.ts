import { isDeepStrictEqual } from "node:util";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, NewDocument, Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";

const LONGEST_WAIT_MS = 50;

/** A persistence that may report whether other processes can open its store. */
export type Store = Persistence & { readonly exclusive?: boolean };

/** Whether other processes may work on the store. One that does not say so counts as shared. */
export const isShared = (db: Store): boolean => db.exclusive !== true;

const waitInRound = (round: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(LONGEST_WAIT_MS, 2 ** round)));

/** How many rows an entry holds, and whether the index still follows the rules they were written by. */
export interface Written {
  entries: number;
  own: boolean;
}

export interface EntryRows<T extends Document, E> {
  type: string;
  id: string;
  /** The rows the stored content of the entry stands for. */
  read: () => Promise<Result<Array<NewDocument<T>>, E>>;
  /** Whether the index follows the rules of this process, asked on a shared store alone. */
  owned: () => Promise<Result<boolean, PersistenceError>>;
}

/**
 * Replaces the rows of one entry in `index`, named by `fromType` and `fromId`, by what `read` finds in its content, and
 * answers how many it holds then.
 *
 * It asks for the stored rows before the content and removes only those, so each one it removes is older than the
 * content it stores: rows another process stored for a newer content stay. On a shared store it then looks again and
 * starts over until it finds its own rows alone and the content they were read from, which leaves no row of an older
 * content and none twice.
 *
 * Between the question for the stored rows and their replacement it asks whether the index is still `owned`. If not, it
 * changes no row and answers so. A row of the configuration that has taken the index over is therefore never removed.
 */
export async function replaceRows<T extends Document, E>(db: Store, index: string, { type, id, read, owned }: EntryRows<T, E>): Promise<Result<Written, E | PersistenceError>> {
  let own: { ids: ReadonlySet<string>; entries: Array<NewDocument<T>> } | null = null;
  for (let round = 0; ; round += 1) {
    if (round > 1) await waitInRound(round);
    const stored = await db.findMany(index, { fromType: type, fromId: id });
    if (isErr(stored)) return stored;
    const found = stored.value.items.map((row) => row.id);
    const still = isShared(db) ? await owned() : ok(true);
    if (isErr(still)) return still;
    const entries = await read();
    if (isErr(entries)) return entries;
    if (!still.value) return ok({ entries: entries.value.length, own: false });
    if (own !== null) {
      const { ids } = own;
      if (found.length === ids.size && found.every((row) => ids.has(row)) && isDeepStrictEqual(entries.value, own.entries)) return ok({ entries: ids.size, own: true });
    }
    const created = entries.value.length === 0 ? ok<T[]>([]) : await db.createMany<T>(index, entries.value);
    if (isErr(created)) return created;
    if (found.length > 0) {
      const deleted = await db.deleteMany(index, { id: { in: found } });
      if (isErr(deleted)) return deleted;
    }
    if (!isShared(db)) return ok({ entries: entries.value.length, own: true });
    own = { ids: new Set(created.value.map((row) => row.id)), entries: entries.value };
  }
}
