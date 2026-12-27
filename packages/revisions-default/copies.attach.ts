import { isContentWrite } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { Manifest, PipelineStepManifest } from "@michaelthielemann/kestrel";

const WRITES_INTO_STORED_LOCALE = new Set(["update", "set"]);

function argumentOf(step: PipelineStepManifest): string {
  const colon = step.spec.indexOf(":");
  return colon === -1 ? "" : step.spec.slice(colon + 1);
}

/**
 * The pipelines of a booted manifest that would write the live content of a collection with working copies past
 * `revisions.keepLive`: every `update` and `set` of a listed collection by a `content@1` provider needs
 * `revisions.keepLive:<collection>` before it, in the same atomic group when the write is in one. A pipeline that runs
 * `revisions.applyCopy:<collection>` is the one way a live locale changes and is exempt. Creating a document, with an
 * id or without, writes no stored locale and needs none.
 */
export function workingCopyProblems(manifest: Manifest, collections: readonly string[]): string[] {
  if (collections.length === 0) return [];
  const contentModules = new Set(
    manifest.modules.filter((module) => module.provides.includes("content@1")).map((module) => module.name),
  );
  const problems: string[] = [];
  for (const pipeline of manifest.pipelines) {
    pipeline.steps.forEach((step, index) => {
      if (
        !contentModules.has(step.module) ||
        !isContentWrite(step.description) ||
        !WRITES_INTO_STORED_LOCALE.has(step.name.slice(step.name.indexOf(".") + 1))
      )
        return;
      const collection = parseStepArgument(argumentOf(step)).target;
      if (!collections.includes(collection)) return;
      const applies = pipeline.steps.some(
        (other) => other.name === "revisions.applyCopy" && parseStepArgument(argumentOf(other)).target === collection,
      );
      if (applies) return;
      const kept = pipeline.steps
        .slice(0, index)
        .some(
          (other) =>
            other.name === "revisions.keepLive" &&
            parseStepArgument(argumentOf(other)).target === collection &&
            (step.atomic === undefined || other.atomic === step.atomic),
        );
      if (!kept)
        problems.push(
          `revisions/default: pipeline "${pipeline.name}" writes "${collection}" with ${step.spec} without revisions.keepLive:${collection} before it${step.atomic === undefined ? "" : " in the same atomic group"}; the write would change a live locale past its working copy`,
        );
    });
  }
  return problems;
}
