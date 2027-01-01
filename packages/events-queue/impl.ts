import { hostname } from "node:os";
import type { EventData } from "@michaelthielemann/kestrel-contracts/events";
import {
  eventOrigin,
  failedRunData,
  failedRunLine,
  relaySummary,
  type FailedRun,
} from "@michaelthielemann/kestrel-contracts/helpers/events.envelope";
import type { DeliveryStatus, RelayEntry, RelayReport } from "@michaelthielemann/kestrel-contracts/events.steps";
import type {
  Document,
  Filter,
  Persistence,
  PersistenceError,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import type { EventEntry } from "@michaelthielemann/kestrel/defineModule";
import { errorData, thrownName, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runner } from "@michaelthielemann/kestrel/runner";
import {
  ABANDONED,
  deadEntryOf,
  PROCESS_ENDED,
  rowData,
  storedFailure,
  type DeadEntry,
  type StoredFailure,
} from "./deadLetter.ts";
import { requeueDeadExceptLive, runAliveFailure, type RunAliveError } from "./requeue.ts";
import { createRunWatch, RUN_TIMED_OUT, type BlockedRun } from "./runTimeout.ts";

export type { DeadEntry, DeadFailure, DeadReason } from "./deadLetter.ts";
export type { BlockedRun } from "./runTimeout.ts";

export const QUEUE = "events_queue";
const QUEUE_INDEXES = [
  ["state", "lane", "availableAt"],
  ["pipeline", "state"],
];

export type QueueState = "pending" | "running" | "done" | "dead";

export const MAIN_LANE = "main";

export interface QueueRow extends Document {
  name: string;
  payload: EventData;
  /** The one pipeline this row delivers to; `null` means the row is not fanned out to a pipeline yet. */
  pipeline: string | null;
  state: QueueState;
  attempts: number;
  createdAt: number;
  availableAt: number;
  lockedAt: number | null;
  lockedBy: string | null;
  /** When this claim's run started; `null` while a claimed row has not started. A row whose lock expires with a start counts a failed attempt. */
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  /** What `events.listDead` shows of the run after which the row died; read only while its `at` is `finishedAt`. */
  failure?: StoredFailure | null;
  /** The run whose `events.emit` wrote this row; `null` for a row raised through `events@1` outside a pipeline. */
  runId: string | null;
  /** `"<pipeline>:<coalesceKey>"` from the event's `data.coalesceKey`, or `null`. Unique; cleared when a claim starts the row. */
  coalesceKey: string | null;
  /** The same `"<pipeline>:<coalesceKey>"` as `coalesceKey`, never cleared and not unique: a failed row supersedes, or is superseded by, the other pending rows that share it. */
  originKey: string | null;
  /** The worker loop that claims this row: `"main"`, or a name from the `lanes` config. */
  lane: string;
}

export interface Config {
  pollMs: number;
  batch: number;
  maxAttempts: number;
  backoffSeconds: number[];
  lockTtlSeconds: number;
  retentionDays: number;
  /** How long `events.relay` may spend delivering this run's rows before it is the worker's turn. */
  relayMs: number;
  /** Pipelines whose rows the relay claims and delivers in the request; `"all"` (the default) means every subscribed pipeline. A row of a pipeline left out gets no head start and is reported `queued`. */
  relayPipelines: string[] | "all";
  /** Named worker loops: each lane claims and runs only the pipelines it names, one row at a time, never waiting for another lane or the main loop. Every pipeline not listed here runs in the implicit `"main"` lane. */
  lanes: Record<string, string[]>;
  /** Milliseconds a pipeline's row waits before it comes due, per pipeline: a fixed window counted from the event that wrote the row; a same-key event inside it joins that row. A pipeline with a delay above 0 is never relayed. */
  delayMs: Record<string, number>;
  /** Whether this process is the only one that uses the store: before the worker starts, every `running` row is then treated as a lock that expired, instead of waiting `lockTtlSeconds` for it. */
  exclusiveStore?: boolean;
  /** Seconds after which a run of this process that has not ended counts as a failed attempt and its lane is reported blocked until it ends; the run itself goes on. Unset: never. */
  runTimeoutSeconds?: number | undefined;
}

export interface LaneStatus {
  pending: number;
  running: number;
  oldestPendingAt: number | null;
  /** The run of this process that has gone on for `runTimeoutSeconds` in this lane; `null` when there is none. */
  blocked: BlockedRun | null;
}

export interface QueueStatus {
  pending: number;
  running: number;
  dead: number;
  done24h: number;
  oldestPendingAt: number | null;
  /** `blocked` is the run of the main loop of this process that has gone on for `runTimeoutSeconds`, or `null`. */
  worker: { running: boolean; lastTickAt: number | null; blocked: BlockedRun | null };
  /** Per lane this process currently knows of (configured, or discovered from a row an earlier configuration left behind): its own pending/running counts and oldest pending row. Never `"main"`. */
  lanes: Record<string, LaneStatus>;
}

export interface RunningEntry {
  id: string;
  name: string;
  /** The pipeline this row runs; `""` when the row names no pipeline. */
  pipeline: string;
  lane: string;
  attempts: number;
  lockedAt: number;
  lockedBy: string;
  /** When the claim's run started; `null` while the row is claimed but not started. */
  startedAt: number | null;
  createdAt: number;
  /** The run this row's event came from; `""` when the row names none. */
  runId: string;
}

export interface EventsQueue {
  /** Writes one row per pipeline subscribed to `name`; throws QueueWriteError` on a failed insert. */
  enqueue(name: string, data: EventData): Promise<void>;
  /** Installs the event -> subscribed pipelines table and the function that runs one. */
  setDelivery(entries: readonly EventEntry[], run: Runner): void;
  /** Names the pipelines this process has: a row of any other one counts as a failed attempt without a run. Until this is called, every row goes to the runner. */
  setPipelines(names: readonly string[]): void;
  /** Copies every unfanned row (`pipeline: null`) to one row per currently subscribed pipeline. Returns how many were fanned out. */
  fanOutUnfanned(): Promise<number>;
  status(): Promise<Result<QueueStatus, PersistenceError>>;
  /** The dead-letter rows across every process: deliveries this module gave up on. */
  deliveryStatus(): Promise<Result<DeliveryStatus, PersistenceError>>;
  listDead(limit: number): Promise<Result<{ items: DeadEntry[] }, PersistenceError>>;
  /** Requeues the dead row `id`, or every dead row for `"all"`. A row whose abandoned run is still going in this process is refused with `RUN_ALIVE` (409) for `id`; for `"all"` it stays dead and `skipped` counts such rows (always 0 for `id`); once the run ends it can be requeued. */
  retryDead(id: string): Promise<Result<{ retried: number; skipped: number }, PersistenceError | RunAliveError>>;
  /** The rows in `running` across every process, the oldest lock first. */
  listRunning(limit: number): Promise<Result<{ items: RunningEntry[] }, PersistenceError>>;
  /** Moves the `pending` or `running` row `id` to `dead` with its own error; `abandoned: 0` when there is no such row. A run of it that is still going ends without changing the row. */
  abandon(id: string): Promise<Result<{ abandoned: number }, PersistenceError>>;
  purgeDone(): Promise<Result<{ removed: number }, PersistenceError>>;
  /** Processes one batch of the main lane: fans out unfanned rows, reclaims expired locks of every lane, claims due main-lane rows, runs one pipeline per row, and periodically re-scans for a lane an earlier configuration left rows in. A row whose run throws counts a failed attempt; claimed rows that are not run, however the batch ends, go back to `pending`. Returns how many main-lane rows it handled. */
  tick(): Promise<number>;
  /** Claims and runs one due row of the named lane, first reclaiming that lane's own expired locks; single-flight per lane, the way `tick()` is single-flight for the main lane. */
  tickLane(name: string): Promise<number>;
  /** Restarts the main loop and every lane loop this process knows of; lifts a {@link EventsQueue.quiesce}. */
  startWorker(): void;
  /**
   * Stops claiming, synchronously: the worker's timers are cleared, and from now on `tick()`,
   * `tickLane()` and `relay()` claim no row, fan out nothing and scan for no lane. A row already
   * running finishes; the rest of a batch the main loop claimed but has not started goes back to
   * `pending`, unlocked, with its `attempts` and `coalesceKey` as before the claim; if a newer pending
   * row took that `coalesceKey` meanwhile, the row goes back without it and both rows are delivered.
   * `enqueue` keeps writing rows. `startWorker()` claims again.
   */
  quiesce(): void;
  stopWorker(): Promise<void>;
  workerRunning(): boolean;
  /** Delivers the rows this run enqueued, in place of the worker, within `relayMs`. `requestId` is for its log lines. Never throws. */
  relay(runId: string, requestId?: string): Promise<RelayReport>;
}

/** `enqueue` rejects with this when a row could not be written; the emit step turns it into the persistence error. */
export class QueueWriteError extends Error {
  readonly failure: PersistenceError;
  constructor(failure: PersistenceError) {
    super(`events/queue: cannot persist event: ${failure.message}`, { cause: failure });
    this.failure = failure;
  }
}

export interface QueueDeps {
  db: Persistence;
  logger: Logger;
  now?: () => number;
  instanceId?: string;
}

type Failed = Partial<FailedRun> & Pick<FailedRun, "error">;

interface Claimed {
  row: QueueRow;
  heldKey: string | null;
  ran: boolean;
}

const DAY_MS = 24 * 3600 * 1000;
const ACTIVE_STATES = ["pending", "running"] as const;
const DISCOVERY_PAGE = 200;
export const DISCOVERY_INTERVAL_MS = 30_000;

function isCoalesceConflict(error: PersistenceError): boolean {
  return error.code === "CONFLICT" && error.details?.field === "coalesceKey";
}

export async function createEventsQueue(config: Config, deps: QueueDeps): Promise<EventsQueue> {
  const { db, logger } = deps;
  const now = deps.now ?? Date.now;
  const instanceId = deps.instanceId ?? `${process.pid}@${hostname()}`;
  let delivery: { table: Map<string, string[]>; run: Runner } | undefined;
  let knownPipelines: ReadonlySet<string> | undefined;
  const ensured = await db.ensureCollection(
    QUEUE,
    {
      name: "string",
      payload: "json",
      pipeline: "string",
      state: "string",
      attempts: "number",
      createdAt: "number",
      availableAt: "number",
      lockedAt: "number",
      lockedBy: "string",
      startedAt: "number",
      finishedAt: "number",
      error: "string",
      failure: "json",
      runId: "string",
      coalesceKey: { type: "string", unique: true },
      originKey: "string",
      lane: "string",
    },
    { indexes: QUEUE_INDEXES },
  );
  if (isErr(ensured))
    throw new Error(`events/queue: cannot create the queue collection: ${ensured.error.message}`, {
      cause: ensured.error,
    });

  const migrated = await db.updateMany<QueueRow>(QUEUE, { lane: null }, { lane: MAIN_LANE });
  if (isErr(migrated))
    throw new Error(`events/queue: cannot migrate rows without a lane to "${MAIN_LANE}": ${migrated.error.message}`, {
      cause: migrated.error,
    });

  const pipelineLane = new Map<string, string>();
  for (const [lane, pipelines] of Object.entries(config.lanes))
    for (const pipeline of pipelines) pipelineLane.set(pipeline, lane);

  function laneOf(pipeline: string | null): string {
    if (pipeline === null) return MAIN_LANE;
    return pipelineLane.get(pipeline) ?? MAIN_LANE;
  }

  const knownLaneNames = new Set(Object.keys(config.lanes));

  async function discoverExtraLanes(): Promise<string[]> {
    const extra = new Set<string>();
    try {
      let lastId: string | undefined;
      for (;;) {
        const filter: Filter =
          lastId === undefined
            ? { state: { in: [...ACTIVE_STATES] } }
            : { state: { in: [...ACTIVE_STATES] }, id: { gt: lastId } };
        const page = await db.findMany<QueueRow>(QUEUE, filter, { sort: { id: "asc" }, limit: DISCOVERY_PAGE });
        if (isErr(page)) {
          logger.error(
            "events/queue: cannot scan for a lane an earlier configuration left rows in",
            errorData(page.error),
          );
          return [];
        }
        for (const row of page.value.items)
          if (row.lane !== MAIN_LANE && !knownLaneNames.has(row.lane)) extra.add(row.lane);
        if (page.value.items.length === 0) break;
        lastId = page.value.items[page.value.items.length - 1]!.id;
        if (page.value.items.length < DISCOVERY_PAGE) break;
      }
    } catch (error) {
      logger.error("events/queue: cannot scan for a lane an earlier configuration left rows in", errorData(error));
      return [];
    }
    return [...extra];
  }

  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let quiesced = false;
  let generation = 0;
  let ticking: Promise<number> | undefined;
  let lastTickAt: number | null = null;
  let discoveryDue = true;
  let lastDiscoveryAt = 0;
  const pendingRelays = new Map<string, { ids: string[]; queued: RelayEntry[]; at: number }>();
  const laneTimers = new Map<string, NodeJS.Timeout>();
  const laneTicking = new Map<string, Promise<number>>();
  const laneContested = new Set<string>();
  const inFlight = new Map<string, number>();
  const runWatch = createRunWatch<QueueRow>(config.runTimeoutSeconds, logger, now, (row, attempts) =>
    db.updateMany<QueueRow>(
      QUEUE,
      { id: row.id, state: "running", lockedBy: row.lockedBy, lockedAt: row.lockedAt },
      { attempts, error: RUN_TIMED_OUT },
    ),
  );

  function delayOf(pipeline: string | null): number {
    if (pipeline === null) return 0;
    return config.delayMs[pipeline] ?? 0;
  }

  function relayEligible(pipeline: string | null): boolean {
    if (pipeline !== null && laneOf(pipeline) !== MAIN_LANE) return false;
    if (delayOf(pipeline) > 0) return false;
    if (config.relayPipelines === "all") return true;
    return pipeline !== null && config.relayPipelines.includes(pipeline);
  }

  async function runRow(row: QueueRow): Promise<Failed | undefined> {
    if (!delivery) return { error: "events/queue: no delivery installed yet" };
    if (!row.pipeline) return { error: "events/queue: row names no pipeline" };
    if (knownPipelines && !knownPipelines.has(row.pipeline))
      return {
        error: `events/queue: no pipeline "${row.pipeline}" in the process that claimed the event (removed or renamed, or processes of different releases share the store); add a pipeline of that name, a dead event is then requeued with events.retryDead`,
        reason: "pipeline-unknown",
      };
    try {
      const res = await delivery.run(row.pipeline, {
        trigger: { kind: "event", name: row.name, deliveryId: row.id },
        payload: row.payload,
        ...eventOrigin(row.payload),
      });
      return res.status >= 400 ? failedRunData(res) : undefined;
    } catch (error) {
      logger.error("events/queue: running a pipeline threw", {
        ...rowData(row),
        ...errorData(error),
        reason: "run-threw",
      });
      return {
        error: `events/queue: running pipeline "${row.pipeline}" threw ${thrownName(error)}; the server log has it under this event id; fix that fault, a dead event is requeued with events.retryDead`,
        reason: "run-threw",
      };
    }
  }

  async function markStarted(row: QueueRow): Promise<QueueRow | undefined> {
    const at = now();
    const started = await db.updateMany<QueueRow>(
      QUEUE,
      { id: row.id, state: "running", lockedBy: row.lockedBy, lockedAt: row.lockedAt },
      { startedAt: at, lockedAt: at },
    );
    if (isErr(started)) {
      logger.error("events/queue: cannot mark a claimed row as started, it is not run and goes back to pending", {
        ...rowData(row),
        ...errorData(started.error),
      });
      return undefined;
    }
    return started.value === 1 ? { ...row, lockedAt: at, startedAt: at } : undefined;
  }

  async function deliver(
    claimed: Claimed,
    lane: string | null,
  ): Promise<{ ran: false } | { ran: true; error: string | undefined; superseded: boolean }> {
    const { row } = claimed;
    inFlight.set(row.id, (inFlight.get(row.id) ?? 0) + 1);
    try {
      const started = await markStarted(row);
      if (!started) return { ran: false };
      claimed.ran = true;
      const unwatch = runWatch.watch(started, lane);
      try {
        const failed = await runRow(started);
        return { ran: true, error: failed?.error, superseded: await settle(started, failed) };
      } finally {
        unwatch();
      }
    } finally {
      const left = (inFlight.get(row.id) ?? 1) - 1;
      if (left > 0) inFlight.set(row.id, left);
      else inFlight.delete(row.id);
    }
  }

  function originalKeyOf(row: QueueRow): string | null {
    if (row.pipeline === null || typeof row.payload.coalesceKey !== "string") return null;
    return `${row.pipeline}:${row.payload.coalesceKey}`;
  }

  function isNewer(a: QueueRow, b: QueueRow): boolean {
    return a.createdAt !== b.createdAt ? a.createdAt > b.createdAt : a.id > b.id;
  }

  async function supersedes(row: QueueRow, at: number): Promise<boolean> {
    const key = originalKeyOf(row);
    if (key === null) return false;
    const holder = await db.findOne<QueueRow>(QUEUE, { coalesceKey: key, state: "pending" });
    if (!isErr(holder) && holder.value !== null && holder.value.id !== row.id) return true;
    const others = await db.findMany<QueueRow>(QUEUE, { originKey: key, state: "pending", id: { ne: row.id } });
    if (isErr(others)) return false;
    if (others.value.items.some((other) => isNewer(other, row))) return true;
    for (const older of others.value.items) {
      const done = await db.updateMany<QueueRow>(
        QUEUE,
        { id: older.id, state: "pending", coalesceKey: null },
        { state: "done", finishedAt: at, lockedAt: null, lockedBy: null },
      );
      if (!isErr(done) && done.value === 1)
        logger.info("events/queue: a newer failed row of the same coalesceKey supersedes this retrying one", {
          ...rowData(older),
          attempts: older.attempts,
        });
    }
    return false;
  }

  async function settle(row: QueueRow, failed: Failed | undefined): Promise<boolean> {
    const at = now();
    const patch: Partial<Omit<QueueRow, "id">> = { lockedAt: null, lockedBy: null, startedAt: null };
    let superseded = false;
    if (failed === undefined) Object.assign(patch, { state: "done", finishedAt: at, error: null });
    else {
      const { error } = failed;
      const attempts = row.attempts + 1;
      const known = { ...rowData(row), ...failedRunLine(failed), attempts };
      superseded = await supersedes(row, at);
      if (superseded) {
        Object.assign(patch, { state: "done", attempts, finishedAt: at, error });
        logger.info("events/queue: handler failed, a pending row of the same coalesceKey supersedes this one", known);
      } else if (attempts >= config.maxAttempts) {
        Object.assign(patch, { state: "dead", attempts, finishedAt: at, error, failure: storedFailure(failed, at) });
        logger.error("events/queue: event moved to dead-letter", known);
      } else {
        const backoff = config.backoffSeconds[Math.min(attempts - 1, config.backoffSeconds.length - 1)] ?? 0;
        Object.assign(patch, { state: "pending", attempts, availableAt: at + backoff * 1000, error });
        logger.error("events/queue: handler failed, will retry", { ...known, retryInSeconds: backoff });
      }
    }
    let updated = await db.updateMany<QueueRow>(
      QUEUE,
      { id: row.id, state: "running", lockedBy: row.lockedBy, lockedAt: row.lockedAt },
      patch,
    );
    if (!isErr(updated) && updated.value === 0)
      updated = await db.updateMany<QueueRow>(QUEUE, { id: row.id, state: "pending" }, patch);
    if (isErr(updated))
      logger.error("events/queue: cannot record the outcome, the lock expires and the event runs again", {
        ...rowData(row),
        ...errorData(updated.error),
      });
    return superseded;
  }

  async function fanOutUnfanned(): Promise<number> {
    if (!delivery || quiesced) return 0;
    const stale = await db.findMany<QueueRow>(
      QUEUE,
      { pipeline: null, state: { in: ["pending", "running"] } },
      { sort: { createdAt: "asc" }, limit: config.batch },
    );
    if (isErr(stale)) {
      logger.error("events/queue: cannot list unfanned rows", errorData(stale.error));
      return 0;
    }
    let fanned = 0;
    let dropped = 0;
    for (const row of stale.value.items) {
      const pipelines = delivery.table.get(row.name) ?? [];
      if (pipelines.length === 0) {
        const deleted = await db.deleteOne(QUEUE, row.id);
        if (isErr(deleted)) {
          logger.error("events/queue: cannot drop an unfanned row nobody subscribes to, retrying next tick", {
            ...rowData(row),
            ...errorData(deleted.error),
          });
          continue;
        }
        dropped++;
        continue;
      }
      let allPresent = true;
      for (const pipeline of pipelines) {
        const coalesceKey =
          typeof row.payload.coalesceKey === "string" ? `${pipeline}:${row.payload.coalesceKey}` : null;
        const created = await db.createOne<QueueRow>(QUEUE, {
          id: `${row.id}:${pipeline}`,
          name: row.name,
          payload: row.payload,
          pipeline,
          state: "pending",
          attempts: 0,
          createdAt: row.createdAt,
          availableAt: now() + delayOf(pipeline),
          lockedAt: null,
          lockedBy: null,
          startedAt: null,
          finishedAt: null,
          error: null,
          runId: row.runId,
          coalesceKey,
          originKey: coalesceKey,
          lane: laneOf(pipeline),
        });
        if (isErr(created) && created.error.code !== "CONFLICT") {
          allPresent = false;
          logger.error("events/queue: cannot fan out a stored event, leaving the original for the next tick", {
            ...rowData(row),
            pipeline,
            ...errorData(created.error),
          });
          break;
        }
      }
      if (!allPresent) continue;
      const deleted = await db.deleteOne(QUEUE, row.id);
      if (isErr(deleted)) {
        logger.error("events/queue: fanned out a stored event but could not delete the original", {
          ...rowData(row),
          ...errorData(deleted.error),
        });
        continue;
      }
      fanned++;
    }
    if (fanned > 0) logger.info(`events/queue: fanned out ${fanned} stored events`);
    if (dropped > 0) logger.info(`events/queue: dropped ${dropped} stored events no pipeline subscribes to`);
    return fanned;
  }

  async function reclaimExpiredLocks(scope: Filter): Promise<void> {
    const at = now();
    const expired = await db.findMany<QueueRow>(
      QUEUE,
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
    if (typeof row.startedAt === "number" && !inFlight.has(row.id))
      return (await countAbandonedRun(row, at)) ? "counted" : "kept";
    return (await reclaimRow(row, {})) ? "released" : "kept";
  }

  async function reclaimOrphanedRuns(): Promise<void> {
    let released = 0;
    let counted = 0;
    for (;;) {
      const page = await db.findMany<QueueRow>(
        QUEUE,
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
      QUEUE,
      { id: row.id, state: "running", lockedAt: row.lockedAt },
      { state: "pending", lockedAt: null, lockedBy: null, startedAt: null, ...patch },
    );
    if (isErr(reclaimed))
      throw new Error(`events/queue: cannot reclaim row ${row.id}, whose lock has expired`, { cause: reclaimed.error });
    return reclaimed.value === 1;
  }

  async function countAbandonedRun(row: QueueRow, at: number): Promise<boolean> {
    const attempts = row.attempts + 1;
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

  async function runDiscoveryIfDue(): Promise<void> {
    if (quiesced) return;
    const at = now();
    if (!discoveryDue && at - lastDiscoveryAt < DISCOVERY_INTERVAL_MS) return;
    discoveryDue = false;
    lastDiscoveryAt = at;
    const migratedLater = await db.updateMany<QueueRow>(QUEUE, { lane: null }, { lane: MAIN_LANE });
    if (isErr(migratedLater))
      logger.error(
        `events/queue: cannot migrate rows without a lane to "${MAIN_LANE}"`,
        errorData(migratedLater.error),
      );
    const names = await discoverExtraLanes();
    for (const name of names) {
      knownLaneNames.add(name);
      if (running && !laneTimers.has(name)) scheduleLane(generation, name, 0);
    }
  }

  async function claim(claimed: Claimed[]): Promise<void> {
    if (!delivery || quiesced) return;
    const at = now();
    await reclaimExpiredLocks({});
    const due = await db.findMany<QueueRow>(
      QUEUE,
      { state: "pending", pipeline: { ne: null }, lane: MAIN_LANE, availableAt: { lte: at } },
      { sort: { availableAt: "asc", createdAt: "asc" }, limit: config.batch },
    );
    if (isErr(due)) throw new Error("events/queue: cannot list the due rows of the main lane", { cause: due.error });
    for (const row of due.value.items) {
      if (quiesced) break;
      const won = await db.updateMany<QueueRow>(
        QUEUE,
        { id: row.id, state: "pending" },
        { state: "running", lockedAt: at, lockedBy: instanceId, startedAt: null, coalesceKey: null },
      );
      if (isErr(won) || won.value !== 1) continue;
      claimed.push({
        row: { ...row, state: "running", lockedAt: at, lockedBy: instanceId, startedAt: null, coalesceKey: null },
        heldKey: row.coalesceKey,
        ran: false,
      });
    }
  }

  async function release(claimed: readonly Claimed[]): Promise<void> {
    for (const { row, heldKey, ran } of claimed) {
      if (ran) continue;
      const scope: Filter = { id: row.id, state: "running", lockedBy: instanceId, lockedAt: row.lockedAt };
      const back = { state: "pending" as const, lockedAt: null, lockedBy: null, startedAt: null };
      const kept = (error: unknown) =>
        logger.error(
          "events/queue: cannot hand back a claimed row that was not run, it runs again once its lock expires",
          {
            ...rowData(row),
            ...errorData(error),
          },
        );
      try {
        let released = await db.updateMany<QueueRow>(QUEUE, scope, { ...back, coalesceKey: heldKey });
        if (isErr(released) && heldKey !== null && isCoalesceConflict(released.error))
          released = await db.updateMany<QueueRow>(QUEUE, scope, back);
        if (isErr(released)) kept(released.error);
      } catch (error) {
        kept(error);
      }
    }
  }

  async function claimLane(name: string): Promise<Claimed | undefined> {
    if (!delivery || quiesced) return undefined;
    const at = now();
    await reclaimExpiredLocks({ lane: name });
    const due = await db.findMany<QueueRow>(
      QUEUE,
      { state: "pending", lane: name, availableAt: { lte: at } },
      { sort: { availableAt: "asc", createdAt: "asc" }, limit: 1 },
    );
    if (isErr(due)) throw new Error(`events/queue: cannot list the due rows of lane "${name}"`, { cause: due.error });
    const row = due.value.items[0];
    if (!row || quiesced) return undefined;
    const won = await db.updateMany<QueueRow>(
      QUEUE,
      { id: row.id, state: "pending" },
      { state: "running", lockedAt: at, lockedBy: instanceId, startedAt: null, coalesceKey: null },
    );
    if (isErr(won)) {
      logger.error("events/queue: lane claim failed", { lane: name, ...rowData(row), ...errorData(won.error) });
      return undefined;
    }
    if (won.value !== 1) {
      laneContested.add(name);
      return undefined;
    }
    return {
      row: { ...row, state: "running", lockedAt: at, lockedBy: instanceId, startedAt: null, coalesceKey: null },
      heldKey: row.coalesceKey,
      ran: false,
    };
  }

  async function clearStaleCoalesceKey(key: string): Promise<boolean> {
    const holder = await db.findOne<QueueRow>(QUEUE, { coalesceKey: key });
    if (isErr(holder) || !holder.value || holder.value.state === "pending") return false;
    const cleared = await db.updateMany<QueueRow>(
      QUEUE,
      { coalesceKey: key, state: { ne: "pending" } },
      { coalesceKey: null },
    );
    return !isErr(cleared) && cleared.value > 0;
  }

  function sweepPendingRelays(): void {
    const at = now();
    for (const [runId, entry] of pendingRelays)
      if (at - entry.at > config.lockTtlSeconds * 1000) pendingRelays.delete(runId);
  }

  async function tickOnce(): Promise<number> {
    if (quiesced) return 0;
    lastTickAt = now();
    sweepPendingRelays();
    await fanOutUnfanned();
    const claimed: Claimed[] = [];
    let handled = 0;
    try {
      await claim(claimed);
      for (const next of claimed) {
        if (quiesced) break;
        if ((await deliver(next, MAIN_LANE)).ran) handled++;
      }
    } finally {
      await release(claimed);
    }
    await runDiscoveryIfDue();
    return handled;
  }

  async function tickLaneOnce(name: string): Promise<number> {
    const claimed = await claimLane(name);
    if (!claimed) return 0;
    try {
      if (quiesced) return 0;
      return (await deliver(claimed, name)).ran ? 1 : 0;
    } finally {
      await release([claimed]);
    }
  }

  async function claimForRelay(row: QueueRow, at: number): Promise<boolean> {
    const won = await db.updateMany<QueueRow>(
      QUEUE,
      { id: row.id, state: "pending" },
      { state: "running", lockedAt: at, lockedBy: instanceId, startedAt: null, coalesceKey: null },
    );
    return !isErr(won) && won.value === 1;
  }

  function relayEntryOf(row: QueueRow, error: string | undefined, superseded: boolean): RelayEntry {
    if (error === undefined)
      return {
        event: row.name,
        pipeline: row.pipeline ?? "",
        status: "done",
        attempts: row.attempts,
        dead: false,
        error: null,
      };
    const attempts = row.attempts + 1;
    return {
      event: row.name,
      pipeline: row.pipeline ?? "",
      status: "error",
      attempts,
      dead: !superseded && attempts >= config.maxAttempts,
      error,
    };
  }

  function pendingEntryOf(row: QueueRow): RelayEntry {
    return {
      event: row.name,
      pipeline: row.pipeline ?? "",
      status: "pending",
      attempts: row.attempts,
      dead: false,
      error: null,
    };
  }

  async function relay(runId: string, requestId?: string): Promise<RelayReport> {
    const ids = { runId, ...(requestId === undefined ? {} : { requestId }) };
    const entry = pendingRelays.get(runId);
    pendingRelays.delete(runId);
    if (!entry) return { status: "done", pipelines: [] };
    if (entry.ids.length === 0) return { status: relaySummary(entry.queued), pipelines: entry.queued };
    try {
      const relayStartedAt = now();
      const found = await db.findMany<QueueRow>(QUEUE, { id: { in: entry.ids } });
      if (isErr(found)) {
        logger.error("events/queue: relay could not load its rows", { ...ids, ...errorData(found.error) });
        const pipelines = [
          ...entry.queued,
          ...entry.ids.map(() => ({
            event: "",
            pipeline: "",
            status: "pending" as const,
            attempts: 0,
            dead: false,
            error: null,
          })),
        ];
        return { status: relaySummary(pipelines), pipelines };
      }
      const pipelines: RelayEntry[] = [...entry.queued];
      for (const row of found.value.items) {
        if (quiesced || now() - relayStartedAt >= config.relayMs) {
          pipelines.push(pendingEntryOf(row));
          continue;
        }
        let claimed: Claimed | undefined;
        try {
          const at = now();
          if (!(await claimForRelay(row, at))) {
            pipelines.push(pendingEntryOf(row));
            continue;
          }
          claimed = {
            row: {
              ...row,
              state: "running",
              lockedAt: at,
              lockedBy: instanceId,
              startedAt: null,
              coalesceKey: null,
            },
            heldKey: row.coalesceKey,
            ran: false,
          };
          if (quiesced) {
            pipelines.push(pendingEntryOf(row));
            continue;
          }
          const delivered = await deliver(claimed, null);
          pipelines.push(
            delivered.ran ? relayEntryOf(row, delivered.error, delivered.superseded) : pendingEntryOf(row),
          );
        } catch (error) {
          logger.error("events/queue: relay could not deliver a row", { ...rowData(row), ...errorData(error) });
          pipelines.push(pendingEntryOf(row));
        } finally {
          if (claimed) await release([claimed]);
        }
      }
      return { status: relaySummary(pipelines), pipelines };
    } catch (error) {
      logger.error("events/queue: relay could not load its rows", { ...ids, ...errorData(error) });
      const pipelines = [
        ...entry.queued,
        ...entry.ids.map(() => ({
          event: "",
          pipeline: "",
          status: "pending" as const,
          attempts: 0,
          dead: false,
          error: null,
        })),
      ];
      return { status: relaySummary(pipelines), pipelines };
    }
  }

  function tick(): Promise<number> {
    if (ticking) return ticking;
    ticking = tickOnce()
      .catch((error: unknown) => {
        logger.error("events/queue: worker tick failed", errorData(error));
        return 0;
      })
      .finally(() => {
        ticking = undefined;
      });
    return ticking;
  }

  function tickLane(name: string): Promise<number> {
    const inFlight = laneTicking.get(name);
    if (inFlight) return inFlight;
    const started = tickLaneOnce(name)
      .catch((error: unknown) => {
        logger.error("events/queue: lane tick failed", { lane: name, ...errorData(error) });
        return 0;
      })
      .finally(() => {
        laneTicking.delete(name);
      });
    laneTicking.set(name, started);
    return started;
  }

  function schedule(gen: number, delay: number): void {
    if (!running || gen !== generation) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!running || gen !== generation) return;
      void tick().then((handled) => schedule(gen, handled >= config.batch ? 0 : config.pollMs));
    }, delay);
    timer.unref();
  }

  function stopTimers(): void {
    running = false;
    if (timer) clearTimeout(timer);
    timer = undefined;
    for (const t of laneTimers.values()) clearTimeout(t);
    laneTimers.clear();
  }

  function scheduleLane(gen: number, name: string, delay: number): void {
    if (!running || gen !== generation) return;
    const t = setTimeout(() => {
      laneTimers.delete(name);
      if (!running || gen !== generation) return;
      void tickLane(name).then((handled) =>
        scheduleLane(gen, name, handled > 0 || laneContested.delete(name) ? 0 : config.pollMs),
      );
    }, delay);
    t.unref();
    laneTimers.set(name, t);
  }

  if (config.exclusiveStore === true) await reclaimOrphanedRuns();

  return {
    async enqueue(name, data) {
      const at = now();
      const runId = typeof data.runId === "string" ? data.runId : null;
      const coalesce = typeof data.coalesceKey === "string" ? data.coalesceKey : null;
      const pipelines = delivery?.table.get(name);
      if (delivery && (!pipelines || pipelines.length === 0)) return;
      const targets = pipelines ?? [null];
      const ids: string[] = [];
      const queued: RelayEntry[] = [];
      for (const pipeline of targets) {
        const eligible = runId !== null && relayEligible(pipeline);
        const availableAt = eligible ? at + config.relayMs : at + delayOf(pipeline);
        const coalesceKey = pipeline !== null && coalesce !== null ? `${pipeline}:${coalesce}` : null;
        const data0 = {
          name,
          payload: { ...data },
          pipeline,
          state: "pending" as const,
          attempts: 0,
          createdAt: at,
          availableAt,
          lockedAt: null,
          lockedBy: null,
          startedAt: null,
          finishedAt: null,
          error: null,
          runId,
          coalesceKey,
          originKey: coalesceKey,
          lane: laneOf(pipeline),
        };
        let created = await db.createOne<QueueRow>(QUEUE, data0);
        if (
          isErr(created) &&
          isCoalesceConflict(created.error) &&
          coalesceKey !== null &&
          (await clearStaleCoalesceKey(coalesceKey))
        ) {
          created = await db.createOne<QueueRow>(QUEUE, data0);
        }
        if (isErr(created)) {
          if (isCoalesceConflict(created.error)) continue;
          throw new QueueWriteError(created.error);
        }
        if (eligible) ids.push(created.value.id);
        else if (runId !== null && pipeline !== null)
          queued.push({ event: name, pipeline, status: "queued", attempts: 0, dead: false, error: null });
      }
      if (runId !== null && (ids.length > 0 || queued.length > 0)) {
        const entry = pendingRelays.get(runId) ?? { ids: [], queued: [], at };
        entry.ids.push(...ids);
        entry.queued.push(...queued);
        pendingRelays.set(runId, entry);
      }
    },
    setDelivery(entries, run) {
      const table = new Map<string, string[]>();
      for (const entry of entries) {
        const list = table.get(entry.event) ?? [];
        list.push(entry.pipeline);
        table.set(entry.event, list);
      }
      delivery = { table, run };
    },
    setPipelines(names) {
      knownPipelines = new Set(names);
    },
    fanOutUnfanned,
    async status() {
      const at = now();
      const counts = await Promise.all([
        db.count(QUEUE, { state: "pending" }),
        db.count(QUEUE, { state: "running" }),
        db.count(QUEUE, { state: "dead" }),
        db.count(QUEUE, { state: "done", finishedAt: { gte: at - DAY_MS } }),
      ]);
      for (const c of counts) if (isErr(c)) return c;
      const oldest = await db.findMany<QueueRow>(
        QUEUE,
        { state: "pending" },
        { sort: { availableAt: "asc" }, limit: 1 },
      );
      if (isErr(oldest)) return oldest;
      const lanes: Record<string, LaneStatus> = {};
      for (const name of knownLaneNames) {
        const [lanePending, laneRunning, laneOldest] = await Promise.all([
          db.count(QUEUE, { state: "pending", lane: name }),
          db.count(QUEUE, { state: "running", lane: name }),
          db.findMany<QueueRow>(QUEUE, { state: "pending", lane: name }, { sort: { availableAt: "asc" }, limit: 1 }),
        ]);
        if (isErr(lanePending)) return lanePending;
        if (isErr(laneRunning)) return laneRunning;
        if (isErr(laneOldest)) return laneOldest;
        lanes[name] = {
          pending: lanePending.value,
          running: laneRunning.value,
          oldestPendingAt: laneOldest.value.items[0]?.availableAt ?? null,
          blocked: runWatch.blocked(name),
        };
      }
      const [pendingCount, runningCount, deadCount, done24hCount] = counts;
      const pending = pendingCount.ok ? pendingCount.value : 0;
      const running_ = runningCount.ok ? runningCount.value : 0;
      const dead = deadCount.ok ? deadCount.value : 0;
      const done24h = done24hCount.ok ? done24hCount.value : 0;
      return ok({
        pending,
        running: running_,
        dead,
        done24h,
        oldestPendingAt: oldest.value.items[0]?.availableAt ?? null,
        worker: { running, lastTickAt, blocked: runWatch.blocked(MAIN_LANE) },
        lanes,
      });
    },
    async deliveryStatus() {
      const dead = await db.count(QUEUE, { state: "dead" });
      if (isErr(dead)) return dead;
      const newest = await db.findMany<QueueRow>(QUEUE, { state: "dead" }, { sort: { finishedAt: "desc" }, limit: 1 });
      if (isErr(newest)) return newest;
      return ok({
        dead: dead.value,
        scope: "store",
        since: null,
        lastDeadAt: newest.value.items[0]?.finishedAt ?? null,
      });
    },
    async listDead(limit) {
      const page = await db.findMany<QueueRow>(QUEUE, { state: "dead" }, { sort: { finishedAt: "desc" }, limit });
      if (isErr(page)) return page;
      return ok({ items: page.value.items.map(deadEntryOf) });
    },
    async retryDead(id) {
      const patch: Partial<Omit<QueueRow, "id">> = {
        state: "pending",
        attempts: 0,
        availableAt: now(),
        finishedAt: null,
        error: null,
        failure: null,
      };
      if (id === "all") {
        const retried = await requeueDeadExceptLive<QueueRow>(db, QUEUE, new Set(inFlight.keys()), patch);
        if (isErr(retried)) return retried;
        if (retried.value.retried > 0) discoveryDue = true;
        return ok(retried.value);
      }
      const row = await db.findOne<QueueRow>(QUEUE, { id, state: "dead" });
      if (isErr(row)) return row;
      if (!row.value) return ok({ retried: 0, skipped: 0 });
      if (inFlight.has(id)) return runAliveFailure(id);
      const updated = await db.updateOne<QueueRow>(QUEUE, id, patch);
      if (isErr(updated)) return updated;
      discoveryDue = true;
      return ok({ retried: 1, skipped: 0 });
    },
    async listRunning(limit) {
      const page = await db.findMany<QueueRow>(QUEUE, { state: "running" }, { sort: { lockedAt: "asc" }, limit });
      if (isErr(page)) return page;
      return ok({
        items: page.value.items.map((r) => ({
          id: r.id,
          name: r.name,
          pipeline: r.pipeline ?? "",
          lane: r.lane,
          attempts: r.attempts,
          lockedAt: r.lockedAt ?? 0,
          lockedBy: r.lockedBy ?? "",
          startedAt: typeof r.startedAt === "number" ? r.startedAt : null,
          createdAt: r.createdAt,
          runId: r.runId ?? "",
        })),
      });
    },
    async abandon(id) {
      const row = await db.findOne<QueueRow>(QUEUE, { id, state: { in: [...ACTIVE_STATES] } });
      if (isErr(row)) return row;
      if (!row.value) return ok({ abandoned: 0 });
      const moved = await db.updateMany<QueueRow>(
        QUEUE,
        { id, state: { in: [...ACTIVE_STATES] } },
        {
          state: "dead",
          finishedAt: now(),
          error: ABANDONED,
          lockedAt: null,
          lockedBy: null,
          startedAt: null,
          coalesceKey: null,
        },
      );
      if (isErr(moved)) return moved;
      if (moved.value > 0)
        logger.info("events/queue: an administrator moved an event to dead-letter", {
          ...rowData(row.value),
          state: row.value.state,
          attempts: row.value.attempts,
        });
      return ok({ abandoned: moved.value });
    },
    async purgeDone() {
      const removed = await db.deleteMany(QUEUE, {
        state: "done",
        finishedAt: { lt: now() - config.retentionDays * DAY_MS },
      });
      if (isErr(removed)) return removed;
      return ok({ removed: removed.value });
    },
    tick,
    tickLane,
    startWorker() {
      quiesced = false;
      if (running) return;
      running = true;
      generation++;
      const gen = generation;
      schedule(gen, 0);
      for (const name of knownLaneNames) scheduleLane(gen, name, 0);
    },
    quiesce() {
      quiesced = true;
      stopTimers();
    },
    async stopWorker() {
      stopTimers();
      if (ticking) await ticking;
      await Promise.all([...laneTicking.values()]);
    },
    workerRunning: () => running,
    relay,
  };
}

export function retryTarget(arg: string): "all" | "one" {
  if (arg === "all" || arg === "one") return arg;
  throw new Error(`events/queue: retryDead takes "all" or "one", got "${arg}"`);
}

export function persistenceFailure(error: unknown): PersistenceError | undefined {
  return error instanceof QueueWriteError ? error.failure : undefined;
}
