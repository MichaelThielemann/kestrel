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

/**
 * What of `value`, which an entry of the trash holds in `field`, no restore can write: the texts in HTML that cleaning
 * refuses, or the whole of it when `inspect`, the check of a value from the trash, refuses it as a whole.
 */
export function omissionsIn(field: string, schema: SchemaNode, value: unknown, inspect: (value: unknown) => Inspection): RestoreOmission[] {
  const texts: RestoreOmission[] = [];
  sanitizeBySchema(schema, value, undefined, false, "trash", (path, reason) => void texts.push({ field, ...(path.length === 0 ? {} : { path: pointerTo(field, ...path) }), reason }));
  const { [field]: rest = null } = withoutOmissions({ [field]: value }, texts);
  if (rest === null) return texts;
  return inspect(rest).problems.some(({ path }) => path === "/") ? [{ field, reason: "value-mismatch" }] : texts;
}
