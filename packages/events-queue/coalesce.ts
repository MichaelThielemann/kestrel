import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { isErr } from "@michaelthielemann/kestrel/result";
import { rowData } from "./deadLetter.ts";
import type { QueueRow } from "./impl.ts";

function originalKeyOf(row: QueueRow): string | null {
  if (row.pipeline === null || typeof row.payload.coalesceKey !== "string") return null;
  return `${row.pipeline}:${row.payload.coalesceKey}`;
}

function isNewer(a: QueueRow, b: QueueRow): boolean {
  return a.createdAt !== b.createdAt ? a.createdAt > b.createdAt : a.id > b.id;
}

/** What a failed run of a row means for the other pending rows of its `coalesceKey`. */
export interface Supersession {
  /** Whether a newer pending row takes the place of this one. */
  superseded: boolean;
  /** The older pending rows whose place this one takes, once its outcome is stored. */
  older: readonly QueueRow[];
}

/** Reads which pending rows of the `coalesceKey` of `row` are newer or older than it. */
export async function supersessionOf(db: Persistence, collection: string, row: QueueRow): Promise<Supersession> {
  const key = originalKeyOf(row);
  if (key === null) return { superseded: false, older: [] };
  const holder = await db.findOne<QueueRow>(collection, { coalesceKey: key, state: "pending" });
  if (!isErr(holder) && holder.value !== null && holder.value.id !== row.id) return { superseded: true, older: [] };
  const others = await db.findMany<QueueRow>(collection, { originKey: key, state: "pending", id: { ne: row.id } });
  if (isErr(others)) return { superseded: false, older: [] };
  if (others.value.items.some((other) => isNewer(other, row))) return { superseded: true, older: [] };
  return { superseded: false, older: others.value.items };
}

/** Sets the rows of {@link Supersession.older} that still wait to `done`. */
export async function supersedeOlder(
  db: Persistence,
  collection: string,
  logger: Logger,
  older: readonly QueueRow[],
  at: number,
): Promise<void> {
  for (const row of older) {
    const done = await db.updateMany<QueueRow>(
      collection,
      { id: row.id, state: "pending", coalesceKey: null },
      { state: "done", finishedAt: at, lockedAt: null, lockedBy: null },
    );
    if (!isErr(done) && done.value === 1)
      logger.info("events/queue: a newer failed row of the same coalesceKey supersedes this retrying one", {
        ...rowData(row),
        attempts: row.attempts,
      });
  }
}
