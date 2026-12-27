import { err, failure, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { isLongerThan, LENGTH_LIMITS, tooLong } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { canonicalName, foldName } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import { correctNames } from "./corrections.ts";
import type { User } from "./impl.ts";
import type { AuthnReason } from "./reasons.ts";

export function usernameTaken(message: string): KestrelError<"CONFLICT"> {
  return failure("CONFLICT", message, { details: { field: "username", reason: "username" satisfies AuthnReason } });
}

interface OverLimit {
  field: string;
  text: string;
  limit: number;
}

/** The corrected `username` when an account cannot be given it for its length; `held`, the name it is stored under, stays once it is corrected. */
export function longName(username: string, held?: string): OverLimit | undefined {
  const limit = LENGTH_LIMITS.accountName;
  return isLongerThan(username, limit) && (held === undefined || correctName(held).value !== username)
    ? { field: "username", text: username, limit }
    : undefined;
}

/** The first of the corrected `roles` that an account cannot be given for its length; one of `held`, the roles it is stored with, stays once it is corrected. */
export function longRole(roles: readonly string[], held: readonly string[] = []): OverLimit | undefined {
  const limit = LENGTH_LIMITS.roleName;
  const kept = correctNames(held);
  return roles
    .map((text, i) => ({ field: `roles.${i}`, text, limit }))
    .find(({ text }) => isLongerThan(text, limit) && !kept.includes(text));
}

function notOver(long: OverLimit | undefined): Result<void, KestrelError<"VALIDATION">> {
  return long === undefined ? ok() : err(tooLong("authn/multi", long.field, long.text, long.limit));
}

/** Refuses a corrected name no account can be given: an empty one, or one over its limit that is not the name `held` of the account. */
export function checkUsername(username: string, held?: string): Result<void, KestrelError<"VALIDATION">> {
  return username === ""
    ? err(failure("VALIDATION", "authn/multi: username must not be empty"))
    : notOver(longName(username, held));
}

/** Refuses corrected `roles` of which one is blank, or over its limit and not among the roles the account holds. */
export function checkRoles(
  roles: readonly string[],
  held?: readonly string[],
): Result<void, KestrelError<"VALIDATION">> {
  return roles.some((role) => role.trim() === "")
    ? err(failure("VALIDATION", "authn/multi: a role must not be empty"))
    : notOver(longRole(roles, held));
}

export function isNameConflict(error: KestrelError): boolean {
  return error.code === "CONFLICT" && (error.details?.field === "username" || error.details?.field === "usernameKey");
}

export function pickUser(users: readonly User[], entered: string): User | null {
  const exact = users.find((user) => user.username === entered);
  if (exact) return exact;
  const canonical = canonicalName(entered);
  const sameCanonical = users.find((user) => user.username === canonical);
  if (sameCanonical) return sameCanonical;
  const folded = foldName(entered);
  const variants = users.filter((user) => foldName(user.username) === folded);
  return variants.length === 1 ? (variants[0] ?? null) : null;
}
