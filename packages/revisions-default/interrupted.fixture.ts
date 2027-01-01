import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";

const READS = ["findOne", "findMany"] as const;
const WRITES = ["createOne", "updateOne", "updateMany", "deleteMany"] as const;

export type Call = (typeof READS)[number] | (typeof WRITES)[number];
export type Before = (call: Call, args: unknown[]) => Promise<"refuse" | void>;

/** A store that asks `before` ahead of each call, and answers as a full disk does to one it refuses. */
export function interrupted(db: Persistence, before: Before): Persistence {
  const calls = [...READS, ...WRITES].map((name) => {
    const call = boundaryCast<(...args: unknown[]) => Promise<unknown>>(Reflect.get(db, name), "host");
    return [
      name,
      async (...args: unknown[]) =>
        (await before(name, args)) === "refuse" ? err(failure("TRANSIENT", "disk I/O error")) : call(...args),
    ] as const;
  });
  return boundaryCast<Persistence>({ ...db, ...Object.fromEntries(calls) }, "host");
}

export const isWrite = (call: Call): boolean => WRITES.some((name) => name === call);
