import { isContentWrite } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { Manifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import type { ExpandedWorkflow } from "./definitions.ts";

const GATED = new Set(["workflow.apply", "workflow.schedule", "workflow.unschedule"]);
const UNTRIGGERED = new Set(["workflow.applyScheduled", "workflow.emitDue"]);
const ATOMIC = new Set(["workflow.apply", "workflow.applyScheduled"]);

function storesDocument(description: StepDescription): boolean {
  if (description.effect !== undefined && description.effect !== "write") return false;
  return isContentWrite(description);
}

function argumentOf(step: PipelineStepManifest): string {
  const colon = step.spec.indexOf(":");
  return colon === -1 ? "" : step.spec.slice(colon + 1);
}

/**
 * Why a booted instance would let the workflow be bypassed: a transition or schedule step without its permission
 * check, a transition outside an atomic group, a schedule runner reachable over HTTP or without `events@1`, or a content write of a workflow
 * collection without `workflow.guard` before it (in the same atomic group, when the write is in one). Content writes
 * are found from the manifest: a step of a module providing `content@1` that names the collection, declares no `effect`
 * other than `write`, and is a write by `isContentWrite`.
 */
export function bootProblems(manifest: Manifest, workflows: Readonly<Record<string, ExpandedWorkflow>>, hasEvents: boolean): string[] {
  const problems: string[] = [];
  const contentModules = new Set(manifest.modules.filter((module) => module.provides.includes("content@1")).map((module) => module.name));
  const httpPipelines = new Set(manifest.triggers.http.map((route) => route.pipeline));

  for (const pipeline of manifest.pipelines) {
    const where = `workflow/default: pipeline "${pipeline.name}"`;
    pipeline.steps.forEach((step, index) => {
      const before = pipeline.steps.slice(0, index);
      if (GATED.has(step.name)) {
        const { target, raw } = parseStepArgument(argumentOf(step));
        const permission = workflows[target]?.definition.transitions[raw.transition ?? ""]?.permission;
        if (permission === undefined) return;
        if (!before.some((earlier) => earlier.name === "authn.requireUser")) problems.push(`${where} runs ${step.spec} without authn.requireUser before it`);
        if (!before.some((earlier) => earlier.spec === `authz.require:${permission}`)) problems.push(`${where} runs ${step.spec} without authz.require:${permission} before it`);
      }
      if (step.name === "workflow.emitDue" && !hasEvents) problems.push(`${where} runs ${step.spec}, which raises workflow.due through events@1, and no module provides it`);
      if (ATOMIC.has(step.name) && step.atomic === undefined) problems.push(`${where} runs ${step.spec} outside an atomic group; the stale check and the state write need one transaction`);
      if (UNTRIGGERED.has(step.name) && httpPipelines.has(pipeline.name)) problems.push(`${where} runs ${step.spec} and has an HTTP trigger; it may run only from a cron or an event`);
      if (!contentModules.has(step.module) || !storesDocument(step.description)) return;
      const collection = parseStepArgument(argumentOf(step)).target;
      if (!Object.hasOwn(workflows, collection)) return;
      const guards = before.filter((earlier) => earlier.name === "workflow.guard" && parseStepArgument(argumentOf(earlier)).target === collection && (step.atomic === undefined || earlier.atomic === step.atomic));
      const guard = guards.at(-1);
      if (guard === undefined) {
        problems.push(`${where} writes "${collection}" with ${step.spec} without workflow.guard:${collection} before it${step.atomic === undefined ? "" : " in the same atomic group"}`);
        return;
      }
      const removing = step.name.endsWith(".removeTranslation");
      const marked = parseStepArgument(argumentOf(guard)).raw.write === "removeTranslation";
      if (removing && !marked) problems.push(`${where} removes a translation of "${collection}" with ${step.spec}; its guard must be workflow.guard:${collection}?write=removeTranslation`);
      if (!removing && marked) problems.push(`${where} guards ${step.spec} with ${guard.spec}, which is only for a translation removal`);
    });
  }
  return problems;
}
