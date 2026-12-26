/** The values `details.reason` takes in a failure of authn/multi, with the situation each one stands for. */
export const AUTHN_REASONS = {
  exists: "an account with the given id or name already exists",
  username: "another account holds the name",
  "too-long": "the name or a role has more characters than allowed; `field` names it and `limit` the number",
  unknown: "the failure names no reason of this list",
} as const;

export type AuthnReason = keyof typeof AUTHN_REASONS;
