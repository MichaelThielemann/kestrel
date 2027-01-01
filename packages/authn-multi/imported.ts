import { randomBytes } from "node:crypto";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { hashPasswordAsync, type PasswordHashFormat } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import { foldName } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { accountState } from "./account-write.ts";
import { correctNames } from "./corrections.ts";
import type { AuthnMulti, ImportedUser, User } from "./impl.ts";
import { checkRoles, checkUsername, isNameConflict } from "./names.ts";
import type { AuthnReason } from "./reasons.ts";
import { publicUser, sameRoles, USERS } from "./shared.ts";

function sameAccount(stored: User, entry: ImportedUser): boolean {
  const roles = (list: readonly string[]): string[] => [...new Set(correctNames(list))].sort();
  return (
    (stored.username === entry.username || stored.username === correctName(entry.username).value) &&
    sameRoles(roles(stored.roles), roles(entry.roles)) &&
    (entry.active === undefined || entry.active === stored.active)
  );
}

function checkImported(user: ImportedUser): Result<{ username: string; roles: string[] }, KestrelError<"VALIDATION">> {
  if (!isGeneratedId(user.id))
    return err(failure("VALIDATION", "authn/multi: an imported user's id must be a lower-case UUID"));
  const username = correctName(user.username).value;
  const nameCheck = checkUsername(username);
  if (isErr(nameCheck)) return nameCheck;
  const roles = correctNames(user.roles);
  const rolesCheck = checkRoles(roles);
  return isErr(rolesCheck) ? rolesCheck : ok({ username, roles });
}

/** What an import does with a user of its file before the account is changed: comparing them with the stored account, and creating them. */
export function createImporting(
  db: Persistence,
  { format, now }: { format: PasswordHashFormat; now: () => number },
): Pick<AuthnMulti, "importUser" | "planImport"> {
  return {
    async importUser(user, check) {
      const checked = checkImported(user);
      if (isErr(checked)) return checked;
      const { username, roles } = checked.value;
      const byId = await db.findOne<User>(USERS, { id: user.id });
      if (isErr(byId)) return byId;
      if (byId.value)
        return err(
          failure("CONFLICT", `authn/multi: user ${user.id} already exists`, {
            details: { reason: "exists" satisfies AuthnReason },
          }),
        );
      const byName = await db.findOne<User>(USERS, { usernameKey: foldName(username) });
      if (isErr(byName)) return byName;
      if (byName.value)
        return err(
          failure(
            "CONFLICT",
            byName.value.username === username
              ? `authn/multi: user "${username}" already exists`
              : `authn/multi: user "${username}" already exists as "${byName.value.username}"`,
            { details: { reason: "username" satisfies AuthnReason } },
          ),
        );
      const passwordHash = await hashPasswordAsync(randomBytes(32).toString("base64url"), { format });
      const refused = await check?.();
      if (refused !== undefined) return err(refused);
      const created = await db.createOne<User>(USERS, {
        id: user.id,
        username,
        usernameKey: foldName(username),
        passwordHash,
        roles,
        active: false,
        createdAt: now(),
      });
      if (isErr(created))
        return created.error.code === "CONFLICT"
          ? err(
              failure("CONFLICT", `authn/multi: user "${username}" already exists`, {
                details: { reason: (isNameConflict(created.error) ? "username" : "exists") satisfies AuthnReason },
              }),
            )
          : created;
      return ok(publicUser(created.value));
    },
    async planImport(user) {
      const checked = checkImported(user);
      if (isErr(checked)) return checked;
      const byId = await db.findOne<User>(USERS, { id: user.id });
      if (isErr(byId)) return byId;
      const byName = await db.findOne<User>(USERS, { usernameKey: foldName(checked.value.username) });
      if (isErr(byName)) return byName;
      const compared = (user: User) => ({ existingId: user.id, accountState: accountState(user) });
      if (byId.value && byName.value && byName.value.id !== byId.value.id)
        return ok({ status: "conflict", ...compared(byId.value), reason: "username" });
      const stored = byId.value ?? byName.value;
      if (!stored) return ok({ status: "new" });
      return ok(
        sameAccount(stored, user)
          ? { status: "unchanged", ...compared(stored) }
          : { status: "changed", ...compared(stored), reason: "differs" },
      );
    },
  };
}
