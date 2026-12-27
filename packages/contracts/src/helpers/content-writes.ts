import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { parseStepArgument } from "./step-argument.ts";

/**
 * Whether a step of a `content@1` provider stores a document, judged from its `describe()`: it writes `result` and
 * declares either an `input` schema (the document it stores) or a `409` error (a write that can be refused as stale
 * or taken). A step whose `effect` is `"read"` or `"none"` is never a content write, whatever else it declares; one
 * whose `effect` is `"write"` or that declares none is judged by the markers, so a delete, which declares `"write"`,
 * is no content write. Reads, validation and deletes match neither marker. A step that declares
 * `storesDocument: false` is never a content write, however much else it declares, for a step that writes `result`
 * and answers `409` but stores no document. A provider's write steps follow this convention so that a module can
 * find every write of a type in a booted manifest.
 */
export function isContentWrite(
  description: Pick<StepDescription, "writes" | "input" | "errors" | "effect" | "storesDocument">,
): boolean {
  if (description.storesDocument === false) return false;
  if (description.effect !== undefined && description.effect !== "write") return false;
  if (!description.writes.includes("result")) return false;
  return description.input !== undefined || Object.hasOwn(description.errors ?? {}, 409);
}

/** How a pipeline step changes the documents of a type: it stores one, removes one, or removes one translation of one. */
export type ContentChange = "write" | "remove" | "removeTranslation";

/** The step a module expects beside every content change of one kind, and whether it must follow the change or run ahead of it. */
export interface WriteCompanion {
  /** The companion's step name, such as `revisions.record`; its argument names the type. */
  step: string;
  /** True when the companion reads what the change stored and must follow it; false when anywhere in the pipeline will do, unless `before` says otherwise. */
  after: boolean;
  /** True when the companion judges what the change is about to store and must run ahead of it. */
  before?: boolean;
  /** The types that need the companion whether or not a pipeline names them in a companion step; without it, every type some pipeline names in one. */
  types?: readonly string[];
  /** What goes wrong in a pipeline that leaves the companion out, for the warning. */
  consequence: string;
  /** What the companion does to stored content, such as `to delete them with the document`, when it deletes some; the fix of the warning starts with it. */
  purpose?: string;
  /** Step names that take the companion's place for the same type, because the change they stand beside is meant to keep what the companion would drop; the check accepts any of them anywhere in the pipeline. */
  instead?: readonly string[];
}

/** The part of a booted manifest's pipeline step that {@link contentChangeOf}, {@link missingWriteCompanions} and {@link splitWriteCompanions} read. */
export interface ManifestStep {
  spec: string;
  name: string;
  module: string;
  atomic?: number;
  description: Pick<StepDescription, "writes" | "input" | "errors" | "effect" | "storesDocument">;
}

/** The part of a booted manifest {@link missingWriteCompanions} and {@link splitWriteCompanions} read. */
export interface WritePipelines {
  modules: ReadonlyArray<{ name: string; provides: readonly string[]; atomicScope?: boolean }>;
  pipelines: ReadonlyArray<{ name: string; steps: readonly ManifestStep[] }>;
}

/** A pipeline that changes documents of a type without the companion step a module expects, or apart from it; shaped for `kestrel.warn`. */
export interface MissingWriteCompanion {
  check: string;
  pipeline: string;
  message: string;
  /** What to change in the pipeline. */
  hint: string;
}

const targetOf = (spec: string): string =>
  parseStepArgument(spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : "").target;

const contentModulesOf = ({ modules }: WritePipelines): ReadonlySet<string> =>
  new Set(modules.filter((module) => module.provides.includes("content@1")).map((module) => module.name));

function placesFor(
  { after, before }: WriteCompanion,
  steps: readonly ManifestStep[],
  change: number,
): readonly ManifestStep[] {
  if (after) return steps.slice(change + 1);
  return before === true ? steps.slice(0, change) : steps;
}

/**
 * The kind of change a step of a `content@1` provider makes, or `undefined` for a step that changes no document: a
 * step named `*.remove` removes, `*.removeTranslation` removes a translation, and any other step {@link isContentWrite}
 * accepts stores a document.
 */
export function contentChangeOf(step: ManifestStep, contentModules: ReadonlySet<string>): ContentChange | undefined {
  if (!contentModules.has(step.module)) return undefined;
  if (step.name.endsWith(".remove")) return "remove";
  if (step.name.endsWith(".removeTranslation")) return "removeTranslation";
  return isContentWrite(step.description) ? "write" : undefined;
}

/**
 * Every content change in `manifest` that lacks its companion step for the same type in the same pipeline, following
 * the change or running ahead of it where the companion asks for that. Only types that some pipeline names in one of the
 * companion steps are checked, or those the companion lists in `types`, so a type the module is not used for never warns. The companion does not have to share the change's atomic group.
 */
export function missingWriteCompanions(
  manifest: WritePipelines,
  check: string,
  companions: Readonly<Partial<Record<ContentChange, WriteCompanion>>>,
): MissingWriteCompanion[] {
  const contentModules = contentModulesOf(manifest);
  const names = new Set(Object.values(companions).map((companion) => companion.step));
  const kept = new Set(
    manifest.pipelines.flatMap((pipeline) =>
      pipeline.steps.filter((step) => names.has(step.name)).map((step) => targetOf(step.spec)),
    ),
  );
  const out: MissingWriteCompanion[] = [];
  for (const pipeline of manifest.pipelines) {
    pipeline.steps.forEach((step, index) => {
      const change = contentChangeOf(step, contentModules);
      const companion = change === undefined ? undefined : companions[change];
      const type = targetOf(step.spec);
      if (companion === undefined || !(companion.types?.includes(type) ?? kept.has(type))) return;
      if (
        placesFor(companion, pipeline.steps, index).some(
          (other) => other.name === companion.step && targetOf(other.spec) === type,
        )
      )
        return;
      if (
        pipeline.steps.some((other) => (companion.instead ?? []).includes(other.name) && targetOf(other.spec) === type)
      )
        return;
      const [where, place] = companion.after
        ? [" after it", ` after ${step.spec}`]
        : companion.before === true
          ? [" before it", ` before ${step.spec}`]
          : ["", ""];
      const message = `pipeline "${pipeline.name}" runs ${step.spec} without ${companion.step}:${type}${where}; ${companion.consequence}`;
      out.push({
        check,
        pipeline: pipeline.name,
        message,
        hint: `${companion.purpose === undefined ? "" : `${companion.purpose}, `}add ${companion.step}:${type}${place}`,
      });
    });
  }
  return out;
}

/**
 * Every content change in `manifest` whose companion step for the same type runs in its pipeline, but not in one atomic
 * group with it, so a process that ends between the two leaves one of them undone. The answer is empty where no module
 * provides an atomic scope. A companion that is not there at all is left to {@link missingWriteCompanions}.
 */
export function splitWriteCompanions(
  manifest: WritePipelines,
  check: string,
  companions: Readonly<Partial<Record<ContentChange, WriteCompanion>>>,
): MissingWriteCompanion[] {
  if (!manifest.modules.some(({ atomicScope }) => atomicScope === true)) return [];
  const contentModules = contentModulesOf(manifest);
  return manifest.pipelines.flatMap(({ name: pipeline, steps }) =>
    steps.flatMap((step, index) => {
      const change = contentChangeOf(step, contentModules);
      const companion = change === undefined ? undefined : companions[change];
      if (companion === undefined) return [];
      const type = targetOf(step.spec);
      const beside = placesFor(companion, steps, index).filter(
        (other) => other.name === companion.step && targetOf(other.spec) === type,
      );
      if (beside.length === 0 || beside.some(({ atomic }) => atomic !== undefined && atomic === step.atomic)) return [];
      const both = `${step.spec} and ${companion.step}:${type}`;
      return [
        {
          check,
          pipeline,
          message: `pipeline "${pipeline}" does not run ${both} in one atomic group; ${companion.consequence}`,
          hint: `put ${both} into one { atomic: [...] } group`,
        },
      ];
    }),
  );
}
