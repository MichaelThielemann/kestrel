import type { Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { actsForCaller, refusedAccountChange, roleBeyondRights } from "@michaelthielemann/kestrel-contracts/helpers/account-rights";
import { noteCorrections, withCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctionsOf, correctNames } from "./corrections.ts";
import type { AuthnMulti, PublicUser } from "./impl.ts";

export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export const refusedChange = (authn: AuthnMulti, ctx: Context, id: string): Promise<KestrelError | undefined> => refusedAccountChange(ctx, authn, id, "authn/multi");

export const refusedRoles = async (authn: AuthnMulti, ctx: Context, roles: readonly string[], id?: string): Promise<KestrelError | undefined> => (actsForCaller(ctx) ? refusedGift(authn, ctx, roles, id) : undefined);

/** The refusal of roles with rights beyond those of `ctx.identity`, whatever started the run. */
export async function refusedGift(authn: AuthnMulti, ctx: Context, roles: readonly string[], id?: string): Promise<KestrelError | undefined> {
  const beyond = await authn.rolesBeyond(ctx.identity, correctNames(roles), id);
  if (isErr(beyond)) return beyond.error;
  return beyond.value.length === 0 ? undefined : roleBeyondRights("authn/multi", beyond.value);
}

export async function createUser(authn: AuthnMulti, ctx: Context, roles: string[]): Promise<Result<Context, KestrelError>> {
  const username = str(ctx.payload.username);
  const password = str(ctx.payload.password);
  if (!username || !password) return ctx.fail("VALIDATION", "username and password are required");
  const created = await authn.createUser({ username, password, roles });
  if (isErr(created)) return ctx.fail(created.error);
  return ok(answerUser(ctx, { username, roles }, created.value));
}

export async function answerRead(authn: AuthnMulti, ctx: Context, users: readonly PublicUser[], shape: (read: unknown[]) => unknown): Promise<Result<Context, KestrelError>> {
  const changeable = actsForCaller(ctx) ? await authn.changeable(ctx.identity, users) : ok(users.map(() => true));
  if (isErr(changeable)) return ctx.fail(changeable.error);
  return ok({ ...ctx, result: shape(users.map((user, i) => ({ ...user, _changeable: changeable.value[i] === true }))) });
}

export function answerUser(ctx: Context, sent: { username?: string; roles?: string[] }, user: PublicUser): Context {
  const noted = noteCorrections(ctx, correctionsOf(sent));
  return { ...noted, result: withCorrections(noted, user) };
}
