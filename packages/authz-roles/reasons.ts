import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";

/** The values `details.reason` takes in a failure of authz/roles, with the situation each one stands for. */
export const AUTHZ_REASONS = {
  "unreadable-field": "a list is sorted, searched or filtered by a field the caller may not read",
  "value-too-deep": `more than ${JSON_DEPTH_LIMIT} lists and objects stand inside each other in a field of a stored entry, so it cannot be read`,
  unknown: "the failure names no reason of this list",
} as const;

export type AuthzReason = keyof typeof AUTHZ_REASONS;
