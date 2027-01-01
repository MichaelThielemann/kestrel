import type { Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { correctedOutput } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { LENGTH_LIMITS, textOfAtMost } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { correctNames } from "./corrections.ts";
import type { ImportedUser } from "./impl.ts";

export const WRITABLE_FIELDS = ["username", "roles"];
export const IMPORTED_FIELDS = [...WRITABLE_FIELDS, "active"];

export function importedUser(ctx: Context): ImportedUser | string {
  const id = ctx.params.id;
  const username = ctx.payload.username;
  const roles = ctx.payload.roles ?? [];
  const active = ctx.payload.active;
  if (id === undefined) return "params.id is required";
  if (typeof username !== "string") return "username is required";
  if (!Array.isArray(roles) || !roles.every((r): r is string => typeof r === "string"))
    return "roles must be a list of role names";
  if (active !== undefined && typeof active !== "boolean") return "active must be true or false";
  return { id, username, roles, ...(active === undefined ? {} : { active }) };
}

export const KEPT_FIELD = "a field its caller must not change (`details.reason` `kept-field`)";
export const USERNAME = textOfAtMost(LENGTH_LIMITS.accountName);
export const ROLES: JsonSchema = { type: "array", items: textOfAtMost(LENGTH_LIMITS.roleName) };
export const TOO_LONG = `a name of more than ${LENGTH_LIMITS.accountName} characters or a role of more than ${LENGTH_LIMITS.roleName} (\`details.reason\` \`too-long\`)`;

export const NO_ACCOUNT = "the caller has no active account any more";
export const BEYOND_ACCOUNT = "the user has rights the caller does not have (`details.reason` `account-beyond-rights`)";
export const BEYOND_ROLES =
  "a role grants rights the caller does not have (`details.reason` `role-beyond-rights`, `details.roles` names each)";

export const NO_GRANTOR =
  "afterwards no active user could give some role to an account (`LAST_GRANTOR`, `details.roles`)";

export const ANOTHER_STATE = "the user is in another state, or deleted (`details.reason` `account-changed`)";
export const NO_EXPECTED_STATE = "no step before it wrote expectedAccountState, so nothing was changed";

export const IMPORTED_USER_INPUT: JsonSchema = {
  type: "object",
  properties: { username: USERNAME, roles: ROLES, active: { type: "boolean" } },
  required: ["username"],
  additionalProperties: false,
};

const USER_MEMBERS = {
  id: { type: "string" },
  username: { type: "string" },
  roles: { type: "array", items: { type: "string" } },
  active: { type: "boolean" },
  createdAt: { type: "number" },
} satisfies Record<string, JsonSchema>;
const USER_OUTPUT: JsonSchema = { type: "object", properties: USER_MEMBERS, required: Object.keys(USER_MEMBERS) };

/** A stored user as a caller reads it, with whether the caller may change it. */
export const READ_USER_OUTPUT: JsonSchema = {
  type: "object",
  properties: { ...USER_MEMBERS, _changeable: { type: "boolean" } },
  required: [...Object.keys(USER_MEMBERS), "_changeable"],
};

export const WRITTEN_USER_OUTPUT: JsonSchema = correctedOutput(USER_OUTPUT);

/** The role names the argument of `authn.createUserWithRoles` fixes, as an account stores them. Throws for one that names none, and for a role that is not among `declared`. */
export function fixedRoles(arg: string, declared: readonly string[] | undefined): string[] {
  const step = `authn.createUserWithRoles:${arg}`;
  const roles = correctNames(arg.split(","));
  if (roles.includes(""))
    throw new Error(`${step}: a role name is empty; write authn.createUserWithRoles:<role>[,<role>...]`);
  const unknown = declared === undefined ? [] : roles.filter((role) => !declared.includes(role));
  if (unknown.length > 0)
    throw new Error(
      `${step}: the configuration declares no role ${unknown.map((role) => `"${role}"`).join(", ")}; name one of: ${(declared ?? []).join(", ")}`,
    );
  return roles;
}
