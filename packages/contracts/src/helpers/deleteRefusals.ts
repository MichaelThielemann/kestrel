import { parseStepArgument } from "./step-argument.ts";

/**
 * Why the delete of one entry is refused. A step answers with the blockers of the entry, never with their
 * content, so that a client can say what has to go first before it sends the delete.
 */
export interface DeleteRefusal {
  /**
   * An open string: a client treats one it does not know as a block. `references/default` answers
   * `"reference"` (a document refers to the entry), `site/default` answers `"child"` (a page below it) and
   * `"mount"` (a collection mounted on it).
   */
  reason: string;
  /** The step of the delete pipeline that refuses, such as `references.guard:pages`. */
  step: string;
  /** The type of the blocking document; for a mount, the single type that stores the assignment. */
  type: string;
  /** The id of the blocking document; absent for a mount. */
  id?: string;
  /** The mounted collection; present for a mount only. */
  collection?: string;
}

/** The JSON Schema of a {@link DeleteRefusal}. */
export const DELETE_REFUSAL_SCHEMA = {
  type: "object",
  properties: {
    reason: { type: "string", description: 'why the delete is refused: "reference" (a document refers to the entry), "child" (a page below it), "mount" (a collection mounted on it), or a reason of another step' },
    step: { type: "string", description: "the step of the delete pipeline that refuses" },
    type: { type: "string", description: "the type of the blocking document; for a mount, the single type that stores the assignment" },
    id: { type: "string", description: "the id of the blocking document; absent for a mount" },
    collection: { type: "string", description: "the mounted collection; present for a mount only" },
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
export function deletePipelineSteps(manifest: RefusalPipelines, module: string, askingSteps: readonly string[]): DeletePipelineRuns {
  const specs = new Map(manifest.pipelines.map((pipeline) => [pipeline.name, new Set(pipeline.steps.map((step) => step.spec))]));
  for (const pipeline of manifest.pipelines) {
    for (const step of pipeline.steps) {
      if (!askingSteps.includes(step.name)) continue;
      const deletedBy = parseStepArgument(step.spec.slice(step.name.length + 1)).raw.deletedBy;
      if (deletedBy !== undefined && !specs.has(deletedBy)) throw new Error(`${module}: pipeline "${pipeline.name}": ${step.spec} names the delete pipeline "${deletedBy}", which does not exist`);
    }
  }
  return (deletedBy, spec) => specs.get(deletedBy)?.has(spec) === true;
}
