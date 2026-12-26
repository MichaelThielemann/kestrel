import type { Declared } from "@michaelthielemann/kestrel-contracts/completeness";
import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { schemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { matchesPattern } from "./patterns.ts";

interface Size {
  depth: number;
  nodes: number;
}

/** The size limits of the module's config. */
export interface SizeLimits {
  maxDepth: number;
  maxNodes: number;
}

const OF_THE_MODULE = "of validate-jsonschema";

function unreadOf(size: Size, limits: SizeLimits): { cause: string; fix: string } | undefined {
  const deepest = Math.min(limits.maxDepth, JSON_DEPTH_LIMIT);
  if (size.depth > deepest) {
    const isOwn = limits.maxDepth <= JSON_DEPTH_LIMIT;
    return { cause: `it nests ${size.depth} levels deep and ${isOwn ? `maxDepth ${OF_THE_MODULE} allows` : "a json field may have"} ${deepest}`, fix: `take out lists and objects that only wrap others${isOwn ? ", or raise maxDepth" : ""}` };
  }
  if (size.nodes > limits.maxNodes) return { cause: `it holds ${size.nodes} values and maxNodes ${OF_THE_MODULE} allows ${limits.maxNodes}`, fix: "spread the content over several entries, or raise maxNodes" };
  return undefined;
}

/**
 * `value` without the parts `schema` does not declare, as `withoutUndeclared` of `completeness@1` answers it. A value
 * that passes `accepts` has none and is not walked.
 */
export function declaredPart(schema: Readonly<Record<string, unknown>>, value: unknown, size: Size, limits: SizeLimits, accepts: (value: unknown) => boolean): Declared {
  if (typeof value !== "object" || value === null) return { value };
  const unread = unreadOf(size, limits);
  if (unread !== undefined) return { unread };
  return { value: accepts(value) ? value : schemaWalk(schema, matchesPattern).withoutUndeclared(value) };
}
