/** The values `details.reason` takes in a failure of authn/multi, with the situation each one stands for. */
export const AUTHN_REASONS = {
  exists: "an account with the given id or name already exists",
  username: "another account holds the name",
  "too-long": "the name or a role has more characters than allowed; `field` names it and `limit` the number",
  "account-beyond-rights": "the account has rights the caller does not have, so the caller may not change it",
  "role-beyond-rights":
    "a role grants rights the caller does not have, so the caller may not give it to an account; `roles` names each",
  "account-changed":
    "the account is not in the state this change expects: it was changed, deleted or created again meanwhile, so nothing was written; read the account again and repeat the change if it is still wanted",
  "roles-fixed": "the pipeline fixes the roles of the accounts it creates, and the request names some",
  unknown: "the failure names no reason of this list",
} as const;

export type AuthnReason = keyof typeof AUTHN_REASONS;
