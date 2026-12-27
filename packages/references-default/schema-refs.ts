import { isSchemaNode, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { isMediaTypePattern, mediaTypeEssence } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { REFERENCE_MARKS } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import {
  schemaWalk,
  unreadMarksText,
  WALK_KEYWORDS,
  type Judge,
  type ValuePath,
} from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { matchesPattern } from "./patterns.ts";

export type { ValuePath } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";

/** The JSON Schema keyword that marks a string position as holding an id of a references target. */
export const REF_KEYWORD = "x-kestrel-ref";

/**
 * The JSON Schema keyword that, next to an `x-kestrel-ref` naming a media target, lists the media type patterns
 * (`"video/*"`, `"video/mp4"`) a file referenced at that position may have, matched as `mediaTypeMatches` does.
 */
export const ACCEPT_KEYWORD = "x-kestrel-accept";

/** An id found at a marked position of a json field, with the target the schema names for it. */
export interface SchemaRef {
  target: string;
  id: string;
}

/** A marked id and the position it was found at. */
export interface SchemaRefAt extends SchemaRef {
  path: ValuePath;
  /** The patterns `x-kestrel-accept` lists next to the marker; absent without the keyword, empty when it lists none. */
  accept?: readonly string[];
}

/** Whether `pattern` is an `isMediaTypePattern` pattern without parameters, the form `accept` and `x-kestrel-accept` take. */
export function isAcceptPattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  return isMediaTypePattern(pattern) && (trimmed === "*" || mediaTypeEssence(pattern) === trimmed.toLowerCase());
}

function acceptList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((pattern): pattern is string => typeof pattern === "string") : [];
}

const HASHED_KEYWORDS = new Set([...WALK_KEYWORDS, REF_KEYWORD]);
const NAME_MAPS = new Set(["$defs", "definitions", "properties", "patternProperties"]);

function nearest(judge: Judge, keyword: string): unknown {
  return judge.find((node) => Object.hasOwn(node, keyword))?.[keyword];
}

/**
 * Every non-empty string in `value` whose position in `schema` carries `"x-kestrel-ref": "<target>"`, deduped.
 * The walk is `mapStrings` of `kestrel-contracts/helpers/schema-walk`; a marker next to a `$ref` wins over one at its
 * target. It errs towards finding an id, since an unnoticed one lets its target be deleted: `value` is read as stored
 * content that may no longer fit the schema.
 */
export function collectSchemaRefs(schema: Record<string, unknown>, value: unknown): SchemaRef[] {
  const out = new Map<string, SchemaRef>();
  for (const { target, id } of schemaRefPositions(schema, value))
    if (!out.has(`${target}\u0000${id}`)) out.set(`${target}\u0000${id}`, { target, id });
  return [...out.values()];
}

/**
 * Every position `collectSchemaRefs` finds an id at, in walk order, one entry per schema that marks it and not deduped.
 * With `isStored` false only the branches count that `value`, about to be saved, can match.
 */
export function schemaRefPositions(schema: Record<string, unknown>, value: unknown, isStored = true): SchemaRefAt[] {
  const out: SchemaRefAt[] = [];
  schemaWalk(schema, matchesPattern).mapStrings(
    value,
    (id, judges, path) => {
      for (const judge of id === "" ? [] : judges) {
        const target = nearest(judge, REF_KEYWORD);
        if (typeof target !== "string" || target === "") continue;
        const accept = nearest(judge, ACCEPT_KEYWORD);
        out.push({ target, id, path, ...(accept === undefined ? {} : { accept: acceptList(accept) }) });
      }
      return id;
    },
    isStored,
    (judges) => judges.some((judge) => Boolean(nearest(judge, REF_KEYWORD))),
  );
  return out;
}

function walkedKeywords(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(walkedKeywords);
  if (!isSchemaNode(schema)) return schema;
  const out: SchemaNode = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!HASHED_KEYWORDS.has(key)) continue;
    out[key] =
      NAME_MAPS.has(key) && isSchemaNode(value)
        ? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, walkedKeywords(child)]))
        : walkedKeywords(value);
  }
  return out;
}

/** The keywords of every node `collectSchemaRefs` visits in `schema` that decide what it finds, by place, dropping annotations and validation-only keywords. */
export function walkedProjection(schema: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    schemaWalk(schema, matchesPattern)
      .nodes()
      .map(({ node, place }) => [place, walkedKeywords(node)]),
  );
}

function patternProblems(schema: Record<string, unknown>): string[] {
  return schemaWalk(schema, matchesPattern)
    .nodes()
    .flatMap(({ node, place }) =>
      Object.keys(isSchemaNode(node.patternProperties) ? node.patternProperties : {}).flatMap((pattern) => {
        try {
          matchesPattern(pattern, "");
          return [];
        } catch (cause) {
          return [
            `the pattern ${JSON.stringify(pattern)} of patternProperties at ${place} does not compile: ${cause instanceof Error ? cause.message : String(cause)}; write it in RE2 syntax`,
          ];
        }
      }),
    );
}

/** Why the ids `schema` marks cannot all be found: a marker where the walk never looks, and a pattern of `patternProperties` that does not compile. */
export function markProblems(schema: Record<string, unknown>): string[] {
  const unread = schemaWalk(schema, matchesPattern).unread(REFERENCE_MARKS);
  return [...patternProblems(schema), ...(unread.length === 0 ? [] : [unreadMarksText(unread)])];
}

/**
 * Every `x-kestrel-accept` in `schema`, under a keyword or a `$ref` the walk follows, that cannot work: one that is not a
 * non-empty list of {@link isAcceptPattern} patterns, one without an `x-kestrel-ref` next to it (after `$ref`s),
 * and one whose marker names a target `mediaTarget` answers `false` for. A target it answers `undefined` for is
 * not configured, and its marker is ignored like the ids it marks.
 */
export function acceptProblems(
  schema: Record<string, unknown>,
  mediaTarget: (target: string) => boolean | undefined,
): string[] {
  const walk = schemaWalk(schema, matchesPattern);
  return walk.nodes().flatMap(({ node, place }) => {
    if (!Object.hasOwn(node, ACCEPT_KEYWORD)) return [];
    const patterns = node[ACCEPT_KEYWORD];
    const target = nearest(walk.chainOf(node), REF_KEYWORD);
    const where = `${ACCEPT_KEYWORD} at ${place}`;
    if (
      !Array.isArray(patterns) ||
      patterns.length === 0 ||
      !patterns.every((pattern) => typeof pattern === "string" && isAcceptPattern(pattern))
    ) {
      return [`${where} must be a non-empty list of media type patterns such as "video/*" or "video/mp4"`];
    }
    if (typeof target !== "string" || target === "") return [`${where} needs ${REF_KEYWORD} next to it`];
    return mediaTarget(target) === false
      ? [`${where} sits next to ${REF_KEYWORD} "${target}", which is not a media target`]
      : [];
  });
}

/** Whether `schema` has an `x-kestrel-accept` under a keyword or a `$ref` the walk follows, the ones {@link acceptProblems} checks. */
export function carriesAccept(schema: Record<string, unknown>): boolean {
  return schemaWalk(schema, matchesPattern)
    .nodes()
    .some(({ node }) => Object.hasOwn(node, ACCEPT_KEYWORD));
}
