import { isContentWrite } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { Manifest, ModuleWarningInput, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { ExpandedWorkflow } from "./definitions.ts";

const GATED = new Set(["workflow.apply", "workflow.schedule", "workflow.unschedule"]);
const UNTRIGGERED = new Set(["workflow.applyScheduled", "workflow.emitDue", "workflow.emitMissed", "workflow.loadMissed"]);
const RAISES: Readonly<Record<string, { event: string; unheard: string }>> = {
  "workflow.emitDue": { event: "workflow.due", unheard: "no planned transition runs; add a trigger on workflow.due to a pipeline that runs workflow.applyScheduled:<collection>" },
  "workflow.emitMissed": { event: "workflow.missed", unheard: "nobody is told of a missed schedule and it is not reported later; add a trigger on workflow.missed to a pipeline that runs workflow.loadMissed:<collection>, or remove workflow.emitMissed" },
};
const ATOMIC = new Set(["workflow.apply", "workflow.applyScheduled"]);

function argumentOf(step: PipelineStepManifest): string {
  const colon = step.spec.indexOf(":");
  return colon === -1 ? "" : step.spec.slice(colon + 1);
}

/**
 * Why a booted instance would let the workflow be bypassed: a transition or schedule step without its permission
 * check, a transition outside an atomic group, a schedule runner reachable over HTTP or without `events@1`, or a content write of a workflow
 * collection without `workflow.guard` before it (in the same atomic group, when the write is in one). Content writes
 * are found from the manifest: a step of a module providing `content@1` that names the collection and is a write by
 * `isContentWrite`.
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
      const raised = RAISES[step.name];
      if (raised !== undefined && !hasEvents) problems.push(`${where} runs ${step.spec}, which raises ${raised.event} through events@1, and no module provides it`);
      if (ATOMIC.has(step.name) && step.atomic === undefined) problems.push(`${where} runs ${step.spec} outside an atomic group; the stale check and the state write need one transaction`);
      if (UNTRIGGERED.has(step.name) && httpPipelines.has(pipeline.name)) problems.push(`${where} runs ${step.spec} and has an HTTP trigger; it may run only from a cron or an event`);
      if (!contentModules.has(step.module) || !isContentWrite(step.description)) return;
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

/** The part of a booted manifest {@link wiredByHalves} reads. */
export type SchedulePipelines = Pick<Manifest, "triggers"> & { pipelines: ReadonlyArray<{ name: string; steps: ReadonlyArray<{ spec: string; name: string }> }> };

/** Whether a pipeline of the instance runs the step `name`. */
export function runsStep(manifest: Pick<SchedulePipelines, "pipelines">, name: string): boolean {
  return manifest.pipelines.some((pipeline) => pipeline.steps.some((step) => step.name === name));
}

/**
 * Every schedule step whose other half is missing, shaped for `kestrel.warn`: one that raises an event no trigger
 * listens to, and `workflow.loadMissed` without a pipeline that raises what it waits for.
 */
export function wiredByHalves(manifest: SchedulePipelines): ModuleWarningInput[] {
  const heard = new Set(manifest.triggers.events.map(({ event }) => event));
  const reported = runsStep(manifest, "workflow.emitMissed");
  return manifest.pipelines.flatMap(({ name: pipeline, steps }) =>
    steps.flatMap(({ name, spec }) => {
      const runs = `pipeline "${pipeline}" runs ${spec}, but`;
      const raised = RAISES[name];
      if (raised !== undefined && !heard.has(raised.event)) return [{ check: "schedule-event-without-trigger", pipeline, message: `${runs} no trigger listens to ${raised.event}, so ${raised.unheard}` }];
      if (name !== "workflow.loadMissed" || reported) return [];
      return [{ check: "missed-schedules-not-reported", pipeline, message: `${runs} no pipeline runs workflow.emitMissed, so no missed schedule reaches it; add workflow.emitMissed behind workflow.emitDue in the cron pipeline` }];
    }),
  );
}
