import type { Manifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import {
  isAtomicGroup,
  pipelineSteps,
  type PipelineDefinition,
  type PipelineEntry,
} from "@michaelthielemann/kestrel/definePipeline";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { WorkflowDefinition } from "@michaelthielemann/kestrel-contracts/workflow";
import {
  compareWithBooted,
  IDENTIFYING_STEPS,
  manifestPipelines,
  mapSteps,
  requestBoundSteps,
  stepNameOf,
  stepTargetOf,
  type PipelineProblem,
} from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";

/** What the action does with an entry: it changes or deletes a document of a collection, restores one or a translation of one from the trash, or deletes or moves a medium. */
export type BulkKind = "change" | "delete" | "restore" | "restoreTranslation" | "deleteMedia" | "moveMedia";

/** One bulk action: its pipeline, the pipeline of the single entry it mirrors, what it does, for documents the collection, and the steps something else makes up for. */
export interface BulkRoute {
  /** The name of the pipeline each entry runs, starting with `bulk`. */
  pipeline: string;
  /** The pipeline it is derived from, as the server boots it for one entry. */
  source: string;
  kind: BulkKind;
  collection?: string | undefined;
  /** For a restore the `pipeline` of the route of kind `restoreTranslation` that brings the translations of each document back behind it, one run each; without it they stay in the trash as entries of their own. */
  translations?: string | undefined;
  /**
   * The steps behind the change, written as in `source`, whose loss changes nothing because something else makes up for
   * them, such as `events.relay` with `events-queue`, whose worker delivers what the relay did not. An entry whose run was
   * lost behind the change is done when every step that may not have run is one of them. The boot refuses a step that
   * the pipeline does not run behind the change, and every `events.emit`, since nothing raises a lost event.
   */
  madeUpFor?: readonly string[] | undefined;
}

/** The pipelines and event triggers {@link deriveBulkPipelines} derives. */
export interface DerivedBulk {
  pipelines: PipelineDefinition[];
  triggers: Array<{ event: string; pipeline: string }>;
  /** Every route no pipeline can be derived for; the message goes on from the pipeline's name. A composition with any of them must not boot. */
  refused: PipelineProblem[];
}

/** What {@link deriveBulkPipelines} knows of the booted steps: the description of a step spec. */
export interface DeriveLookup {
  describe?: (spec: string) => StepDescription | undefined;
}

/** The kinds whose entries are documents of a content collection. */
export const DOCUMENT_KINDS: readonly BulkKind[] = ["change", "delete", "restore", "restoreTranslation"];

/** The kinds whose entries are entries of the trash of a content collection. */
export const RESTORE_KINDS: readonly BulkKind[] = ["restore", "restoreTranslation"];

/** The step that records the write of an entry, and for a medium that its event was raised. */
export const RECORD_WRITE = "bulk.recordWrite";
/** {@link RECORD_WRITE} behind a step that may correct a value: it keeps those corrections with the job as well. */
export const RECORD_CORRECTED = "bulk.recordCorrectedWrite";
/** The step that records the write of an entry from the trash, with the document it belongs to and the translations left. */
export const RECORD_RESTORE = "bulk.recordRestore";
const CONTENT_WRITES: ReadonlySet<string> = new Set(["content.update", "content.set"]);
/** The step that refuses to bring a translation back over content somebody wrote in its language. */
export const EXPECT_UNTRANSLATED = "bulk.expectUntranslated";
const EMIT = "events.emit";
const EXPECT = "content.expect";
const LOAD_TRASH = "content.loadTrash";
const DROP_TRASH = "content.dropTrash";
const APPLY = "workflow.apply";
const BODY = /^body\b/;

/** The event that runs the pipeline `pipeline` for one entry. */
export function scheduledEvent(pipeline: string): string {
  return `bulk.${pipeline}.scheduled`;
}

function foreignParam(
  steps: readonly string[],
  own: string,
  describe: (spec: string) => StepDescription | undefined,
): { step: string; param: string } | null {
  const written = new Set([`params.${own}`]);
  for (const step of steps) {
    const { reads = [], writes = [] } = describe(step) ?? {};
    const path = reads.find(
      (read) => read.startsWith("params.") && !read.endsWith("?") && !written.has(read) && !written.has("params"),
    );
    if (path !== undefined) return { step, param: path.slice("params.".length) };
    for (const write of writes) written.add(write);
  }
  return null;
}

function refusalOf(route: BulkRoute, source: PipelineDefinition, describe: DeriveLookup["describe"]): string | null {
  const steps = pipelineSteps(source.steps);
  const why = `cannot be derived: "${route.source}"`;
  if (!steps.some((spec) => IDENTIFYING_STEPS.has(stepNameOf(spec))))
    return `${why} identifies no user, so its entries would run without the rights of one; put authn.requireUser in front of its steps`;
  if (DOCUMENT_KINDS.includes(route.kind)) {
    const groups = source.steps.filter(isAtomicGroup);
    const [group] = groups;
    if (group === undefined || groups.length > 1)
      return `${why} has ${groups.length} atomic groups, and with one only it is certain after a restart whether an entry was written; put its writes in one atomic group`;
    const collection = route.collection ?? "";
    const lacks = (step: string): boolean =>
      !group.atomic.some((spec) => stepNameOf(spec) === step && stepTargetOf(spec) === collection);
    if (route.kind === "delete" && lacks("content.remove"))
      return `${why} has no step content.remove:${collection} in its atomic group; name the pipeline that deletes a document of "${collection}" as source`;
    if (RESTORE_KINDS.includes(route.kind) && lacks(DROP_TRASH))
      return `${why} has no step content.dropTrash:${collection} in its atomic group; name the pipeline that restores a ${route.kind === "restore" ? "document" : "translation"} of "${collection}" from the trash as source`;
    if (
      route.kind === "restoreTranslation" &&
      !steps.some((spec) => stepNameOf(spec) === LOAD_TRASH && stepTargetOf(spec) === collection)
    )
      return `${why} has no step ${LOAD_TRASH}:${collection}, which names the document and the language the job looks at before it writes; name the pipeline that restores a translation of "${collection}" from the trash as source`;
  }
  const bound =
    describe === undefined
      ? undefined
      : requestBoundSteps(
          steps.filter((spec) => !IDENTIFYING_STEPS.has(stepNameOf(spec))),
          describe,
        )[0];
  if (bound !== undefined)
    return `cannot be derived: the step ${bound.step} of "${route.source}" reads ${bound.path} from the request, which the run of an entry does not have; use a source without that step`;
  const fromTrash = RESTORE_KINDS.includes(route.kind);
  const own = fromTrash ? "entry" : "id";
  const foreign = describe === undefined ? null : foreignParam(steps, own, describe);
  if (foreign !== null)
    return `cannot be derived: the step ${foreign.step} of "${route.source}" reads the route parameter "${foreign.param}", which no earlier step writes, and the run of an entry${fromTrash ? " from the trash" : ""} has only "${own}"; use a source that takes its entry from the parameter ${own}`;
  return null;
}

function stepsOf(route: BulkRoute, source: PipelineDefinition): PipelineEntry[] {
  const compares = (spec: string): boolean =>
    route.kind === "delete" && stepNameOf(spec) === EXPECT && stepTargetOf(spec) === route.collection;
  const mirrored = mapSteps(source.steps, (spec) =>
    compares(spec) ? [] : [IDENTIFYING_STEPS.has(stepNameOf(spec)) ? "authn.identifyActor" : spec],
  );
  const load = `bulk.loadEntry:${route.pipeline}`;
  if (!DOCUMENT_KINDS.includes(route.kind)) {
    const raised = mirrored.findIndex((entry) =>
      (typeof entry === "string" ? [entry] : entry.atomic).some((spec) => stepNameOf(spec) === EMIT),
    );
    if (raised < 0) return [load, ...mirrored];
    const updates = mirrored
      .slice(0, raised + 1)
      .flatMap((entry) => (typeof entry === "string" ? [entry] : entry.atomic))
      .some((spec) => stepNameOf(spec) === "media.update");
    return [
      load,
      ...mirrored.slice(0, raised + 1),
      updates ? RECORD_CORRECTED : RECORD_WRITE,
      ...mirrored.slice(raised + 1),
    ];
  }
  const dropped = (spec: string): boolean => stepNameOf(spec) === DROP_TRASH && stepTargetOf(spec) === route.collection;
  const loaded = (spec: string): boolean =>
    route.kind === "restoreTranslation" && stepNameOf(spec) === LOAD_TRASH && stepTargetOf(spec) === route.collection;
  if (RESTORE_KINDS.includes(route.kind))
    return [
      load,
      ...mapSteps(mirrored, (spec) => (loaded(spec) ? [spec, EXPECT_UNTRANSLATED] : [spec])).map((entry) =>
        typeof entry === "string"
          ? entry
          : { atomic: entry.atomic.flatMap((spec) => (dropped(spec) ? [spec, RECORD_RESTORE] : [spec])) },
      ),
    ];
  const writes = (spec: string): boolean =>
    CONTENT_WRITES.has(stepNameOf(spec)) && stepTargetOf(spec) === route.collection;
  const recorded = (group: readonly string[]): string[] => {
    if (route.kind === "delete") return [RECORD_WRITE, `${EXPECT}:${route.collection ?? ""}`, ...group];
    const written = group.map(writes).lastIndexOf(true);
    return written < 0
      ? [RECORD_WRITE, ...group]
      : [...group.slice(0, written + 1), RECORD_CORRECTED, ...group.slice(written + 1)];
  };
  return [load, ...mirrored.map((entry) => (typeof entry === "string" ? entry : { atomic: recorded(entry.atomic) }))];
}

/**
 * Derives, from the pipelines a server boots for one entry, the pipeline each route runs per entry of a job, and the
 * event trigger that runs it. It is its source with three differences: it starts with `bulk.loadEntry:<pipeline>`,
 * identifies the user who started the job with `authn.identifyActor` in place of `authn.requireUser` and
 * `authn.identifyUser`, and records in the atomic group that the entry is written: with `bulk.recordCorrectedWrite` behind
 * the `content.update` or `content.set` that writes the document, else with `bulk.recordWrite` at the start of the group;
 * for a delete that step stands at the start of the group,
 * `content.expect:<collection>` follows it and takes the place of every form of that step in the source, inside the group or
 * before it. A restore from the trash records with `bulk.recordRestore` behind `content.dropTrash:<collection>`,
 * which names the translations left in the trash, and one of a translation looks with `bulk.expectUntranslated` behind
 * `content.loadTrash:<collection>` whether the document holds content in that language. In the pipeline of a medium the record stands behind the first `events.emit`
 * instead, as `bulk.recordCorrectedWrite` when `media.update` runs before it, since blobs are in no transaction. With `describe`, a source is refused with a step that reads the token, the
 * headers or the address of the request, or a route parameter that no earlier step writes, other than `id` and, for a
 * restore, than `entry`.
 */
export function deriveBulkPipelines(
  saved: readonly PipelineDefinition[],
  routes: readonly BulkRoute[],
  { describe }: DeriveLookup = {},
): DerivedBulk {
  const byName = new Map(saved.map((pipeline) => [pipeline.name, pipeline]));
  const derived: DerivedBulk = { pipelines: [], triggers: [], refused: [] };
  for (const route of routes) {
    const source = byName.get(route.source);
    const refused =
      source === undefined
        ? `has no source: the pipeline "${route.source}" is not booted; name a booted pipeline as source of the route, or remove the route`
        : refusalOf(route, source, describe);
    if (source === undefined || refused !== null) {
      derived.refused.push({ pipeline: route.pipeline, message: refused ?? "" });
      continue;
    }
    derived.pipelines.push({ name: route.pipeline, steps: stepsOf(route, source) });
    derived.triggers.push({ event: scheduledEvent(route.pipeline), pipeline: route.pipeline });
  }
  return derived;
}

/**
 * Compares what {@link deriveBulkPipelines} derives from the booted sources with the pipelines and triggers the server
 * booted, and names every difference.
 */
export function compareWithManifest(manifest: Manifest, routes: readonly BulkRoute[]): PipelineProblem[] {
  const descriptions = new Map(
    manifest.pipelines.flatMap((pipeline) => pipeline.steps.map((step) => [step.spec, step.description] as const)),
  );
  const derived = deriveBulkPipelines(manifestPipelines(manifest), routes, {
    describe: (spec) => descriptions.get(spec),
  });
  return [
    ...derived.refused,
    ...compareWithBooted(manifest, derived, { source: "source", derive: "deriveBulkPipelines" }),
  ];
}

/** What a run of a derived pipeline needs and refuses, as its booted steps declare it. */
export interface PipelineFacts {
  /** Whether the selection has to name the version of the document as read, since a step compares `expectedUpdatedAt`, also one that writes without it when a request leaves it out; never for an entry from the trash, whose document is read when it runs. */
  needsVersion: boolean;
  /** The steps that judge the user alone and not the entry: a refusal of theirs holds for every entry of the job. */
  userOnly: ReadonlySet<string>;
  /** The steps that write behind the record, without those of `madeUpFor`: a run that wrote the record and was lost may not have reached them. */
  behindRecord: readonly string[];
  /** For a medium, the steps that write behind the action on it, `events.emit` included and those of `madeUpFor` left out: a run that acted and was lost before the record may not have reached them. */
  behindAction: readonly string[];
  /** For a medium, what the step that failed says about the change of it; a step in none of the lists leaves it open. */
  medium: MediumSteps;
  /** The transition that refuses every entry when the start sends a comment, since it takes none; `undefined` where each one takes it. */
  commentless: { collection: string; transition: string } | undefined;
}

/** The steps of the pipeline of a medium around the `media.*` step that changes it. */
export interface MediumSteps {
  /** The steps in front of it, or, without such a step, in front of the first one that writes: a failure of one leaves the medium as it is. */
  ahead: ReadonlySet<string>;
  /** The step itself: a refusal leaves the medium as it is, any other failure leaves it open. */
  change: string | undefined;
  /** The steps behind it: when one of them fails, the change is stored. */
  behind: ReadonlySet<string>;
}

const changes = ({ description }: PipelineStepManifest): boolean =>
  description?.effect !== "read" && description?.effect !== "none";

function stepsBehind(steps: readonly PipelineStepManifest[]): Record<"record" | "action", PipelineStepManifest[]> {
  const recorded = steps.find(
    (step) => step.name === RECORD_WRITE || step.name === RECORD_CORRECTED || step.name === RECORD_RESTORE,
  );
  const acted = steps.findIndex((step) => step.name === EMIT || (step.name.startsWith("media.") && changes(step)));
  return {
    record:
      recorded === undefined
        ? []
        : steps
            .slice(steps.indexOf(recorded) + 1)
            .filter((step) => step.atomic === undefined || step.atomic !== recorded.atomic),
    action:
      acted < 0
        ? []
        : steps.slice(acted).filter((step, index) => step !== recorded && (index > 0 || step.name === EMIT)),
  };
}

/** The steps of a derived pipeline that read the body a start sends: those up to the first one that puts another in its place. */
export function stepsOnSentBody(steps: readonly PipelineStepManifest[]): readonly PipelineStepManifest[] {
  const own = steps.slice(1);
  const replaced = own.findIndex((step) => step.description?.writes.some((path) => BODY.test(path)) === true);
  return replaced < 0 ? own : own.slice(0, replaced + 1);
}

function commentlessIn(
  steps: readonly PipelineStepManifest[],
  workflows: Readonly<Record<string, WorkflowDefinition>>,
): PipelineFacts["commentless"] {
  return stepsOnSentBody(steps)
    .filter((step) => step.name === APPLY)
    .map((step) => parseStepArgument(step.spec.slice(APPLY.length + 1)))
    .map(({ target, raw }) => ({ collection: target, transition: raw.transition ?? "" }))
    .find(({ collection, transition }) => workflows[collection]?.transitions[transition]?.comment === "none");
}

function mediumSteps(steps: readonly PipelineStepManifest[]): MediumSteps {
  const own = (step: PipelineStepManifest): boolean => step.name.startsWith("bulk.");
  const acted = steps.findIndex((step) => step.name.startsWith("media.") && changes(step));
  const first = steps.findIndex((step) => !own(step) && changes(step));
  const at = acted >= 0 ? acted : first >= 0 ? first : steps.length;
  const specs = (part: readonly PipelineStepManifest[], rest: readonly PipelineStepManifest[]): ReadonlySet<string> =>
    new Set(part.map((step) => step.spec).filter((spec) => !rest.some((other) => other.spec === spec)));
  return {
    ahead: specs(steps.slice(0, at), steps.slice(at)),
    change: steps[acted]?.spec,
    behind: acted < 0 ? new Set() : specs(steps.slice(acted + 1), steps.slice(0, acted + 1)),
  };
}

/** Names every step a route lists in `madeUpFor` that its booted pipeline does not run behind the change, and every `events.emit`. */
export function misplacedSteps(manifest: Manifest, routes: readonly BulkRoute[]): string[] {
  return routes.flatMap(({ pipeline, source, kind, madeUpFor = [] }) => {
    const steps = manifest.pipelines.find(({ name }) => name === pipeline)?.steps ?? [];
    const behind = stepsBehind(steps)[DOCUMENT_KINDS.includes(kind) ? "record" : "action"];
    const whyNot = (spec: string): string | null => {
      if (stepNameOf(spec) === EMIT)
        return `and nothing makes up for an event that was not raised, so the audit entry and the public page would be missing unnoticed; take it out of madeUpFor${DOCUMENT_KINDS.includes(kind) ? `, or put the step into the atomic group of "${source}"` : ""}`;
      if (behind.some((step) => step.spec === spec)) return null;
      if (steps.some((step) => step.spec === spec))
        return "which runs no later than the change itself, so a run lost behind the change has carried it out; take it out of madeUpFor";
      return `and its pipeline has no such step; write the step as the pipeline "${source}" does, or take it out of madeUpFor`;
    };
    return madeUpFor.flatMap((spec) => {
      const why = whyNot(spec);
      return why === null ? [] : [`the route ${pipeline} names "${spec}" in madeUpFor, ${why}`];
    });
  });
}

/** The {@link PipelineFacts} of the pipelines of `routes` in a booted manifest, whose transitions `workflows` defines. */
export function factsOf(
  manifest: Manifest,
  routes: readonly BulkRoute[],
  workflows: Readonly<Record<string, WorkflowDefinition>>,
): Map<string, PipelineFacts> {
  return new Map(
    routes.flatMap(({ pipeline, kind, madeUpFor = [] }) =>
      manifest.pipelines
        .filter(({ name }) => name === pipeline)
        .map(({ name, steps }) => {
          const userOnly = steps.filter(
            ({ description }) =>
              description !== undefined &&
              description.reads.length > 0 &&
              description.reads.every((read) => /^identity\b/.test(read)) &&
              description.errors !== undefined &&
              "403" in description.errors,
          );
          const behind = stepsBehind(steps);
          const missed = (left: readonly PipelineStepManifest[]): string[] =>
            left.filter((step) => changes(step) && !madeUpFor.includes(step.spec)).map((step) => step.spec);
          return [
            name,
            {
              needsVersion:
                !RESTORE_KINDS.includes(kind) &&
                steps.some(
                  ({ description }) =>
                    description?.query?.expectedUpdatedAt !== undefined ||
                    description?.requiredQuery?.includes("expectedUpdatedAt") === true,
                ),
              userOnly: new Set(userOnly.map((step) => step.spec)),
              behindRecord: missed(behind.record),
              behindAction: missed(behind.action),
              medium: mediumSteps(steps),
              commentless: commentlessIn(steps, workflows),
            },
          ];
        }),
    ),
  );
}
