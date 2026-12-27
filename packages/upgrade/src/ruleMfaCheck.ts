import { pipelineSteps } from "@michaelthielemann/kestrel/definePipeline";
import { insertPipelineStep } from "./edits.ts";
import type { Rule } from "./plugin.ts";
import type { Edit, Finding } from "./report.ts";
import { fileForPipeline, finding, hasModule, upgradingDocs } from "./ruleHelpers.ts";

const RULE_ID = "pipelines/mfa-check";

/** With mfa-totp, every pipeline that runs `authn.login` must run `mfa.check` right after it; mfa-totp refuses to boot any other. */
export const mfaCheckRule: Rule = {
  id: RULE_ID,
  since: "7.0.0",
  check(ctx) {
    if (!hasModule(ctx, "mfa-totp")) return [];
    const findings: Finding[] = [];
    for (const def of ctx.project.input.pipelines) {
      const steps = pipelineSteps(def.steps);
      const login = steps.findIndex((step, i) => step === "authn.login" && steps[i + 1] !== "mfa.check");
      if (login === -1) continue;
      const file = fileForPipeline(ctx, def.name);
      const source = file === undefined ? undefined : ctx.readFile(file);
      const edits: Edit[] = [];
      const placed = steps.includes("mfa.check");
      if (
        !placed &&
        steps.filter((step) => step === "authn.login").length === 1 &&
        file !== undefined &&
        source !== undefined
      ) {
        const edit = insertPipelineStep(file, source, {
          pipelineName: def.name,
          anchorStep: "authn.login",
          position: "after",
          newStep: "mfa.check",
          ...(ctx.locateSteps === undefined ? {} : { locateSteps: ctx.locateSteps }),
        });
        if (edit) edits.push(edit);
      }
      findings.push(
        finding(
          `${RULE_ID}:${def.name}`,
          RULE_ID,
          `pipeline "${def.name}" runs authn.login without mfa.check right after it; mfa-totp refuses to boot such a pipeline, since a sign-in through it would open a session with the password alone`,
          placed ? "move mfa.check up to directly after authn.login" : "insert mfa.check directly after authn.login",
          file === undefined ? { pipeline: def.name } : { pipeline: def.name, file },
          edits,
          upgradingDocs("pipelines-mfa-check"),
        ),
      );
    }
    return findings;
  },
};
