import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { keysOf } from "./corrections.ts";
import { isRecord } from "./guards.ts";
import { MARKUP_REASONS } from "./markup.ts";

/** Why a part of an entry of the trash cannot come back: the values `reason` takes in {@link RestoreOmission}, with the situation each one stands for. */
export const OMISSION_REASONS = {
  "no-field": "the entry holds a value of a field the site no longer has a place for",
  "value-mismatch": "the entry holds a value its field does not take, such as one of another kind",
  ...MARKUP_REASONS,
} as const;

export type OmissionReason = keyof typeof OMISSION_REASONS;

/** A part of an entry of the trash that cannot come back. */
export interface RestoreOmission {
  field: string;
  /** The JSON Pointer into the entry to the text that cannot come back; missing when the whole field cannot. */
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

/** What a request calls `omission`: the pointer to the text, or the field when the whole of it cannot come back. */
export function omissionName({ field, path }: Pick<RestoreOmission, "field" | "path">): string {
  return path ?? field;
}

/** Whether `named`, the {@link OMIT_FIELDS} of a request, names each of `omissions` and nothing else. */
export function agreesToOmit(omissions: readonly RestoreOmission[], named: string | undefined): boolean {
  const partsOf = (names: readonly string[]): string => JSON.stringify([...new Set(names.flatMap((name) => name.split(",")))].sort());
  return partsOf(named === undefined || named === "" ? [] : [named]) === partsOf(omissions.map(omissionName));
}

function withEmptyText(value: unknown, [key, ...rest]: readonly string[]): unknown {
  if (key === undefined) return typeof value === "string" ? "" : value;
  if (Array.isArray(value)) return value.map((item: unknown, i) => (String(i) === key ? withEmptyText(item, rest) : item));
  return isRecord(value) && Object.hasOwn(value, key) ? { ...value, [key]: withEmptyText(value[key], rest) } : value;
}

/** `values`, the fields of an entry, without `omissions`: a text inside a field becomes empty, a field that cannot come back as a whole is missing. */
export function withoutOmissions(values: Readonly<Record<string, unknown>>, omissions: readonly RestoreOmission[]): Record<string, unknown> {
  const whole = new Set(omissions.flatMap(({ field, path }) => (path === undefined ? [field] : [])));
  const left: Record<string, unknown> = Object.fromEntries(Object.entries(values).filter(([field]) => !whole.has(field)));
  for (const { field, path } of omissions) if (path !== undefined && Object.hasOwn(left, field)) left[field] = withEmptyText(left[field], keysOf(path).slice(1));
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
  description: "the choices of the restored entry that the site no longer offers and that came back as another one, such as a state its workflow no longer has; missing when there is none",
  items: { type: "object", properties: { locale: { type: "string" }, path: { type: "string", description: "JSON Pointer into the document, such as /status" }, value: { type: "string", description: "what the entry held" }, written: { type: "string", description: "what it holds now" } }, required: ["path", "value", "written"] },
};
