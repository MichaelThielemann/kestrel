import type { AuthnError } from "@michaelthielemann/kestrel-contracts/authn";
import type { KestrelError } from "@michaelthielemann/kestrel-contracts/errors";

/** The collection that holds one row per account. */
export const USERS = "authn_users";

/** One row per applied `recovery` value, keyed by a digest of it, so a restart with the same value changes nothing. */
export const RECOVERIES = "authn_recoveries";

/** The collection that holds one row per live session. */
export const SESSIONS = "authn_sessions";

export type AuthnMultiError = KestrelError<
  | "VALIDATION"
  | "CONFLICT"
  | "NOT_FOUND"
  | "TRANSIENT"
  | "LAST_ADMIN"
  | "LAST_GRANTOR"
  | "FORBIDDEN"
  | "UNAUTHENTICATED"
>;

function isTransient(error: KestrelError<"CONFLICT" | "NOT_FOUND" | "TRANSIENT">): error is AuthnError {
  return error.code === "TRANSIENT";
}

/** An error of the store as the contract of an authn module allows it; throws for one the asked call cannot give. */
export function transientOnly(error: KestrelError<"CONFLICT" | "NOT_FOUND" | "TRANSIENT">): AuthnError {
  if (!isTransient(error)) throw new Error(`authn/multi: unexpected persistence error ${error.code}: ${error.message}`);
  return error;
}
