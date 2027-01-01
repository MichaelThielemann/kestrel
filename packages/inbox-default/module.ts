import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { isLongerThan } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { createInbox, type Inbox, type InboxConfig, type MessageParam, type Selection } from "./impl.ts";

/** The most messages one `inbox.markRead` or `inbox.remove` call names by id. */
export const MAX_IDS = 200;

/** The most messages one `inbox.list` page holds. */
export const MAX_LIMIT = 100;

/** How many messages `inbox.list` answers when the request names no `limit`. */
export const DEFAULT_LIMIT = 20;

/** The longest string a message keeps as a parameter; a longer value is left out. */
export const MAX_PARAM_LENGTH = 256;

const TYPE_NAME = /^[a-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/;
const PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

const FORBIDDEN_ROOTS = ["identity", "ip", "params"];

export const configSchema = z
  .object({
    retentionDays: z
      .number()
      .int()
      .positive()
      .max(3650)
      .default(30)
      .describe("How many days a message is kept after it was stored, read or not"),
    maxPerUser: z
      .number()
      .int()
      .positive()
      .max(10_000)
      .default(100)
      .describe("The most messages one user holds; a new one beyond it pushes out the user's oldest"),
    types: z
      .array(z.string().regex(TYPE_NAME))
      .min(1)
      .describe("The message types the instance may store; an inbox.deliver step naming another type fails the boot"),
  })
  .strict();

type Instance = Inbox & { config: InboxConfig };

interface Delivery {
  type: string;
  to: string;
  params: string[];
  unlessActor: boolean;
}

function checkPath(step: string, role: string, path: string): void {
  if (!PATH.test(path))
    throw new Error(`${step}: ${role} "${path}" is not a path of member names such as userId or counts.failed`);
  const root = path.split(".")[0] ?? "";
  if (FORBIDDEN_ROOTS.includes(root))
    throw new Error(
      `${step}: ${role} "${path}" reads ${root}, which says who raised the event or from where; a message names the event, never the cause`,
    );
}

function deliveryOf(arg: string, config: InboxConfig): Delivery {
  const step = `inbox.deliver:${arg}`;
  const { target, raw } = parseStepArgument(arg);
  if (!config.types.includes(target))
    throw new Error(`${step}: the type "${target}" is not in the module's types (${config.types.join(", ")})`);
  const unknown = Object.keys(raw).filter((key) => !["to", "params", "unlessActor"].includes(key));
  if (unknown.length > 0)
    throw new Error(
      `${step}: unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}; the step takes "to", "params" and "unlessActor"`,
    );
  const to = raw.to;
  if (to === undefined)
    throw new Error(
      `${step}: the argument "to" names the member of the event data that holds the recipient's user id, e.g. ?to=userId`,
    );
  checkPath(step, "to", to);
  const params = raw.params === undefined || raw.params === "" ? [] : raw.params.split(",");
  for (const path of params) checkPath(step, "params", path);
  if (new Set(params).size !== params.length) throw new Error(`${step}: params names a path twice`);
  if (raw.unlessActor !== undefined && raw.unlessActor !== "true" && raw.unlessActor !== "false")
    throw new Error(`${step}: unlessActor is true or false, not "${raw.unlessActor}"`);
  return { type: target, to, params, unlessActor: raw.unlessActor === "true" };
}

function valueAt(source: unknown, path: string): unknown {
  let current = source;
  for (const key of path.split(".")) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

function isParam(value: unknown): value is MessageParam {
  return (
    (typeof value === "string" && !isLongerThan(value, MAX_PARAM_LENGTH)) ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  );
}

function paramsOf(payload: Record<string, unknown>, paths: readonly string[]): Record<string, MessageParam> {
  const kept: Record<string, MessageParam> = {};
  for (const path of paths) {
    const value = valueAt(payload, path);
    if (isParam(value)) kept[path] = value;
  }
  return kept;
}

function actorOf(payload: Record<string, unknown>): string | null {
  const identity = payload.identity;
  return isRecord(identity) && typeof identity.id === "string" ? identity.id : null;
}

function eventIdOf(payload: Record<string, unknown>): string | null {
  return typeof payload.eventId === "string" && payload.eventId !== "" ? payload.eventId : null;
}

function callerOf(ctx: Context): string | undefined {
  const id = ctx.identity?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

function countOf(ctx: Context, key: string): number | undefined {
  const raw = ctx.payload[key];
  const value = typeof raw === "number" ? raw : Number(first(raw) ?? Number.NaN);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function selectionOf(payload: Record<string, unknown>): Selection | string {
  const { ids, all } = payload;
  if (all !== undefined && all !== true) return "all must be true";
  if (all === true) return ids === undefined ? { all: true } : "name ids or all, not both";
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id): id is string => typeof id === "string" && id !== ""))
    return "ids must be a list of message ids, or all must be true";
  if (ids.length > MAX_IDS) return `ids names more than ${MAX_IDS} messages`;
  return { ids: [...new Set(ids)] };
}

const MESSAGE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    params: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
    createdAt: { type: "number" },
    read: { type: "boolean" },
  },
  required: ["id", "type", "params", "createdAt", "read"],
};
const PAGE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    items: { type: "array", items: MESSAGE_SCHEMA },
    total: { type: "number" },
    unread: { type: "number" },
  },
  required: ["items", "total", "unread"],
};
const UNREAD_SCHEMA: JsonSchema = { type: "object", properties: { unread: { type: "number" } }, required: ["unread"] };
const SELECTION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_IDS },
    all: { type: "boolean", enum: [true] },
  },
  additionalProperties: false,
};
const changedSchema = (member: string): JsonSchema => ({
  type: "object",
  properties: { [member]: { type: "number" }, unread: { type: "number" } },
  required: [member, "unread"],
});
const SIGNED_IN = { 401: "no signed-in caller" };
const OWN_ONLY = "only the signed-in caller's own, whatever the request names";

export default defineModule({
  name: "inbox/default",
  provides: [],
  requires: [PERSISTENCE],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const inbox = await createInbox(config, { db: maskedPersistence(deps.get(PERSISTENCE)) });
    return { ...inbox, config };
  },

  steps: (inbox) => ({
    deliver: stepFactory((arg: string) => {
      const delivery = deliveryOf(arg, inbox.config);
      return async (ctx: Context) => {
        if (ctx.trigger.kind !== "event")
          return ctx.fail("VALIDATION", `inbox.deliver:${arg}: runs only in a run an event started`);
        const recipient = valueAt(ctx.payload, delivery.to);
        if (typeof recipient !== "string" || recipient === "")
          return ok({ ...ctx, result: { delivered: "skipped", reason: "no-recipient" } });
        if (delivery.unlessActor && actorOf(ctx.payload) === recipient)
          return ok({ ...ctx, result: { delivered: "skipped", reason: "actor" } });
        const eventId = eventIdOf(ctx.payload);
        if (eventId === null)
          return ctx.fail(
            "VALIDATION",
            `inbox.deliver:${arg}: the event data carries no eventId, which a redelivery is recognised by`,
          );
        const stored = await inbox.deliver({
          userId: recipient,
          type: delivery.type,
          params: paramsOf(ctx.payload, delivery.params),
          sourceEventId: `${delivery.type}:${eventId}`,
        });
        if (isErr(stored)) return ctx.fail(stored.error);
        return ok({ ...ctx, result: { delivered: stored.value } });
      };
    }),

    list: async (ctx: Context) => {
      const userId = callerOf(ctx);
      if (userId === undefined) return ctx.fail("UNAUTHENTICATED", "inbox.list needs a signed-in caller");
      const limit = Math.min(countOf(ctx, "limit") || DEFAULT_LIMIT, MAX_LIMIT);
      const page = await inbox.list(userId, { limit, offset: countOf(ctx, "offset") ?? 0 });
      if (isErr(page)) return ctx.fail(page.error);
      return ok({ ...ctx, result: page.value });
    },

    unread: async (ctx: Context) => {
      const userId = callerOf(ctx);
      if (userId === undefined) return ctx.fail("UNAUTHENTICATED", "inbox.unread needs a signed-in caller");
      const unread = await inbox.unread(userId);
      if (isErr(unread)) return ctx.fail(unread.error);
      return ok({ ...ctx, result: { unread: unread.value } });
    },

    markRead: async (ctx: Context) => {
      const userId = callerOf(ctx);
      if (userId === undefined) return ctx.fail("UNAUTHENTICATED", "inbox.markRead needs a signed-in caller");
      const selection = selectionOf(ctx.payload);
      if (typeof selection === "string") return ctx.fail("VALIDATION", `inbox.markRead: ${selection}`);
      const changed = await inbox.markRead(userId, selection);
      if (isErr(changed)) return ctx.fail(changed.error);
      const unread = await inbox.unread(userId);
      if (isErr(unread)) return ctx.fail(unread.error);
      return ok({ ...ctx, result: { changed: changed.value, unread: unread.value } });
    },

    remove: async (ctx: Context) => {
      const userId = callerOf(ctx);
      if (userId === undefined) return ctx.fail("UNAUTHENTICATED", "inbox.remove needs a signed-in caller");
      const selection = selectionOf(ctx.payload);
      if (typeof selection === "string") return ctx.fail("VALIDATION", `inbox.remove: ${selection}`);
      const removed = await inbox.remove(userId, selection);
      if (isErr(removed)) return ctx.fail(removed.error);
      const unread = await inbox.unread(userId);
      if (isErr(unread)) return ctx.fail(unread.error);
      return ok({ ...ctx, result: { removed: removed.value, unread: unread.value } });
    },

    removeUser: async (ctx: Context) => {
      if (ctx.trigger.kind !== "event")
        return ctx.fail("VALIDATION", "inbox.removeUser: runs only in a run an event started");
      const id = ctx.payload.id;
      if (typeof id !== "string" || id === "")
        return ctx.fail("VALIDATION", "inbox.removeUser: the event data carries no user id in id");
      const removed = await inbox.removeUser(id);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: { removed: removed.value } });
    },

    prune: async (ctx: Context) => {
      const removed = await inbox.prune();
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: { removed: removed.value } });
    },
  }),

  describe: (inbox) => ({
    deliver: (arg: string) => {
      const { target, raw } = parseStepArgument(arg);
      const delivery = {
        type: target,
        to: raw.to ?? "<to>",
        params: raw.params === undefined || raw.params === "" ? [] : raw.params.split(","),
        unlessActor: raw.unlessActor === "true",
      };
      return {
        effect: "write" as const,
        summary: `Store a ${delivery.type} message for the user whose id the event data holds in ${delivery.to}${delivery.params.length === 0 ? "" : `, keeping only ${delivery.params.join(", ")} as parameters`}${delivery.unlessActor ? "; stores none when the event's own identity is that user" : ""}. A repeat of the same event stores nothing and the user's oldest messages beyond ${inbox.config.maxPerUser} go; refuses a run no event started`,
        reads: ["payload"],
        writes: ["result"],
        input: { type: "object", additionalProperties: true },
        output: {
          type: "object",
          properties: {
            delivered: { type: "string", enum: ["stored", "duplicate", "skipped"] },
            reason: { type: "string" },
          },
          required: ["delivered"],
        },
        errors: { 400: "a run no event started, or event data without an eventId" },
      };
    },
    list: {
      effect: "read",
      summary: `The caller's messages that have not expired, newest first, with the total and the unread count; ${OWN_ONLY}`,
      reads: ["identity", "payload"],
      writes: ["result"],
      query: { limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT }, offset: { type: "integer", minimum: 0 } },
      output: PAGE_SCHEMA,
      errors: SIGNED_IN,
      atomicSafe: true,
    },
    unread: {
      effect: "read",
      summary: `How many of the caller's messages are unread and have not expired; ${OWN_ONLY}`,
      reads: ["identity"],
      writes: ["result"],
      output: UNREAD_SCHEMA,
      errors: SIGNED_IN,
      atomicSafe: true,
    },
    markRead: {
      effect: "write",
      summary: `Mark the caller's messages named in \`ids\`, or every one with \`all: true\`, as read; ${OWN_ONLY}. Ids of other users' messages change nothing`,
      reads: ["identity", "payload"],
      writes: ["result"],
      input: SELECTION_SCHEMA,
      output: changedSchema("changed"),
      errors: { ...SIGNED_IN, 400: "neither ids nor all, or both, or more than 200 ids" },
      atomicSafe: true,
    },
    remove: {
      effect: "write",
      summary: `Delete the caller's messages named in \`ids\`, or every one with \`all: true\`, at once and for good, except the id of the event, which goes on refusing a repeat, and the expiry; ${OWN_ONLY}. Ids of other users' messages change nothing`,
      reads: ["identity", "payload"],
      writes: ["result"],
      input: SELECTION_SCHEMA,
      output: changedSchema("removed"),
      errors: { ...SIGNED_IN, 400: "neither ids nor all, or both, or more than 200 ids" },
      atomicSafe: true,
    },
    removeUser: {
      effect: "write",
      summary:
        "Delete every message of the user whose id the event data holds in `id`, e.g. on user.deleted; refuses a run no event started",
      reads: ["payload"],
      writes: ["result"],
      input: { type: "object", additionalProperties: true },
      output: { type: "object", properties: { removed: { type: "number" } }, required: ["removed"] },
      errors: { 400: "a run no event started, or event data without a user id" },
    },
    prune: {
      effect: "write",
      summary:
        "Delete the messages of every user that have expired, and what is left of the removed ones at the same time",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { removed: { type: "number" } }, required: ["removed"] },
    },
  }),
});
