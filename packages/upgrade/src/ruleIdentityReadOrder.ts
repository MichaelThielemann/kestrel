import type { Manifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { Rule } from "./plugin.ts";
import type { Finding, Severity } from "./report.ts";
import { fileForPipeline, upgradingDocs } from "./ruleHelpers.ts";

const RULE_ID = "pipelines/identity-read-order";

const DECLARED_FROM_7: Readonly<Record<string, string>> = {
  "authz.require": "identity",
  "revisions.record": "identity",
  "events.emit": "identity",
  "mfa.startSetup": "identity",
  "authn.deactivateUser": "identity",
  "authn.endSessions": "identity",
  "authn.changePassword": "token",
};

function writesKey(writes: readonly string[], key: string): boolean {
  return writes.some((write) => {
    const path = write.endsWith("?") ? write.slice(0, -1) : write;
    return path === key || path.startsWith(`${key}.`);
  });
}

function keyRead(step: PipelineStepManifest): string | undefined {
  return Object.hasOwn(DECLARED_FROM_7, step.name) ? DECLARED_FROM_7[step.name] : undefined;
}

function registeredWriters(manifest: Manifest, key: string): boolean {
  return manifest.steps.some((step) => writesKey(step.description.writes, key));
}

/**
 * The steps that declare from 7.0.0 on the context key they read: `identity?` for `authz.require`, `revisions.record`,
 * `events.emit`, `mfa.startSetup`, `authn.deactivateUser` and `authn.endSessions`, `token?` for `authn.changePassword`.
 * A pipeline that runs such a step before the step that writes the key fails the 7.x boot with `optional-read-order`
 * (error); a pipeline that runs one while no registered step writes the key gets the boot warning
 * `unwritten-optional-read` (warning). Both are computed from the checked manifest, so they show before the update too,
 * and are left to the author.
 */
export const identityReadOrderRule: Rule = {
  id: RULE_ID,
  since: "7.0.0",
  check(ctx) {
    const manifest = ctx.bootCheck.manifest;
    if (manifest === undefined) return [];
    const findings: Finding[] = [];
    const add = (pipeline: string, step: string, severity: Severity, message: string, suggestion: string, kind: string): void => {
      const file = fileForPipeline(ctx, pipeline);
      findings.push({
        id: `${RULE_ID}:${kind}:${pipeline}:${step}`,
        rule: RULE_ID,
        severity,
        tier: "boot",
        where: file === undefined ? { pipeline, step } : { pipeline, step, file },
        message,
        suggestion,
        fix: { kind: "manual" },
        docs: upgradingDocs("pipelines-identity-read-order"),
      });
    };
    for (const pipeline of manifest.pipelines) {
      pipeline.steps.forEach((step, i) => {
        const key = keyRead(step);
        if (key === undefined) return;
        const writer = pipeline.steps.slice(i + 1).find((later) => writesKey(later.description.writes, key));
        if (writer !== undefined) {
          add(
            pipeline.name,
            step.spec,
            "error",
            `pipeline "${pipeline.name}" runs ${step.spec} before ${writer.spec}, which writes ${key}; from 7.0 on ${step.name} declares that it reads ${key}, and boot refuses the order with optional-read-order`,
            `move ${writer.spec} before ${step.spec} in "${pipeline.name}"`,
            "order",
          );
        } else if (!registeredWriters(manifest, key)) {
          add(
            pipeline.name,
            step.spec,
            "warning",
            `pipeline "${pipeline.name}" runs ${step.spec}, which from 7.0 on declares that it reads ${key}, and no registered step writes ${key}; boot warns with unwritten-optional-read`,
            `add a module whose steps write ${key}, such as an authn module, or accept the warning`,
            "unwritten",
          );
        }
      });
    }
    return findings;
  },
};
