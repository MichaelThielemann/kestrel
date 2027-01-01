import { createHash } from "node:crypto";
import { ACCOUNT_CHANGED } from "@michaelthielemann/kestrel-contracts/accounts";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { PublicUser, User } from "./impl.ts";
import type { AuthnReason } from "./reasons.ts";
import { USERS, type AuthnMultiError } from "./shared.ts";

/** Asked right before an account is written, after everything that takes time: why it must not be, or `undefined`. */
export type WriteCheck = () => Promise<AuthnMultiError | undefined>;

/** What a change of an account is held to besides its {@link WriteCheck}. */
export interface ChangeOptions {
  /** The {@link accountState} the account must still have: in any other one, or deleted, nothing is written, and the answer is `CONFLICT` with `details.reason` `"account-changed"`. */
  expectedState?: string | undefined;
}

const ATTEMPTS = 5;

/** An opaque mark of the name, the roles and the active flag of an account, other for an account created again under the same name or id. A new password does not change it. */
export function accountState({ id, username, roles, active, createdAt }: PublicUser): string {
  return createHash("sha256")
    .update(JSON.stringify([id, createdAt, username, roles, active]))
    .digest("base64url");
}

function accountChanged(id: string): AuthnMultiError {
  return failure(
    "CONFLICT",
    `authn/multi: user ${id} is not in the state this change expects: it was changed or deleted meanwhile, so nothing was written`,
    {
      details: { reason: ACCOUNT_CHANGED satisfies AuthnReason },
      hint: "read the account again and repeat the change if it is still wanted",
    },
  );
}

/**
 * Writes what `patchOf` makes of the account `id`, `null` for nothing, onto the password hash, the roles and the state that
 * `check` and `patchOf` judged: an account that changes in between is read and judged again, so that a change made
 * meanwhile, by this process or another one, is neither undone nor carried out with the judgement of before. A row that has
 * not changed and is still not found by its roles, because something else than this module wrote them in another notation,
 * is written by its id and its password hash. With `expectedState` the account is not judged again: once it has another
 * state, or is gone, nothing is written.
 */
export async function changeAccount(
  db: Persistence,
  id: string,
  check: WriteCheck | undefined,
  patchOf: (user: User) => Promise<Result<Partial<Omit<User, "id">> | null, AuthnMultiError>>,
  { expectedState }: ChangeOptions = {},
): Promise<Result<User, AuthnMultiError>> {
  let missed: string | undefined;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const found = await db.findOne<User>(USERS, { id });
    if (isErr(found)) return found;
    const user = found.value;
    if (expectedState !== undefined && (!user || accountState(user) !== expectedState)) return err(accountChanged(id));
    if (!user) return err(failure("NOT_FOUND", `authn/multi: user ${id} does not exist`));
    const refused = await check?.();
    if (refused !== undefined) return err(refused);
    const patch = await patchOf(user);
    if (isErr(patch)) return patch;
    if (patch.value === null) return ok(user);
    const state = JSON.stringify([user.passwordHash, user.roles, user.active]);
    const asJudged = {
      id,
      passwordHash: { eq: user.passwordHash },
      ...(expectedState === undefined ? {} : { username: { eq: user.username }, active: { eq: user.active } }),
      ...(state === missed ? {} : { roles: { eq: user.roles }, active: { eq: user.active } }),
    };
    const written = await db.updateMany<User>(USERS, asJudged, patch.value);
    if (isErr(written)) return written;
    if (written.value > 0) return ok({ ...user, ...patch.value });
    missed = state;
  }
  return err(
    failure("TRANSIENT", `authn/multi: user ${id} kept changing while it was written, so nothing was written`, {
      hint: "send the request again",
    }),
  );
}
