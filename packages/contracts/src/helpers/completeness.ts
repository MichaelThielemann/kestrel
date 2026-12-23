import type { Completeness, Gaps } from "../completeness.ts";
import type { FieldDefinition, FieldType } from "../content.ts";

/** How many empty places an answer names by path; its total counts them all. */
export const GAP_LIMIT = 50;

/** What {@link documentGaps} knows of a content type. */
export interface GapRules {
  /** The type's name in the content model. */
  type: string;
  /** The type's fields in the content model. */
  fields: Readonly<Record<string, FieldType | FieldDefinition>>;
  /** Looks inside the fields it has as `"<type>.<field>"`; without it only the fields themselves are judged. */
  completeness?: Completeness;
}

/**
 * Whether a value holds nothing: it is missing, `null`, `""` or `[]`. `false`, `0` and blank text are values. The one
 * meaning of "empty" of a required place, of `completeness@1` and of an editor that judges a form.
 */
export function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/**
 * The empty required places of a document as it stands in one language: the required fields that hold nothing and the
 * empty places inside the others, as JSON Pointers from the document down (`/title`, `/body/2/props/title`), in the
 * order of `fields`. The answer names the first `limit` places and counts all of them. The document is judged as it is
 * given; one read with a fallback to another language hides what its own language lacks.
 */
export function documentGaps(rules: GapRules, document: Readonly<Record<string, unknown>>, limit: number = GAP_LIMIT): Gaps {
  const { type, fields, completeness } = rules;
  const known = new Set(completeness?.targets());
  const paths: string[] = [];
  let total = 0;
  for (const [field, definition] of Object.entries(fields)) {
    const value = document[field];
    const pointer = `/${field.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    if (isEmptyValue(value)) {
      if (typeof definition === "string" || definition.required !== true) continue;
      total += 1;
      if (paths.length < limit) paths.push(pointer);
      continue;
    }
    const target = `${type}.${field}`;
    if (completeness === undefined || !known.has(target)) continue;
    const inside = completeness.gaps(target, value, limit - paths.length);
    total += inside.total;
    for (const path of inside.paths) paths.push(`${pointer}${path}`);
  }
  return { paths, total };
}
