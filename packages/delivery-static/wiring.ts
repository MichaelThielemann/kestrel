import type { AttachContext } from "@michaelthielemann/kestrel/defineModule";
import { DATA_STALE, INDEXES_STALE, LLMS_STALE, OUTPUT_STALE, SEARCH_STALE } from "./constants.ts";

/** Which exports are turned on, and so need a pipeline. */
export interface Wired {
  llmsFull: boolean;
  search: boolean;
  dataCollections?: readonly string[];
}

/** Throws when a collection in `data.collections` has no triggered pipeline that runs `delivery.markDependents:<type>`. */
export function checkDataWiring(kestrel: AttachContext, collections: readonly string[]): void {
  if (collections.length === 0) return;
  const { pipelines, triggers } = kestrel.describe();
  const started = new Set([...triggers.events, ...triggers.http].map((trigger) => trigger.pipeline));
  const run = new Set(pipelines.filter(({ name }) => started.has(name)).flatMap(({ steps }) => steps.map(({ spec }) => spec)));
  const silent = collections.filter((type) => !run.has(`delivery.markDependents:${type}`));
  if (silent.length === 0) return;
  throw new Error(`delivery/static: data.collections lists ${silent.join(", ")}, but no trigger runs a pipeline with ${silent.map((type) => `delivery.markDependents:${type}`).join(", ")}, so an entry that is withdrawn or changed would stay in the data files as it was; run the step on every event that changes such an entry`);
}

/** Throws when a step that `dependencies.render: "events"` relies on is not wired, and warns when nothing asks for an index export. */
export function checkEventsWiring(kestrel: AttachContext, { llmsFull, search, dataCollections = [] }: Wired): void {
  const manifest = kestrel.describe();
  const stepsOf = new Map(manifest.pipelines.map((p) => [p.name, p.steps.map((s) => s.name)]));
  const subscribed = (event: string, step: string): boolean => manifest.triggers.events.some((t) => t.event === event && (stepsOf.get(t.pipeline) ?? []).includes(step));
  const required: Array<[string, string]> = [
    [OUTPUT_STALE, "delivery.republishOutput"],
    [INDEXES_STALE, "delivery.exportIndexes"],
    ...(llmsFull ? [[LLMS_STALE, "delivery.exportLlmsFull"] satisfies [string, string]] : []),
    ...(search ? [[SEARCH_STALE, "delivery.exportSearchIndex"] satisfies [string, string]] : []),
    ...(dataCollections.length > 0 ? [[DATA_STALE, "delivery.exportData"] satisfies [string, string]] : []),
  ];
  for (const [event, step] of required) if (!subscribed(event, step)) throw new Error(`delivery/static: dependencies.render "events" needs a trigger that runs a pipeline with ${step} on "${event}"`);
  const hook = manifest.modules.find((m) => m.eventHook);
  const answersOnlyRequests = (pipeline: string): boolean => {
    const { http, crons, events } = manifest.triggers;
    const own = events.filter((t) => t.pipeline === pipeline);
    return own.length > 0 && own.every((t) => t.event === INDEXES_STALE) && ![...http, ...crons].some((t) => t.pipeline === pipeline);
  };
  if (![...stepsOf].some(([name, steps]) => steps.includes("delivery.requestIndexes") || steps.includes("delivery.resumeStale") || (steps.includes("delivery.exportIndexes") && !answersOnlyRequests(name)))) {
    kestrel.warn?.({ check: "index-exports", message: 'dependencies.render is "events" but no pipeline runs delivery.requestIndexes or delivery.resumeStale, or delivery.exportIndexes on a trigger of its own, so nothing asks for an index export: a page that was withdrawn, a changed unlistedPaths and a turned on search do not reach sitemap.xml, the llms files and the search index, nor a changed data option the data files. Run delivery.requestIndexes after every publish and unpublish and in the pipeline that runs delivery.checkBuild at boot, and delivery.resumeStale on a cron' });
  }
  if (hook?.name === "events/direct") throw new Error('delivery/static: dependencies.render "events" would run every re-render inside the request that marked it under events/direct; use "background" or the queue');
}
