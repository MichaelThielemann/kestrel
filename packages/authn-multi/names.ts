import { failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { canonicalName, foldName } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import type { User } from "./impl.ts";
import type { AuthnReason } from "./reasons.ts";

export function usernameTaken(message: string): KestrelError<"CONFLICT"> {
  return failure("CONFLICT", message, { details: { field: "username", reason: "username" satisfies AuthnReason } });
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
