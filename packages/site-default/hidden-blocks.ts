import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { blockFieldProblem, hiddenBlockArgument, OMIT_HIDDEN_BLOCKS_STEP, omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Introspection } from "@michaelthielemann/kestrel/defineModule";

/** The `json` fields `site.omitHiddenBlocks:<type>?field=<name>[,<name>…]` filters; throws for an unknown type, key or field, a repeated key, and a field that is not `json`. */
export function hiddenBlockFields(model: ContentModel, arg: string): string[] {
  const fail = (reason: string): never => {
    throw new Error(`site/default: ${OMIT_HIDDEN_BLOCKS_STEP}:${arg}: ${reason}`);
  };
  const parsed = hiddenBlockArgument(arg);
  if (!parsed.ok) return fail(parsed.problem);
  for (const name of parsed.fields) {
    const problem = blockFieldProblem(model, parsed.type, name);
    if (problem !== null) fail(problem);
  }
  return parsed.fields;
}

/** The result with hidden blocks left out of `fields`: of one document, or of every item of a `{ items }` list. Any other result passes through. */
export function omitHiddenBlocksFromResult(result: unknown, fields: readonly string[]): unknown {
  if (!isRecord(result)) return result;
  if (Array.isArray(result.items) && !Object.hasOwn(result, "id")) return { ...result, items: result.items.map((item: unknown) => (isRecord(item) ? omitHiddenBlocksIn(item, fields) : item)) };
  return omitHiddenBlocksIn(result, fields);
}

/** Boot errors for a pipeline where `site.omitHiddenBlocks` runs after `site.resolveLinks`, whose `_links` would then name targets that only hidden blocks link to. */
export function checkHiddenBlockOrder(manifest: ReturnType<Introspection["describe"]>): void {
  const problems: string[] = [];
  for (const pipeline of manifest.pipelines) {
    const names = pipeline.steps.map((step) => step.spec.split(/[:?]/, 1)[0]);
    const links = names.indexOf("site.resolveLinks");
    const omit = names.lastIndexOf(OMIT_HIDDEN_BLOCKS_STEP);
    if (links >= 0 && omit > links) problems.push(`pipeline "${pipeline.name}": ${pipeline.steps[omit]?.spec ?? OMIT_HIDDEN_BLOCKS_STEP} must run before ${pipeline.steps[links]?.spec ?? "site.resolveLinks"}, or _links names targets that only hidden blocks link to`);
  }
  if (problems.length > 0) throw new Error(`site/default: ${problems.join("; ")}`);
}
