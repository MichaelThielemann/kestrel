import { stepFactory, type Context, type StepFactory } from "@michaelthielemann/kestrel/context";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Identity } from "../authn.ts";
import type { Authz } from "../authz.ts";
import { isRecord } from "./guards.ts";
import { parseStepArgument } from "./step-argument.ts";

/** Why `authn.checkRecipient` ended a run: the account does not exist or is deactivated, or it lacks the permission. */
export type RecipientRefusal = "no-account" | "no-permission";

/** The steps {@link recipientSteps} builds. */
export interface RecipientSteps {
  checkRecipient: StepFactory;
}

function parsed(arg: string): { path: string; permission: string } {
  const { target, raw } = parseStepArgument(arg);
  const step = `authn.checkRecipient:${arg}`;
  if (target === "")
    throw new Error(
      `${step}: no payload path of the account; write authn.checkRecipient:<path>?permission=<permission>`,
    );
  if (raw.permission === undefined || raw.permission === "")
    throw new Error(`${step}: missing ?permission=<permission>`);
  const unknown = Object.keys(raw).filter((key) => key !== "permission");
  if (unknown.length > 0)
    throw new Error(`${step}: unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}; it takes "permission"`);
  return { path: target, permission: raw.permission };
}

/**
 * The step `authn.checkRecipient:<path>?permission=<permission>` of an authn module, for a pipeline that notifies one
 * account. It is built on a function loading the identity of a user id with its current claims (`null` for an unknown
 * or deactivated account) and on one answering the `authz@1` provider, asked at wiring. The step reads the user id at the dotted payload path, ends
 * the run without an error when {@link RecipientRefusal} applies and otherwise leaves the context as it is: it never
 * writes `identity`, so the run does not act as that account. A failure of `load` or of the provider fails the run.
 * It refuses a run whose trigger is not an event, and throws at wiring without an `authz@1` provider.
 */
export function recipientSteps(
  load: (userId: string) => Promise<Result<Identity | null, KestrelError>>,
  authz: () => Authz | undefined,
): RecipientSteps {
  return {
    checkRecipient: stepFactory((arg: string) => {
      const { path, permission } = parsed(arg);
      const provider = authz();
      if (provider === undefined)
        throw new Error(`authn.checkRecipient:${arg} asks authz@1 for a permission, and no module provides it`);
      const ends = (ctx: Context, skipped: RecipientRefusal) => ctx.done({ skipped });
      return async (ctx: Context) => {
        if (ctx.trigger.kind !== "event")
          return ctx.fail("FORBIDDEN", `authn.checkRecipient runs on event triggers only, not on ${ctx.trigger.kind}`);
        const userId = path
          .split(".")
          .reduce<unknown>((value, segment) => (isRecord(value) ? value[segment] : undefined), ctx.payload);
        if (typeof userId !== "string" || userId === "")
          return ctx.fail("VALIDATION", `authn.checkRecipient: the event names no account at payload.${path}`);
        const identity = await load(userId);
        if (isErr(identity)) return ctx.fail(identity.error);
        if (identity.value === null) return ends(ctx, "no-account");
        const allowed = await provider.can(identity.value, permission);
        if (isErr(allowed)) return ctx.fail(allowed.error);
        return allowed.value ? ok(ctx) : ends(ctx, "no-permission");
      };
    }),
  };
}

/** The `describe` entries of the steps {@link recipientSteps} builds. */
export const recipientStepDescriptions: Readonly<Record<keyof RecipientSteps, (arg: string) => StepDescription>> = {
  checkRecipient: (arg) => {
    const { target, raw } = parseStepArgument(arg);
    return {
      effect: "read",
      summary: `End an event run without an error unless the account at payload.${target} exists, is active and holds ${raw.permission ?? "the permission"}; the result names the reason and no account. A failure to read either fails the run`,
      reads: ["payload"],
      writes: ["result?"],
      terminalOutput: {
        type: "object",
        properties: { skipped: { type: "string", enum: ["no-account", "no-permission"] satisfies RecipientRefusal[] } },
        required: ["skipped"],
      },
      errors: {
        400: "the event names no account at that path",
        403: "the run's trigger is not an event",
      },
      atomicSafe: true,
    };
  },
};
