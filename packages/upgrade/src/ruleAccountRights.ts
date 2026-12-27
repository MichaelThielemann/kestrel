import type { Manifest, PipelineManifest } from "@michaelthielemann/kestrel";
import {
  createAuthzRoles,
  matches,
  requiredPermissions,
  type Config,
  type FieldGrants,
} from "@michaelthielemann/kestrel-authz-roles/impl";
import { isRecord, isString } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { fileForPipeline, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";

const RULE_ID = "authn/account-rights";
const AUTHZ_MODULE = "authz/roles";
const CHANGES_ACCOUNTS: ReadonlySet<string> = new Set([
  "authn.createUser",
  "authn.importUser",
  "authn.updateUser",
  "authn.deleteUser",
  "authn.setPassword",
  "authn.activateUser",
  "authn.deactivateUser",
  "authn.endSessions",
  "mfa.reset",
  "mfa.forget",
]);

const NEW_ACCOUNT: ReadonlySet<string> = new Set(["authn.createUser", "authn.importUser"]);

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isString) : []);
const lists = (value: unknown): Record<string, string[]> =>
  isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, list]) => [key, strings(list)])) : {};

function rolesConfig(ctx: RuleContext): Config | undefined {
  const entry = moduleEntry(ctx, "authz-roles");
  if (entry === undefined || !isRecord(entry.config)) return undefined;
  const { roles, roleClaim, anonymous, anonymousFields, fields } = entry.config;
  const grants: Record<string, FieldGrants> = isRecord(fields)
    ? Object.fromEntries(Object.entries(fields).map(([role, granted]) => [role, lists(granted)]))
    : {};
  return {
    roles: lists(roles),
    roleClaim: isString(roleClaim) ? roleClaim : "roles",
    anonymous: strings(anonymous),
    anonymousFields: lists(anonymousFields),
    fields: grants,
  };
}

function accountPipelines({ pipelines, triggers }: Manifest): PipelineManifest[] {
  const routed = new Set(triggers.http.map(({ pipeline }) => pipeline));
  return pipelines.filter(
    ({ name, steps }) => routed.has(name) && steps.some((step) => CHANGES_ACCOUNTS.has(step.name)),
  );
}

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");

function openTo(pipeline: PipelineManifest, anonymous: readonly string[]): boolean {
  return (
    pipeline.steps.every(({ name, description }) => name === "authz.require" || description.security !== "required") &&
    requiredPermissions(pipeline).every((permission) => anonymous.some((own) => matches(own, permission)))
  );
}

function narrowRoles(manifest: Manifest, config: Config): Finding[] {
  const authz = createAuthzRoles(config, manifest);
  const changing = accountPipelines(manifest)
    .filter((pipeline) => !openTo(pipeline, config.anonymous))
    .map((pipeline) => ({ name: pipeline.name, required: requiredPermissions(pipeline) }));
  return Object.entries(config.roles).flatMap(([role, permissions]): Finding[] => {
    const granted = [...permissions, ...config.anonymous];
    const pipelines = changing.filter(({ required }) =>
      required.every((permission) => granted.some((own) => matches(own, permission))),
    );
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
}

function withoutSignIn(ctx: RuleContext, manifest: Manifest, config: Config | undefined): Finding[] {
  return accountPipelines(manifest).flatMap((pipeline): Finding[] => {
    const { name, steps } = pipeline;
    const at = steps.findIndex((step) => CHANGES_ACCOUNTS.has(step.name) && !NEW_ACCOUNT.has(step.name));
    if (
      at === -1 ||
      !openTo(pipeline, config?.anonymous ?? []) ||
      steps.slice(0, at).some(({ description }) => description.writes.includes("trigger"))
    )
      return [];
    const changing = steps.filter((step) => CHANGES_ACCOUNTS.has(step.name)).map((step) => step.name);
    const routes = manifest.triggers.http
      .filter((route) => route.pipeline === name)
      .map(({ method, path }) => `${method} ${path}`);
    const file = fileForPipeline(ctx, name);
    return [
      {
        id: `${RULE_ID}:no-sign-in:${name}`,
        rule: RULE_ID,
        severity: "warning",
        tier: "boot",
        where: { pipeline: name, ...(file === undefined ? {} : { file }) },
        message: `pipeline "${name}" (${routes.join(", ")}) runs ${changing.join(", ")} without a sign-in before it; from 7.0 on such a request has the rights of a caller who is not signed in, and is refused with 403 for every account that has more`,
        suggestion: `if a step of your own proves the request beforehand, such as the token of a mailed link, let it answer { ...ctx, trigger: { kind: "event", name: "password-reset" } } and name "trigger" in its writes: the rest of the run is then the site's own and is not compared`,
        fix: { kind: "manual" },
        docs: upgradingDocs("authn-account-rights"),
      },
    ];
  });
}

/**
 * With authn-multi and authz-roles, each configured role that may run a pipeline which changes an account, but lacks a
 * right or a field of another configured role: from 7.0 on its holders neither change the accounts of that role nor
 * give the role to anyone. Nothing refuses to boot, so it is a note, computed from the checked manifest and the
 * authz-roles config. A routed pipeline that changes an existing account for a caller who is not signed in, with any
 * module that grants rights, is a warning: it is refused from then on.
 */
export const accountRightsRule: Rule = {
  id: RULE_ID,
  since: "7.0.0",
  check(ctx) {
    const { manifest } = ctx.bootCheck;
    const config = rolesConfig(ctx);
    if (manifest === undefined || moduleEntry(ctx, "authn-multi") === undefined) return [];
    const granted = config !== undefined || manifest.modules.some(({ provides }) => provides.includes("authz@1"));
    return [
      ...(granted ? withoutSignIn(ctx, manifest, config) : []),
      ...(config === undefined ? [] : narrowRoles(manifest, config)),
    ];
  },
};
