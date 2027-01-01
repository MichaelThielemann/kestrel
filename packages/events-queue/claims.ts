import type { Filter, Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { PROCESS_ENDED, rowData } from "./deadLetter.ts";
import type { Config, QueueRow } from "./impl.ts";
import { RUN_TIMED_OUT } from "./runTimeout.ts";

/** A row this process claimed and what it takes to hand it back. */
export interface Claimed {
  row: QueueRow;
  heldKey: string | null;
  /** Whether the store answered that the claim took the row; only such a row is run. */
  won: boolean;
  ran: boolean;
  /** The time of the write that marks the run as started, set before it: the row's `lockedAt` if that write was stored. */
  startAt?: number;
}

/** Whether the store refused a write because another row holds the `coalesceKey`. */
export function isCoalesceConflict(error: PersistenceError): boolean {
  return error.code === "CONFLICT" && error.details?.field === "coalesceKey";
}

/**
 * Writes the outcome of the run of `row`, which holds the row as the run started it, and answers how many rows took it.
 * After its lock expired the row takes it while it is pending as the run left it or as {@link createClaims} counted the
 * run. A row that another process holds, ended or requeued, or whose later run it counted, takes none.
 */
export async function writeOutcome(
  db: Persistence,
  collection: string,
  row: QueueRow,
  patch: Partial<Omit<QueueRow, "id">>,
): Promise<Result<number, PersistenceError>> {
  const asHeld: Filter[] = [
    { id: row.id, state: "running", lockedBy: row.lockedBy, lockedAt: row.lockedAt },
    { id: row.id, state: "pending", availableAt: row.availableAt },
    { id: row.id, state: "pending", error: PROCESS_ENDED, attempts: row.attempts + 1 },
  ];
  for (const filter of asHeld) {
    const updated = await db.updateMany<QueueRow>(collection, filter, patch);
    if (isErr(updated) || updated.value > 0) return updated;
  }
  return ok(0);
}

interface ClaimsParts {
  db: Persistence;
  logger: Logger;
  now: () => number;
  instanceId: string;
  config: Config;
  collection: string;
  mainLane: string;
  claiming: () => boolean;
  running: (id: string) => boolean;
  contested: (lane: string) => void;
}

/** The claims of one process on the rows of the queue: taking, marking as started, handing back and reclaiming. */
export function createClaims(parts: ClaimsParts) {
  const { db, logger, now, instanceId, config, collection, mainLane, claiming } = parts;
  const held = new Set<Claimed[]>();

  async function markStarted(claimed: Claimed): Promise<QueueRow | undefined> {
    const { row } = claimed;
    const at = now();
    claimed.startAt = at;
    const started = await db.updateMany<QueueRow>(
      collection,
      { id: row.id, state: "running", lockedBy: row.lockedBy, lockedAt: row.lockedAt },
      { startedAt: at, lockedAt: at, error: null },
    );
    if (isErr(started)) {
      logger.error("events/queue: cannot mark a claimed row as started, it is not run", {
        ...rowData(row),
        ...errorData(started.error),
      });
      return undefined;
    }
    return started.value === 1 ? { ...row, lockedAt: at, startedAt: at } : undefined;
  }

  async function claimRow(row: QueueRow, at: number, claimed: Claimed[]): Promise<Result<number, PersistenceError>> {
    const taken = { state: "running" as const, lockedAt: at, lockedBy: instanceId, startedAt: null, coalesceKey: null };
    const entry: Claimed = { row: { ...row, ...taken }, heldKey: row.coalesceKey, won: false, ran: false };
    claimed.push(entry);
    const won = await db.updateMany<QueueRow>(collection, { id: row.id, state: "pending" }, taken);
    if (isErr(won)) return won;
    if (won.value === 1) entry.won = true;
    else claimed.splice(claimed.indexOf(entry), 1);
    return won;
  }

  async function claim(claimed: Claimed[]): Promise<void> {
    held.add(claimed);
    if (!claiming()) return;
    const at = now();
    await reclaimExpiredLocks({});
    const due = await db.findMany<QueueRow>(
      collection,
      { state: "pending", pipeline: { ne: null }, lane: mainLane, availableAt: { lte: at } },
      { sort: { availableAt: "asc", createdAt: "asc" }, limit: config.batch },
    );
    if (isErr(due)) throw new Error("events/queue: cannot list the due rows of the main lane", { cause: due.error });
    for (const row of due.value.items) {
      if (!claiming()) break;
      await claimRow(row, at, claimed);
    }
  }

  async function release(claimed: Claimed[]): Promise<void> {
    held.delete(claimed);
    const unanswered: unknown[] = [];
    for (const { row, heldKey, won, ran, startAt } of claimed) {
      if (ran || parts.running(row.id)) continue;
      const lockedAt = startAt === undefined ? row.lockedAt : { in: [row.lockedAt, startAt] };
      const scope: Filter = { id: row.id, state: "running", lockedBy: instanceId, lockedAt };
      const back = { state: "pending" as const, lockedAt: null, lockedBy: null, startedAt: null };
      const kept = (error: unknown) => {
        if (!won) unanswered.push(error);
        else
          logger.error(
            "events/queue: cannot hand back a claimed row that was not run, it stays locked until lockTtlSeconds and counts as a failed attempt then if its start was stored",
            { ...rowData(row), ...errorData(error) },
          );
      };
      try {
        let released = await db.updateMany<QueueRow>(collection, scope, { ...back, coalesceKey: heldKey });
        if (isErr(released) && heldKey !== null && isCoalesceConflict(released.error))
          released = await db.updateMany<QueueRow>(collection, scope, back);
        if (isErr(released)) kept(released.error);
      } catch (error) {
        kept(error);
      }
    }
    if (unanswered.length > 0)
      logger.error(
        "events/queue: cannot hand back rows whose claim was not answered, a stored one waits for lockTtlSeconds",
        { count: unanswered.length, ...errorData(unanswered[0]) },
      );
  }

  async function releaseIdle(): Promise<void> {
    const idle: Claimed[] = [];
    for (const claimed of held)
      for (const entry of claimed.filter((one) => one.won && !one.ran && !parts.running(one.row.id)))
        idle.push(...claimed.splice(claimed.indexOf(entry), 1));
    await release(idle);
  }

  async function claimLane(name: string, claimed: Claimed[]): Promise<void> {
    held.add(claimed);
    if (!claiming()) return;
    const at = now();
    await reclaimExpiredLocks({ lane: name });
    const due = await db.findMany<QueueRow>(
      collection,
      { state: "pending", lane: name, availableAt: { lte: at } },
      { sort: { availableAt: "asc", createdAt: "asc" }, limit: 1 },
    );
    if (isErr(due)) throw new Error(`events/queue: cannot list the due rows of lane "${name}"`, { cause: due.error });
    const row = due.value.items[0];
    if (!row || !claiming()) return;
    const won = await claimRow(row, at, claimed);
    if (isErr(won))
      logger.error("events/queue: lane claim failed", { lane: name, ...rowData(row), ...errorData(won.error) });
    else if (won.value !== 1) parts.contested(name);
  }

  async function reclaimExpiredLocks(scope: Filter): Promise<void> {
    const at = now();
    const expired = await db.findMany<QueueRow>(
      collection,
      { ...scope, state: "running", lockedAt: { lte: at - config.lockTtlSeconds * 1000 } },
      { sort: { lockedAt: "asc" }, limit: config.batch },
    );
    if (isErr(expired))
      throw new Error("events/queue: cannot list the running rows whose lock has expired", { cause: expired.error });
    let released = 0;
    for (const row of expired.value.items) if ((await reclaimExpired(row, at)) === "released") released++;
    if (released > 0) logger.info("events/queue: reclaimed expired locks", { count: released, ...scope });
  }

  async function reclaimExpired(row: QueueRow, at: number): Promise<"released" | "counted" | "kept"> {
    if (typeof row.startedAt === "number" && !parts.running(row.id))
      return (await countAbandonedRun(row, at)) ? "counted" : "kept";
    return (await reclaimRow(row, {})) ? "released" : "kept";
  }

  async function reclaimOrphanedRuns(): Promise<void> {
    let released = 0;
    let counted = 0;
    for (;;) {
      const page = await db.findMany<QueueRow>(
        collection,
        { state: "running" },
        { sort: { lockedAt: "asc" }, limit: config.batch },
      );
      if (isErr(page))
        throw new Error(
          `events/queue: cannot reclaim the running rows left by an earlier process: ${page.error.message}`,
          { cause: page.error },
        );
      let changed = 0;
      for (const row of page.value.items) {
        const outcome = await reclaimExpired(row, now());
        if (outcome === "released") released++;
        if (outcome === "counted") counted++;
        if (outcome !== "kept") changed++;
      }
      if (changed === 0) break;
    }
    if (released + counted > 0)
      logger.info("events/queue: reclaimed the running rows an earlier process left, the store being exclusive", {
        released,
        counted,
      });
  }

  async function reclaimRow(row: QueueRow, patch: Partial<Omit<QueueRow, "id">>): Promise<boolean> {
    const reclaimed = await db.updateMany<QueueRow>(
      collection,
      { id: row.id, state: "running", lockedAt: row.lockedAt },
      { state: "pending", lockedAt: null, lockedBy: null, startedAt: null, ...patch },
    );
    if (isErr(reclaimed))
      throw new Error(`events/queue: cannot reclaim row ${row.id}, whose lock has expired`, { cause: reclaimed.error });
    return reclaimed.value === 1;
  }

  async function countAbandonedRun(row: QueueRow, at: number): Promise<boolean> {
    const attempts = row.error === RUN_TIMED_OUT ? row.attempts : row.attempts + 1;
    const fields = { ...rowData(row), attempts, error: PROCESS_ENDED };
    if (attempts >= config.maxAttempts) {
      const moved = await reclaimRow(row, { state: "dead", attempts, finishedAt: at, error: PROCESS_ENDED });
      if (moved) logger.error("events/queue: event moved to dead-letter", fields);
      return moved;
    }
    const backoff = config.backoffSeconds[Math.min(attempts - 1, config.backoffSeconds.length - 1)] ?? 0;
    const requeued = await reclaimRow(row, { attempts, availableAt: at + backoff * 1000, error: PROCESS_ENDED });
    if (requeued)
      logger.error("events/queue: the process ended while the handler ran, will retry", {
        ...fields,
        retryInSeconds: backoff,
      });
    return requeued;
  }

  return { markStarted, claimRow, claim, claimLane, release, releaseIdle, reclaimOrphanedRuns };
}
