import type { KestrelError } from "@michaelthielemann/kestrel-contracts/errors";

/** The collection that holds one row per live session. */
export const SESSIONS = "authn_sessions";

export type AuthnMultiError = KestrelError<"VALIDATION" | "CONFLICT" | "NOT_FOUND" | "TRANSIENT" | "LAST_ADMIN">;
