/** The values `details.reason` takes in a failure of authz/roles, with the situation each one stands for. */
export const AUTHZ_REASONS = {
  "unreadable-field": "a list is sorted, searched or filtered by a field the caller may not read",
  unknown: "the failure names no reason of this list",
} as const;

export type AuthzReason = keyof typeof AUTHZ_REASONS;
