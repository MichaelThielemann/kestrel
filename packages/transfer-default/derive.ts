import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { isAtomicGroup, type PipelineDefinition, type PipelineEntry } from "@michaelthielemann/kestrel/definePipeline";
import type { Manifest } from "@michaelthielemann/kestrel";

/** What an import pipeline writes: a document of a collection, a medium, its texts or framing, or a user. */
export type RouteKind = "create" | "update" | "set" | "upload" | "details" | "framing" | "user" | "updateUser" | "activateUser" | "deactivateUser";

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
/** What {@link deriveTransferPipelines} knows of the booted steps: the module a step name belongs to, the description of a step spec. */
export interface DeriveLookup {
  moduleOf?: (name: string) => string | undefined;
  describe?: (spec: string) => StepDescription | undefined;
}

/** A {@link DeriveLookup} `moduleOf` from module definitions or manifests and the step names they register. */
export function moduleOfSteps(modules: ReadonlyArray<{ name: string; steps: readonly string[] }>): (name: string) => string | undefined {
  const owners = new Map(modules.flatMap((module) => module.steps.map((step) => [step, module.name] as const)));
  return (name) => owners.get(name);
}

const REQUEST_BOUND = new Set(["token", "headers", "ip"]);
const IDENTIFY = new Set(["authn.requireUser", "authn.identifyUser"]);

/** The event that runs the import or check pipeline `pipeline` for one entry. */
export function scheduledEvent(pipeline: string): string {
  return `transfer.${pipeline}.scheduled`;
}

/** The check pipeline of the import pipeline `pipeline`. */
export function checkPipelineOf(pipeline: string): string {
  return `check${pipeline.slice("import".length)}`;
}

function nameOf(spec: string): string {
  return spec.split(/[:?]/, 1)[0] ?? spec;
}

function argOf(spec: string): string | undefined {
  const colon = spec.indexOf(":");
  if (colon < 0) return undefined;
  const rest = spec.slice(colon + 1);
  const query = rest.indexOf("?");
  return query < 0 ? rest : rest.slice(0, query);
}

function withOriginImport(spec: string): string {
  const query = spec.indexOf("?");
  if (query < 0) return `${spec}?origin=import`;
  return /[?&]origin=/.test(spec) ? spec : `${spec}&origin=import`;
}

function substitute(spec: string): string | null {
  const name = nameOf(spec);
  if (IDENTIFY.has(name)) return "authn.identifyActor";
  if (name === "authn.requireRecentAuth") return null;
  if (name === "content.create") return `content.createWithId${spec.slice(name.length)}`;
  if (name === "media.upload") return `media.uploadWithId${spec.slice(name.length)}`;
  if (name === "authn.createUser") return `authn.importUser${spec.slice(name.length)}`;
  if (name === "workflow.guard") return withOriginImport(spec);
  return spec;
}

function mapEntries(entries: readonly PipelineEntry[], map: (spec: string) => string | null): PipelineEntry[] {
  const out: PipelineEntry[] = [];
  for (const entry of entries) {
    if (isAtomicGroup(entry)) {
      const atomic = entry.atomic.map(map).filter((spec): spec is string => spec !== null);
      if (atomic.length > 0) out.push({ atomic });
    } else {
      const spec = map(entry);
      if (spec !== null) out.push(spec);
    }
  }
  return out;
}

function flat(entries: readonly PipelineEntry[]): string[] {
  return entries.flatMap((entry) => (isAtomicGroup(entry) ? [...entry.atomic] : [entry]));
}

function planSteps(save: readonly PipelineEntry[]): string[] {
  const steps = flat(save);
  const plans: string[] = [];
  for (const spec of steps) {
    const name = nameOf(spec);
    const arg = argOf(spec);
    if ((name === "content.create" || name === "content.update" || name === "content.set") && arg !== undefined) plans.push(`content.planImport:${arg}`);
    if (name === "media.upload") plans.push("media.planImport");
    if (name === "authn.createUser") plans.push("authn.planImport");
  }
  const routed = steps.find((spec) => nameOf(spec) === "site.indexPath");
  const routedArg = routed === undefined ? undefined : argOf(routed);
  if (routedArg !== undefined) plans.push(`site.planImport:${routedArg}`);
  return [...new Set(plans)];
}

function remapStep(route: TransferRoute, save: readonly PipelineEntry[]): string | null {
  if (!CONTENT_KINDS.includes(route.kind) || route.collection === undefined) return null;
  const collection = route.collection;
  return flat(save).some((spec) => nameOf(spec).startsWith("references.") && argOf(spec) === collection) ? `references.remap:${collection}` : null;
}

function afterIdentify(entries: PipelineEntry[], spec: string | null): PipelineEntry[] {
  if (spec === null) return entries;
  const at = entries.findIndex((entry) => entry === "authn.identifyActor");
  const index = at < 0 ? 1 : at + 1;
  return [...entries.slice(0, index), spec, ...entries.slice(index)];
}

/**
 * Derives, from the save pipelines a server boots, one import pipeline and one check pipeline per route, and the
 * event trigger that runs each. An import pipeline is its save pipeline with the entry's origin changed: it starts with
 * `transfer.loadEntry:<pipeline>`, identifies the job's user with `authn.identifyActor` in place of `authn.requireUser`
 * and `authn.identifyUser`, drops `authn.requireRecentAuth`, writes under the fixed id with `content.createWithId`,
 * `media.uploadWithId` and `authn.importUser`, runs `workflow.guard` with `origin=import`, and, for content whose save
 * pipeline checks references, rewrites ids with `references.remap`. A check pipeline runs the same prefix, the steps
 * before the first atomic group whose module `moduleOf` names as one that writes nothing (`authz/roles`,
 * `validate/jsonschema`, `sanitize/svg`), the owning module's `planImport` steps and `transfer.recordCheck`; without
 * `moduleOf` no such step is checked. With `describe`, a save pipeline whose mirrored steps read the request (`token`,
 * `headers`, `ip`) is refused.
 */
export function deriveTransferPipelines(saved: readonly PipelineDefinition[], routes: readonly TransferRoute[], steps: DeriveLookup = {}): DerivedTransfer {
  const { describe, moduleOf } = steps;
  const byName = new Map(saved.map((pipeline) => [pipeline.name, pipeline]));
  const derived: DerivedTransfer = { pipelines: [], triggers: [], notChecked: [], refused: [] };
  for (const route of routes) {
    const save = byName.get(route.save);
    if (save === undefined) {
      derived.refused.push({ pipeline: route.pipeline, message: `the save pipeline "${route.save}" is not booted` });
      continue;
    }
    const load = `transfer.loadEntry:${route.pipeline}`;
    const mirrored = afterIdentify([load, ...mapEntries(save.steps, substitute)], remapStep(route, save.steps));
    if (describe !== undefined) {
      for (const spec of flat(mirrored)) {
        const reads = describe(spec)?.reads ?? [];
        const bound = reads.find((path) => REQUEST_BOUND.has(path.replace(/\?$/, "").split(".", 1)[0] ?? path));
        if (bound !== undefined) derived.refused.push({ pipeline: route.save, step: spec, message: `the step ${spec} reads ${bound} from the request, which an import run does not have` });
      }
    }
    const firstGroup = mirrored.findIndex(isAtomicGroup);
    const prefix = flat(firstGroup < 0 ? mirrored : mirrored.slice(0, firstGroup));
    const check: string[] = [];
    for (const spec of prefix) {
      const name = nameOf(spec);
      if (spec === load || name === "authn.identifyActor" || name === "references.remap" || CHECK_MODULES.has(moduleOf?.(name) ?? "")) {
        if (!check.includes(spec)) check.push(spec);
      } else if (name !== "authn.importUser" && name !== "media.uploadWithId" && name !== "content.createWithId") {
        derived.notChecked.push({ pipeline: checkPipelineOf(route.pipeline), step: spec });
      }
    }
    const checkName = checkPipelineOf(route.pipeline);
    derived.pipelines.push({ name: route.pipeline, steps: mirrored }, { name: checkName, steps: [...check, ...planSteps(save.steps), "transfer.recordCheck"] });
    derived.triggers.push({ event: scheduledEvent(route.pipeline), pipeline: route.pipeline }, { event: scheduledEvent(checkName), pipeline: checkName });
  }
  return derived;
}

/** The pipelines of a booted manifest as definitions, with their atomic groups. */
export function manifestPipelines(manifest: Manifest): PipelineDefinition[] {
  return manifest.pipelines.map((pipeline) => {
    const steps: PipelineEntry[] = [];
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
    return { name: pipeline.name, steps: steps.map((entry) => (isAtomicGroup(entry) ? { atomic: [...entry.atomic] } : entry)) };
  });
}

/**
 * Compares what {@link deriveTransferPipelines} derives from the booted save pipelines with the import and check
 * pipelines and triggers the server booted, and names every difference: a missing or different pipeline, a missing
 * event trigger, and an HTTP or cron trigger on a derived pipeline.
 */
export function compareWithManifest(manifest: Manifest, routes: readonly TransferRoute[]): { derived: DerivedTransfer; problems: DeriveProblem[] } {
  const booted = manifestPipelines(manifest);
  const descriptions = new Map(manifest.pipelines.flatMap((pipeline) => pipeline.steps.map((step) => [step.spec, step.description] as const)));
  const derived = deriveTransferPipelines(booted, routes, { describe: (spec) => descriptions.get(spec), moduleOf: moduleOfSteps(manifest.modules) });
  const problems: DeriveProblem[] = [...derived.refused];
  const bootedByName = new Map(booted.map((pipeline) => [pipeline.name, pipeline]));
  for (const pipeline of derived.pipelines) {
    const found = bootedByName.get(pipeline.name);
    if (found === undefined) problems.push({ pipeline: pipeline.name, message: "is not booted; derive it from the save pipeline with deriveTransferPipelines" });
    else if (JSON.stringify(found.steps) !== JSON.stringify(pipeline.steps)) problems.push({ pipeline: pipeline.name, message: `differs from its save pipeline: booted ${JSON.stringify(found.steps)}, derived ${JSON.stringify(pipeline.steps)}` });
  }
  for (const trigger of derived.triggers) {
    if (!manifest.triggers.events.some((event) => event.event === trigger.event && event.pipeline === trigger.pipeline)) problems.push({ pipeline: trigger.pipeline, message: `has no event trigger for ${trigger.event}` });
  }
  const names = new Set(derived.pipelines.map((pipeline) => pipeline.name));
  for (const route of manifest.triggers.http) if (names.has(route.pipeline)) problems.push({ pipeline: route.pipeline, message: `must not have an HTTP trigger (${route.method} ${route.path})` });
  for (const cron of manifest.triggers.crons) if (names.has(cron.pipeline)) problems.push({ pipeline: cron.pipeline, message: `must not have a cron trigger (${cron.expression})` });
  return { derived, problems };
}
