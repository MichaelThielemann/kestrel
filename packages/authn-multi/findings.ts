import type { Manifest } from "@michaelthielemann/kestrel";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { correctNames } from "./corrections.ts";

/** What the stored accounts and the declared roles allow, read when the module is set up. */
export interface AccountStanding {
  adminPermission: string;
  /** Whether rights can be compared; `true` as well without any module that grants rights. */
  compared: boolean;
  /** The declared roles no active account may give to another one. */
  ungrantable: readonly string[];
  /** The declared roles that hold `adminPermission`. */
  adminRoles: readonly string[];
}

const FIXED = "authn.createUserWithRoles:";

function openSignUps(adminRoles: readonly string[], { pipelines, triggers }: Pick<Manifest, "pipelines" | "triggers">): ModuleWarningInput[] {
  return pipelines.flatMap(({ name, steps }) => {
    const at = steps.findIndex((step) => step.spec.startsWith(FIXED));
    if (at === -1 || !triggers.http.some((route) => route.pipeline === name) || steps.slice(0, at).some((step) => step.description.security === "required" && !step.name.startsWith("authz."))) return [];
    const admins = correctNames(steps[at]!.spec.slice(FIXED.length).split(",")).filter((role) => adminRoles.includes(role));
    if (admins.length === 0) return [];
    const roles = admins.map((role) => `"${role}"`).join(", ");
    return [{ check: "open-admin-sign-up", pipeline: name, message: `authn/multi: pipeline "${name}" gives anyone who calls it without signing in an account with ${roles}, which may manage users`, hint: `run authn.requireUser and authz.requireRole first, or name a role without that permission in ${FIXED}<role>` }];
  });
}

/** What `kestrel check` says about the accounts: rights that cannot be compared, roles nobody can give to an account, and a sign-up that makes administrators. */
export function accountFindings({ adminPermission, compared, ungrantable, adminRoles }: AccountStanding, manifest: Pick<Manifest, "pipelines" | "triggers">): ModuleWarningInput[] {
  return [
    ...(compared
      ? []
      : [
          {
            check: "rights-not-compared",
            message: `authn/multi: the module that provides authz@1 does not provide rights@1, so the rights of two accounts cannot be compared, and every account with "${adminPermission}" can take over every other account, for example by setting its password`,
            hint: `use a module that provides rights@1 as well, such as authz/roles, or give "${adminPermission}" only to accounts that may do everything`,
          },
        ]),
    ...ungrantable.map((role) => ({
      check: "role-not-grantable",
      message: `authn/multi: no active account can give the role "${role}" to an account, because none has "${adminPermission}" and every right of the role`,
      hint: `declare the missing rights for a role that manages users, or give one account the role with recovery: { username, passwordHash, roles }`,
    })),
    ...openSignUps(adminRoles, manifest),
  ];
}
