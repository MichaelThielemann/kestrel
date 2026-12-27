import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";

/** Where a process stops: `holdBefore` names the write that waits until `resume`, `dieAfter` the last write that lands. */
export interface Interruption {
  holdBefore?: number | undefined;
  dieAfter?: number | undefined;
}

/** A database and a blob store as one process of several sees them. */
export interface Process {
  db: Persistence;
  blobs: Blobstore;
  /** Counts the writes from here on and interrupts them; without an interruption it only counts. */
  interrupt(at?: Interruption): void;
  /** How many writes have landed since `interrupt`. */
  writes(): number;
  /** Settles when a write waits. */
  held: Promise<void>;
  resume(): void;
  /** Settles when the process has died; none of its calls is answered any more. */
  died: Promise<void>;
}

const STORE_WRITES = new Set<PropertyKey>(["put", "remove", "move"]);
const DATABASE_WRITES = new Set<PropertyKey>([
  "createOne",
  "createMany",
  "updateOne",
  "updateMany",
  "deleteOne",
  "deleteMany",
]);

/** Gives one instance its own view of `db` and `blobs`, whose writes can be held back and cut off as those of a process that is closed. */
export function processOn(db: Persistence, blobs: Blobstore): Process {
  let at: Interruption = {};
  let started = 0;
  let landed = 0;
  let dead = false;
  const signal = (): { settled: Promise<void>; settle: () => void } => {
    let settle = (): void => {};
    const settled = new Promise<void>((resolve) => (settle = resolve));
    return { settled, settle: () => settle() };
  };
  const held = signal();
  const resumed = signal();
  const died = signal();
  const never = new Promise<never>(() => {});

  const watched = <T extends object>(target: T, writes: ReadonlySet<PropertyKey>): T =>
    new Proxy(target, {
      get(from, name) {
        const member: unknown = Reflect.get(from, name);
        if (typeof member !== "function") return member;
        return async (...args: unknown[]): Promise<unknown> => {
          if (dead) return never;
          if (!writes.has(name)) return Reflect.apply(member, from, args);
          started += 1;
          if (started === at.holdBefore) {
            held.settle();
            await resumed.settled;
          }
          const answer: unknown = await Reflect.apply(member, from, args);
          landed += 1;
          if (landed !== at.dieAfter) return answer;
          dead = true;
          died.settle();
          return never;
        };
      },
    });

  return {
    db: watched(db, DATABASE_WRITES),
    blobs: watched(blobs, STORE_WRITES),
    interrupt(where = {}) {
      at = where;
      started = 0;
      landed = 0;
    },
    writes: () => landed,
    held: held.settled,
    resume: () => resumed.settle(),
    died: died.settled,
  };
}
