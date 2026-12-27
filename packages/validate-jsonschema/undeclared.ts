import type { Declared, Undeclared } from "@michaelthielemann/kestrel-contracts/completeness";
import { pointerTo } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { schemaWalk, type ValuePath } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { PATH_CHARACTERS_LIMIT, PATHS_TOO_LONG_FIX, pathsTooLongCause, SIZE_LIMITS } from "./measure.ts";
import { matchesPattern } from "./patterns.ts";

interface Size {
  depth: number;
  nodes: number;
  pathCharacters: number;
}

/** The size limits of the module's config. */
export interface SizeLimits {
  maxDepth: number;
  maxNodes: number;
}

const OF_THE_MODULE = "of validate-jsonschema";

/** Why a value of this size is not looked into and what to do, or `undefined` for one within `limits`. */
export function unreadOf(size: Size, limits: SizeLimits): { cause: string; fix: string } | undefined {
  const deepest = Math.min(limits.maxDepth, JSON_DEPTH_LIMIT);
  if (size.depth > deepest) {
    const isOwn = limits.maxDepth <= JSON_DEPTH_LIMIT;
    return {
      cause: `it nests ${size.depth} levels deep and ${isOwn ? `maxDepth ${OF_THE_MODULE} allows` : "a json field may have"} ${deepest}`,
      fix: `take out lists and objects that only wrap others${isOwn ? ", or raise maxDepth" : ""}`,
    };
  }
  if (size.nodes > limits.maxNodes)
    return {
      cause: `it holds ${size.nodes} values and maxNodes ${OF_THE_MODULE} allows ${limits.maxNodes}`,
      fix: "spread the content over several entries, or raise maxNodes",
    };
  const most = Math.round(PATH_CHARACTERS_LIMIT * Math.max(1, limits.maxNodes / SIZE_LIMITS.maxNodes));
  if (size.pathCharacters > most)
    return { cause: pathsTooLongCause(size.pathCharacters, most), fix: PATHS_TOO_LONG_FIX };
  return undefined;
}

/** Tells whether a path into `value` leads to, or into, a part `schema` does not declare; it looks for them at the first path it is asked about. */
export function undeclaredPaths(
  schema: Readonly<Record<string, unknown>>,
  value: unknown,
): (path: ValuePath) => boolean {
  let found: ReadonlySet<string> | undefined;
  return (path) => {
    found ??= new Set(
      schemaWalk(schema, matchesPattern)
        .undeclared(value)
        .map((place) => pointerTo(...place.path)),
    );
    return found.size > 0 && path.some((_, index) => found?.has(pointerTo(...path.slice(0, index + 1))));
  };
}

type Accepts = (value: unknown) => boolean;

/**
 * `value` without the parts `schema` does not declare, as `withoutUndeclared` of `completeness@1` answers it. A value
 * that passes `accepts` has none and is not walked.
 */
export function declaredPart(
  schema: Readonly<Record<string, unknown>>,
  value: unknown,
  size: Size,
  limits: SizeLimits,
  accepts: Accepts,
): Declared {
  if (typeof value !== "object" || value === null) return { value };
  const unread = unreadOf(size, limits);
  if (unread !== undefined) return { unread };
  return { value: accepts(value) ? value : schemaWalk(schema, matchesPattern).withoutUndeclared(value) };
}

/** The parts of `value` that `schema` does not declare, as `undeclared` of `completeness@1` answers them. */
export function undeclaredParts(
  schema: Readonly<Record<string, unknown>>,
  value: unknown,
  limit: number,
  size: Size,
  limits: SizeLimits,
  accepts: Accepts,
): Undeclared {
  if (!Number.isInteger(limit) || limit < 0)
    throw new Error(`validate/jsonschema: the limit of places must be a whole number from 0, not ${limit}`);
  const unread = typeof value !== "object" || value === null ? undefined : unreadOf(size, limits);
  if (unread !== undefined) return { unread };
  const found =
    typeof value !== "object" || value === null || accepts(value)
      ? []
      : schemaWalk(schema, matchesPattern).undeclared(value);
  return {
    places: found.slice(0, limit).map(({ path, kind, name }) => ({ path: pointerTo(...path), kind, name })),
    total: found.length,
    unhidden: found.filter(({ hides }) => hides === true).length,
  };
}
