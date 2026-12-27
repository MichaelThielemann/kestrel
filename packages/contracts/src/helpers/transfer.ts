import type { Context, Step } from "@michaelthielemann/kestrel/context";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Identity } from "../authn.ts";
import "../transferContext.ts";

/** The id form every module generates for what it stores: a lower-case UUID. A step taking an id from outside accepts this form only. */
export const GENERATED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `value` is an id of the form {@link GENERATED_ID}. */
export function isGeneratedId(value: unknown): value is string {
  return typeof value === "string" && GENERATED_ID.test(value);
}

/** The steps {@link actorSteps} builds. */
export interface ActorSteps {
  identifyActor: Step;
}

/**
 * The step `authn.identifyActor` of an authn module, built on a function loading the identity of a user id with its
 * current claims (`null` for an unknown or deactivated account). It refuses a run whose trigger is not an event and
 * a run without `actor`, and writes `identity`.
 */
export function actorSteps(load: (userId: string) => Promise<Result<Identity | null, KestrelError>>): ActorSteps {
  const identifyActor = async (ctx: Context) => {
    if (ctx.trigger.kind !== "event")
      return ctx.fail("FORBIDDEN", `authn.identifyActor runs on event triggers only, not on ${ctx.trigger.kind}`);
    const userId = ctx.actor?.userId;
    if (typeof userId !== "string" || userId === "")
      return ctx.fail("UNAUTHENTICATED", "authn.identifyActor: the run names no acting user");
    const identity = await load(userId);
    if (isErr(identity)) return ctx.fail(identity.error);
    if (identity.value === null)
      return ctx.fail("UNAUTHENTICATED", "authn.identifyActor: the acting user does not exist or is deactivated");
    return ok({ ...ctx, identity: identity.value });
  };
  return { identifyActor };
}

/** The `describe` entries of the steps {@link actorSteps} builds. */
export const actorStepDescriptions: Readonly<Record<keyof ActorSteps, StepDescription>> = {
  identifyActor: {
    effect: "read",
    summary:
      "Identify the user an event run acts for (actor.userId) with the account's current claims; refuses any trigger but an event, and an unknown or deactivated account",
    reads: ["actor"],
    writes: ["identity"],
    errors: {
      401: "the run names no acting user, or the account does not exist or is deactivated",
      403: "the run's trigger is not an event",
    },
  },
};
