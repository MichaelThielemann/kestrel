import { isContentWrite } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { Manifest, ModuleWarningInput, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { ExpandedWorkflow } from "./definitions.ts";

const GATED = new Set(["workflow.apply", "workflow.schedule", "workflow.unschedule"]);
const UNTRIGGERED = new Set([
  "workflow.applyScheduled",
  "workflow.emitDue",
  "workflow.emitMissed",
  "workflow.loadMissed",
]);
interface Raised {
  event: string;
  taker: string;
  unheard: (of: string) => string;
  otherFix: string;
}
const RAISES: Readonly<Record<string, Raised>> = {
  "workflow.emitDue": {
    event: "workflow.due",
    taker: "workflow.applyScheduled",
    unheard: (of) =>
      `no pipeline runs a planned transition${of}; only a module that subscribes with events.on hears the event`,
    otherFix: "",
  },
  "workflow.emitMissed": {
    event: "workflow.missed",
    taker: "workflow.loadMissed",
    unheard: (of) =>
      `only a module that subscribes with events.on hears of a missed schedule${of}, and it counts as reported`,
    otherFix: ", or remove workflow.emitMissed if no module subscribes",
  },
};
const ATOMIC = new Set(["workflow.apply", "workflow.applyScheduled"]);

function argumentOf(step: Pick<PipelineStepManifest, "spec">): string {
  const colon = step.spec.indexOf(":");
  return colon === -1 ? "" : step.spec.slice(colon + 1);
}

interface CommentClash {
  pipeline: string;
  required: boolean;
  taking: string;
  refusing: string;
  fix: string;
}

function byBody(steps: readonly PipelineStepManifest[]): PipelineStepManifest[][] {
  const runs: PipelineStepManifest[][] = [[]];
  for (const step of steps) {
    runs.at(-1)?.push(step);
    if (step.description?.writes.some((path) => /^body\b/.test(path)) === true) runs.push([]);
  }
  return runs;
}

function commentClashes(
  manifest: Pick<Manifest, "pipelines">,
  workflows: Readonly<Record<string, ExpandedWorkflow>>,
): CommentClash[] {
  return manifest.pipelines.flatMap(({ name: pipeline, steps }) =>
    byBody(steps).flatMap((run) => {
      const applied = run
        .filter((step) => step.name === "workflow.apply")
        .map((step) => {
          const { target, raw } = parseStepArgument(argumentOf(step));
          const transition = raw.transition ?? "";
          return {
            spec: step.spec,
            collection: target,
            transition,
            comment: workflows[target]?.definition.transitions[transition]?.comment,
          };
        });
      const taking =
        applied.find(({ comment }) => comment === "required") ?? applied.find(({ comment }) => comment === "optional");
      if (taking === undefined) return [];
      return applied
        .filter(({ comment }) => comment === "none")
        .map(({ spec, collection, transition }) => ({
          pipeline,
          required: taking.comment === "required",
          taking: taking.spec,
          refusing: spec,
          fix: `set comment to "optional" for "${transition}" in the workflow of "${collection}"`,
        }));
    }),
  );
}

/**
 * Why a booted instance would let the workflow be bypassed: a transition or schedule step without its permission
 * check or without the step that refuses a run without a user before it (`authn.requireUser`; without a route also `authn.identifyActor`), a transition outside an atomic group, a schedule runner reachable over HTTP or without `events@1`, or a content write of a workflow
 * collection without `workflow.guard` before it (in the same atomic group, when the write is in one). Content writes
 * are found from the manifest: a step of a module providing `content@1` that names the collection and is a write by
 * `isContentWrite`. A pipeline that runs a transition that needs a comment and one that takes none on the same body is
 * named too, since it refuses every request.
 */
export function bootProblems(
  manifest: Manifest,
  workflows: Readonly<Record<string, ExpandedWorkflow>>,
  hasEvents: boolean,
): string[] {
  const problems: string[] = [];
  const contentModules = new Set(
    manifest.modules.filter((module) => module.provides.includes("content@1")).map((module) => module.name),
  );
  const httpPipelines = new Set(manifest.triggers.http.map((route) => route.pipeline));

  for (const pipeline of manifest.pipelines) {
    const where = `workflow/default: pipeline "${pipeline.name}"`;
    pipeline.steps.forEach((step, index) => {
      const before = pipeline.steps.slice(0, index);
      if (GATED.has(step.name)) {
        const { target, raw } = parseStepArgument(argumentOf(step));
        const permission = workflows[target]?.definition.transitions[raw.transition ?? ""]?.permission;
        if (permission === undefined) return;
        const routed = httpPipelines.has(pipeline.name);
        if (!before.some(({ name }) => name === "authn.requireUser" || (!routed && name === "authn.identifyActor"))) {
          const onEvent = !routed && manifest.triggers.events.some((trigger) => trigger.pipeline === pipeline.name);
          problems.push(
            `${where} runs ${step.spec} without ${onEvent ? "authn.identifyActor" : "authn.requireUser"} before it`,
          );
        }
        if (!before.some((earlier) => earlier.spec === `authz.require:${permission}`))
          problems.push(`${where} runs ${step.spec} without authz.require:${permission} before it`);
      }
      const raised = RAISES[step.name];
      if (raised !== undefined && !hasEvents)
        problems.push(
          `${where} runs ${step.spec}, which raises ${raised.event} through events@1, and no module provides it`,
        );
      if (ATOMIC.has(step.name) && step.atomic === undefined)
        problems.push(
          `${where} runs ${step.spec} outside an atomic group; the stale check and the state write need one transaction`,
        );
      if (UNTRIGGERED.has(step.name) && httpPipelines.has(pipeline.name))
        problems.push(`${where} runs ${step.spec} and has an HTTP trigger; it may run only from a cron or an event`);
      if (!contentModules.has(step.module) || !isContentWrite(step.description)) return;
      const collection = parseStepArgument(argumentOf(step)).target;
      if (!Object.hasOwn(workflows, collection)) return;
      const guards = before.filter(
        (earlier) =>
          earlier.name === "workflow.guard" &&
          parseStepArgument(argumentOf(earlier)).target === collection &&
          (step.atomic === undefined || earlier.atomic === step.atomic),
      );
      const guard = guards.at(-1);
      if (guard === undefined) {
        problems.push(
          `${where} writes "${collection}" with ${step.spec} without workflow.guard:${collection} before it${step.atomic === undefined ? "" : " in the same atomic group"}`,
        );
        return;
      }
      const removing = step.name.endsWith(".removeTranslation");
      const marked = parseStepArgument(argumentOf(guard)).raw.write === "removeTranslation";
      if (removing && !marked)
        problems.push(
          `${where} removes a translation of "${collection}" with ${step.spec}; its guard must be workflow.guard:${collection}?write=removeTranslation`,
        );
      if (!removing && marked)
        problems.push(`${where} guards ${step.spec} with ${guard.spec}, which is only for a translation removal`);
    });
  }
  for (const { pipeline, required, taking, refusing, fix } of commentClashes(manifest, workflows)) {
    if (required)
      problems.push(
        `workflow/default: pipeline "${pipeline}" runs ${taking}, which needs a comment, and ${refusing}, which takes none, on the same body, so it refuses every request; ${fix}`,
      );
  }
  return problems;
}

/** Every pipeline that refuses a comment one of its transitions takes, because another one on the same body takes none, shaped for `kestrel.warn`. */
export function unevenComments(
  manifest: Pick<Manifest, "pipelines">,
  workflows: Readonly<Record<string, ExpandedWorkflow>>,
): ModuleWarningInput[] {
  return commentClashes(manifest, workflows)
    .filter(({ required }) => !required)
    .map(({ pipeline, taking, refusing, fix }) => ({
      check: "comment-taken-by-some",
      pipeline,
      message: `pipeline "${pipeline}" runs ${taking}, which takes a comment, and ${refusing}, which takes none, on the same body, so it refuses every request with a comment`,
      hint: fix,
    }));
}

/** The part of a booted manifest {@link wiredByHalves} reads. */
export type SchedulePipelines = Pick<Manifest, "triggers"> & {
  pipelines: ReadonlyArray<{ name: string; steps: ReadonlyArray<{ spec: string; name: string }> }>;
};

/** Whether a pipeline of the instance runs the step `name`. */
export function runsStep(manifest: Pick<SchedulePipelines, "pipelines">, name: string): boolean {
  return manifest.pipelines.some((pipeline) => pipeline.steps.some((step) => step.name === name));
}

/**
 * Every `workflow.schedule` outside an atomic group, shaped for `kestrel.warn`, where a module offers an atomic scope.
 * Planning stores the new plan and removes the earlier one in two writes.
 */
export function schedulesOutsideGroup({
  modules,
  pipelines,
}: Pick<Manifest, "modules" | "pipelines">): ModuleWarningInput[] {
  if (!modules.some(({ atomicScope }) => atomicScope)) return [];
  return pipelines.flatMap(({ name: pipeline, steps }) =>
    steps
      .filter(({ name, atomic }) => name === "workflow.schedule" && atomic === undefined)
      .map(({ spec }) => ({
        check: "schedule-outside-atomic-group",
        pipeline,
        message: `pipeline "${pipeline}" runs ${spec} outside an atomic group; when removing the earlier plan fails or two processes plan at once, both plans stay and the earlier time runs`,
        hint: `put ${spec} into an { atomic: [...] } group`,
      })),
  );
}

/**
 * Every pipeline a request starts that hands the history of an account to another one without `authn.requireAbsentUser`
 * in front, shaped for `kestrel.warn`: while the account exists, its owner can run a transition that a rule keeps from
 * the person who ran an earlier one.
 */
export function reassignsExisting({ pipelines, triggers }: SchedulePipelines): ModuleWarningInput[] {
  return pipelines.flatMap(({ name: pipeline, steps }) => {
    const at = steps.findIndex(({ name }) => name === "workflow.reassignActor");
    if (
      at === -1 ||
      steps.slice(0, at).some(({ name }) => name === "authn.requireAbsentUser") ||
      !triggers.http.some((route) => route.pipeline === pipeline)
    )
      return [];
    return [
      {
        check: "reassigns-existing-account",
        pipeline,
        message: `pipeline "${pipeline}" runs workflow.reassignActor on a request without authn.requireAbsentUser before it, so a caller can replace an account that still exists in the history, its own included, and then run a transition the workflow keeps from the person who ran an earlier one`,
        hint: "run authn.requireAbsentUser before workflow.reassignActor",
      },
    ];
  });
}

/**
 * Every schedule step whose other half is missing, shaped for `kestrel.warn`: one that raises an event no trigger
 * listens to, or that no triggered pipeline takes for a collection a pipeline plans for, and `workflow.loadMissed`
 * without a pipeline that raises what it waits for. A triggered pipeline without the step that takes the event for one
 * collection counts as one that takes it for all.
 */
export function wiredByHalves(manifest: SchedulePipelines): ModuleWarningInput[] {
  const reported = runsStep(manifest, "workflow.emitMissed");
  const targetsOf = (steps: SchedulePipelines["pipelines"][number]["steps"], name: string) =>
    steps.filter((step) => step.name === name).map((step) => parseStepArgument(argumentOf(step)).target);
  const planned = new Set(manifest.pipelines.flatMap(({ steps }) => targetsOf(steps, "workflow.schedule")));
  const gaps = ({ event, taker, unheard, otherFix }: Raised): Array<{ gap: string; hint: string }> => {
    const add = `add a trigger on ${event} to a pipeline that runs ${taker}`;
    const triggered = new Set(
      manifest.triggers.events.filter((trigger) => trigger.event === event).map(({ pipeline }) => pipeline),
    );
    if (triggered.size === 0)
      return [{ gap: `no trigger listens to ${event}, so ${unheard("")}`, hint: `${add}:<collection>${otherFix}` }];
    const taken = manifest.pipelines
      .filter(({ name }) => triggered.has(name))
      .map(({ steps }) => targetsOf(steps, taker));
    if (taken.some((targets) => targets.length === 0)) return [];
    const missing = [...planned].filter((collection) => !taken.flat().includes(collection));
    return missing.map((collection) => ({
      gap: `no trigger on ${event} runs ${taker}:${collection}, so ${unheard(` of "${collection}"`)}`,
      hint: `${add}:${collection}`,
    }));
  };
  return manifest.pipelines.flatMap(({ name: pipeline, steps }) =>
    steps.flatMap(({ name, spec }) => {
      const raised = RAISES[name];
      const runs = `pipeline "${pipeline}" runs ${spec}, but`;
      if (raised !== undefined)
        return gaps(raised).map(({ gap, hint }) => ({
          check: "schedule-event-without-trigger",
          pipeline,
          message: `${runs} ${gap}`,
          hint,
        }));
      if (name !== "workflow.loadMissed" || reported) return [];
      return [
        {
          check: "missed-schedules-not-reported",
          pipeline,
          message: `${runs} no pipeline runs workflow.emitMissed, so no missed schedule reaches it`,
          hint: "add workflow.emitMissed behind workflow.emitDue in the cron pipeline",
        },
      ];
    }),
  );
}
