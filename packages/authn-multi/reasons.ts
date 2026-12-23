/** The values `details.reason` takes in a failure of authn/multi, with the situation each one stands for. */
export const AUTHN_REASONS = {
  exists: "an account with the given id or name already exists",
  username: "another account holds the name",
  unknown: "the failure names no reason of this list",
} as const;

export type AuthnReason = keyof typeof AUTHN_REASONS;
