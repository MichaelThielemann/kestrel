import { isDeepStrictEqual } from "node:util";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, NewDocument, Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";

const LONGEST_WAIT_MS = 50;

/** A persistence that may report whether other processes can open its store. */
export type Store = Persistence & { readonly exclusive?: boolean };

/** Whether other processes may work on the store. One that does not say so counts as shared. */
export const isShared = (db: Store): boolean => db.exclusive !== true;

const waitInRound = (round: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(LONGEST_WAIT_MS, 2 ** round)));

/**
 * Replaces the rows of one entry in `index`, named by `fromType` and `fromId`, by what `read` finds in its content, and
 * answers how many it holds then.
 *
 * It asks for the stored rows before the content and removes only those, so each one it removes is older than the
 * content it stores: rows another process stored for a newer content stay. On a shared store it then looks again and
 * starts over until it finds its own rows alone and the content they were read from, which leaves no row of an older
 * content and none twice.
 */
export async function replaceRows<T extends Document, E>(db: Store, index: string, { type, id, read }: { type: string; id: string; read: () => Promise<Result<Array<NewDocument<T>>, E>> }): Promise<Result<number, E | PersistenceError>> {
  let own: { ids: ReadonlySet<string>; entries: Array<NewDocument<T>> } | null = null;
  for (let round = 0; ; round += 1) {
    if (round > 1) await waitInRound(round);
    const stored = await db.findMany(index, { fromType: type, fromId: id });
    if (isErr(stored)) return stored;
    const found = stored.value.items.map((row) => row.id);
    const entries = await read();
    if (isErr(entries)) return entries;
    if (own !== null) {
      const { ids } = own;
      if (found.length === ids.size && found.every((row) => ids.has(row)) && isDeepStrictEqual(entries.value, own.entries)) return ok(ids.size);
    }
    const created = entries.value.length === 0 ? ok<T[]>([]) : await db.createMany<T>(index, entries.value);
    if (isErr(created)) return created;
    if (found.length > 0) {
      const deleted = await db.deleteMany(index, { id: { in: found } });
      if (isErr(deleted)) return deleted;
    }
    if (!isShared(db)) return ok(entries.value.length);
    own = { ids: new Set(created.value.map((row) => row.id)), entries: entries.value };
  }
}
