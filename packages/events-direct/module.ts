import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import { EVENTS, type Events } from "@michaelthielemann/kestrel-contracts/events";
import {
  eventEnvelope,
  mergeRelayReport,
  relaySummary,
} from "@michaelthielemann/kestrel-contracts/helpers/events.envelope";
import { DELIVERY_STATUS_SCHEMA, RELAY_SCHEMA } from "@michaelthielemann/kestrel-contracts/events.steps";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import {
  countedNames,
  createDeadDeliveries,
  createRelayReports,
  HELD_LIMIT,
  holdEvents,
  startEventTriggers,
  type DeadDeliveries,
  type HeldEvents,
  type RelayReports,
} from "./impl.ts";

const SWEEP_AFTER_MS = 60_000;

function total(counts: ReadonlyMap<string, number>): number {
  return [...counts.values()].reduce((sum, count) => sum + count, 0);
}

interface DirectInstance {
  bus: Events;
  reports: RelayReports;
  dead: DeadDeliveries;
  logger: Logger;
  held?: HeldEvents;
}

export default defineModule({
  name: "events/direct",
  provides: [],
  requires: [EVENTS],
  configSchema: z.object({}).strict(),

  async setup(_config, deps): Promise<DirectInstance> {
    const bus = deps.get(EVENTS);
    const held = holdEvents(
      bus,
      deps.eventTriggers.map((entry) => entry.event),
      deps.logger,
    );
    return {
      bus,
      reports: createRelayReports(),
      dead: createDeadDeliveries(deps.bootStartedAt ?? Date.now()),
      logger: deps.logger,
      held,
    };
  },

  triggers: {
    event: (instance, entries, run, logger) => {
      const overflowed = instance.held?.overflowed() ?? new Map<string, number>();
      if (overflowed.size > 0)
        logWarn(
          logger,
          `events/direct: dropped ${total(overflowed)} event(s) raised before start() beyond the ${HELD_LIMIT} held: ${countedNames([], overflowed)}`,
        );
      return startEventTriggers(
        instance.bus,
        entries,
        run,
        logger,
        instance.reports,
        instance.dead,
        instance.held?.release(),
      );
    },
    undelivered: (instance) => [...(instance.held?.names() ?? []), ...(instance.held?.overflowed().keys() ?? [])],
  },

  teardown: (instance) => {
    const held = instance.held?.release().map((event) => event.name) ?? [];
    const overflowed = instance.held?.overflowed() ?? new Map<string, number>();
    if (held.length === 0) return;
    logWarn(
      instance.logger,
      `events/direct: stopped before start(), dropped ${held.length + total(overflowed)} event(s) that were never delivered: ${countedNames(held, overflowed)}`,
    );
  },

  steps: (instance) => ({
    emit: stepFactory((spec: string) => async (ctx: Context) => {
      const { name, envelope } = eventEnvelope(spec, ctx);
      instance.reports.sweep(SWEEP_AFTER_MS, (count) =>
        logWarn(
          instance.logger,
          `events/direct: dropped the delivery reports of ${count} run(s) that no events.relay step collected within ${SWEEP_AFTER_MS / 1000} s`,
        ),
      );
      try {
        await instance.bus.emit(name, { ...envelope });
      } catch (error) {
        return ctx.fail(
          failure("INTERNAL", `events.emit: a handler of "${name}" failed; the server log has the error`, {
            cause: error,
            details: { event: name },
          }),
        );
      }
      return ok(ctx);
    }),
    relay: async (ctx: Context) => {
      const entries = instance.reports.take(ctx.runId) ?? [];
      const report = { status: relaySummary(entries), pipelines: entries };
      return ok({ ...ctx, result: mergeRelayReport(ctx.result, report, "events/direct") });
    },
    readDeliveryStatus: async (ctx: Context) => ok({ ...ctx, result: instance.dead.status() }),
  }),

  describe: () => ({
    emit: (spec: string) => ({
      effect: "write" as const,
      summary: `Emit event "${spec}" to every subscribed handler pipeline and wait for them`,
      reads: ["identity?"],
      writes: [],
      errors: { 500: "a subscribed handler failed" },
    }),
    relay: {
      effect: "read",
      summary: "Report how the events this run raised were delivered (adds `_events` to the result)",
      reads: [],
      writes: ["result._events"],
      extendsOutput: RELAY_SCHEMA,
    },
    readDeliveryStatus: {
      effect: "read",
      summary:
        "Failed deliveries of the process that answers, since it started; inline delivery never retries, so each one is final",
      reads: [],
      writes: ["result"],
      output: DELIVERY_STATUS_SCHEMA,
    },
  }),
});
