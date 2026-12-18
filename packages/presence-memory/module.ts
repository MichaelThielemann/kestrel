import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { ok } from "@michaelthielemann/kestrel/result";
import { createPresenceMemory, type Presence } from "./impl.ts";

/** The longest record id the steps accept; a longer `params.id` is refused with 400. */
export const MAX_RECORD_ID = 200;

/** How long an entry lasts after its last touch unless `ttlSeconds` says otherwise. */
export const DEFAULT_TTL_SECONDS = 90;

/** How many entries one process holds at most unless `maxEntries` says otherwise. */
export const DEFAULT_MAX_ENTRIES = 10_000;

type Instance = Presence & { ttlSeconds: number; nameClaim: string };

export const configSchema = z
  .object({
    ttlSeconds: z.number().int().positive().max(3600).default(DEFAULT_TTL_SECONDS).describe("How long an entry lasts after the caller's last presence.touch"),
    maxEntries: z.number().int().positive().default(DEFAULT_MAX_ENTRIES).describe("The most entries held at once; a new entry beyond it pushes out the one touched longest ago"),
    nameClaim: z.string().min(1).default("username").describe("The identity claim shown to others as the caller's name; the identity id stands in when the claim is missing or empty"),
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

const ERRORS = { 400: `params.id longer than ${MAX_RECORD_ID} characters`, 401: "no signed-in caller" };

export default defineModule({
  name: "presence/memory",
  provides: [],
  requires: [],
  configSchema,

  setup: async (config): Promise<Instance> => ({ ...createPresenceMemory(config), ttlSeconds: config.ttlSeconds, nameClaim: config.nameClaim }),

  teardown: (presence) => presence.clear(),

  steps: (presence) => {
    const withCaller = (type: string, act: (ctx: Context, record: string, caller: Caller) => Context) => async (ctx: Context) => {
      const caller = callerOf(ctx, presence.nameClaim);
      if (caller === undefined) return ctx.fail("UNAUTHENTICATED", "presence needs a signed-in caller");
      const id = ctx.params.id ?? "";
      if (id.length > MAX_RECORD_ID) return ctx.fail("VALIDATION", `params.id is longer than ${MAX_RECORD_ID} characters`);
      return ok(act(ctx, recordKey(type, id), caller));
    };
    return {
      touch: stepFactory((type: string) => {
        checkType("touch", type);
        return withCaller(type, (ctx, record, caller) => ({ ...ctx, result: { present: presence.touch(record, caller.id, caller.name) } }));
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
      output: { type: "object", properties: { present: { type: "array", items: { type: "string" } } }, required: ["present"] },
      errors: ERRORS,
    }),
    leave: (type: string) => ({
      effect: "write" as const,
      summary: `Remove the caller's presence on ${RECORD(type)} at once`,
      reads: ["identity", "params.id?"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: ERRORS,
    }),
    leaveAll: { effect: "write", summary: "Remove every presence of the caller, e.g. before signing out; does nothing without a signed-in caller", reads: ["identity?"], writes: [] },
  }),
});
