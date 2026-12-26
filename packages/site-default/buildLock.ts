import { randomUUID } from "node:crypto";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { Abort, need } from "./store.ts";
import { META, type MetaRow } from "./table.ts";

const LOCK = "build";
const LEASE_MS = 5_000;

/** Whether a rebuild is replacing the stored paths, and a number that every change of that state raises. */
export interface LockState {
  held: boolean;
  version: number;
}

/** The lock a rebuild holds from its first written row to its last one, across the processes of one database. */
export interface BuildLock {
  /** Waits until no process writes. `false` when the last one that did has stopped halfway, so the stored paths are incomplete. */
  settled(): Promise<boolean>;
  isHeld(): Promise<boolean>;
  /** Waits for the other processes and takes the lock, also from one that has stopped halfway. `pause` may throw to end the wait. */
  acquire(pause: () => void): Promise<void>;
  /** Tells the other processes that this one goes on; throws when one of them has taken the lock over. */
  beat(): Promise<void>;
  /** Gives the lock back and answers the state that leaves. */
  release(): Promise<LockState>;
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
    if (seen === undefined || seen.ref !== row.ref || seen.value !== row.value) seen = { ref: row.ref, value: row.value, at: performance.now() };
    return row.ref === token || performance.now() - seen.at >= leaseMs;
  };

  const move = async (from: { ref: string | null; value: number | null }, ref: string | null): Promise<boolean> => {
    const next = (from.value ?? 0) + 1;
    const moved = need(await db.updateMany<MetaRow>(META, { id: LOCK, ref: from.ref, value: from.value }, { ref, value: next }), "persistence@2");
    if (moved === 0) return false;
    version = next;
    beatAt = performance.now();
    return true;
  };

  const taken = (): Abort => new Abort(failure("TRANSIENT", "site/default: another instance took over the writing of the paths, because this one had stood still"));

  return {
    async settled() {
      for (;;) {
        const row = need(await db.findOne<MetaRow>(META, { id: LOCK }), "persistence@2");
        if (row === null || row.ref === null) return true;
        if (stoodStill(row)) return false;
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
          if (await move(row, token)) return;
        } else await wait();
      }
    },

    async beat() {
      if (performance.now() - beatAt < leaseMs / 5) return;
      if (!(await move({ ref: token, value: version }, token))) throw taken();
    },

    async release() {
      if (!(await move({ ref: token, value: version }, null))) throw taken();
      return { held: false, version };
    },
  };
}
