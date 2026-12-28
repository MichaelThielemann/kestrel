import {
  checkDataflow,
  isKestrelBootError,
  ok,
  type Manifest,
  type PipelineManifest,
  type PipelineStepManifest,
  type ResolvedStep,
  type Step,
} from "@michaelthielemann/kestrel";
import type { Rule } from "./plugin.ts";
import type { Finding, Severity } from "./report.ts";
import { fileForPipeline, upgradingDocs } from "./ruleHelpers.ts";

const RULE_ID = "pipelines/identity-read-order";

interface DeclaredRead {
  module: string;
  step: string;
  key: string;
  withReportVerb?: true;
}

const DECLARED_FROM_7: readonly DeclaredRead[] = [
  { module: "authz/roles", step: "authz.require", key: "identity" },
  { module: "revisions/default", step: "revisions.record", key: "identity" },
  { module: "events/direct", step: "events.emit", key: "identity" },
  { module: "events/queue", step: "events.emit", key: "identity" },
  { module: "mfa/totp", step: "mfa.startSetup", key: "identity" },
  { module: "authn/multi", step: "authn.deactivateUser", key: "identity" },
  { module: "authn/multi", step: "authn.endSessions", key: "identity" },
  { module: "authn/multi", step: "authn.changePassword", key: "token" },
  { module: "authn/multi", step: "authn.createUser", key: "identity" },
  { module: "authn/multi", step: "authn.importUser", key: "identity" },
  { module: "authn/multi", step: "authn.planImport", key: "identity" },
  { module: "authn/multi", step: "authn.listUsers", key: "identity" },
  { module: "authn/multi", step: "authn.getUser", key: "identity" },
  { module: "authn/multi", step: "authn.updateUser", key: "identity" },
  { module: "authn/multi", step: "authn.activateUser", key: "identity" },
  { module: "mfa/totp", step: "mfa.forget", key: "identity" },
  { module: "images/default", step: "images.attach", key: "identity" },
  { module: "authz/roles", step: "authz.listRoles", key: "identity" },
  { module: "transfer/default", step: "transfer.report", key: "identity" },
  { module: "references/default", step: "references.guard", key: "identity", withReportVerb: true },
  { module: "references/default", step: "references.guardAll", key: "identity", withReportVerb: true },
  { module: "references/default", step: "references.referrers", key: "identity", withReportVerb: true },
  { module: "references/default", step: "references.referrersMany", key: "identity", withReportVerb: true },
];

function writesKey(writes: readonly string[], key: string): boolean {
  return writes.some((write) => {
    const path = write.endsWith("?") ? write.slice(0, -1) : write;
    return path === key || path.startsWith(`${key}.`);
  });
}

function hasReportVerb(manifest: Manifest): boolean {
  return manifest.steps.some(
    (step) =>
      step.module === "references/default" &&
      step.name === "references.report" &&
      step.description.reads.includes("identity?"),
  );
}

function keyRead(step: PipelineStepManifest, manifest: Manifest): string | undefined {
  const read = DECLARED_FROM_7.find((declared) => declared.module === step.module && declared.step === step.name);
  return read?.withReportVerb === true && !hasReportVerb(manifest) ? undefined : read?.key;
}

const neverRun: Step = async (ctx) => ok(ctx);

function failsReadOrder(pipeline: PipelineManifest, index: number, key: string): boolean {
  const steps: ResolvedStep[] = pipeline.steps.map((step, i) => ({
    name: step.name,
    fn: neverRun,
    description: { ...step.description, reads: i === index ? [`${key}?`] : [] },
  }));
  try {
    checkDataflow({ name: pipeline.name, steps }, [], false, false);
    return false;
  } catch (error) {
    if (isKestrelBootError(error) && error.code === "optional-read-order") return true;
    throw error;
  }
}

function registeredWriters(manifest: Manifest, key: string): boolean {
  return manifest.steps.some((step) => writesKey(step.description.writes, key));
}

/**
 * The steps that declare from 7.0.0 on the context key they read: `identity?` for `authz.require`, `revisions.record`,
 * `events.emit`, `mfa.startSetup`, `authn.deactivateUser`, `authn.endSessions` and the steps that compare the rights of
 * the caller or cut what it sees, such as `authn.createUser`, `token?` for `authn.changePassword`, each only from the
 * module that ships it, and those of `references-default` only with `reportVerb`. A pipeline in which the boot data-flow check refuses that read, because a
 * later step writes the key and no earlier one does, fails the 7.x boot with `optional-read-order` (error); a pipeline
 * that runs one while no registered step writes the key gets the boot warning `unwritten-optional-read` (warning). Both
 * are computed from the checked manifest, so they show before the update too, and are left to the author.
 */
export const identityReadOrderRule: Rule = {
  id: RULE_ID,
  since: "7.0.0",
  check(ctx) {
    const manifest = ctx.bootCheck.manifest;
    if (manifest === undefined) return [];
    const findings: Finding[] = [];
    const add = (
      pipeline: string,
      step: string,
      severity: Severity,
      message: string,
      suggestion: string,
      kind: string,
    ): void => {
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
        const key = keyRead(step, manifest);
        if (key === undefined) return;
        const writer = failsReadOrder(pipeline, i, key)
          ? pipeline.steps.slice(i + 1).find((later) => writesKey(later.description.writes, key))
          : undefined;
        if (writer !== undefined) {
          add(
            pipeline.name,
            step.spec,
            "error",
            `pipeline "${pipeline.name}" runs ${step.spec} before ${writer.spec}, which writes ${key}; from 7.0 on ${step.name} declares that it reads ${key}, and boot refuses the order with optional-read-order`,
            step.name === "authn.createUser" && writer.name === "authn.login"
              ? `run authn.createUserWithRoles:<role> in place of ${step.spec} in "${pipeline.name}", or sign the user in with a request of its own`
              : `move ${writer.spec} before ${step.spec} in "${pipeline.name}"`,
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
