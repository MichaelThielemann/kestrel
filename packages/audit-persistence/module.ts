import { z } from "zod";
import { PERSISTENCE, type PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import {
  createAuditPersistence,
  DEFAULT_FAILED_STEPS,
  entryFromEventData,
  entryFromModuleEvent,
  securityThrottle,
  securityEntry,
  type Audit,
  type AuditEntry,
  type AuditQuery,
} from "./impl.ts";

/** How many days an audit entry is kept when the config sets no `retentionDays`. */
export const DEFAULT_RETENTION_DAYS = 90;

export const configSchema = z
  .object({
    retentionDays: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        `How long an entry is kept, in days; \`audit.prune\` removes every older entry. Default ${DEFAULT_RETENTION_DAYS}`,
      ),
    securityEvents: z
      .boolean()
      .default(true)
      .describe("Record failed sign-ins and password checks, 403 and 429 answers of HTTP runs as entries"),
    recordAttemptedUsername: z
      .boolean()
      .default(true)
      .describe(
        "Keep the username a failed sign-in tried as `params.username`; with `false` the entry carries pipeline, step, code, address and time but no name",
      ),
    failedSteps: z
      .array(z.string().min(1))
      .default([...DEFAULT_FAILED_STEPS])
      .describe(
        "The steps whose failure is recorded as `auth.failed`, or as `auth.secondFactorRequested` when it only asks for a second factor",
      ),
  })
  .strict();

type Instance = Audit & {
  retentionDays: number;
  overdue: number;
  securityEvents: boolean;
  recordAttemptedUsername: boolean;
  failedSteps: readonly string[];
  logger: Logger;
};

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function userIdOf(ctx: Context): string | null {
  if (ctx.params.id !== undefined) return ctx.params.id;
  return typeof ctx.payload.id === "string" ? ctx.payload.id : null;
}

const MEMBER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SECURITY_PREFIXES = ["auth.", "access.", "user."];

const CATEGORIES = ["security", "change"] as const;
type Category = (typeof CATEGORIES)[number];

function categoryOf(event: string): Category {
  return SECURITY_PREFIXES.some((prefix) => event.startsWith(prefix)) ? "security" : "change";
}

function isCategory(value: string): value is Category {
  return CATEGORIES.some((category) => category === value);
}

function logEntry(logger: Logger, entry: AuditEntry, category: Category): void {
  const params = Object.fromEntries(Object.entries(entry.params).filter(([key]) => key !== "username"));
  logger.info("audit", {
    category,
    event: entry.event,
    at: entry.at,
    ...(entry.eventId === null ? {} : { eventId: entry.eventId }),
    identityId: entry.identityId,
    ip: entry.ip ?? null,
    ...(Object.keys(params).length === 0 ? {} : { params }),
  });
}

async function recordAndLog(
  audit: Instance,
  entry: AuditEntry,
  category: Category = categoryOf(entry.event),
): Promise<Result<void, PersistenceError>> {
  const recorded = await audit.recordOnce(entry);
  if (isErr(recorded)) return recorded;
  if (recorded.value.created) logEntry(audit.logger, entry, category);
  return ok();
}

const LIST_LIMIT = 50;
const LIST_MAX = 200;

function wholeNumber(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^-?\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

function text(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && value !== "" ? value : null;
}

function listQuery(payload: Record<string, unknown>): AuditQuery | string {
  const limit = wholeNumber(payload.limit, 1, LIST_MAX);
  const offset = wholeNumber(payload.offset, 0);
  const from = wholeNumber(payload.from, 0);
  const to = wholeNumber(payload.to, 0);
  const event = text(payload.event);
  const identityId = text(payload.identityId);
  if (limit === null) return `limit must be a whole number from 1 to ${LIST_MAX}`;
  if (offset === null) return "offset must be a whole number from 0";
  if (from === null || to === null) return "from and to must be times in milliseconds since the epoch";
  if (from !== undefined && to !== undefined && from > to) return "from must not be after to";
  if (event === null || identityId === null) return "event and identityId must each be one non-empty value";
  return {
    limit: limit ?? LIST_LIMIT,
    offset: offset ?? 0,
    ...(event === undefined ? {} : { event }),
    ...(identityId === undefined ? {} : { identityId }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  };
}

function deletedUsernameOf(ctx: Context): string | undefined {
  if (ctx.trigger.kind !== "event") return undefined;
  const result = ctx.payload.result;
  if (typeof result !== "object" || result === null || !("username" in result)) return undefined;
  return typeof result.username === "string" ? result.username : undefined;
}

export default defineModule({
  name: "audit/persistence",
  provides: [],
  requires: [PERSISTENCE],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const audit = await createAuditPersistence(maskedPersistence(deps.get(PERSISTENCE)));
    const counted = config.retentionDays === undefined ? await audit.countOlderThan(DEFAULT_RETENTION_DAYS) : null;
    if (counted !== null && isErr(counted))
      deps.logger.error(
        `audit/persistence: could not count the entries older than ${DEFAULT_RETENTION_DAYS} days; the retention warning is skipped`,
        errorData(counted.error),
      );
    return {
      ...audit,
      securityEvents: config.securityEvents,
      recordAttemptedUsername: config.recordAttemptedUsername,
      failedSteps: config.failedSteps,
      logger: deps.logger,
      retentionDays: config.retentionDays ?? DEFAULT_RETENTION_DAYS,
      overdue: counted === null || isErr(counted) ? 0 : counted.value,
    };
  },

  attach(audit, kestrel) {
    const manifest = kestrel.describe();
    const declared = new Set(manifest.modules.flatMap((mod) => mod.emits));
    const recording = new Set(
      manifest.pipelines
        .filter((pipeline) => pipeline.steps.some((step) => step.name === "audit.recordModuleEvent"))
        .map((pipeline) => pipeline.name),
    );
    const undeclared = manifest.triggers.events.filter(
      (trigger) => recording.has(trigger.pipeline) && !declared.has(trigger.event),
    );
    if (undeclared.length > 0)
      throw new Error(
        `audit/persistence: audit.recordModuleEvent records only events a module declares in its emits, and ${undeclared.map((trigger) => `${trigger.event} (pipeline ${trigger.pipeline})`).join(", ")} is none; record a pipeline's event with audit.record`,
      );
    const pruned = manifest.pipelines.some((pipeline) => pipeline.steps.some((step) => step.name === "audit.prune"));
    if (audit.overdue > 0 && pruned) {
      const message = `audit/persistence: retentionDays is not set, so the default of ${DEFAULT_RETENTION_DAYS} days applies, and ${audit.overdue} audit entr${audit.overdue === 1 ? "y is" : "ies are"} older than that; audit.prune removes ${audit.overdue === 1 ? "it" : "them"} at its next run`;
      const hint = `to keep ${audit.overdue === 1 ? "it" : "them"} longer, set retentionDays before audit.prune runs next`;
      if (kestrel.warn) kestrel.warn({ check: "retention", message, hint });
      else logWarn(audit.logger, message, { check: "retention", hint });
    }
    if (!audit.securityEvents) return;
    const keep = securityThrottle();
    return kestrel.observe({
      runEnd(event) {
        const entry = securityEntry(event, audit.failedSteps, {
          recordAttemptedUsername: audit.recordAttemptedUsername,
        });
        if (entry === null || !keep(entry)) return;
        const { runId, requestId } = event;
        const notRecorded = (cause: unknown): void => {
          audit.logger.error(`audit/persistence: the security entry ${entry.event} was not recorded`, {
            event: entry.event,
            runId,
            ...(requestId === undefined ? {} : { requestId }),
            ...errorData(cause),
          });
        };
        void recordAndLog(audit, entry, "security").then((recorded) => {
          if (isErr(recorded)) notRecorded(recorded.error);
        }, notRecorded);
      },
    });
  },

  steps: (audit) => ({
    record: async (ctx: Context) => {
      const recorded = await recordAndLog(audit, entryFromEventData(ctx.payload));
      if (isErr(recorded)) return ctx.fail(recorded.error);
      return ok(ctx);
    },
    recordAs: stepFactory((category: string) => {
      if (!isCategory(category))
        throw new Error(`audit.recordAs: the category must be ${CATEGORIES.join(" or ")}, not "${category}"`);
      return async (ctx: Context) => {
        const recorded = await recordAndLog(audit, entryFromEventData(ctx.payload), category);
        if (isErr(recorded)) return ctx.fail(recorded.error);
        return ok(ctx);
      };
    }),
    recordActor: async (ctx: Context) => {
      const recorded = await recordAndLog(audit, { ...entryFromEventData(ctx.payload), params: {} });
      if (isErr(recorded)) return ctx.fail(recorded.error);
      return ok(ctx);
    },
    recordModuleEvent: stepFactory((userMember: string) => {
      if (!MEMBER.test(userMember))
        throw new Error(
          `audit.recordModuleEvent: the argument names the member of the event data that holds the acting user's id, e.g. userId, not "${userMember}"`,
        );
      return async (ctx: Context) => {
        if (ctx.trigger.kind !== "event")
          return ctx.fail("VALIDATION", "audit.recordModuleEvent: records only in a run an event started");
        const entry = entryFromModuleEvent(ctx.trigger.name, ctx.payload, userMember, Date.now());
        if (typeof entry === "string") return ctx.fail("VALIDATION", `audit.recordModuleEvent: ${entry}`);
        const recorded = await recordAndLog(
          audit,
          ctx.trigger.deliveryId === undefined ? entry : { ...entry, eventId: ctx.trigger.deliveryId },
        );
        if (isErr(recorded)) return ctx.fail(recorded.error);
        return ok(ctx);
      };
    }),
    anonymize: async (ctx: Context) => {
      const id = userIdOf(ctx);
      if (id === null) return ctx.fail("VALIDATION", "audit.anonymize: no user id in params.id or the event payload");
      if (!USER_ID.test(id)) return ctx.fail("VALIDATION", "audit.anonymize: the user id is not a UUID");
      const changed = await audit.anonymize(id, deletedUsernameOf(ctx));
      if (isErr(changed)) return ctx.fail(changed.error);
      return ok({ ...ctx, result: { entries: changed.value } });
    },
    list: async (ctx: Context) => {
      const query = listQuery(ctx.payload);
      if (typeof query === "string") return ctx.fail("VALIDATION", `audit.list: ${query}`);
      const page = await audit.list(query);
      if (isErr(page)) return ctx.fail(page.error);
      return ok({ ...ctx, result: page.value });
    },
    prune: async (ctx: Context) => {
      const removed = await audit.prune(audit.retentionDays);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: { removed: removed.value } });
    },
  }),

  describe: () => ({
    record: {
      effect: "write",
      summary:
        "Persist an audit log entry for an emitted event; its log line's category is security for an event named auth.*, access.* or user.*, change for every other",
      reads: ["payload"],
      writes: [],
      input: { type: "object", additionalProperties: true },
    },
    recordAs: (category: string) => ({
      effect: "write" as const,
      summary: `Persist an audit log entry for an emitted event, as audit.record does, with the log line's category ${category} (security or change)`,
      reads: ["payload"],
      writes: [],
      input: { type: "object", additionalProperties: true },
    }),
    recordActor: {
      effect: "write",
      summary:
        "Persist an audit log entry for an emitted event with its caller and address but without its params and id, so it names no one the event was about",
      reads: ["payload"],
      writes: [],
      input: { type: "object", additionalProperties: true },
    },
    recordModuleEvent: (userMember: string) => ({
      effect: "write" as const,
      summary: `Persist an audit log entry for an event a module declares in its emits and raises with its own data, without an event envelope: the event named by the trigger, the trigger's deliveryId as eventId when the event bus gives one (a redelivery records nothing), the time of recording, the acting user from ${userMember}, and as params the other members that are strings (at most 256 characters), numbers, booleans or plain objects of counts (as JSON); its log line's category is that of audit.record`,
      reads: ["payload"],
      writes: [],
      input: { type: "object", additionalProperties: true },
      errors: {
        400: `a run no event started, event data with the envelope of an events.emit step (its identity), or without a user id in ${userMember}`,
      },
    }),
    anonymize: {
      effect: "write",
      summary:
        "Strip the user in `params.id` or the event payload's `id` from every audit entry: their identity id, every param holding it and their id in `params.ids` go, and in a run started by an event also the login name in `payload.result.username` from sign-in entries; the event, its time and the other params stay",
      reads: ["params.id", "payload"],
      writes: ["result"],
      input: { type: "object", additionalProperties: true },
      output: { type: "object", properties: { entries: { type: "number" } }, required: ["entries"] },
      errors: { 400: "no user id, or an id that is not a UUID" },
    },
    list: {
      effect: "read",
      summary:
        "List audit entries newest first, filtered by the exact `event`, the acting `identityId` and the span `from`–`to` of `at` in milliseconds, both bounds included",
      reads: ["payload"],
      writes: ["result"],
      query: {
        event: { type: "string", minLength: 1 },
        identityId: { type: "string", minLength: 1 },
        from: { type: "integer", minimum: 0 },
        to: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: LIST_MAX },
        offset: { type: "integer", minimum: 0 },
      },
      output: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                eventId: { type: ["string", "null"] },
                event: { type: "string" },
                at: { type: "number" },
                identityId: { type: ["string", "null"] },
                ip: { type: ["string", "null"] },
                params: { type: "object", additionalProperties: { type: "string" } },
              },
              required: ["id", "eventId", "event", "at", "identityId", "ip", "params"],
            },
          },
          total: { type: "number" },
        },
        required: ["items", "total"],
      },
      errors: {
        400: `a limit outside 1–${LIST_MAX}, a negative or fractional offset, from or to that is no time in milliseconds, from after to`,
      },
    },
    prune: {
      effect: "write",
      summary: "Remove every audit entry older than the configured `retentionDays`",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { removed: { type: "number" } }, required: ["removed"] },
    },
  }),
});
