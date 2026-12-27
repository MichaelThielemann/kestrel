import type { Context } from "@michaelthielemann/kestrel/context";
import { isErr } from "@michaelthielemann/kestrel/result";
import { failure, type KestrelError } from "../errors.ts";
import type { Accounts } from "../accounts.ts";
import "../authn.ts";

/** Why a change of an account or of its roles is refused, as `details.reason` says it. */
export type AccountRightsReason = "account-beyond-rights" | "role-beyond-rights";

/** Why a step does not change an account: the rights compared, a caller without an active account, or a store that does not answer. */
export type AccountRefusal = KestrelError<"FORBIDDEN" | "UNAUTHENTICATED" | "TRANSIENT">;

/**
 * Whether a run acts for a caller whose rights limit it: one with an identity, such as an entry of a job, and one a
 * request started. An event or a schedule without an identity runs the site's own work, and so does the rest of a request
 * whose identity-less caller a step of the site has proved, such as by the token of a mailed link, once that step hands on
 * an event as `trigger`.
 */
export function actsForCaller(ctx: Context): boolean {
  return ctx.identity !== undefined || ctx.trigger.kind === "http";
}

/** The refusal of a change of an account that has rights its caller does not have. It names neither the rights nor the roles of the account. */
export function accountBeyondRights(module: string): KestrelError<"FORBIDDEN"> {
  return failure(
    "FORBIDDEN",
    `${module}: the account has rights the caller does not have, so the caller cannot change it`,
    {
      details: { reason: "account-beyond-rights" satisfies AccountRightsReason },
      hint: "make the change with an account that has all of these rights",
    },
  );
}

/** The refusal to give an account `roles`, the ones of the request that grant rights its caller does not have. */
export function roleBeyondRights(module: string, roles: readonly string[]): KestrelError<"FORBIDDEN"> {
  const named = roles.map((role) => `"${role}"`).join(", ");
  return failure(
    "FORBIDDEN",
    `${module}: ${roles.length === 1 ? `the role ${named} grants` : `the roles ${named} grant`} rights the caller does not have, so the caller cannot give ${roles.length === 1 ? "it" : "them"} to an account`,
    {
      details: { reason: "role-beyond-rights" satisfies AccountRightsReason, roles },
      hint: "leave the roles named under roles out, or use an account that has all rights they grant",
    },
  );
}

/**
 * Why the run may not change the account `id`, `undefined` when it may. A step that changes something of an account asks it
 * right before it writes, after anything that takes time; without an `accounts@1` provider nothing is refused.
 */
export async function refusedAccountChange(
  ctx: Context,
  accounts: Accounts | undefined,
  id: string,
  module: string,
): Promise<AccountRefusal | undefined> {
  if (accounts === undefined || !actsForCaller(ctx)) return undefined;
  const allowed = await accounts.mayChange(ctx.identity, id);
  if (isErr(allowed)) return allowed.error;
  return allowed.value ? undefined : accountBeyondRights(module);
}
