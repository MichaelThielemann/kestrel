import { refusedSentFields } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { Context } from "@michaelthielemann/kestrel/context";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { answerUser, refusedGift, setActive, updateUser } from "./account-steps.ts";
import { accountState, type ChangeOptions } from "./account-write.ts";
import type { AuthnMulti, PublicUser } from "./impl.ts";
import { IMPORTED_FIELDS, importedUser } from "./inputs.ts";

/** `authn.importUser`. */
export function importUserStep(authn: AuthnMulti) {
  return async (ctx: Context) => {
    const refusal = refusedSentFields(ctx, "users", IMPORTED_FIELDS);
    if (refusal !== undefined) return ctx.fail(refusal);
    const user = importedUser(ctx);
    if (typeof user === "string") return ctx.fail("VALIDATION", `authn.importUser: ${user}`);
    const check = () => refusedGift(authn, ctx, user.roles);
    const beyond = await check();
    if (beyond !== undefined) return ctx.fail(beyond);
    const created = await authn.importUser(user, check);
    if (isErr(created)) return ctx.fail(created.error);
    return ok(answerUser(ctx, user, created.value));
  };
}

/** `authn.planImport`. */
export function planImportStep(authn: AuthnMulti) {
  return async (ctx: Context) => {
    const refusal = refusedSentFields(ctx, "users", IMPORTED_FIELDS);
    if (refusal !== undefined) return ctx.fail(refusal);
    const user = importedUser(ctx);
    if (typeof user === "string") return ctx.fail("VALIDATION", `authn.planImport: ${user}`);
    const beyond = await refusedGift(authn, ctx, user.roles);
    if (beyond !== undefined) return ctx.fail(beyond);
    const planned = await authn.planImport(user);
    if (isErr(planned)) return ctx.fail(planned.error);
    const { accountState, ...importCheck } = planned.value;
    return ok({ ...ctx, importCheck, ...(accountState === undefined ? {} : { accountState }) });
  };
}

async function asExpected(
  ctx: Context,
  step: string,
  change: (options: ChangeOptions) => Promise<Result<{ ctx: Context; user: PublicUser }, KestrelError>>,
): Promise<Result<Context, KestrelError>> {
  const expectedState = ctx.expectedAccountState;
  if (expectedState === undefined)
    return ctx.fail(
      failure(
        "INTERNAL",
        `${step}: no step before it says in which state the account must be, so nothing was changed`,
        {
          hint: `run ${step} only in an import pipeline as deriveTransferPipelines of transfer/default returns it`,
        },
      ),
    );
  const changed = await change({ expectedState });
  return isErr(changed) ? changed : ok({ ...changed.value.ctx, accountState: accountState(changed.value.user) });
}

/** `authn.updateImportedUser`. */
export function updateImportedUserStep(authn: AuthnMulti) {
  const step = "authn.updateImportedUser";
  return (ctx: Context) => asExpected(ctx, step, (options) => updateUser(authn, ctx, step, options));
}

/** `authn.activateImportedUser` and `authn.deactivateImportedUser`. */
export function setImportedActiveStep(authn: AuthnMulti, active: boolean) {
  const step = active ? "authn.activateImportedUser" : "authn.deactivateImportedUser";
  return (ctx: Context) => asExpected(ctx, step, (options) => setActive(authn, ctx, step, active, options));
}
