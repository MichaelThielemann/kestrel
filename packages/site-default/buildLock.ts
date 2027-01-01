import { randomUUID } from "node:crypto";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { need } from "./store.ts";
import { META, type MetaRow } from "./table.ts";

const LOCK = "build";
/** How long the holder of the lock may stand still before another process takes it over. */
export const LEASE_MS = 5_000;

/** Whether a rebuild is replacing the stored paths, and a number that every change of that state raises. */
export interface LockState {
  held: boolean;
  version: number;
}

/** Another process took the lock over, because its holder had stood still. */
export class LockLost extends Error {
  constructor() {
    super("site/default: another process took over the writing of the paths, because this one had stood still");
  }
}

/** The lock a rebuild holds from its first written row to its last one, across the processes of one database. */
export interface BuildLock {
  /**
   * Waits until no process writes and answers `null`, or the version of the lock when its holder has stopped halfway, so
   * the stored paths are incomplete. A holder that only stood still goes on with its writing and raises the version.
   */
  settled(): Promise<number | null>;
  isHeld(): Promise<boolean>;
  /**
   * Waits for the other processes, takes the lock, also from one that has stopped halfway, and answers the version it was
   * taken at. `pause` may throw to end the wait.
   */
  acquire(pause: () => void): Promise<number>;
  /** Tells the other processes that this one goes on. Throws {@link LockLost}. */
  beat(): Promise<void>;
  /** Gives the lock back. Throws {@link LockLost}. */
  release(): Promise<void>;
}

/** The state the stored row of the lock stands for. */
export function lockStateOf(rows: readonly MetaRow[]): LockState {
  const row = rows.find(({ id }) => id === LOCK);
  return { held: (row?.ref ?? null) !== null, version: row?.value ?? 0 };
}

export const LOCK_ID = LOCK;

/**
 * A lock in one row of `site_meta`: `ref` names its holder, and the holder raises `value` while it works. A holder whose
 * `value` stood still for `leaseMs` has stopped halfway.
 */
export function createBuildLock(db: Persistence, leaseMs = LEASE_MS): BuildLock {
  const token = randomUUID();
  let version = 0;
  let beatAt = 0;
  let seen: { ref: string | null; value: number | null; at: number } | undefined;

  const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, leaseMs / 20));

  const stoodStill = (row: MetaRow): boolean => {
    if (seen === undefined || seen.ref !== row.ref || seen.value !== row.value)
      seen = { ref: row.ref, value: row.value, at: performance.now() };
    return row.ref === token || performance.now() - seen.at >= leaseMs;
  };

  const move = async (from: { ref: string | null; value: number | null }, ref: string | null): Promise<boolean> => {
    const next = (from.value ?? 0) + 1;
    const moved = need(
      await db.updateMany<MetaRow>(META, { id: LOCK, ref: from.ref, value: from.value }, { ref, value: next }),
      "persistence@2",
    );
    if (moved === 0) return false;
    version = next;
    beatAt = performance.now();
    return true;
  };

  return {
    async settled() {
      for (;;) {
        const row = need(await db.findOne<MetaRow>(META, { id: LOCK }), "persistence@2");
        if (row === null || row.ref === null) return null;
        if (stoodStill(row)) return row.value ?? 0;
        await wait();
      }
    },

    async isHeld() {
      return need(await db.findOne<MetaRow>(META, { id: LOCK }), "persistence@2")?.ref != null;
    },

    async acquire(pause) {
      for (;;) {
        pause();
        const row = need(await db.findOne<MetaRow>(META, { id: LOCK }), "persistence@2");
        if (row === null) {
          const created = await db.createOne<MetaRow>(META, { id: LOCK, hash: null, value: 0, ref: null });
          if (!created.ok && created.error.code !== "CONFLICT") need(created, "persistence@2");
        } else if (row.ref === null || stoodStill(row)) {
          if (await move(row, token)) return row.value ?? 0;
        } else await wait();
      }
    },

    async beat() {
      if (performance.now() - beatAt < leaseMs / 5) return;
      if (!(await move({ ref: token, value: version }, token))) throw new LockLost();
    },

    async release() {
      if (!(await move({ ref: token, value: version }, null))) throw new LockLost();
    },
  };
}
