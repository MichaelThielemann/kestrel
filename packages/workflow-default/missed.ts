import { createPacer } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { EventData, Events } from "@michaelthielemann/kestrel-contracts/events";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { TransitionBlock, WorkflowError } from "@michaelthielemann/kestrel-contracts/workflow";
import type { Step } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { WorkflowConfig } from "./definitions.ts";
import { SCHEDULES, storageFailure, type ScheduleRow } from "./impl.ts";

/** The event `workflow.emitMissed` raises once per schedule that was marked missed. */
export const MISSED_EVENT = "workflow.missed";

const EVENT_DETAILS = { locale: "string", total: "number", latenessSeconds: "number" } as const;

/** Why `workflow.loadMissed` ended a run: the event is of another collection, the schedule was removed or planned anew, or its planner was removed. */
export type MissedSkip = "collection" | "gone" | "no-planner";

/** The schedules marked missed, as the steps that report them need them. */
export interface MissedSchedules {
  /** Claims the missed schedules not yet reported, oldest first and at most `dueBatch`, for `claimSeconds`; one another process holds is left alone. */
  claim(): Promise<Result<ScheduleRow[], WorkflowError>>;
  /** Records that `row` was reported, so no later claim finds it. */
  recordAnnounced(row: ScheduleRow): Promise<Result<void, WorkflowError>>;
  /** The schedule `id` while it is marked missed, else `null`. */
  load(id: string): Promise<Result<ScheduleRow | null, WorkflowError>>;
}

export function createMissedSchedules(
  config: Pick<WorkflowConfig, "dueBatch" | "claimSeconds">,
  deps: { db: Persistence; now?: () => number },
): MissedSchedules {
  const { db } = deps;
  const clock = deps.now ?? (() => Date.now());
  const unannounced = { state: "missed", announced: false };
  return {
    async claim() {
      const now = clock();
      const claimedUntil = now + config.claimSeconds * 1000;
      const open = await db.findMany<ScheduleRow>(
        SCHEDULES,
        { ...unannounced, claimedUntil: { lt: now } },
        { sort: { at: "asc", createdAt: "asc" }, limit: config.dueBatch },
      );
      if (isErr(open)) return storageFailure(open.error);
      const won: ScheduleRow[] = [];
      for (const row of open.value.items) {
        const claimed = await db.updateMany<ScheduleRow>(
          SCHEDULES,
          { ...unannounced, id: row.id, claimedUntil: { lt: now } },
          { claimedUntil },
        );
        if (isErr(claimed)) return storageFailure(claimed.error);
        if (claimed.value === 1) won.push(row);
      }
      return ok(won);
    },

    async recordAnnounced(row) {
      const recorded = await db.updateMany<ScheduleRow>(
        SCHEDULES,
        { ...unannounced, id: row.id },
        { announced: true, claimedUntil: 0 },
      );
      return isErr(recorded) ? storageFailure(recorded.error) : ok();
    },

    async load(id) {
      const found = await db.findOne<ScheduleRow>(SCHEDULES, { id });
      if (isErr(found)) return storageFailure(found.error);
      return ok(found.value?.state === "missed" ? found.value : null);
    },
  };
}

function eventBlock(block: TransitionBlock | null): { code: string; details: Record<string, unknown> } {
  const stored = isRecord(block?.details) ? block.details : {};
  return {
    code: block?.code ?? "invalid",
    details: Object.fromEntries(
      Object.entries(EVENT_DETAILS).flatMap(([key, type]) => (typeof stored[key] === type ? [[key, stored[key]]] : [])),
    ),
  };
}

/** The payload of {@link MISSED_EVENT} for `row`. It names no person, and of the stored reason only the code, `locale`, `total` and `latenessSeconds`. */
export function missedEvent(row: ScheduleRow): EventData {
  const params = { id: row.documentId, locale: row.locale };
  return {
    eventId: row.id,
    ...params,
    collection: row.collection,
    transition: row.transition,
    scheduleId: row.id,
    plannedAt: row.at,
    blocked: eventBlock(row.blocked),
    params,
  };
}

/** What the steps that report missed schedules need of the module instance. */
export interface MissedInstance {
  events: Events | undefined;
  missed: MissedSchedules;
}

/** The step `workflow.emitMissed`: raises {@link MISSED_EVENT} for each claimed schedule on its own and records it, and adds the count to the result. */
export function emitMissedStep(workflow: MissedInstance): Step {
  return async (ctx) => {
    const { events, missed } = workflow;
    if (events === undefined)
      throw new Error("workflow.emitMissed: no events@1 provider (boot's workflow check refuses the pipeline)");
    if (ctx.result !== undefined && !isRecord(ctx.result))
      throw new Error(
        `workflow.emitMissed: expected ctx.result to be an object or undefined, got ${typeof ctx.result}`,
      );
    const claimed = await missed.claim();
    if (isErr(claimed)) return ctx.fail(claimed.error);
    const failed: { scheduleId: string; message: string }[] = [];
    const pace = createPacer();
    for (const row of claimed.value) {
      await pace();
      try {
        await events.emit(MISSED_EVENT, missedEvent(row));
        const recorded = await missed.recordAnnounced(row);
        if (isErr(recorded)) failed.push({ scheduleId: row.id, message: recorded.error.message });
      } catch (error) {
        failed.push({ scheduleId: row.id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return ok({ ...ctx, result: { ...ctx.result, missed: { emitted: claimed.value.length - failed.length, failed } } });
  };
}

/** The step `workflow.loadMissed:<collection>`: puts the account that planned the schedule into the payload as `userId`, or ends the run with a {@link MissedSkip}. */
export function loadMissedStep(workflow: MissedInstance, collection: string): Step {
  return async (ctx) => {
    if (ctx.payload.collection !== collection) return ctx.done({ skipped: "collection" satisfies MissedSkip });
    const scheduleId = ctx.payload.scheduleId;
    if (typeof scheduleId !== "string")
      return ctx.fail("VALIDATION", "workflow.loadMissed: no scheduleId in the event payload");
    const row = await workflow.missed.load(scheduleId);
    if (isErr(row)) return ctx.fail(row.error);
    if (row.value === null) return ctx.done({ skipped: "gone" satisfies MissedSkip });
    if (row.value.byId === null) return ctx.done({ skipped: "no-planner" satisfies MissedSkip });
    return ok({ ...ctx, payload: { ...ctx.payload, userId: row.value.byId } });
  };
}

/** What `workflow.emitMissed` adds to the result. */
export const MISSED_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    missed: {
      type: "object",
      properties: {
        emitted: { type: "number" },
        failed: {
          type: "array",
          items: {
            type: "object",
            properties: { scheduleId: { type: "string" }, message: { type: "string" } },
            required: ["scheduleId", "message"],
          },
        },
      },
      required: ["emitted", "failed"],
    },
  },
  required: ["missed"],
};
/** The answer of a run `workflow.loadMissed` ended. */
export const MISSED_SKIPPED: JsonSchema = {
  type: "object",
  properties: { skipped: { type: "string", enum: ["collection", "gone", "no-planner"] satisfies MissedSkip[] } },
  required: ["skipped"],
};
