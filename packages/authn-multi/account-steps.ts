import type { Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import {
  actsForCaller,
  refusedAccountChange,
  roleBeyondRights,
} from "@michaelthielemann/kestrel-contracts/helpers/account-rights";
import { noteCorrections, withCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { refusedSentFields } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { ChangeOptions, WriteCheck } from "./account-write.ts";
import { correctionsOf, correctNames } from "./corrections.ts";
import type { AuthnMulti, PublicUser } from "./impl.ts";
import { WRITABLE_FIELDS } from "./inputs.ts";
import type { AuthnMultiError } from "./shared.ts";

export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export const refusedChange = (authn: AuthnMulti, ctx: Context, id: string): Promise<AuthnMultiError | undefined> =>
  refusedAccountChange(ctx, authn, id, "authn/multi");

export const refusedRoles = async (
  authn: AuthnMulti,
  ctx: Context,
  roles: readonly string[],
  id?: string,
): Promise<AuthnMultiError | undefined> => (actsForCaller(ctx) ? refusedGift(authn, ctx, roles, id) : undefined);

/** The refusal of roles with rights beyond those of `ctx.identity`, whatever started the run. */
export async function refusedGift(
  authn: AuthnMulti,
  ctx: Context,
  roles: readonly string[],
  id?: string,
): Promise<AuthnMultiError | undefined> {
  const beyond = await authn.rolesBeyond(ctx.identity, correctNames(roles), id);
  if (isErr(beyond)) return beyond.error;
  return beyond.value.length === 0 ? undefined : roleBeyondRights("authn/multi", beyond.value);
}

/** Creates the account a request describes, with `roles`; `check` is asked before anything is judged and again before the account is written. */
export async function createUser(
  authn: AuthnMulti,
  ctx: Context,
  roles: string[],
  check?: WriteCheck,
): Promise<Result<Context, KestrelError>> {
  const refused = await check?.();
  if (refused !== undefined) return ctx.fail(refused);
  const username = str(ctx.payload.username);
  const password = str(ctx.payload.password);
  if (!username || !password) return ctx.fail("VALIDATION", "username and password are required");
  const created = await authn.createUser({ username, password, roles }, check);
  if (isErr(created)) return ctx.fail(created.error);
  return ok(answerUser(ctx, { username, roles }, created.value));
}

function targetOf(ctx: Context, step: string): string {
  const id = ctx.params.id;
  if (id === undefined)
    throw new Error(`${step}: no params.id (boot's dataflow check already proved this route always provides it)`);
  return id;
}

/** Renames the account `params.id` or sets its roles, as the payload says. */
export async function updateUser(
  authn: AuthnMulti,
  ctx: Context,
  step: string,
  options?: ChangeOptions,
): Promise<Result<{ ctx: Context; user: PublicUser }, KestrelError>> {
  const id = targetOf(ctx, step);
  const refusal = refusedSentFields(ctx, "users", WRITABLE_FIELDS);
  if (refusal !== undefined) return ctx.fail(refusal);
  const username = str(ctx.payload.username);
  const roles = Array.isArray(ctx.payload.roles)
    ? ctx.payload.roles.filter((r): r is string => typeof r === "string")
    : undefined;
  if (username === undefined && roles === undefined) return ctx.fail("VALIDATION", "username or roles is required");
  const patch = { ...(username === undefined ? {} : { username }), ...(roles === undefined ? {} : { roles }) };
  const updated = await authn.updateUser(
    id,
    patch,
    async () => (await refusedChange(authn, ctx, id)) ?? refusedRoles(authn, ctx, roles ?? [], id),
    options,
  );
  if (isErr(updated)) return ctx.fail(updated.error);
  return ok({ ctx: answerUser(ctx, patch, updated.value), user: updated.value });
}

/** Activates or deactivates the account `params.id`; nobody deactivates their own. */
export async function setActive(
  authn: AuthnMulti,
  ctx: Context,
  step: string,
  active: boolean,
  options?: ChangeOptions,
): Promise<Result<{ ctx: Context; user: PublicUser }, KestrelError>> {
  const id = targetOf(ctx, step);
  if (!active && ctx.identity?.id === id) return ctx.fail("VALIDATION", "you cannot deactivate yourself");
  const changed = await authn.setActive(id, active, () => refusedChange(authn, ctx, id), options);
  if (isErr(changed)) return ctx.fail(changed.error);
  return ok({ ctx: { ...ctx, result: { ok: true } }, user: changed.value });
}

/** `authn.updateUser`. */
export function updateUserStep(authn: AuthnMulti) {
  return async (ctx: Context) => {
    const updated = await updateUser(authn, ctx, "authn.updateUser");
    return isErr(updated) ? updated : ok(updated.value.ctx);
  };
}

/** `authn.activateUser` and `authn.deactivateUser`. */
export function setActiveStep(authn: AuthnMulti, active: boolean) {
  return async (ctx: Context) => {
    const changed = await setActive(authn, ctx, active ? "authn.activateUser" : "authn.deactivateUser", active);
    return isErr(changed) ? changed : ok(changed.value.ctx);
  };
}

export async function answerRead(
  authn: AuthnMulti,
  ctx: Context,
  users: readonly PublicUser[],
  shape: (read: unknown[]) => unknown,
): Promise<Result<Context, KestrelError>> {
  const changeable = actsForCaller(ctx) ? await authn.changeable(ctx.identity, users) : ok(users.map(() => true));
  if (isErr(changeable)) return ctx.fail(changeable.error);
  return ok({
    ...ctx,
    result: shape(users.map((user, i) => ({ ...user, _changeable: changeable.value[i] === true }))),
  });
}

export function answerUser(ctx: Context, sent: { username?: string; roles?: string[] }, user: PublicUser): Context {
  const noted = noteCorrections(ctx, correctionsOf(sent));
  return { ...noted, result: withCorrections(noted, user) };
}
