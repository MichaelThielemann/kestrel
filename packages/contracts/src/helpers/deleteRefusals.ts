import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { isRecord } from "./guards.ts";
import { contentChangeOf, type WritePipelines } from "./content-writes.ts";
import { parseStepArgument } from "./step-argument.ts";

/**
 * The query parameter by which a delete agrees that references to what it deletes stay behind broken: how many
 * documents hold one, as `details.total` of the refusal of `references.guard` names it. Fewer than that pass as well.
 */
export const BREAK_REFERENCES = "breakReferences";

/**
 * The query parameter by which a delete agrees that documents below the deleted one, or in a collection mounted on it,
 * lose their public address: how many, as `details.total` of the refusal of `site.indexPath` names it. Fewer than that
 * pass as well.
 */
export const BREAK_ADDRESSES = "breakAddresses";

/** `details.reason` of the refusal of a delete without {@link BREAK_REFERENCES} for as many documents as refer to it. */
export const REFERENCED = "referenced";

/** `details.reason` of the refusal of a delete without {@link BREAK_ADDRESSES} for as many documents as lose their address. */
export const ADDRESSES_LOST = "addressesLost";

/** The number a request agrees to, `undefined` when it names none, `"malformed"` when it is not a whole number from 0. */
export function consentCount(raw: unknown): number | "malformed" | undefined {
  const value: unknown = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return undefined;
  const text = typeof value === "number" ? String(value) : value;
  return typeof text === "string" && /^\d{1,15}$/.test(text) ? Number(text) : "malformed";
}

/** The JSON Schema of a number of documents a delete agrees to, with what they are. */
export const consentSchema = (what: string) =>
  ({
    type: "integer",
    minimum: 0,
    description: `how many documents ${what} at most, as the refusal names it in details.total; with more of them the delete is refused again`,
  }) as const;

/** The JSON Schema of {@link BREAK_REFERENCES} in the body of a request that purges several items: one number per id. */
export const REFERENCES_CONSENT_PER_ID = {
  type: "object",
  additionalProperties: consentSchema("may be left with a broken reference"),
} as const;

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** Set by a step that loads the work of a run whose user agreed to store references to something that does not exist. */
      acceptsBroken?: true;
    }
  }
}

/** How many ids a refusal that stands for several documents names at most. */
export const DELETE_REFUSAL_IDS = 5;

/**
 * Why the delete of one entry, or of one translation of it, is refused. A step answers with the blockers, never
 * with their content, so that a client can say what has to go first before it sends the delete.
 */
export interface DeleteRefusal {
  /**
   * An open string: a client treats one it does not know as a block. For the delete of the entry
   * `references/default` answers `"reference"` (a document refers to it), `site/default` `"child"` (a page
   * below it), `"mount"` (a collection mounted on it) and `"cascadeTooLarge"` (it would move more paths than allowed). For the delete of a translation it is the
   * `details.reason` of that delete: `"lastTranslation"` (`content/default`), `"live"` (`workflow/default`),
   * `"publishedBelowLosePath"`, `"ownSlugMissing"`, `"translationIncomplete"`, the parent reasons such as
   * `"parentMissing"` and `"cycle"`, and `"taken"`, `"reserved"` and `"locale"` (`site/default`).
   */
  reason: string;
  /** The step of the delete pipeline that refuses, such as `references.guard:pages`. */
  step: string;
  /** The type of the blocking document; for a mount, the single type that stores the assignment. */
  type: string;
  /** The id of the blocking document; absent for a mount and for a refusal that stands for several documents. */
  id?: string;
  /** The locale concerned; present for a refusal of a translation's delete. */
  locale?: string;
  /** How many documents of `type` the refusal stands for; present for `"publishedBelowLosePath"`, `"taken"`, `"reserved"` and `"locale"`. */
  count?: number;
  /** A sample of those documents: the first {@link DELETE_REFUSAL_IDS} ids at most, in the order of their paths. */
  ids?: string[];
  /** How many paths the delete would move, and the most the configuration allows; present for `"cascadeTooLarge"` only. */
  cost?: number;
  maxCascade?: number;
  /** The mounted collection; present for a mount only. */
  collection?: string;
  /** The query parameter by which the delete can agree to it, {@link BREAK_REFERENCES} or {@link BREAK_ADDRESSES}; without it the refusal is final. */
  consent?: string;
}

/** The JSON Schema of a {@link DeleteRefusal}. */
export const DELETE_REFUSAL_SCHEMA = {
  type: "object",
  properties: {
    reason: {
      type: "string",
      description:
        'why the delete is refused: "reference" (a document refers to the entry), "child" (a page below it), "mount" (a collection mounted on it), "cascadeTooLarge" (it would move more paths than allowed), "lastTranslation", "live", "publishedBelowLosePath", "ownSlugMissing", "translationIncomplete", "parentMissing", "cycle" and the other parent reasons, "taken", "reserved", "locale" (for a translation), or a reason of another step',
    },
    step: { type: "string", description: "the step of the delete pipeline that refuses" },
    type: {
      type: "string",
      description: "the type of the blocking document; for a mount, the single type that stores the assignment",
    },
    id: {
      type: "string",
      description:
        "the id of the blocking document; absent for a mount and for a refusal that stands for several documents",
    },
    locale: { type: "string", description: "the locale concerned, for the delete of a translation" },
    count: { type: "integer", description: "how many documents of this type the refusal stands for" },
    ids: {
      type: "array",
      items: { type: "string" },
      maxItems: DELETE_REFUSAL_IDS,
      description: "a sample of them, the first in the order of their paths",
    },
    cost: { type: "integer", description: "how many paths the delete would move; for cascadeTooLarge only" },
    maxCascade: { type: "integer", description: "the most paths one change may move; for cascadeTooLarge only" },
    collection: { type: "string", description: "the mounted collection; present for a mount only" },
    consent: {
      type: "string",
      description:
        "the query parameter by which the delete can agree to it, with the number of documents concerned; absent when the refusal is final",
    },
  },
  required: ["reason", "step", "type"],
};

/** The part of a booted manifest {@link deletePipelineSteps} reads. */
export interface RefusalPipelines {
  pipelines: ReadonlyArray<{ name: string; steps: ReadonlyArray<{ spec: string; name: string }> }>;
}

/** Whether the delete pipeline `deletedBy` runs the step spec `spec`. */
export type DeletePipelineRuns = (deletedBy: string, spec: string) => boolean;

/**
 * Reads which steps each delete pipeline runs, for the steps named in `askingSteps`, whose argument names that
 * pipeline as `?deletedBy=<pipeline>`. Throws, which fails the boot when called from `attach`, when one of them
 * names a pipeline the manifest does not have.
 */
export function deletePipelineSteps(
  manifest: RefusalPipelines,
  module: string,
  askingSteps: readonly string[],
): DeletePipelineRuns {
  const specs = new Map(
    manifest.pipelines.map((pipeline) => [pipeline.name, new Set(pipeline.steps.map((step) => step.spec))]),
  );
  for (const pipeline of manifest.pipelines) {
    for (const step of pipeline.steps) {
      if (!askingSteps.includes(step.name)) continue;
      const deletedBy = parseStepArgument(step.spec.slice(step.name.length + 1)).raw.deletedBy;
      if (deletedBy !== undefined && !specs.has(deletedBy))
        throw new Error(
          `${module}: pipeline "${pipeline.name}": ${step.spec} names the delete pipeline "${deletedBy}", which does not exist`,
        );
    }
  }
  return (deletedBy, spec) => specs.get(deletedBy)?.has(spec) === true;
}

/** What a referrer answer says about the delete of one translation, under `result.translation`. */
export interface TranslationRefusals {
  locale: string;
  refusals: DeleteRefusal[];
}

/** The JSON Schema of the `translation` member of a referrer answer. */
export const TRANSLATION_REFUSALS_SCHEMA = {
  type: "object",
  properties: { locale: { type: "string" }, refusals: { type: "array", items: DELETE_REFUSAL_SCHEMA } },
  required: ["locale", "refusals"],
  description: "what the delete of this translation is refused for; absent means unknown",
};

/** The `writes` entry of the step that starts `result.translation`; the warnings below recognize it by this. */
export const STARTS_TRANSLATION = "result.translation?";

/** The `writes` entry of a step that adds to a started `result.translation`; the warnings below recognize it by this. */
export const ADDS_TO_TRANSLATION = "result.translation.refusals?";

/** `result.translation` as a step that adds to it reads it, `undefined` when no step started it. */
export function translationOf(result: unknown): TranslationRefusals | undefined {
  const translation = isRecord(result) ? result.translation : undefined;
  if (!isRecord(translation) || typeof translation.locale !== "string" || !Array.isArray(translation.refusals))
    return undefined;
  return { locale: translation.locale, refusals: boundaryCast<DeleteRefusal[]>(translation.refusals, "json") };
}

/** The part of a booted manifest the translation warnings read. */
export type TranslationPipelines = WritePipelines;

/** A step that answers for a translation delete while another step its answer needs is missing; shaped for `kestrel.warn`. */
export interface MissingTranslationStep {
  check: string;
  pipeline: string;
  message: string;
  /** Where to put the missing step. */
  hint: string;
}

type ManifestStep = TranslationPipelines["pipelines"][number]["steps"][number];

const argumentOf = (step: ManifestStep) =>
  parseStepArgument(step.spec.includes(":") ? step.spec.slice(step.name.length + 1) : "");

function removedTypes(manifest: TranslationPipelines, deletedBy: string): string[] {
  const contentModules = new Set(
    manifest.modules.filter((module) => module.provides.includes("content@1")).map((module) => module.name),
  );
  const steps = manifest.pipelines.find((pipeline) => pipeline.name === deletedBy)?.steps ?? [];
  return steps
    .filter((step) => contentChangeOf(step, contentModules) === "removeTranslation")
    .map((step) => argumentOf(step).target);
}

/**
 * Every step that starts `result.translation` for a delete pipeline without the step `adds` after it, for the types
 * `refusing` names: those whose translation that pipeline removes and `adds` could refuse. `left` ends the message.
 */
export function missingTranslationAnswers(
  manifest: TranslationPipelines,
  adds: string,
  refusing: (deletedBy: string, removed: readonly string[]) => readonly string[],
  check: string,
  left: string,
): MissingTranslationStep[] {
  return manifest.pipelines.flatMap((pipeline) =>
    pipeline.steps.flatMap((step, i) => {
      const deletedBy = step.description.writes.includes(STARTS_TRANSLATION)
        ? argumentOf(step).raw.deletedBy
        : undefined;
      if (deletedBy === undefined) return [];
      const covered = pipeline.steps
        .slice(i + 1)
        .flatMap((later) =>
          later.name === adds && argumentOf(later).raw.deletedBy === deletedBy ? [argumentOf(later).target] : [],
        );
      return refusing(deletedBy, removedTypes(manifest, deletedBy))
        .filter((type) => !covered.includes(type))
        .map((type) => ({
          check,
          pipeline: pipeline.name,
          message: `pipeline "${pipeline.name}" runs ${step.spec} without ${adds}:${type}?deletedBy=${deletedBy} after it; ${left}`,
          hint: `add ${adds}:${type}?deletedBy=${deletedBy} after ${step.spec}`,
        }));
    }),
  );
}

/** Every step that adds to `result.translation` with no `starts` step for the same delete pipeline before it, whose answer is therefore dropped. */
export function unstartedTranslationAnswers(
  manifest: TranslationPipelines,
  starts: string,
  check: string,
): MissingTranslationStep[] {
  return manifest.pipelines.flatMap((pipeline) => {
    const missing = pipeline.steps.flatMap((step, i) => {
      const deletedBy = step.description.writes.includes(ADDS_TO_TRANSLATION)
        ? argumentOf(step).raw.deletedBy
        : undefined;
      if (deletedBy === undefined) return [];
      const started = pipeline.steps
        .slice(0, i)
        .flatMap((earlier) =>
          earlier.name === starts && argumentOf(earlier).raw.deletedBy === deletedBy
            ? [argumentOf(earlier).target]
            : [],
        );
      return removedTypes(manifest, deletedBy)
        .filter((type) => !started.includes(type))
        .map((type) => `${starts}:${type}?deletedBy=${deletedBy}`);
    });
    return [...new Set(missing)].map((spec) => ({
      check,
      pipeline: pipeline.name,
      message: `pipeline "${pipeline.name}" lacks ${spec} before the steps that add to its answer, so it says nothing about the delete of a translation`,
      hint: `run ${spec} before them`,
    }));
  });
}
