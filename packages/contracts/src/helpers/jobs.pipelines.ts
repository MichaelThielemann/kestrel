import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";

/** One entry of a pipeline's step list: a step spec, or an atomic group of them. */
export type StepEntry = string | { readonly atomic: readonly string[] };

/** A pipeline by its name and its step list. */
export interface StepList {
  name: string;
  steps: readonly StepEntry[];
}

/** The part of a booted manifest {@link manifestPipelines} reads. */
export interface BootedPipelines {
  pipelines: ReadonlyArray<{ name: string; steps: ReadonlyArray<{ spec: string; atomic?: number | undefined }> }>;
}

/** The part of a booted manifest {@link compareWithBooted} reads. */
export interface BootedServer extends BootedPipelines {
  triggers: {
    http: ReadonlyArray<{ method: string; path: string; pipeline: string }>;
    events: ReadonlyArray<{ event: string; pipeline: string }>;
    crons: ReadonlyArray<{ expression: string; pipeline: string }>;
  };
}

/** The steps that identify the user of a request; a pipeline derived for the entries of a job runs `authn.identifyActor` in their place. */
export const IDENTIFYING_STEPS: ReadonlySet<string> = new Set(["authn.requireUser", "authn.identifyUser"]);

const REQUEST_BOUND = new Set(["token", "headers", "ip"]);

/** The name of a step spec, without its argument. */
export function stepNameOf(spec: string): string {
  return spec.split(/[:?]/, 1)[0] ?? spec;
}

/** The argument of a step spec without what follows a `?`; `undefined` for a step without one. */
export function stepTargetOf(spec: string): string | undefined {
  const colon = spec.indexOf(":");
  if (colon < 0) return undefined;
  const rest = spec.slice(colon + 1);
  const query = rest.indexOf("?");
  return query < 0 ? rest : rest.slice(0, query);
}

/** The entries of a pipeline with each step replaced by the steps `map` answers for it; an atomic group left without any goes away. */
export function mapSteps(entries: readonly StepEntry[], map: (spec: string) => readonly string[]): StepEntry[] {
  return entries.flatMap((entry): StepEntry[] => {
    if (typeof entry === "string") return [...map(entry)];
    const atomic = entry.atomic.flatMap(map);
    return atomic.length > 0 ? [{ atomic }] : [];
  });
}

/** The module a step name belongs to, from module definitions or manifests and the step names they register. */
export function moduleOfSteps(
  modules: ReadonlyArray<{ name: string; steps: readonly string[] }>,
): (name: string) => string | undefined {
  const owners = new Map(modules.flatMap((module) => module.steps.map((step) => [step, module.name] as const)));
  return (name) => owners.get(name);
}

/** The steps that read the token, the headers or the address of a request, which the run of an event does not have, each with the first such path it reads. */
export function requestBoundSteps(
  steps: readonly StepEntry[],
  describe: (spec: string) => StepDescription | undefined,
): Array<{ step: string; path: string }> {
  return steps
    .flatMap((entry) => (typeof entry === "string" ? [entry] : [...entry.atomic]))
    .flatMap((step) => {
      const path = describe(step)?.reads.find((read) =>
        REQUEST_BOUND.has(read.replace(/\?$/, "").split(".", 1)[0] ?? read),
      );
      return path === undefined ? [] : [{ step, path }];
    });
}

/** The pipelines of a booted manifest as definitions, with their atomic groups. */
export function manifestPipelines(manifest: BootedPipelines): StepList[] {
  return manifest.pipelines.map((pipeline) => {
    const steps: StepEntry[] = [];
    let group: { ordinal: number; atomic: string[] } | null = null;
    for (const step of pipeline.steps) {
      if (step.atomic === undefined) {
        group = null;
        steps.push(step.spec);
      } else if (group !== null && group.ordinal === step.atomic) {
        group.atomic.push(step.spec);
      } else {
        group = { ordinal: step.atomic, atomic: [step.spec] };
        steps.push(group);
      }
    }
    return {
      name: pipeline.name,
      steps: steps.map((entry) => (typeof entry === "string" ? entry : { atomic: [...entry.atomic] })),
    };
  });
}

/** A derived pipeline that differs from what the server boots; the message goes on from the pipeline's name. */
export interface PipelineProblem {
  pipeline: string;
  message: string;
}

/** Pipelines derived from booted ones, and the event that runs each. */
export interface DerivedPipelines {
  pipelines: readonly StepList[];
  triggers: ReadonlyArray<{ event: string; pipeline: string }>;
}

/**
 * Compares derived pipelines with the ones the server booted and names every difference: a missing or different
 * pipeline, a missing event trigger, and an HTTP or cron trigger on a derived pipeline. `source` names the pipeline they
 * are derived from and `derive` the function that derives them.
 */
export function compareWithBooted(
  manifest: BootedServer,
  derived: DerivedPipelines,
  { source, derive }: { source: string; derive: string },
): PipelineProblem[] {
  const problems: PipelineProblem[] = [];
  const booted = new Map(manifestPipelines(manifest).map((pipeline) => [pipeline.name, pipeline]));
  for (const pipeline of derived.pipelines) {
    const found = booted.get(pipeline.name);
    if (found === undefined)
      problems.push({ pipeline: pipeline.name, message: `is not booted; derive it from the ${source} with ${derive}` });
    else if (JSON.stringify(found.steps) !== JSON.stringify(pipeline.steps))
      problems.push({
        pipeline: pipeline.name,
        message: `differs from its ${source}: booted ${JSON.stringify(found.steps)}, derived ${JSON.stringify(pipeline.steps)}`,
      });
  }
  for (const trigger of derived.triggers) {
    if (!manifest.triggers.events.some((event) => event.event === trigger.event && event.pipeline === trigger.pipeline))
      problems.push({ pipeline: trigger.pipeline, message: `has no event trigger for ${trigger.event}` });
  }
  const names = new Set(derived.pipelines.map((pipeline) => pipeline.name));
  for (const route of manifest.triggers.http)
    if (names.has(route.pipeline))
      problems.push({
        pipeline: route.pipeline,
        message: `must not have an HTTP trigger (${route.method} ${route.path})`,
      });
  for (const cron of manifest.triggers.crons)
    if (names.has(cron.pipeline))
      problems.push({ pipeline: cron.pipeline, message: `must not have a cron trigger (${cron.expression})` });
  return problems;
}
