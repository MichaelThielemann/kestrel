import { contentChangeOf } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { AttachContext } from "@michaelthielemann/kestrel/defineModule";
import { MEDIA_TYPE } from "./datamedia.ts";
import { DATA_STALE, INDEXES_STALE, LLMS_STALE, OUTPUT_STALE, PATHS_CHANGED, SEARCH_STALE } from "./constants.ts";

/** Which exports are turned on, and so need a pipeline. */
export interface Wired {
  llmsFull: boolean;
  search: boolean;
  dataCollections?: readonly string[];
  /** Per collection the fields that name files of the media library, as a message shows them. */
  dataMedia?: readonly string[] | undefined;
}

const TRANSITIONS = new Set(["workflow.apply", "workflow.applyScheduled"]);

/**
 * Throws when a pipeline with a trigger stores or removes an entry of a collection in `data.collections`, or one of
 * its translations, and no `delivery.markDependents:<type>` follows: neither in the pipeline itself nor in one that an
 * event it raises afterwards triggers. The steps of a `content@1` provider and the workflow transitions count.
 *
 * With files of the media library in the data files it also throws when no trigger runs `delivery.markDependents:media`,
 * and warns when none runs `delivery.resumeStale`. Which steps change such a file is not known here.
 */
export function checkDataWiring(
  kestrel: AttachContext,
  { dataCollections: collections = [], dataMedia = [] }: Pick<Wired, "dataCollections" | "dataMedia">,
): void {
  if (collections.length === 0) return;
  const { modules, pipelines, triggers } = kestrel.describe();
  const contentModules = new Set(
    modules.filter((module) => module.provides.includes("content@1")).map((module) => module.name),
  );
  const targetOf = (spec: string): string => parseStepArgument(spec.slice(spec.indexOf(":") + 1)).target;
  const marksIn = (steps: ReadonlyArray<{ spec: string }>, type: string): boolean =>
    steps.some(({ spec }) => spec === `delivery.markDependents:${type}`);
  const marking = (type: string): Set<string> =>
    new Set(pipelines.filter(({ steps }) => marksIn(steps, type)).map(({ name }) => name));
  const started = new Set([...triggers.events, ...triggers.http, ...triggers.crons].map((trigger) => trigger.pipeline));

  const silent = collections.filter((type) => ![...marking(type)].some((name) => started.has(name)));
  if (silent.length > 0) {
    throw new Error(
      `delivery/static: data.collections lists ${silent.join(", ")}, but no trigger runs a pipeline with ${silent.map((type) => `delivery.markDependents:${type}`).join(", ")}, so an entry that is withdrawn or changed would stay in the data files as it was; run the step on every event that changes such an entry`,
    );
  }

  if (dataMedia.length > 0) {
    const named = `data.collections names files of the media library (${dataMedia.join("; ")})`;
    if (![...marking(MEDIA_TYPE)].some((name) => started.has(name))) {
      throw new Error(
        `delivery/static: ${named}, but no trigger runs a pipeline with delivery.markDependents:${MEDIA_TYPE}, so a file that goes into the trash or gets another text would stay in the data files as it was; run the step on every event that changes a file or its sizes, such as media.updated, media.deleted, media.trashed, media.restored and images.variantsChanged`,
      );
    }
    if (
      !pipelines.some(
        ({ name, steps }) => started.has(name) && steps.some((step) => step.name === "delivery.resumeStale"),
      )
    ) {
      kestrel.warn?.({
        check: "data-media-recovery",
        message: `${named}, but no trigger runs a pipeline with delivery.resumeStale, so a change whose event is lost stays out of the data files until the next export`,
        hint: "run delivery.resumeStale on a cron, such as */5 * * * *",
      });
    }
  }

  const problems: string[] = [];
  for (const type of collections) {
    const marks = marking(type);
    const heard = new Set(triggers.events.filter(({ pipeline }) => marks.has(pipeline)).map(({ event }) => event));
    const missed = pipelines
      .filter(({ name }) => started.has(name))
      .flatMap(({ name, steps }) =>
        steps.flatMap((step, index) => {
          if (
            targetOf(step.spec) !== type ||
            (contentChangeOf(step, contentModules) === undefined && !TRANSITIONS.has(step.name))
          )
            return [];
          const after = steps.slice(index + 1);
          const raised = after.filter((other) => other.name === "events.emit").map((other) => targetOf(other.spec));
          if (marksIn(after, type) || raised.some((event) => heard.has(event))) return [];
          return [
            `${step.spec} in the pipeline ${name}, which raises ${raised.length === 0 ? "no event" : raised.join(", ")}`,
          ];
        }),
      );
    if (missed.length > 0)
      problems.push(
        `data.collections lists ${type}, but nothing runs delivery.markDependents:${type} after these changes: ${missed.join("; ")}`,
      );
  }
  if (problems.length > 0)
    throw new Error(
      `delivery/static: ${problems.join(". ")}. An entry they withdraw or change would stay in the data files until the next recovery pass; raise an event after each change and trigger a pipeline with the step on it`,
    );
}

/**
 * Whether a pipeline stores what a step after `delivery.deliveredPaths` answers. Throws when no trigger runs one of
 * these on `delivery.pathsChanged`: what such a step leaves out, because the delivery does not serve it yet, would stay
 * out after the render.
 */
export function checkPathsWiring(kestrel: AttachContext): boolean {
  const { pipelines, triggers } = kestrel.describe();
  const storing = pipelines.filter(({ steps }) => {
    const asked = steps.findIndex(({ name }) => name === "delivery.deliveredPaths");
    return (
      asked !== -1 &&
      steps
        .slice(asked + 1)
        .some(
          ({ description }) =>
            description.effect === "write" &&
            description.reads.some((read) => read.replace(/\?$/, "") === "deliveredPaths"),
        )
    );
  });
  if (storing.length === 0) return false;
  const names = storing.map(({ name }) => name);
  const triggered = [
    ...new Set(triggers.events.filter(({ event }) => event === PATHS_CHANGED).map(({ pipeline }) => pipeline)),
  ];
  if (triggered.some((name) => names.includes(name))) return true;
  const effect = "so what the stored list leaves out while a page is not delivered would stay out once it is";
  if (triggered.length > 0)
    throw new Error(
      `delivery/static: the trigger on "${PATHS_CHANGED}" runs ${triggered.join(", ")}, which stores no list after delivery.deliveredPaths, ${effect}; put delivery.deliveredPaths in front of the step in ${triggered.join(", ")} that writes the list, or trigger ${names.join(" or ")}`,
    );
  throw new Error(
    `delivery/static: delivery.deliveredPaths runs in ${names.join(", ")}, but no trigger runs ${names.length === 1 ? "it" : "one of them"} on "${PATHS_CHANGED}", ${effect}; add the trigger { event: "${PATHS_CHANGED}", pipeline: "refreshRedirects" }, or name the pipeline of yours that writes the list`,
  );
}

/** Throws when a step that `dependencies.render: "events"` relies on is not wired, and warns when nothing asks for an index export. */
export function checkEventsWiring(kestrel: AttachContext, { llmsFull, search, dataCollections = [] }: Wired): void {
  const manifest = kestrel.describe();
  const stepsOf = new Map(manifest.pipelines.map((p) => [p.name, p.steps.map((s) => s.name)]));
  const subscribed = (event: string, step: string): boolean =>
    manifest.triggers.events.some((t) => t.event === event && (stepsOf.get(t.pipeline) ?? []).includes(step));
  const required: Array<[string, string]> = [
    [OUTPUT_STALE, "delivery.republishOutput"],
    [INDEXES_STALE, "delivery.exportIndexes"],
    ...(llmsFull ? [[LLMS_STALE, "delivery.exportLlmsFull"] satisfies [string, string]] : []),
    ...(search ? [[SEARCH_STALE, "delivery.exportSearchIndex"] satisfies [string, string]] : []),
    ...(dataCollections.length > 0 ? [[DATA_STALE, "delivery.exportData"] satisfies [string, string]] : []),
  ];
  for (const [event, step] of required)
    if (!subscribed(event, step))
      throw new Error(
        `delivery/static: dependencies.render "events" needs a trigger that runs a pipeline with ${step} on "${event}"`,
      );
  const hook = manifest.modules.find((m) => m.eventHook);
  const answersOnlyRequests = (pipeline: string): boolean => {
    const { http, crons, events } = manifest.triggers;
    const own = events.filter((t) => t.pipeline === pipeline);
    return (
      own.length > 0 &&
      own.every((t) => t.event === INDEXES_STALE) &&
      ![...http, ...crons].some((t) => t.pipeline === pipeline)
    );
  };
  if (
    ![...stepsOf].some(
      ([name, steps]) =>
        steps.includes("delivery.requestIndexes") ||
        steps.includes("delivery.resumeStale") ||
        (steps.includes("delivery.exportIndexes") && !answersOnlyRequests(name)),
    )
  ) {
    kestrel.warn?.({
      check: "index-exports",
      message:
        'dependencies.render is "events" but no pipeline runs delivery.requestIndexes or delivery.resumeStale, or delivery.exportIndexes on a trigger of its own, so nothing asks for an index export: a page that was withdrawn, a changed unlistedPaths and a turned on search do not reach sitemap.xml, the llms files and the search index, nor a changed data option the data files',
      hint: "run delivery.requestIndexes after every publish and unpublish and in the pipeline that runs delivery.checkBuild at boot, and delivery.resumeStale on a cron",
    });
  }
  if (hook?.name === "events/direct")
    throw new Error(
      'delivery/static: dependencies.render "events" would run every re-render inside the request that marked it under events/direct; use "background" or the queue',
    );
}
