import {
  eventOrigin,
  failedRunData,
  failedRunLine,
  withEventIdentity,
} from "@michaelthielemann/kestrel-contracts/helpers/events.envelope";
import type { EventData, Events } from "@michaelthielemann/kestrel-contracts/events";
import type { DeliveryStatus, RelayEntry } from "@michaelthielemann/kestrel-contracts/events.steps";
import type { ContextInput } from "@michaelthielemann/kestrel/context";
import type { EventEntry } from "@michaelthielemann/kestrel/defineModule";
import { errorData, logWarn, thrownName, type Logger } from "@michaelthielemann/kestrel/logger";
import type { Runner } from "@michaelthielemann/kestrel/runner";

/** The failed deliveries of one process; nothing here retries, so each one is final. */
export interface DeadDeliveries {
  record(): void;
  status(): DeliveryStatus;
}

export function createDeadDeliveries(since: number, now: () => number = Date.now): DeadDeliveries {
  let dead = 0;
  let lastDeadAt: number | null = null;
  return {
    record() {
      dead += 1;
      lastDeadAt = now();
    },
    status() {
      return { dead, scope: "process", since, lastDeadAt };
    },
  };
}

/** One process's record of what its own runs raised: `_events` reads and clears one run's entry. */
export interface RelayReports {
  record(runId: string, entry: RelayEntry): void;
  take(runId: string): RelayEntry[] | undefined;
  sweep(maxAgeMs: number, warn: (count: number) => void): void;
}

export function createRelayReports(now: () => number = Date.now): RelayReports {
  const byRun = new Map<string, { entries: RelayEntry[]; at: number }>();
  return {
    record(runId, entry) {
      const bucket = byRun.get(runId) ?? { entries: [], at: now() };
      bucket.entries.push(entry);
      byRun.set(runId, bucket);
    },
    take(runId) {
      const bucket = byRun.get(runId);
      byRun.delete(runId);
      return bucket?.entries;
    },
    sweep(maxAgeMs, warn) {
      const at = now();
      let dropped = 0;
      for (const [runId, bucket] of byRun) {
        if (at - bucket.at > maxAgeMs) {
          byRun.delete(runId);
          dropped++;
        }
      }
      if (dropped > 0) warn(dropped);
    },
  };
}

/** The most events held until `start()`. */
export const HELD_LIMIT = 1000;

/** An event raised before `start()` handed over the runner. */
export interface HeldEvent {
  readonly name: string;
  readonly data: EventData;
}

/** The events kept in memory until there is a runner to deliver them to. */
export interface HeldEvents {
  /** Unsubscribes and hands the held events over, in the order raised; a second call answers none. */
  release(): HeldEvent[];
  /** The names of the events still held, in the order raised. */
  names(): string[];
  /** How many events of each name were dropped beyond the limit. */
  overflowed(): ReadonlyMap<string, number>;
}

/** Each name once with the number of times it occurs, `more` added to it, in the order first seen: `a (2), b (1)`. */
export function countedNames(names: readonly string[], more: ReadonlyMap<string, number> = new Map()): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const [name, count] of more) counts.set(name, (counts.get(name) ?? 0) + count);
  return [...counts].map(([name, count]) => `${name} (${count})`).join(", ");
}

/**
 * Subscribes to `names` and keeps what is raised, up to 1000 events; further ones are dropped with one `warn`.
 * An `emit` resolves at once while its event is held, so a module may await it in `setup()`.
 */
export function holdEvents(events: Events, names: readonly string[], logger: Logger): HeldEvents {
  let held: HeldEvent[] = [];
  const overflowed = new Map<string, number>();
  let offs = [...new Set(names)].map((event) =>
    events.on(event, async (name, data) => {
      if (held.length < HELD_LIMIT) {
        held.push({ name, data: withEventIdentity(name, data) });
        return;
      }
      if (overflowed.size === 0)
        logWarn(
          logger,
          `events/direct: holds ${HELD_LIMIT} events raised before start(), further ones are dropped, the first one "${name}"`,
        );
      overflowed.set(name, (overflowed.get(name) ?? 0) + 1);
    }),
  );
  return {
    release() {
      for (const off of offs) off();
      offs = [];
      const released = held;
      held = [];
      return released;
    },
    names: () => held.map((event) => event.name),
    overflowed: () => new Map(overflowed),
  };
}

/**
 * Subscribes the configured `{ event, pipeline }` entries to the bus and returns the unsubscribe.
 * One bus subscription per distinct event name: `withEventIdentity` runs once per emit, before any
 * subscribed pipeline of that event sees the data, so all of them get the same `eventId`/`event`/`at`
 * rather than each minting its own when the emitter did not supply one. A run refused with a status of 400 to 499 and
 * one that threw are logged here; one that failed with 500 or above has the line of the runner. The `backlog` is then delivered to
 * those pipelines one event at a time; what is left of it when the returned stop function runs is dropped
 * with one `warn` naming the events.
 */
export function startEventTriggers(
  events: Events,
  entries: readonly EventEntry[],
  run: Runner,
  logger: Logger,
  reports?: RelayReports,
  dead?: DeadDeliveries,
  backlog: readonly HeldEvent[] = [],
): () => void {
  const pipelinesByEvent = new Map<string, string[]>();
  for (const entry of entries) {
    const pipelines = pipelinesByEvent.get(entry.event) ?? [];
    pipelines.push(entry.pipeline);
    pipelinesByEvent.set(entry.event, pipelines);
  }
  const deliver = async (
    name: string,
    data: EventData,
    pipelines: readonly string[],
    report: RelayReports | undefined,
  ): Promise<void> => {
    const payload = withEventIdentity(name, data);
    const origin = eventOrigin(payload);
    const input: ContextInput = { trigger: { kind: "event", name }, payload, ...origin };
    const runId = origin.parentRunId;
    const thrown: unknown[] = [];
    for (const pipeline of pipelines) {
      try {
        const res = await run(pipeline, input);
        const failed = res.status >= 400;
        if (failed && res.status < 500)
          logger.error(`event "${name}" pipeline "${pipeline}" ended with ${res.status}`, {
            ...origin,
            pipeline,
            ...failedRunLine(failedRunData(res)),
          });
        if (failed) dead?.record();
        if (runId !== undefined)
          report?.record(runId, {
            event: name,
            pipeline,
            status: failed ? "error" : "done",
            attempts: 1,
            dead: failed,
            error: failed ? (res.error ?? res.code ?? `status ${res.status}`) : null,
          });
      } catch (error) {
        const type = thrownName(error);
        logger.error(`event "${name}" pipeline "${pipeline}" threw ${type}`, {
          ...origin,
          pipeline,
          ...errorData(error),
        });
        dead?.record();
        if (runId !== undefined)
          report?.record(runId, {
            event: name,
            pipeline,
            status: "error",
            attempts: 1,
            dead: true,
            error: `${pipeline}: unexpected ${type}`,
          });
        thrown.push(error);
      }
    }
    if (thrown.length > 0)
      throw thrown.length === 1
        ? thrown[0]
        : new AggregateError(thrown, `events/direct: ${thrown.length} pipeline(s) threw for "${name}"`);
  };
  const offs = [...pipelinesByEvent].map(([event, pipelines]) =>
    events.on(event, (name, data) => deliver(name, data, pipelines, reports)),
  );
  let stopped = false;
  const drain = async (): Promise<void> => {
    for (const [index, { name, data }] of backlog.entries()) {
      if (stopped) {
        const left = backlog.slice(index).map((event) => event.name);
        logWarn(
          logger,
          `events/direct: stopped, dropped ${left.length} event(s) raised before start(): ${countedNames(left)}`,
        );
        return;
      }
      try {
        await deliver(name, data, pipelinesByEvent.get(name) ?? [], undefined);
      } catch {
        continue;
      }
    }
  };
  void drain();
  return () => {
    stopped = true;
    for (const off of offs) off();
  };
}
