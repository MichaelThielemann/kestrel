import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { isStatable, requirement, stated } from "@michaelthielemann/kestrel-contracts/helpers/live-when";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { AttachContext } from "@michaelthielemann/kestrel/defineModule";

/** Per type, the field conditions a document must meet to be live, and the HTTP pipelines that may read the type without them. */
export interface LiveWhenConfig {
  liveWhen: Record<string, Record<string, unknown>>;
  unfilteredPipelines: Record<string, string[]>;
}

const READ = /^content\.(get|list):/;
const SIGNED_IN = "authn.requireUser";

/** The problems of `liveWhen` and `unfilteredPipelines` against the content model: an unknown type or field, or a condition no step argument can state. */
export function liveWhenConfigProblems(
  model: ContentModel,
  config: LiveWhenConfig,
): { path: (string | number)[]; message: string }[] {
  const problems: { path: (string | number)[]; message: string }[] = [];
  for (const [type, conditions] of Object.entries(config.liveWhen)) {
    const definition = Object.hasOwn(model.types, type) ? model.types[type] : undefined;
    if (definition === undefined) {
      problems.push({ path: ["liveWhen", type], message: `the content model has no type "${type}"` });
      continue;
    }
    for (const [field, expected] of Object.entries(conditions)) {
      if (!Object.hasOwn(definition.fields, field))
        problems.push({ path: ["liveWhen", type, field], message: `"${type}" has no field "${field}"` });
      else if (!isStatable(expected))
        problems.push({
          path: ["liveWhen", type, field],
          message: `${JSON.stringify(expected)} is no condition a step argument can state: use a scalar, { eq }, { ne } or { in }`,
        });
    }
  }
  for (const type of Object.keys(config.unfilteredPipelines)) {
    if (!Object.hasOwn(model.types, type))
      problems.push({ path: ["unfilteredPipelines", type], message: `the content model has no type "${type}"` });
  }
  return problems;
}

/**
 * Boot errors for a pipeline an HTTP trigger reaches that runs `content.get` or `content.list` on a type of `liveWhen`
 * without the type's conditions in the step argument, unless `authn.requireUser` runs before the step or `unfilteredPipelines`
 * names the pipeline for the type; boot warnings for a type in `unfilteredPipelines` without a `liveWhen` entry and for a
 * name there that no HTTP trigger reaches.
 */
export function checkLiveWhenWiring(kestrel: AttachContext, config: LiveWhenConfig): void {
  const manifest = kestrel.describe();
  const http = new Set(manifest.triggers.http.map((trigger) => trigger.pipeline));
  const defined = new Set(manifest.pipelines.map((pipeline) => pipeline.name));
  for (const [type, names] of Object.entries(config.unfilteredPipelines)) {
    if (!Object.hasOwn(config.liveWhen, type))
      kestrel.warn?.({
        check: "unfiltered-pipeline-unknown",
        message: `unfilteredPipelines.${type} has no effect: liveWhen has no entry for "${type}", so no read of it is checked`,
        hint: `add the conditions of "${type}" to liveWhen, or remove the entry`,
      });
    for (const name of names) {
      if (!defined.has(name))
        kestrel.warn?.({
          check: "unfiltered-pipeline-unknown",
          message: `unfilteredPipelines.${type} names "${name}", which is not a pipeline, so the entry has no effect`,
          hint: "correct the name, or remove the entry",
        });
      else if (!http.has(name))
        kestrel.warn?.({
          check: "unfiltered-pipeline-unknown",
          pipeline: name,
          message: `unfilteredPipelines.${type} names "${name}", which no HTTP trigger reaches, so the entry has no effect`,
          hint: "remove the entry",
        });
    }
  }
  const problems: string[] = [];
  for (const pipeline of manifest.pipelines) {
    if (!http.has(pipeline.name)) continue;
    for (const step of pipeline.steps) {
      if (step.spec === SIGNED_IN) break;
      if (!READ.test(step.spec)) continue;
      const { target, raw } = parseStepArgument(step.spec.slice(step.spec.indexOf(":") + 1));
      const conditions = Object.hasOwn(config.liveWhen, target) ? config.liveWhen[target] : undefined;
      if (conditions === undefined || config.unfilteredPipelines[target]?.includes(pipeline.name) === true) continue;
      const missing = Object.entries(conditions).flatMap(([field, expected]) => {
        const actual = Object.hasOwn(raw, field) ? raw[field] : undefined;
        return actual !== undefined && stated(expected, actual) ? [] : [requirement(field, expected)];
      });
      if (missing.length > 0)
        problems.push(
          `pipeline "${pipeline.name}": ${step.spec} must carry ${missing.join("&")}, the liveWhen of "${target}", or it serves documents that are not live; list the pipeline in unfilteredPipelines.${target} if it may`,
        );
    }
  }
  if (problems.length > 0) throw new Error(`content/default: ${problems.join("; ")}`);
}
