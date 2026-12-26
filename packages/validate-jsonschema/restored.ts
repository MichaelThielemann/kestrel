import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { UndeclaredPart } from "@michaelthielemann/kestrel-contracts/completeness";
import { pointerTo } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import type { SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { schemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { withoutOmissions, type RestoreOmission } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { Inspection } from "./impl.ts";
import { matchesPattern } from "./patterns.ts";
import { unescapePointer } from "./pointer.ts";
import { sanitizeBySchema } from "./sanitize.ts";

/**
 * Where a value that is written back was stored: an entry of the trash, which a delete took away and which comes back
 * whatever its bounds and choices say today, or an older version, which replaces the entry as a save does.
 */
export type StoredOrigin = "trash" | "revision";

/** The check of a value that is written back, see `Validator.restoredInspector`. */
export interface RestoredInspection extends Inspection {
  /** The parts the schema does not declare, with their JSON Pointers into the inspected value; missing when there is none. They refuse nothing. */
  undeclared?: readonly UndeclaredPart[];
}

/**
 * The inspection of `value`, which `judge` refused as `refused`, without what `schema` does not declare in it: `judge`
 * on the rest, with every place it names as it stands in `value`.
 */
export function inspectRest(schema: Readonly<Record<string, unknown>>, value: unknown, refused: Inspection, judge: (value: unknown) => Inspection): RestoredInspection {
  const { rest, places, placeOf } = schemaWalk(schema, matchesPattern).declaredRest(value);
  if (places.length === 0) return refused;
  const undeclared = places.map(({ path, kind, name }) => ({ path: pointerTo(...path), kind, name }));
  if (rest === null) return { ok: true, problems: [], unknownProperties: [], undeclared };
  const placed = (pointer: string): string => pointerTo(...placeOf(pointer.split("/").slice(1).map(unescapePointer)));
  const named = (path: string): string => (path === "/" ? path : placed(path));
  const judged = judge(rest);
  return {
    ...judged,
    problems: judged.problems.map((problem) => ({ ...problem, path: named(problem.path) })),
    unknownProperties: judged.unknownProperties.map((unknown) => ({ ...unknown, path: named(unknown.path) })),
    ...(judged.unoffered === undefined ? {} : { unoffered: judged.unoffered.map(placed) }),
    ...(judged.refused === undefined ? {} : { refused: new MarkupRefused(judged.refused.reason, placed(judged.refused.path), judged.refused.locale) }),
    undeclared,
  };
}

/** The most refused parts of one field that are left out one by one: a request names each of them in its query. */
export const PART_LIMIT = 100;

const isInside = (path: string, among: ReadonlySet<string>): boolean => path.split("/").some((_, i, keys) => i > 1 && among.has(keys.slice(0, i).join("/")));
const outermost = (paths: Iterable<string>): string[] => {
  const all = new Set(paths);
  return [...all].filter((path) => !isInside(path, all));
};

function itemAround(value: unknown, path: string): string {
  const [, ...keys] = path.split("/");
  let at = value;
  let item = "/";
  for (const [i, key] of keys.entries()) {
    if (Array.isArray(at)) item = `/${keys.slice(0, i + 1).join("/")}`;
    at = typeof at === "object" && at !== null && Object.hasOwn(at, unescapePointer(key)) ? boundaryCast<Record<string, unknown>>(at, "json")[unescapePointer(key)] : undefined;
  }
  return item;
}

/**
 * What of `value`, which an entry of the trash holds in `field`, no restore can write: the texts in HTML that cleaning
 * refuses and the parts that `inspect`, the check of a value from the trash, refuses. A part its surroundings need is
 * named with the item of the list it stands in. The whole of `value` is named when that is what is refused, when it does
 * not pass without the parts either, and when these are more than {@link PART_LIMIT}.
 */
export function omissionsIn(field: string, schema: SchemaNode, value: unknown, inspect: (value: unknown) => Inspection): RestoreOmission[] {
  const texts: RestoreOmission[] = [];
  sanitizeBySchema(schema, value, undefined, false, "trash", (path, reason) => void texts.push({ field, ...(path.length === 0 ? {} : { path: pointerTo(field, ...path) }), reason }));
  const omitting = (paths: readonly string[]): RestoreOmission[] => {
    const parts = outermost(paths).map((path) => `${pointerTo(field)}${path}`);
    return [...texts.filter(({ path = "" }) => !isInside(path, new Set(parts))), ...parts.map((path): RestoreOmission => ({ field, path, reason: "value-mismatch" }))];
  };
  const refusedWithout = (paths: readonly string[]): string[] => {
    const { [field]: left = null } = withoutOmissions({ [field]: value }, omitting(paths));
    return left === null ? [] : outermost(inspect(left).problems.map(({ path }) => path));
  };
  const refused = refusedWithout([]);
  if (refused.length === 0) return texts;
  const whole: RestoreOmission[] = [{ field, reason: "value-mismatch" }];
  if (refused.includes("/") || refused.length > PART_LIMIT) return whole;
  const items = new Map<string, string[]>();
  for (const path of refused) items.set(itemAround(value, path), [...(items.get(itemAround(value, path)) ?? []), path]);
  const parts = [...items].flatMap(([item, own]) => (refusedWithout([...[...items.keys()].filter((other) => other !== item && other !== "/"), ...own]).length === 0 ? own : [item]));
  return parts.includes("/") || refusedWithout(parts).length > 0 ? whole : omitting(parts);
}
