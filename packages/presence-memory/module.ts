import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import { isLongerThan } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { failure, KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createPresenceMemory, type Presence } from "./impl.ts";

/** The longest record id the steps accept, as `params.id` or in `ids`; a longer one is refused with 400. */
export const MAX_RECORD_ID = 200;

/** The most distinct ids one presence.peek call answers; more are refused with 400. */
export const MAX_PEEK_IDS = 200;

/** How long an entry lasts after its last touch unless `ttlSeconds` says otherwise. */
export const DEFAULT_TTL_SECONDS = 90;

/** How many entries one process holds at most unless `maxEntries` says otherwise. */
export const DEFAULT_MAX_ENTRIES = 10_000;

type Instance = Presence & { ttlSeconds: number; nameClaim: string; peekEnabled: boolean };

export const configSchema = z
  .object({
    ttlSeconds: z
      .number()
      .int()
      .positive()
      .max(3600)
      .default(DEFAULT_TTL_SECONDS)
      .describe("How long an entry lasts after the caller's last presence.touch"),
    maxEntries: z
      .number()
      .int()
      .positive()
      .default(DEFAULT_MAX_ENTRIES)
      .describe("The most entries held at once; a new entry beyond it pushes out the one touched longest ago"),
    nameClaim: z
      .string()
      .min(1)
      .default("username")
      .describe(
        "The identity claim shown to others as the caller's name; the identity id stands in when the claim is missing or empty",
      ),
    peek: z
      .boolean()
      .default(false)
      .describe(
        "Whether presence.peek:<type> answers who has records open without marking the caller; off by default, and a pipeline using the step is refused at boot while it is off",
      ),
  })
  .strict();

interface Caller {
  id: string;
  name: string;
}

function callerOf(ctx: Context, nameClaim: string): Caller | undefined {
  const identity = ctx.identity;
  if (identity === undefined || typeof identity.id !== "string" || identity.id === "") return undefined;
  const claimed = identity.claims[nameClaim];
  return { id: identity.id, name: typeof claimed === "string" && claimed.trim() !== "" ? claimed : identity.id };
}

function recordKey(type: string, id: string): string {
  return JSON.stringify([type, id]);
}

function checkType(step: string, type: string): void {
  if (type === "") throw new Error(`presence.${step} needs a type argument, e.g. presence.${step}:pages`);
}

const RECORD = (type: string): string => `the ${type} record params.id (the ${type} itself without one)`;

const SINGLE = "?single";

function peekTarget(arg: string): { type: string; single: boolean } {
  const single = arg.endsWith(SINGLE);
  return { type: single ? arg.slice(0, -SINGLE.length) : arg, single };
}

function askedIds(text: string): string[] {
  return [
    ...new Set(
      text
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id !== ""),
    ),
  ];
}

const PEEKED = {
  type: "object",
  properties: { present: { type: "object", additionalProperties: { type: "array", items: { type: "string" } } } },
  required: ["present"],
};

const ERRORS = { 400: `params.id longer than ${MAX_RECORD_ID} characters`, 401: "no signed-in caller" };

export default defineModule({
  name: "presence/memory",
  provides: [],
  requires: [],
  configSchema,

  setup: async (config): Promise<Instance> => ({
    ...createPresenceMemory(config),
    ttlSeconds: config.ttlSeconds,
    nameClaim: config.nameClaim,
    peekEnabled: config.peek,
  }),

  teardown: (presence) => presence.clear(),

  steps: (presence) => {
    const withCaller =
      (type: string, act: (ctx: Context, record: string, caller: Caller) => Context) => async (ctx: Context) => {
        const caller = callerOf(ctx, presence.nameClaim);
        if (caller === undefined) return ctx.fail("UNAUTHENTICATED", "presence needs a signed-in caller");
        const id = ctx.params.id ?? "";
        if (isLongerThan(id, MAX_RECORD_ID))
          return ctx.fail("VALIDATION", `params.id is longer than ${MAX_RECORD_ID} characters`);
        return ok(act(ctx, recordKey(type, id), caller));
      };
    return {
      touch: stepFactory((type: string) => {
        checkType("touch", type);
        return withCaller(type, (ctx, record, caller) => ({
          ...ctx,
          result: { present: presence.touch(record, caller.id, caller.name) },
        }));
      }),
      peek: stepFactory((arg: string) => {
        const { type, single } = peekTarget(arg);
        const step = `presence.peek:${arg}`;
        if (type === "" || type.includes("?"))
          throw new KestrelBootError(
            "presence/memory",
            `presence.peek takes <type> or <type>${SINGLE}, not "${arg}"`,
            "step-argument",
          );
        if (!presence.peekEnabled)
          throw new KestrelBootError(
            "presence/memory",
            "the config option peek of presence/memory is off; set peek: true in the config of presence/memory, or remove the step",
            "step-argument",
          );
        return async (ctx: Context) => {
          const caller = callerOf(ctx, presence.nameClaim);
          if (caller === undefined) return ctx.fail("UNAUTHENTICATED", "presence needs a signed-in caller");
          const raw = ctx.payload.ids;
          if (raw !== undefined && typeof raw !== "string")
            return ctx.fail("VALIDATION", `${step} was given ids that are not one comma-separated text`);
          const asked = askedIds(raw ?? "");
          if (single && asked.length > 0)
            return ctx.fail("VALIDATION", `${step} was given ids, and a single document is asked without`);
          if (!single && asked.length === 0)
            return err(
              failure("VALIDATION", `${step} was given no ids`, {
                hint: `Name the records in ids; a single document is asked with presence.peek:<type>${SINGLE}.`,
              }),
            );
          const ids = single ? [""] : asked;
          if (ids.length > MAX_PEEK_IDS) {
            return err(
              failure(
                "VALIDATION",
                `${step} was asked for ${ids.length} ids, more than the ${MAX_PEEK_IDS} one call answers`,
                { hint: `Ask for at most ${MAX_PEEK_IDS} ids per call.` },
              ),
            );
          }
          if (ids.some((id) => isLongerThan(id, MAX_RECORD_ID)))
            return ctx.fail("VALIDATION", `${step} was given an id longer than ${MAX_RECORD_ID} characters`);
          return ok({
            ...ctx,
            result: {
              present: Object.fromEntries(ids.map((id) => [id, presence.peek(recordKey(type, id), caller.id)])),
            },
          });
        };
      }),
      leave: stepFactory((type: string) => {
        checkType("leave", type);
        return withCaller(type, (ctx, record, caller) => {
          presence.leave(record, caller.id);
          return { ...ctx, result: { ok: true } };
        });
      }),
      leaveAll: async (ctx: Context) => {
        const caller = callerOf(ctx, presence.nameClaim);
        if (caller !== undefined) presence.leaveAll(caller.id);
        return ok(ctx);
      },
    };
  },

  describe: (presence) => ({
    touch: (type: string) => ({
      effect: "write" as const,
      summary: `Mark the caller as present on ${RECORD(type)} for ${presence.ttlSeconds} s and list the names of the others present there`,
      reads: ["identity", "params.id?"],
      writes: ["result"],
      output: {
        type: "object",
        properties: { present: { type: "array", items: { type: "string" } } },
        required: ["present"],
      },
      errors: ERRORS,
    }),
    peek: (arg: string) =>
      peekTarget(arg).single
        ? {
            effect: "read" as const,
            summary: `List under "" the names of the others present on the ${peekTarget(arg).type} itself; takes no ids and marks no one`,
            reads: ["identity", "payload.ids?"],
            writes: ["result"],
            query: {},
            output: PEEKED,
            errors: { 400: "ids were given", 401: "no signed-in caller" },
          }
        : {
            effect: "read" as const,
            summary: `List for each of up to ${MAX_PEEK_IDS} ${arg} record ids in ids the names of the others present there; marks no one`,
            reads: ["identity", "payload.ids?"],
            writes: ["result"],
            query: { ids: { type: "string", description: "comma-separated record ids" } },
            output: PEEKED,
            errors: {
              400: `no ids, more than ${MAX_PEEK_IDS} ids, an id longer than ${MAX_RECORD_ID} characters or ids that are not one comma-separated text`,
              401: "no signed-in caller",
            },
          },
    leave: (type: string) => ({
      effect: "write" as const,
      summary: `Remove the caller's presence on ${RECORD(type)} at once`,
      reads: ["identity", "params.id?"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: ERRORS,
    }),
    leaveAll: {
      effect: "write",
      summary: "Remove every presence of the caller, e.g. before signing out; does nothing without a signed-in caller",
      reads: ["identity?"],
      writes: [],
    },
  }),
});
