import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import {
  blockFieldProblem,
  hiddenBlockArgument,
  OMIT_HIDDEN_BLOCKS_STEP,
  omitHiddenBlocksIn,
} from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { DROP_UNDECLARED_STEP } from "@michaelthielemann/kestrel-contracts/helpers/declared";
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
  if (Array.isArray(result.items) && !Object.hasOwn(result, "id"))
    return {
      ...result,
      items: result.items.map((item: unknown) => (isRecord(item) ? omitHiddenBlocksIn(item, fields) : item)),
    };
  return omitHiddenBlocksIn(result, fields);
}

type PipelineStep = ReturnType<Introspection["describe"]>["pipelines"][number]["steps"][number];

const ORDER: readonly { first: string; then: string; why: string }[] = [
  { first: OMIT_HIDDEN_BLOCKS_STEP, then: DROP_UNDECLARED_STEP, why: 'which can take the mark "hidden" off a block' },
  {
    first: OMIT_HIDDEN_BLOCKS_STEP,
    then: "site.resolveLinks",
    why: "or _links names targets that only hidden blocks link to",
  },
  {
    first: DROP_UNDECLARED_STEP,
    then: "site.resolveLinks",
    why: "or _links names targets that only content the site no longer declares links to",
  },
];

const stepAndType = ({ spec }: PipelineStep): string => spec.split("?", 1)[0] ?? spec;

/**
 * Boot errors for a pipeline where a step that leaves blocks of a type out runs after `site.resolveLinks` of that type, whose
 * `_links` would then name targets that only those blocks link to, and for one that leaves out undeclared content before
 * the hidden blocks, although the mark of a hidden block can be among it. Steps of two types run in any order.
 */
export function checkLeftOutOrder(manifest: ReturnType<Introspection["describe"]>): void {
  const problems = manifest.pipelines.flatMap(({ name, steps }) => {
    const specs = steps.map(stepAndType);
    const types = [...new Set(specs.map((spec) => spec.slice(spec.indexOf(":") + 1)))];
    return types.flatMap((type) =>
      ORDER.flatMap(({ first, then, why }) => {
        const [last, next] = [specs.lastIndexOf(`${first}:${type}`), specs.indexOf(`${then}:${type}`)];
        return next >= 0 && last > next
          ? [`pipeline "${name}": ${steps[last]?.spec} must run before ${steps[next]?.spec}, ${why}`]
          : [];
      }),
    );
  });
  if (problems.length > 0) throw new Error(`site/default: ${problems.join("; ")}`);
}
