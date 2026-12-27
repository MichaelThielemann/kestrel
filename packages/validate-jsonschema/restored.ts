import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { UndeclaredPart } from "@michaelthielemann/kestrel-contracts/completeness";
import { pointerTo } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { isSchemaNode, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { schemaWalk, type SchemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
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
export function inspectRest(
  schema: Readonly<Record<string, unknown>>,
  value: unknown,
  refused: Inspection,
  judge: (value: unknown) => Inspection,
): RestoredInspection {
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
    ...(judged.refused === undefined
      ? {}
      : { refused: new MarkupRefused(judged.refused.reason, placed(judged.refused.path), judged.refused.locale) }),
    undeclared,
  };
}

/** The most refused parts of one field that are left out one by one: a request names each of them in its query. */
export const PART_LIMIT = 100;

const isInside = (path: string, among: ReadonlySet<string>): boolean =>
  path.split("/").some((_, i, keys) => i > 1 && among.has(keys.slice(0, i).join("/")));
const outermost = (paths: Iterable<string>): string[] => {
  const all = new Set(paths);
  return [...all].filter((path) => !isInside(path, all));
};

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/";
const keysOf = (path: string): string[] => (path === "/" ? [] : path.split("/").slice(1).map(unescapePointer));
const memberOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? boundaryCast<Record<string, unknown>>(value, "json")[key]
    : undefined;
const isItem = (value: unknown, path: string): boolean => Array.isArray(keysOf(parentOf(path)).reduce(memberOf, value));

function judgesOf(walk: SchemaWalk, schemas: readonly unknown[], value: unknown): SchemaNode[] {
  const type = memberOf(value, "type");
  const judges = new Set<SchemaNode>();
  const open = schemas.filter(isSchemaNode);
  for (let node = open.pop(); node !== undefined; node = open.pop()) {
    if (
      judges.has(node) ||
      walk.fixedOf(node).some(({ name, values }) => name === "type" && type !== undefined && !values.includes(type))
    )
      continue;
    judges.add(node);
    open.push(
      ...walk.chainOf(node),
      ...[node.allOf, node.anyOf, node.oneOf].flatMap((branches) =>
        Array.isArray(branches) ? branches.filter(isSchemaNode) : [],
      ),
    );
  }
  return [...judges];
}

function hasOwnPlace(walk: SchemaWalk, schema: SchemaNode, value: unknown, item: string): boolean {
  let part = value;
  let judges = judgesOf(walk, [schema], part);
  for (const key of keysOf(parentOf(item))) {
    const inside = judges.flatMap((node) =>
      Array.isArray(part) ? [walk.entryOf(node, Number(key))] : walk.membersOf(node, key),
    );
    part = memberOf(part, key);
    judges = judgesOf(walk, inside, part);
  }
  return judges.some(({ prefixItems }) => Array.isArray(prefixItems) && prefixItems.length > 0);
}

function placeBefore(path: string, removed: readonly string[]): string {
  if (path === "/") return path;
  const gone = new Map<string, number[]>();
  for (const item of removed)
    gone.set(
      parentOf(item),
      [...(gone.get(parentOf(item)) ?? []), Number(item.slice(item.lastIndexOf("/") + 1))].sort((a, b) => a - b),
    );
  return path
    .split("/")
    .slice(1)
    .reduce((at, key) => {
      const before = gone.get(at || "/")?.reduce((index, lower) => (lower <= index ? index + 1 : index), Number(key));
      return `${at}/${before ?? key}`;
    }, "");
}

/**
 * What of `value`, which an entry of the trash holds in `field`, no restore can write: the texts in HTML that cleaning
 * refuses and the parts that `inspect`, the check of a value from the trash, refuses. A part that what stands around it
 * needs is named with that, and so is one that is refused with a value and without. An item of a list with `prefixItems` is
 * named with the list, because the items behind it would come back at places that mean something else. The whole of `value`
 * is named when that is what is refused, when it does not pass without the parts either, and when these are more than
 * {@link PART_LIMIT}.
 */
export function omissionsIn(
  field: string,
  schema: SchemaNode,
  value: unknown,
  inspect: (value: unknown) => Inspection,
): RestoreOmission[] {
  const texts: RestoreOmission[] = [];
  sanitizeBySchema(
    schema,
    value,
    undefined,
    false,
    "trash",
    (path, reason) =>
      void texts.push({ field, ...(path.length === 0 ? {} : { path: pointerTo(field, ...path) }), reason }),
  );
  const omitting = (paths: readonly string[]): RestoreOmission[] => {
    const parts = outermost(paths).map((path) => `${pointerTo(field)}${path}`);
    return [
      ...texts.filter(({ path = "" }) => !isInside(path, new Set(parts))),
      ...parts.map((path): RestoreOmission => ({ field, path, reason: "value-mismatch" })),
    ];
  };
  const refusedWithout = (paths: readonly string[]): string[] => {
    const { [field]: left = null } = withoutOmissions({ [field]: value }, omitting(paths));
    return left === null ? [] : outermost(inspect(left).problems.map(({ path }) => path));
  };
  const refused = refusedWithout([]);
  if (refused.length === 0) return texts;
  const walk = schemaWalk(schema, matchesPattern);
  const movable = (path: string): string =>
    isItem(value, path) && hasOwnPlace(walk, schema, value, path) ? movable(parentOf(path)) : path;
  let parts = outermost(refused.map(movable));
  while (!parts.includes("/") && parts.length <= PART_LIMIT) {
    const items = parts.filter((path) => isItem(value, path));
    const needing = refusedWithout(parts).map((path) => {
      const place = placeBefore(path, items);
      const part = parts.find((named) => place === named || place.startsWith(`${named}/`));
      return movable(part === undefined ? place : parentOf(part));
    });
    if (needing.length === 0) return omitting(parts);
    parts = outermost([
      ...parts.map((path) => needing.find((around) => path.startsWith(`${around}/`)) ?? path),
      ...needing,
    ]);
  }
  return [{ field, reason: "value-mismatch" }];
}
