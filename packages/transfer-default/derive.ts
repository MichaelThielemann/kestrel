import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import {
  isAtomicGroup,
  pipelineSteps,
  type PipelineDefinition,
  type PipelineEntry,
} from "@michaelthielemann/kestrel/definePipeline";
import type { Manifest } from "@michaelthielemann/kestrel";
import { hiddenBlockArgument, OMIT_HIDDEN_BLOCKS_STEP } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import {
  compareWithBooted,
  IDENTIFYING_STEPS,
  manifestPipelines,
  mapSteps,
  moduleOfSteps,
  requestBoundSteps,
  stepNameOf,
  stepTargetOf,
} from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";

export { manifestPipelines, moduleOfSteps } from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";

/** What an import pipeline writes: a document of a collection, a medium, its texts or framing, or a user. */
export type RouteKind =
  | "create"
  | "update"
  | "set"
  | "upload"
  | "details"
  | "framing"
  | "user"
  | "updateUser"
  | "activateUser"
  | "deactivateUser";

/** The kinds that write a document of a content collection and therefore name it. */
export const CONTENT_KINDS: readonly RouteKind[] = ["create", "update", "set"];

/** One import pipeline: its name, the save pipeline it mirrors, what it writes and, for content, the collection. */
export interface TransferRoute {
  /** The name of the import pipeline, starting with `import`; its check pipeline has `check` in place of that prefix. */
  pipeline: string;
  /** The save pipeline it is derived from, as the server boots it. */
  save: string;
  kind: RouteKind;
  collection?: string | undefined;
}

/** One export pipeline: its name, the read pipeline it mirrors, the area it reads and, for content, the collection. */
export interface ExportRoute {
  /** The name of the export pipeline, starting with `export`. */
  pipeline: string;
  /** The read pipeline it is derived from, as the server boots it: for a collection its admin list (or, for a single type, its admin read), for media and users their lists. */
  read: string;
  area: "content" | "media" | "users";
  collection?: string | undefined;
  /** For content, the `json` fields of the collection that hold block trees: an export run with `omitHiddenBlocks` leaves their hidden blocks out. */
  blockFields?: string[] | undefined;
}

/** A derived pipeline that cannot be built, or that differs from what the server boots. */
export interface DeriveProblem {
  pipeline: string;
  step?: string;
  message: string;
}

/** A step of a save pipeline that its check pipeline leaves out, because it is not known to write nothing. */
export interface NotChecked {
  pipeline: string;
  step: string;
}

/** The pipelines and event triggers {@link deriveTransferPipelines} derives. */
export interface DerivedTransfer {
  pipelines: PipelineDefinition[];
  triggers: Array<{ event: string; pipeline: string }>;
  notChecked: NotChecked[];
  /** Every save pipeline that cannot be mirrored; a composition with any of them must not boot. */
  refused: DeriveProblem[];
}

const CHECK_MODULES = new Set(["authz/roles", "validate/jsonschema", "sanitize/svg"]);
const CORRECTING_STEPS = new Map([["redirects.validate", { step: "redirects.correct", module: "redirects/default" }]]);

/** What {@link deriveTransferPipelines} knows of the booted steps: the module a step name belongs to, the description of a step spec. */
export interface DeriveLookup {
  moduleOf?: (name: string) => string | undefined;
  describe?: (spec: string) => StepDescription | undefined;
}

/** The event that runs the import or check pipeline `pipeline` for one entry. */
export function scheduledEvent(pipeline: string): string {
  return `transfer.${pipeline}.scheduled`;
}

/** The check pipeline of the import pipeline `pipeline`. */
export function checkPipelineOf(pipeline: string): string {
  return `check${pipeline.slice("import".length)}`;
}

/** Whether a failed run ended in the step that judges the entry's own document for empty required places. */
export function isCompletenessStep(step: string | undefined): boolean {
  return step !== undefined && stepNameOf(step) === "content.complete";
}

function withOriginImport(spec: string): string {
  const query = spec.indexOf("?");
  if (query < 0) return `${spec}?origin=import`;
  return /[?&]origin=/.test(spec) ? spec : `${spec}&origin=import`;
}

function withoutOrigin(spec: string): string {
  const query = spec.indexOf("?");
  if (query < 0) return spec;
  const kept = spec
    .slice(query + 1)
    .split("&")
    .filter((part) => !part.startsWith("origin="));
  return kept.length === 0 ? spec.slice(0, query) : `${spec.slice(0, query)}?${kept.join("&")}`;
}

function planComplete(spec: string, guarded: boolean): string {
  const step = withoutOrigin(`content.planComplete${spec.slice(stepNameOf(spec).length)}`);
  return guarded && step.includes("?") ? `${step}&guarded=true` : step;
}

const RECORDED_WRITES = new Set(["content.createWithId", "content.update", "content.set"]);
const RECORD_WRITE = "transfer.recordWrite";
const GUARDED_WRITES = new Set(["content.update", "content.set", "content.removeTranslation"]);

const RECORD_ACCOUNT = "transfer.recordAccount";
const ACCOUNT_KINDS: ReadonlyMap<RouteKind, string> = new Map([
  ["updateUser", "authn.updateUser"],
  ["activateUser", "authn.activateUser"],
  ["deactivateUser", "authn.deactivateUser"],
]);
const ACCOUNT_WRITES: ReadonlyMap<string, string> = new Map([
  ["authn.updateUser", "authn.updateImportedUser"],
  ["authn.activateUser", "authn.activateImportedUser"],
  ["authn.deactivateUser", "authn.deactivateImportedUser"],
]);

const CREATES_USER: ReadonlySet<string> = new Set(["authn.createUser", "authn.createUserWithRoles"]);

function withoutPrecondition(spec: string): string {
  const query = spec.indexOf("?");
  if (query < 0) return spec;
  const params = new URLSearchParams(spec.slice(query + 1));
  params.delete("expectedUpdatedAt");
  const rest = params.toString();
  return rest === "" ? spec.slice(0, query) : `${spec.slice(0, query)}?${rest}`;
}

function substitute(spec: string, forExport = false): string | null {
  const name = stepNameOf(spec);
  if (GUARDED_WRITES.has(name))
    return name === "content.removeTranslation"
      ? withoutPrecondition(spec)
      : withOriginImport(withoutPrecondition(spec));
  if (IDENTIFYING_STEPS.has(name)) return "authn.identifyActor";
  if (
    name === "authn.requireRecentAuth" ||
    name === "revisions.dropCopy" ||
    name === "media.expectTexts" ||
    name === "images.expectFraming"
  )
    return null;
  if (name === "content.create") return withOriginImport(`content.createWithId${spec.slice(name.length)}`);
  if (name === "media.upload") return `media.uploadWithId${spec.slice(name.length)}`;
  if (name === "media.update") return `media.importTexts${spec.slice(name.length)}`;
  if (name === "images.setFraming") return `images.importFraming${spec.slice(name.length)}`;
  if (CREATES_USER.has(name)) return "authn.importUser";
  if (name === "authz.fields" && forExport) return `authz.keepFields${spec.slice(name.length).split("?")[0] ?? ""}`;
  if (["workflow.guard", "revisions.keepLive", "references.check", "site.indexPath"].includes(name))
    return withOriginImport(spec);
  if (name === "content.complete") return withOriginImport(withoutOrigin(spec));
  return spec;
}

function mapEntries(entries: readonly PipelineEntry[], map: (spec: string) => string | null): PipelineEntry[] {
  return mapSteps(entries, (spec) => {
    const own = map(spec);
    return own === null ? [] : RECORDED_WRITES.has(stepNameOf(own)) ? [own, RECORD_WRITE] : [own];
  });
}

function heldToAccount(entries: readonly PipelineEntry[]): PipelineEntry[] {
  const held = (spec: string): string[] => {
    const own = ACCOUNT_WRITES.get(stepNameOf(spec));
    return own === undefined ? [spec] : [own, RECORD_ACCOUNT];
  };
  return entries.map((entry): PipelineEntry => {
    if (isAtomicGroup(entry)) return { atomic: entry.atomic.flatMap(held) };
    return ACCOUNT_WRITES.has(stepNameOf(entry)) ? { atomic: held(entry) } : entry;
  });
}

function planSteps(save: readonly PipelineEntry[]): string[] {
  const steps = pipelineSteps(save);
  const plans: string[] = [];
  const judged: string[] = [];
  const runs = (name: string, arg: string | undefined) =>
    steps.some((other) => stepNameOf(other) === name && stepTargetOf(other) === arg);
  for (const spec of steps) {
    const name = stepNameOf(spec);
    const arg = stepTargetOf(spec);
    if ((name === "content.create" || name === "content.update" || name === "content.set") && arg !== undefined) {
      const query = [
        ...(name === "content.create" ? ["origin=new"] : []),
        ...(runs("workflow.guard", arg) || runs("content.complete", arg) ? [] : ["completeWhen=true"]),
      ];
      plans.push(`content.planImport:${arg}${query.length === 0 ? "" : `?${query.join("&")}`}`);
    }
    if (name === "content.complete" && arg !== undefined) judged.push(planComplete(spec, runs("workflow.guard", arg)));
    if (name === "media.upload") plans.push("media.planImport");
    if (CREATES_USER.has(name)) plans.push("authn.planImport");
  }
  const routed = steps.find((spec) => stepNameOf(spec) === "site.indexPath");
  const routedArg = routed === undefined ? undefined : stepTargetOf(routed);
  if (routedArg !== undefined) plans.push(`site.planImport:${routedArg}`);
  return [
    ...new Set([
      ...plans.filter((spec) => !spec.startsWith("site.")),
      ...judged,
      ...plans.filter((spec) => spec.startsWith("site.")),
    ]),
  ];
}

function remapStep(route: TransferRoute, save: readonly PipelineEntry[]): string | null {
  if (!CONTENT_KINDS.includes(route.kind) || route.collection === undefined) return null;
  const collection = route.collection;
  return pipelineSteps(save).some(
    (spec) => stepNameOf(spec).startsWith("references.") && stepTargetOf(spec) === collection,
  )
    ? `references.remap:${collection}`
    : null;
}

function correctingStep(name: string, moduleOf: DeriveLookup["moduleOf"]): string | null {
  const known = CORRECTING_STEPS.get(name);
  return known !== undefined && moduleOf?.(known.step) === known.module ? known.step : null;
}

function recordStep(judged: readonly string[]): string {
  const runs = (name: string) => judged.some((spec) => stepNameOf(spec) === name);
  const keys = [
    "importCheck",
    ...(runs("references.remap") ? ["foundRefs"] : []),
    ...(runs("content.planImport") ? ["importLoss"] : []),
    ...(runs("content.planComplete") ? ["importGaps"] : []),
    ...(runs("authn.planImport") ? ["accountState"] : []),
  ];
  return `transfer.recordCheck:${keys.join(",")}`;
}

function afterIdentify(entries: PipelineEntry[], spec: string | null): PipelineEntry[] {
  if (spec === null) return entries;
  const at = entries.findIndex((entry) => entry === "authn.identifyActor");
  const index = at < 0 ? 1 : at + 1;
  return [...entries.slice(0, index), spec, ...entries.slice(index)];
}

function refuseRequestBound(
  derived: DerivedTransfer,
  source: string,
  steps: readonly PipelineEntry[],
  describe: DeriveLookup["describe"],
  run: string,
): void {
  if (describe === undefined) return;
  for (const { step, path } of requestBoundSteps(steps, describe))
    derived.refused.push({
      pipeline: source,
      step,
      message: `the step ${step} reads ${path} from the request, which ${run} does not have`,
    });
}

/**
 * Derives, from the save and read pipelines a server boots, one import pipeline and one check pipeline per route, one
 * export pipeline per export route, and the event trigger that runs each. An import pipeline is its save pipeline with the entry's origin changed: it starts with
 * `transfer.loadEntry:<pipeline>`, identifies the job's user with `authn.identifyActor` in place of `authn.requireUser`
 * and `authn.identifyUser`, drops `authn.requireRecentAuth` and `revisions.dropCopy`, so that an import never deletes a working copy, writes under the fixed id with `content.createWithId` and `origin=import`,
 * `media.uploadWithId` and `authn.importUser`, writes the texts of a medium with `media.importTexts` in place of `media.update`,
 * which leaves a text alone that the medium holds otherwise, and drops the `media.expectTexts` before it, writes the framing with `images.importFraming` in place of `images.setFraming`,
 * which leaves a framing alone that is stored otherwise, and drops the `images.expectFraming` before it, runs `content.set`, `content.update`, `workflow.guard`, `revisions.keepLive`, `references.check`, `site.indexPath` and `content.complete` with `origin=import`, so that a single keeps what its entry leaves out and a write deletes undeclared parts only when the creator of the job agreed, drops the argument
 * `expectedUpdatedAt=required` of `content.update`, `content.set` and `content.removeTranslation`, since `transfer.loadEntry`
 * names the version the entry was checked against, notes with `transfer.recordWrite` after each write of a document the
 * version it left, runs `authn.updateImportedUser`, `authn.activateImportedUser` and `authn.deactivateImportedUser` in
 * place of `authn.updateUser`, `authn.activateUser` and `authn.deactivateUser` in a route that changes a stored user, each
 * with `transfer.recordAccount` behind it in one atomic group, so that the import writes a stored user only in the state its
 * check compared, and, for content whose save pipeline checks references, rewrites ids with `references.remap`. A route that changes a
 * stored user is refused when its save pipeline does not run the step of its `kind`. A check pipeline runs the same prefix, the steps
 * before the first atomic group whose module `moduleOf` names as one that writes nothing (`authz/roles`,
 * `validate/jsonschema`, `sanitize/svg`) without `authz.fields`, since a check answers no entry, `redirects.correct` in the place of `redirects.validate`, so that the corrected addresses are compared and the import alone refuses one, the owning module's `planImport` steps, `content.planComplete` for a save pipeline
 * with `content.complete`, and `transfer.recordCheck` with the names of what these steps write. `content.planImport` runs with `completeWhen=true` where neither
 * `content.complete` nor `workflow.guard` stands in the save pipeline: the first keeps such an entry offline, the second
 * may still change its state. Without `moduleOf` no step of the prefix is checked. With `describe`, a save pipeline whose mirrored steps read the request (`token`,
 * `headers`, `ip`) is refused. An export pipeline is its read pipeline by the same rule: it starts with
 * `transfer.loadExportChunk:<pipeline>`, identifies the job's user with `authn.identifyActor`, drops
 * `authn.requireRecentAuth`, runs `authz.keepFields` in place of `authz.fields`, so that `transfer.appendExport` refuses
 * an export the caller sees only in part instead of writing it cut, and every other step of the read pipeline unchanged, and
 * ends with `transfer.appendExport`.
 */
export function deriveTransferPipelines(
  saved: readonly PipelineDefinition[],
  routes: readonly TransferRoute[],
  steps: DeriveLookup = {},
  exports: readonly ExportRoute[] = [],
): DerivedTransfer {
  const { describe, moduleOf } = steps;
  const byName = new Map(saved.map((pipeline) => [pipeline.name, pipeline]));
  const derived: DerivedTransfer = { pipelines: [], triggers: [], notChecked: [], refused: [] };
  for (const route of routes) {
    const save = byName.get(route.save);
    if (save === undefined) {
      derived.refused.push({ pipeline: route.pipeline, message: `the save pipeline "${route.save}" is not booted` });
      continue;
    }
    const accountWrite = ACCOUNT_KINDS.get(route.kind);
    if (accountWrite !== undefined && !pipelineSteps(save.steps).some((spec) => stepNameOf(spec) === accountWrite)) {
      derived.refused.push({
        pipeline: route.pipeline,
        message: `the save pipeline "${route.save}" does not run ${accountWrite}, so an import could write over an account that somebody changed after the check; run ${accountWrite} in it, or remove the route "${route.pipeline}"`,
      });
      continue;
    }
    const load = `transfer.loadEntry:${route.pipeline}`;
    const written = mapEntries(save.steps, (spec) => substitute(spec));
    const mirrored = afterIdentify(
      [load, ...(accountWrite !== undefined ? heldToAccount(written) : written)],
      remapStep(route, save.steps),
    );
    refuseRequestBound(derived, route.save, mirrored, describe, "an import run");
    const firstGroup = mirrored.findIndex(isAtomicGroup);
    const prefix = pipelineSteps(firstGroup < 0 ? mirrored : mirrored.slice(0, firstGroup));
    const check: string[] = [];
    for (const spec of prefix) {
      const name = stepNameOf(spec);
      if (name === "authz.fields") continue;
      const module = moduleOf?.(name);
      const correcting = correctingStep(name, moduleOf);
      if (correcting !== null) check.push(correcting);
      if (
        spec === load ||
        name === "authn.identifyActor" ||
        name === "references.remap" ||
        (module !== undefined && CHECK_MODULES.has(module))
      ) {
        if (!check.includes(spec)) check.push(spec);
      } else if (
        name !== "authn.importUser" &&
        name !== "media.uploadWithId" &&
        name !== "content.createWithId" &&
        name !== "content.complete" &&
        name !== RECORD_WRITE
      ) {
        derived.notChecked.push({ pipeline: checkPipelineOf(route.pipeline), step: spec });
      }
    }
    const checkName = checkPipelineOf(route.pipeline);
    const judged = [...check, ...planSteps(save.steps)];
    derived.pipelines.push(
      { name: route.pipeline, steps: mirrored },
      { name: checkName, steps: [...judged, recordStep(judged)] },
    );
    derived.triggers.push(
      { event: scheduledEvent(route.pipeline), pipeline: route.pipeline },
      { event: scheduledEvent(checkName), pipeline: checkName },
    );
  }
  for (const route of exports) {
    const read = byName.get(route.read);
    if (read === undefined) {
      derived.refused.push({ pipeline: route.pipeline, message: `the read pipeline "${route.read}" is not booted` });
      continue;
    }
    const mirrored = [
      `transfer.loadExportChunk:${route.pipeline}`,
      ...mapEntries(read.steps, (spec) => substitute(spec, true)),
      "transfer.appendExport",
    ];
    refuseRequestBound(derived, route.read, mirrored, describe, "an export run");
    derived.pipelines.push({ name: route.pipeline, steps: mirrored });
    derived.triggers.push({ event: scheduledEvent(route.pipeline), pipeline: route.pipeline });
  }
  return derived;
}

/**
 * Every export route whose read pipeline runs `site.omitHiddenBlocks`, with the fields its steps name: the file leaves
 * the hidden blocks of those fields out, so an import that overwrites with it removes them from the stored documents.
 * A step whose argument cannot be read names no field.
 */
export function exportsOmittingHiddenBlocks(
  read: readonly PipelineDefinition[],
  exports: readonly ExportRoute[],
): Array<{ route: ExportRoute; fields: string[] }> {
  const byName = new Map(read.map((pipeline) => [pipeline.name, pipeline]));
  const out: Array<{ route: ExportRoute; fields: string[] }> = [];
  for (const route of exports) {
    const steps = pipelineSteps(byName.get(route.read)?.steps ?? []).filter(
      (spec) => stepNameOf(spec) === OMIT_HIDDEN_BLOCKS_STEP,
    );
    if (steps.length === 0) continue;
    const fields = steps.flatMap((spec) => {
      const parsed = hiddenBlockArgument(spec.slice(spec.indexOf(":") + 1));
      return spec.includes(":") && parsed.ok ? parsed.fields : [];
    });
    out.push({ route, fields: [...new Set(fields)] });
  }
  return out;
}

/**
 * Compares what {@link deriveTransferPipelines} derives from the booted save and read pipelines with the import, check
 * and export pipelines and triggers the server booted, and names every difference: a missing or different pipeline, a missing
 * event trigger, and an HTTP or cron trigger on a derived pipeline.
 */
export function compareWithManifest(
  manifest: Manifest,
  routes: readonly TransferRoute[],
  exports: readonly ExportRoute[] = [],
): { derived: DerivedTransfer; problems: DeriveProblem[] } {
  const booted = manifestPipelines(manifest);
  const descriptions = new Map(
    manifest.pipelines.flatMap((pipeline) => pipeline.steps.map((step) => [step.spec, step.description] as const)),
  );
  const derived = deriveTransferPipelines(
    booted,
    routes,
    { describe: (spec) => descriptions.get(spec), moduleOf: moduleOfSteps(manifest.modules) },
    exports,
  );
  return {
    derived,
    problems: [
      ...derived.refused,
      ...compareWithBooted(manifest, derived, { source: "save pipeline", derive: "deriveTransferPipelines" }),
    ],
  };
}
