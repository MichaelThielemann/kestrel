import type { Manifest } from "@michaelthielemann/kestrel";
import {
  publicWriteProblems,
  publicWriteRateLimitProblems,
  type Config,
} from "@michaelthielemann/kestrel-authz-roles/impl";
import { isRecord, isString } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import type { Finding, Severity } from "./report.ts";
import { fileForPipeline, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";

const RULE_ID = "pipelines/public-write";
const AUTHZ_MODULE = "authz/roles";

type Check = "public-write" | "public-write-rate-limit" | "unknown-pipeline";

const SUGGESTIONS: Readonly<Record<Check, (pipeline: string) => string>> = {
  "public-write": (pipeline) =>
    `run authn.requireUser and authz.requireRole, followed by an authz.require:<permission> step for what the pipeline does, before "${pipeline}"'s first step that changes data, or name the pipeline in authz-roles' publicWrites when it is meant to be reachable without signing in`,
  "public-write-rate-limit": (pipeline) =>
    `put ratelimit.check:<bucket> first in "${pipeline}", or name the pipeline in authz-roles' unlimitedPublicWrites (it exists from 7.0 on and goes in with the update; ratelimit.check works on 6.x too) when something in front of the server limits it`,
  "unknown-pipeline": (pipeline) => `correct the entry "${pipeline}" to the name of a pipeline, or remove it`,
};

const SEVERITIES: Readonly<Record<Check, Severity>> = {
  "public-write": "error",
  "public-write-rate-limit": "error",
  "unknown-pipeline": "warning",
};

const LINES: ReadonlyArray<[Check, RegExp]> = [
  ["public-write", /^authz\/roles: pipeline "([^"]+)" \(.*?\) lets a caller without an identity reach /],
  [
    "public-write-rate-limit",
    /^authz\/roles: pipeline "([^"]+)" is in publicWrites but does not run ratelimit\.check /,
  ],
];

function isCheck(value: string): value is Check {
  return Object.hasOwn(SUGGESTIONS, value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isString) : [];
}

function authzConfig(ctx: RuleContext): Config | undefined {
  const entry = moduleEntry(ctx, "authz-roles");
  if (entry === undefined) return undefined;
  const config = isRecord(entry.config) ? entry.config : {};
  return {
    roles: {},
    roleClaim: "roles",
    anonymous: strings(config.anonymous),
    publicWrites: strings(config.publicWrites),
    unlimitedPublicWrites: strings(config.unlimitedPublicWrites),
  };
}

function isSevenOrLater(manifest: Manifest): boolean {
  return Number.parseInt(manifest.core.version, 10) >= 7;
}

function attachLines(ctx: RuleContext): string[] {
  return ctx.bootCheck.errors
    .filter((e) => e.code === "attach-failed" && e.module === AUTHZ_MODULE)
    .flatMap((e) => e.reason.replace(/^attach\(\) threw: /, "").split("\n"));
}

function computedLines(ctx: RuleContext): string[] {
  const manifest = ctx.bootCheck.manifest;
  const config = authzConfig(ctx);
  if (manifest === undefined || config === undefined) return [];
  return [
    ...(isSevenOrLater(manifest) ? publicWriteProblems(config, manifest) : []),
    ...publicWriteRateLimitProblems(config, manifest),
  ];
}

/**
 * With authz-roles, what a 7.x authz-roles refuses to boot: a pipeline an HTTP trigger runs, whatever its method, in
 * which a caller without an identity reaches a step that writes or declares no `effect` before a gate, unless
 * `publicWrites` names it; and, while a module registers `ratelimit.check`, a pipeline in `publicWrites` that does not
 * run it before its first step outside `ratelimit.*`, unless `unlimitedPublicWrites` names it. Both are computed from
 * the checked manifest and the authz-roles config, and read from the boot error and the boot warnings of the
 * installed authz-roles; the first only on a manifest of a 7.x core, since the steps of an earlier one declare no
 * `effect` of their own and would all count as writes. An exception list entry that names no pipeline is a warning. All are left to the author.
 */
export const publicWriteRule: Rule = {
  id: RULE_ID,
  since: "7.0.0",
  check(ctx) {
    const found = new Map<string, { check: Check; pipeline: string; message: string }>();
    const add = (check: Check, pipeline: string, message: string): void => {
      const key = `${check}:${pipeline}`;
      if (!found.has(key)) found.set(key, { check, pipeline, message });
    };
    for (const line of [...attachLines(ctx), ...computedLines(ctx)]) {
      for (const [check, pattern] of LINES) {
        const pipeline = pattern.exec(line)?.[1];
        if (pipeline !== undefined) add(check, pipeline, line);
      }
    }
    for (const warning of ctx.bootCheck.warnings) {
      if (
        warning.code !== "module-warning" ||
        warning.module !== AUTHZ_MODULE ||
        warning.pipeline === undefined ||
        !isCheck(warning.check)
      )
        continue;
      add(warning.check, warning.pipeline, warning.message);
    }
    return [...found.values()].map(({ check, pipeline, message }): Finding => {
      const file = fileForPipeline(ctx, pipeline);
      return {
        id: `${RULE_ID}:${check}:${pipeline}`,
        rule: RULE_ID,
        severity: SEVERITIES[check],
        tier: "boot",
        where: file === undefined ? { module: AUTHZ_MODULE, pipeline } : { module: AUTHZ_MODULE, pipeline, file },
        message,
        suggestion: SUGGESTIONS[check](pipeline),
        fix: { kind: "manual" },
        docs: upgradingDocs("pipelines-public-write"),
      };
    });
  },
};
