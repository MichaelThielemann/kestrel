import { randomUUID } from "node:crypto";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { LockLost } from "./buildLock.ts";
import { need } from "./store.ts";
import { META, type MetaRow } from "./table.ts";

/** The id of the row that names the configuration of the stored paths. */
export const ROUTES_ID = "routes";

/** Whether `routes`, the row that names the configuration of the stored paths, names another one than `wanted`; an empty hash names none. */
export function isForeignTo(wanted: string, routes: MetaRow | null | undefined): boolean {
  return typeof routes?.hash === "string" && routes.hash !== wanted;
}

/** The row that names the configuration of the stored paths. */
export interface RoutesRow {
  read(): Promise<MetaRow | null>;
  /** Names the configuration of this process, inside the caller's atomic group. */
  store(): Promise<void>;
  /**
   * Empties the name before the holder of the lock replaces the first path and answers the mark it leaves, `null` when no
   * configuration was named yet. Throws {@link LockLost} when the row is not `seen` any more.
   */
  empty(seen: MetaRow | null): Promise<string | null>;
  /** Names the configuration of this process once every path is stored. Throws {@link LockLost} when the row does not hold `mark`. */
  complete(mark: string | null): Promise<void>;
}

/** `wanted` is the hash of the routes of this process, and `serving` the one of what the paths need to be served under. */
export function createRoutesRow(db: Persistence, wanted: string, serving: string): RoutesRow {
  const named = { hash: wanted, ref: serving };

  const read = async (): Promise<MetaRow | null> =>
    need(await db.findOne<MetaRow>(META, { id: ROUTES_ID }), "persistence@2");

  const swap = async (from: Pick<MetaRow, "hash" | "ref">, to: Pick<MetaRow, "hash" | "ref">): Promise<void> => {
    const { hash, ref } = from;
    if (need(await db.updateMany<MetaRow>(META, { id: ROUTES_ID, hash, ref }, to), "persistence@2") === 0)
      throw new LockLost();
  };

  return {
    read,

    async store() {
      if (await read()) need(await db.updateOne<MetaRow>(META, ROUTES_ID, named), "persistence@2");
      else need(await db.createOne<MetaRow>(META, { id: ROUTES_ID, value: null, ...named }), "persistence@2");
    },

    async empty(seen) {
      if (seen === null) return null;
      const mark = randomUUID();
      await swap(seen, { hash: null, ref: mark });
      return mark;
    },

    async complete(mark) {
      if (mark !== null) return swap({ hash: null, ref: mark }, named);
      const created = await db.createOne<MetaRow>(META, { id: ROUTES_ID, value: null, ...named });
      if (!created.ok && created.error.code === "CONFLICT") throw new LockLost();
      need(created, "persistence@2");
    },
  };
}
