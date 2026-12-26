import type { Manifest, PipelineManifest } from "@michaelthielemann/kestrel";
import { createAuthzRoles, matches, requiredPermissions, type Config, type FieldGrants } from "@michaelthielemann/kestrel-authz-roles/impl";
import { isRecord, isString } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { moduleEntry, upgradingDocs } from "./ruleHelpers.ts";

const RULE_ID = "authn/account-rights";
const AUTHZ_MODULE = "authz/roles";
const CHANGES_ACCOUNTS: ReadonlySet<string> = new Set(["authn.createUser", "authn.importUser", "authn.updateUser", "authn.deleteUser", "authn.setPassword", "authn.activateUser", "authn.deactivateUser", "authn.endSessions", "mfa.reset", "mfa.forget"]);

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isString) : []);
const lists = (value: unknown): Record<string, string[]> => (isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, list]) => [key, strings(list)])) : {});

function rolesConfig(ctx: RuleContext): Config | undefined {
  const entry = moduleEntry(ctx, "authz-roles");
  if (entry === undefined || !isRecord(entry.config)) return undefined;
  const { roles, roleClaim, anonymous, anonymousFields, fields } = entry.config;
  const grants: Record<string, FieldGrants> = isRecord(fields) ? Object.fromEntries(Object.entries(fields).map(([role, granted]) => [role, lists(granted)])) : {};
  return { roles: lists(roles), roleClaim: isString(roleClaim) ? roleClaim : "roles", anonymous: strings(anonymous), anonymousFields: lists(anonymousFields), fields: grants };
}

function accountPipelines({ pipelines, triggers }: Manifest): PipelineManifest[] {
  const routed = new Set(triggers.http.map(({ pipeline }) => pipeline));
  return pipelines.filter(({ name, steps }) => routed.has(name) && steps.some((step) => CHANGES_ACCOUNTS.has(step.name)));
}

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");

/**
 * With authn-multi and authz-roles, each configured role that may run a pipeline which changes an account, but lacks a
 * right or a field of another configured role: from 7.0 on its holders neither change the accounts of that role nor
 * give the role to anyone. Nothing refuses to boot, so it is a note, computed from the checked manifest and the
 * authz-roles config.
 */
export const accountRightsRule: Rule = {
  id: RULE_ID,
  since: "7.0.0",
  check(ctx) {
    const { manifest } = ctx.bootCheck;
    const config = rolesConfig(ctx);
    if (manifest === undefined || config === undefined || moduleEntry(ctx, "authn-multi") === undefined) return [];
    const authz = createAuthzRoles(config, manifest);
    const changing = accountPipelines(manifest).map((pipeline) => ({ name: pipeline.name, required: requiredPermissions(pipeline) }));
    return Object.entries(config.roles).flatMap(([role, permissions]): Finding[] => {
      const granted = [...permissions, ...config.anonymous];
      const pipelines = changing.filter(({ required }) => required.every((permission) => granted.some((own) => matches(own, permission))));
      const grantable = authz.grantableRoles({ id: role, claims: { [config.roleClaim]: [role] } });
      const beyond = authz.listRoles().filter((other) => !grantable.includes(other));
      if (pipelines.length === 0 || beyond.length === 0) return [];
      return [
        {
          id: `${RULE_ID}:${role}`,
          rule: RULE_ID,
          severity: "info",
          tier: "boot",
          where: { module: AUTHZ_MODULE, path: `roles.${role}` },
          message: `the role "${role}" may run ${quoted(pipelines.map(({ name }) => name))}, but does not have every right of the ${beyond.length === 1 ? "role" : "roles"} ${quoted(beyond)}; from 7.0 on an account with it neither changes an account of ${beyond.length === 1 ? "that role" : "those roles"} nor gives ${beyond.length === 1 ? "it" : "them"} to one`,
          suggestion: `if accounts with "${role}" are to look after those accounts, give the role every permission of ${quoted(beyond)} and no narrower field grant; otherwise make sure that an account with all these rights can sign in`,
          fix: { kind: "manual" },
          docs: upgradingDocs("authn-account-rights"),
        },
      ];
    });
  },
};
