import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { blockFieldProblem, omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { Introspection } from "@michaelthielemann/kestrel/defineModule";

const STEP = "site.omitHiddenBlocks";
const ARGUMENT_KEYS = new Set(["field"]);

/** The `json` fields `site.omitHiddenBlocks:<type>?field=<name>[,<name>…]` filters; throws for an unknown type, key or field, a repeated key, and a field that is not `json`. */
export function hiddenBlockFields(model: ContentModel, arg: string): string[] {
  const { target: type, raw } = parseStepArgument(arg);
  const spec = `${STEP}:${arg}`;
  const fail = (reason: string): never => {
    throw new Error(`site/default: ${spec}: ${reason}`);
  };
  const unknown = Object.keys(raw).filter((key) => !ARGUMENT_KEYS.has(key));
  if (unknown.length > 0) fail(`unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}; the step takes only field`);
  if (new URLSearchParams(arg.slice(arg.indexOf("?") + 1)).getAll("field").length > 1) fail("field is given more than once; name every field in one, separated by commas");
  const named = (raw.field ?? "").split(",").map((name) => name.trim());
  if (named.some((name) => name === "")) fail(`field must name one or more json fields of "${type}", separated by commas`);
  for (const name of named) {
    const problem = blockFieldProblem(model, type, name);
    if (problem !== null) fail(problem);
  }
  return [...new Set(named)];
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
    const omit = names.lastIndexOf(STEP);
    if (links >= 0 && omit > links) problems.push(`pipeline "${pipeline.name}": ${pipeline.steps[omit]?.spec ?? STEP} must run before ${pipeline.steps[links]?.spec ?? "site.resolveLinks"}, or _links names targets that only hidden blocks link to`);
  }
  if (problems.length > 0) throw new Error(`site/default: ${problems.join("; ")}`);
}
