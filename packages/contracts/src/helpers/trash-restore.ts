import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { keysOf } from "./corrections.ts";
import { isRecord } from "./guards.ts";
import { MARKUP_REASONS } from "./markup.ts";

/** Why a part of an entry of the trash cannot come back: the values `reason` takes in {@link RestoreOmission}, with the situation each one stands for. */
export const OMISSION_REASONS = {
  "no-field": "the entry holds a value of a field the site no longer has a place for",
  "value-mismatch": "the entry holds a value its field does not take, such as one of another kind",
  "value-taken":
    "the entry holds a value of a field the site no longer declares that had to be unique, and another entry holds the same by now",
  ...MARKUP_REASONS,
} as const;

/** The `details.reason` of the refusal to bring back a translation into a language the site no longer has; `details.locale` names it. */
export const LANGUAGE_REMOVED = "language-removed";

/** What to do about the {@link LANGUAGE_REMOVED} of `locale`. */
export const languageRemovedFix = (locale: string): string =>
  `add "${locale}" to the languages of the site and restore the translation then, or remove it from the trash`;

export type OmissionReason = keyof typeof OMISSION_REASONS;

/** A part of an entry of the trash that cannot come back. */
export interface RestoreOmission {
  field: string;
  /** The JSON Pointer into the entry to the text or part that cannot come back; missing when the whole field cannot. */
  path?: string;
  reason: OmissionReason;
}

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /**
       * Set on a run that brings an entry back from the trash: the parts of it that cannot come back. A step that finds
       * one adds to it, and the entry is written without them once the request has named exactly these under
       * {@link OMIT_FIELDS}.
       */
      restoreOmissions?: readonly RestoreOmission[];
    }
  }
}

/** The query parameter with which a request to bring an entry back agrees to leave out the parts that cannot come back: their {@link omissionName}s, separated by commas. */
export const OMIT_FIELDS = "omitFields";

/** What a request calls `omission`: the pointer to the text or part, or the field when the whole of it cannot come back. */
export function omissionName({ field, path }: Pick<RestoreOmission, "field" | "path">): string {
  return path ?? field;
}

/** Whether `named`, the {@link OMIT_FIELDS} of a request, names each of `omissions` and nothing else. */
export function agreesToOmit(omissions: readonly RestoreOmission[], named: string | undefined): boolean {
  const partsOf = (names: readonly string[]): string =>
    JSON.stringify([...new Set(names.flatMap((name) => name.split(",")))].sort());
  return partsOf(named === undefined || named === "" ? [] : [named]) === partsOf(omissions.map(omissionName));
}

function withEmptyText(value: unknown, [key, ...rest]: readonly string[]): unknown {
  if (key === undefined) return typeof value === "string" ? "" : value;
  if (Array.isArray(value))
    return value.map((item: unknown, i) => (String(i) === key ? withEmptyText(item, rest) : item));
  return isRecord(value) && Object.hasOwn(value, key) ? { ...value, [key]: withEmptyText(value[key], rest) } : value;
}

function withoutParts(value: unknown, parts: readonly (readonly string[])[]): unknown {
  if (parts.length === 0) return value;
  const inside = new Map<string, string[][]>();
  for (const [key, ...rest] of parts) if (key !== undefined) inside.set(key, [...(inside.get(key) ?? []), rest]);
  const isGone = (key: string): boolean => inside.get(key)?.some((rest) => rest.length === 0) === true;
  if (Array.isArray(value))
    return value.flatMap((item: unknown, i) =>
      isGone(String(i)) ? [] : [withoutParts(item, inside.get(String(i)) ?? [])],
    );
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, member]) =>
      isGone(key) ? [] : [[key, withoutParts(member, inside.get(key) ?? [])]],
    ),
  );
}

const BESIDE_THE_FIELDS: ReadonlySet<OmissionReason> = new Set(["no-field", "value-taken"]);

/** `values`, the fields of an entry, without `omissions`: a text inside a field becomes empty, another part of it is missing, a field that cannot come back as a whole is missing. An omission with `no-field` or `value-taken` stands for a value that is not among `values`, even where a field of that name is. */
export function withoutOmissions(
  values: Readonly<Record<string, unknown>>,
  omissions: readonly RestoreOmission[],
): Record<string, unknown> {
  const whole = new Set(
    omissions.flatMap(({ field, path, reason }) =>
      path === undefined && !BESIDE_THE_FIELDS.has(reason) ? [field] : [],
    ),
  );
  const left: Record<string, unknown> = Object.fromEntries(
    Object.entries(values).filter(([field]) => !whole.has(field)),
  );
  const parts = new Map<string, string[][]>();
  for (const { field, path, reason } of omissions) {
    if (path === undefined || !Object.hasOwn(left, field)) continue;
    const keys = keysOf(path).slice(1);
    if (reason === "value-mismatch") parts.set(field, [...(parts.get(field) ?? []), keys]);
    else left[field] = withEmptyText(left[field], keys);
  }
  for (const [field, keys] of parts) left[field] = withoutParts(left[field], keys);
  return left;
}

/** A choice of a restored entry that the site no longer offers and that came back as another one, such as a state its workflow no longer has. */
export interface ReplacedChoice {
  /** The language that came back. Missing where the content model has no languages. */
  locale?: string;
  /** The JSON Pointer into the entry. */
  path: string;
  /** What the entry held. */
  value: string;
  /** What it holds now. */
  written: string;
}

/** The member of an answer that lists {@link ReplacedChoice}s. */
export const REPLACED_ANSWER = "_replaced";

/** The schema of a list of {@link ReplacedChoice}s. */
export const REPLACED_CHOICES: JsonSchema = {
  type: "array",
  description:
    "the choices of the restored entry that the site no longer offers and that came back as another one, such as a state its workflow no longer has; missing when there is none",
  items: {
    type: "object",
    properties: {
      locale: { type: "string" },
      path: { type: "string", description: "JSON Pointer into the document, such as /status" },
      value: { type: "string", description: "what the entry held" },
      written: { type: "string", description: "what it holds now" },
    },
    required: ["path", "value", "written"],
  },
};
