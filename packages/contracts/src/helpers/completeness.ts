import type { Completeness, Gaps } from "../completeness.ts";
import type { FieldDefinition, FieldType } from "../content.ts";
import type { MarkupRefused } from "./markup.ts";

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /**
       * Set on a run that brings an entry back from the trash: the JSON Pointers into the entry of the stored values
       * its choices do not offer, which a step that judges a field adds to and the step that drops the entry answers.
       */
      unofferedRestore?: string[];
    }
  }
}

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

/** Whether an object holds nothing under a name, see {@link isEmptyValue}. What it inherits, such as `constructor`, is not held. */
export function isEmptyMember(holder: Readonly<Record<string, unknown>>, name: string): boolean {
  return !Object.hasOwn(holder, name) || isEmptyValue(holder[name]);
}

const isMarkupRefused = (thrown: unknown): thrown is MarkupRefused =>
  thrown instanceof Error && thrown.name === "MarkupRefused";

function gapsInside(completeness: Completeness, target: string, value: unknown, limit: number, pointer: string): Gaps {
  try {
    return completeness.gaps(target, value, limit);
  } catch (thrown) {
    throw isMarkupRefused(thrown) ? thrown.within(pointer) : thrown;
  }
}

/**
 * The empty required places of a document as it stands in one language: the required fields that hold nothing and the
 * empty places inside the others, as JSON Pointers from the document down (`/title`, `/body/2/props/title`), in the
 * order of `fields`. The answer names the first `limit` places and counts all of them. The document is judged as it is
 * given; one read with a fallback to another language hides what its own language lacks. Throws `MarkupRefused` of
 * `kestrel-contracts/helpers/markup`, with the path in the document, where the rule of a field cannot read a text in HTML.
 */
export function documentGaps(
  rules: GapRules,
  document: Readonly<Record<string, unknown>>,
  limit: number = GAP_LIMIT,
): Gaps {
  const { type, fields, completeness } = rules;
  const known = new Set(completeness?.targets());
  const paths: string[] = [];
  let total = 0;
  for (const [field, definition] of Object.entries(fields)) {
    const pointer = `/${field.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    if (isEmptyMember(document, field)) {
      if (typeof definition === "string" || definition.required !== true) continue;
      total += 1;
      if (paths.length < limit) paths.push(pointer);
      continue;
    }
    const target = `${type}.${field}`;
    if (completeness === undefined || !known.has(target)) continue;
    const inside = gapsInside(completeness, target, document[field], limit - paths.length, pointer);
    total += inside.total;
    for (const path of inside.paths) paths.push(`${pointer}${path}`);
  }
  return { paths, total };
}

/** The empty required places of a document in one language. */
export interface LocaleGaps extends Gaps {
  /** Missing where the content model has no languages. */
  locale?: string;
}

/** What is empty in a document that is to stand live, as the `details` of the refusal say it. */
export interface Incomplete {
  /** The first language with gaps. Missing where the content model has no languages. */
  locale?: string;
  /** One entry per language with gaps. The limit holds for the paths of all entries together, each `total` is whole. */
  gaps: LocaleGaps[];
  /** The totals of all languages added up; a field the languages share counts in each of them. */
  total: number;
}

/**
 * What to do about an {@link Incomplete}, for the `hint` of a failure that carries it. A language with gaps can also go
 * as a whole; `kept` names the languages for which that is no way out, such as the default one.
 */
export function incompleteHint({ gaps }: Incomplete, kept: readonly string[] = []): string {
  const others = gaps.flatMap(({ locale }) => (locale === undefined || kept.includes(locale) ? [] : [locale]));
  const removal =
    others.length === 0
      ? ""
      : `; removing a translation deletes its stored texts, and closes the gaps in ${others.join(" or ")} as well`;
  return `fill the fields named under gaps, remove the row or hide the block${removal}`;
}

/** A document as it stands in one language, read without a fallback to another one. */
export interface JudgedDocument {
  /** Missing where the content model has no languages. */
  locale?: string;
  document: Readonly<Record<string, unknown>>;
  /** Judges only these fields of the type. */
  only?: readonly string[];
}

function gapsIn(
  locale: string | undefined,
  rules: GapRules,
  document: Readonly<Record<string, unknown>>,
  limit: number,
): Gaps {
  try {
    return documentGaps(rules, document, limit);
  } catch (thrown) {
    throw isMarkupRefused(thrown) ? thrown.within("", locale) : thrown;
  }
}

/** Judges a document in every given language with {@link documentGaps}, or answers `null` when none of them has a gap. Throws as that does, with the language. */
export function incompleteIn(
  rules: GapRules,
  documents: readonly JudgedDocument[],
  limit: number = GAP_LIMIT,
): Incomplete | null {
  const gaps: LocaleGaps[] = [];
  let total = 0;
  let left = limit;
  for (const { locale, document, only } of documents) {
    const fields =
      only === undefined
        ? rules.fields
        : Object.fromEntries(Object.entries(rules.fields).filter(([field]) => only.includes(field)));
    const found = gapsIn(locale, { ...rules, fields }, document, left);
    if (found.total === 0) continue;
    gaps.push({ ...(locale === undefined ? {} : { locale }), ...found });
    total += found.total;
    left -= found.paths.length;
  }
  const first = gaps[0];
  if (first === undefined) return null;
  return { ...(first.locale === undefined ? {} : { locale: first.locale }), gaps, total };
}

/** An {@link Incomplete} in words, for the message of a failure: `required fields are empty in de (3) and en (1)`. */
export function incompleteCause({ locale: first, gaps }: Incomplete): string {
  const counted = gaps.map(({ locale, total }) => (locale === undefined ? `(${total})` : `${locale} (${total})`));
  const listed =
    counted.length > 1 ? `${counted.slice(0, -1).join(", ")} and ${counted.slice(-1).join("")}` : counted.join("");
  return `required fields are empty ${first === undefined ? "" : "in "}${listed}`;
}
