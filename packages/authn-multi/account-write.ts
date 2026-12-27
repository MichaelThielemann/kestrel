import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { User } from "./impl.ts";
import { USERS, type AuthnMultiError } from "./shared.ts";

/** Asked right before an account is written, after everything that takes time: why it must not be, or `undefined`. */
export type WriteCheck = () => Promise<AuthnMultiError | undefined>;

const ATTEMPTS = 5;

/**
 * Writes what `patchOf` makes of the account `id`, `null` for nothing, onto the password hash, the roles and the state that
 * `check` and `patchOf` judged: an account that changes in between is read and judged again, so that a change made
 * meanwhile, by this process or another one, is neither undone nor carried out with the judgement of before. A row that has
 * not changed and is still not found by its roles, because something else than this module wrote them in another notation,
 * is written by its id and its password hash.
 */
export async function changeAccount(
  db: Persistence,
  id: string,
  check: WriteCheck | undefined,
  patchOf: (user: User) => Promise<Result<Partial<Omit<User, "id">> | null, AuthnMultiError>>,
): Promise<Result<User, AuthnMultiError>> {
  let missed: string | undefined;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const found = await db.findOne<User>(USERS, { id });
    if (isErr(found)) return found;
    const user = found.value;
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
