import type { Rule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { fileForPipeline, upgradingDocs } from "./ruleHelpers.ts";

const RULE_ID = "pipelines/public-write";
const AUTHZ_MODULE = "authz/roles";

const SUGGESTIONS: Readonly<Record<string, (pipeline: string) => string>> = {
  "public-write": (pipeline) => `run authn.requireUser and authz.requireRole, followed by an authz.require:<permission> step for what the pipeline does, before "${pipeline}"'s first step that changes data, or name the pipeline in authz-roles' publicWrites when it is meant to be reachable without signing in`,
  "public-write-rate-limit": (pipeline) => `put ratelimit.check:<bucket> first in "${pipeline}"`,
  "missing-permission": (pipeline) => `add authz.require:<permission> for what "${pipeline}" does, or name the pipeline in authz-roles' permissionlessPipelines when every signed-in account may run it`,
  "unknown-pipeline": (pipeline) => `correct the entry "${pipeline}" to the name of a pipeline, or remove it`,
};

const ERRORS: ReadonlySet<string> = new Set(["public-write"]);

/** With authz-roles, the write pipelines a caller without an identity reaches without being listed in `publicWrites`, which a 7.x authz-roles refuses to boot, and the boot warnings about a listed one that skips a registered `ratelimit.check`, a signed-in pipeline without an `authz.require` step that `permissionlessPipelines` does not name and an exception list entry that names no pipeline: all left to the author. */
export const publicWriteRule: Rule = {
  id: RULE_ID,
  since: "7.0.0",
  check(ctx) {
    const findings: Finding[] = [];
    for (const warning of ctx.bootCheck.warnings) {
      if (warning.code !== "module-warning" || warning.module !== AUTHZ_MODULE || warning.pipeline === undefined) continue;
      const suggest = Object.hasOwn(SUGGESTIONS, warning.check) ? SUGGESTIONS[warning.check] : undefined;
      if (suggest === undefined) continue;
      const file = fileForPipeline(ctx, warning.pipeline);
      findings.push({
        id: `${RULE_ID}:${warning.check}:${warning.pipeline}`,
        rule: RULE_ID,
        severity: ERRORS.has(warning.check) ? "error" : "warning",
        tier: "boot",
        where: file === undefined ? { module: AUTHZ_MODULE, pipeline: warning.pipeline } : { module: AUTHZ_MODULE, pipeline: warning.pipeline, file },
        message: warning.message,
        suggestion: suggest(warning.pipeline),
        fix: { kind: "manual" },
        docs: upgradingDocs("pipelines-public-write"),
      });
    }
    return findings;
  },
};
