import { isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Document, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { isShared, type Store } from "./rows.ts";

export const META = "references_meta";
export const OUTDATED = "references_outdated";

const EXTRACTION = "extraction";
const UNFINISHED = "";
const PULSE_MS = 1_000;
const STOPPED_AFTER_MS = 5_000;
const NOTES = 100;

interface StoredState extends Document {
  hash: string;
  rules: string | null;
  pulse: number | null;
}

/** Why the stored index cannot be read as it is. */
export type Doubt = "other-process" | "stopped-halfway" | "other-configuration" | "entries-outdated";

/**
 * Whose rules the stored index follows. It belongs to the configuration that built it last. A process with another one
 * that saves an entry meanwhile cannot store rows by those rules, so it leaves a note that names the entry, and a process
 * of the owning configuration reads the noted entries again before it reads the index.
 */
export interface IndexOwner {
  prepare(): Promise<Result<void, PersistenceError>>;
  /** Whether the complete index was built with `hash`. */
  isBuiltWith(hash: string): Promise<Result<boolean, PersistenceError>>;
  /** Marks the index as unfinished and as this configuration's. */
  claim(): Promise<Result<void, PersistenceError>>;
  /** Shows other processes that the build goes on. */
  pulse(): Promise<void>;
  /** Marks the index as complete. `false` when it belongs to another configuration by now. */
  complete(hash: string): Promise<Result<boolean, PersistenceError>>;
  /** Whether the index is this configuration's, also when none was ever built. */
  isOwn(): Promise<Result<boolean, PersistenceError>>;
  /** Leaves a note that the rows of `type/id` have to be read again. */
  note(type: string, id: string): Promise<Result<void, PersistenceError>>;
  /** What keeps the index from being read by a process that built it with `hash`, or null. Asks nothing on a store of this process alone. */
  doubt(hash: string): Promise<Result<Doubt | null, PersistenceError>>;
  /**
   * Calls `again` for the noted entries and removes their notes. `false` as soon as `again` answers it. What another
   * process notes meanwhile may stay for the next call, so a process that goes on saving does not hold this one up.
   */
  eachNoted<E>(pace: Pace, again: (type: string, id: string) => Promise<Result<boolean, E>>): Promise<Result<boolean, E | PersistenceError>>;
}

/** The {@link IndexOwner} of a process whose configuration extracts references by `rules`. */
export function createIndexOwner(db: Store, rules: string): IndexOwner {
  const shared = isShared(db);
  let pulsedAt = 0;
  let seen: { state: string; at: number } | null = null;

  const read = (): Promise<Result<StoredState | null, PersistenceError>> => db.findOne<StoredState>(META, { id: EXTRACTION });

  const change = async (patch: Partial<Omit<StoredState, "id">>): Promise<Result<boolean, PersistenceError>> => {
    const changed = await db.updateMany<StoredState>(META, { id: EXTRACTION, rules }, patch);
    return isErr(changed) ? changed : ok(changed.value > 0);
  };

  const standsStill = ({ rules: of, hash, pulse }: StoredState): boolean => {
    const state = JSON.stringify([of, hash, pulse]);
    if (seen?.state !== state) seen = { state, at: performance.now() };
    return performance.now() - seen.at >= STOPPED_AFTER_MS;
  };

  return {
    async prepare() {
      const meta = await db.ensureCollection(META, { hash: "string", rules: "string", pulse: "number" });
      return isErr(meta) ? meta : db.ensureCollection(OUTDATED, { fromType: "string", fromId: "string" });
    },

    async isBuiltWith(hash) {
      const row = await read();
      if (isErr(row)) return row;
      if (row.value?.hash !== hash) return ok(false);
      if (row.value.rules === rules) return ok(true);
      const adopted = await db.updateOne<StoredState>(META, EXTRACTION, { rules });
      return isErr(adopted) ? adopted : ok(true);
    },

    async claim() {
      const row = await read();
      if (isErr(row)) return row;
      if (row.value?.hash === UNFINISHED && row.value.rules === rules) return ok();
      const state = { hash: UNFINISHED, rules, pulse: Date.now() };
      if (row.value === null) {
        const created = await db.createOne<StoredState>(META, { id: EXTRACTION, ...state });
        if (!isErr(created)) return ok();
        if (created.error.code !== "CONFLICT") return created;
      }
      const claimed = await db.updateOne<StoredState>(META, EXTRACTION, state);
      return isErr(claimed) ? claimed : ok();
    },

    async pulse() {
      if (!shared || performance.now() - pulsedAt < PULSE_MS) return;
      pulsedAt = performance.now();
      await change({ pulse: Date.now() });
    },

    complete: (hash) => change({ hash }),

    async isOwn() {
      const row = await read();
      return isErr(row) ? row : ok(row.value === null || row.value.rules === rules);
    },

    async note(type, id) {
      const noted = await db.createOne(OUTDATED, { fromType: type, fromId: id });
      return isErr(noted) ? noted : ok();
    },

    async doubt(hash) {
      if (!shared) return ok(null);
      const row = await read();
      if (isErr(row)) return row;
      if (row.value === null) return ok("other-configuration");
      if (row.value.hash === UNFINISHED) return ok(standsStill(row.value) ? "stopped-halfway" : "other-process");
      if (row.value.hash !== hash) return ok("other-configuration");
      const noted = await db.findOne(OUTDATED, {});
      if (isErr(noted)) return noted;
      return ok(noted.value === null ? null : "entries-outdated");
    },

    async eachNoted(pace, again) {
      for (;;) {
        const page = await db.findMany<Document & { fromType: string; fromId: string }>(OUTDATED, {}, { sort: { id: "asc" }, limit: NOTES });
        if (isErr(page)) return page;
        const notes = new Map<string, { type: string; id: string; ids: string[] }>();
        for (const { id, fromType, fromId } of page.value.items) {
          const key = JSON.stringify([fromType, fromId]);
          const entry = notes.get(key) ?? { type: fromType, id: fromId, ids: [] };
          entry.ids.push(id);
          notes.set(key, entry);
        }
        for (const { type, id, ids } of notes.values()) {
          await pace();
          const own = await again(type, id);
          if (isErr(own) || !own.value) return own;
          const removed = await db.deleteMany(OUTDATED, { id: { in: ids } });
          if (isErr(removed)) return removed;
        }
        if (page.value.items.length < NOTES) return ok(true);
      }
    },
  };
}
