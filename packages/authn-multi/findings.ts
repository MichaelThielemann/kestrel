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
  /** The declared roles that hold `adminPermission`, each with the declared ones that lack a right of it. */
  adminRoles: ReadonlyMap<string, readonly string[]>;
  /** The declared roles that grant all of `permissions`. */
  rolesWith: (permissions: readonly string[]) => readonly string[];
}

const FIXED = "authn.createUserWithRoles:";
const PERMISSION = "authz.require:";

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");

function fixedAdmins(
  { adminRoles, rolesWith }: AccountStanding,
  { pipelines, triggers }: Pick<Manifest, "pipelines" | "triggers">,
): ModuleWarningInput[] {
  return pipelines.flatMap(({ name, steps }): ModuleWarningInput[] => {
    const at = steps.findIndex((step) => step.spec.startsWith(FIXED));
    if (at === -1 || !triggers.http.some((route) => route.pipeline === name)) return [];
    const admins = correctNames(steps[at]!.spec.slice(FIXED.length).split(",")).filter((role) => adminRoles.has(role));
    const before = steps.slice(0, at);
    if (admins.length === 0) return [];
    if (!before.some((step) => step.description.security === "required" && !step.name.startsWith("authz."))) {
      return [
        {
          check: "open-admin-sign-up",
          pipeline: name,
          message: `authn/multi: pipeline "${name}" gives anyone who calls it without signing in an account with ${quoted(admins)}, which may manage users`,
          hint: `run authn.requireUser and authz.requireRole first, or name a role without that permission in ${FIXED}<role>`,
        },
      ];
    }
    const callers = rolesWith(
      before.flatMap(({ spec }) => (spec.startsWith(PERMISSION) ? [spec.slice(PERMISSION.length)] : [])),
    );
    const lacking = callers.filter((role) => admins.some((admin) => adminRoles.get(admin)?.includes(role)));
    const gated = before.some((step) => step.name === "authz.require" || step.name === "authz.requireRole");
    if (gated && lacking.length === 0) return [];
    return [
      {
        check: "fixed-role-beyond-caller",
        pipeline: name,
        message: `authn/multi: pipeline "${name}" creates accounts with ${quoted(admins)} for ${gated ? `callers with ${quoted(lacking)}, who` : "everyone who is signed in, who may"} lack some of these rights and can take them by signing in with such an account`,
        hint: `ask with authz.require for a permission that only a role with every right of ${quoted(admins)} has, or name a role in ${FIXED}<role> whose rights all callers have`,
      },
    ];
  });
}

/** What `kestrel check` says about the accounts: rights that cannot be compared, roles nobody can give to an account, and a pipeline that makes administrators of callers who are none. */
export function accountFindings(
  standing: AccountStanding,
  manifest: Pick<Manifest, "pipelines" | "triggers">,
): ModuleWarningInput[] {
  const { adminPermission, compared, ungrantable } = standing;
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
    ...fixedAdmins(standing, manifest),
  ];
}
