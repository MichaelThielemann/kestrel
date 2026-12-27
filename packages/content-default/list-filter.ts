import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { first } from "@michaelthielemann/kestrel/context";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { err, ok, type Result } from "@michaelthielemann/kestrel/result";
import { SYSTEM_FIELDS } from "./impl.ts";
import type { ContentReason } from "./reasons.ts";

type Operator = "eq" | "in" | "gte" | "lte";
type Kind = "text" | "enum" | "number" | "boolean" | "date" | "id" | "timestamp";

/** A field a `filter=` argument makes filterable, with the operators its type allows. */
export interface FilterField {
  name: string;
  kind: Kind;
  operators: readonly Operator[];
  options?: readonly string[];
  /** Whether the field is one of the always readable system fields, which no field grant withholds. */
  system: boolean;
}

export type FilterSpec = ReadonlyMap<string, FilterField>;

const EQUALITY: readonly Operator[] = ["eq", "in"];
const ORDERED: readonly Operator[] = ["eq", "in", "gte", "lte"];
const PARAMETERS = new Set(["limit", "offset", "sort", "locale", "fallback"]);
const BRACKETED = /^([^[\]]+)\[([^[\]]*)\]$/;

/** The reason in `details.reason` of a `VALIDATION` refusal of a filter value or operator. */
export const FILTER_REFUSALS = {
  value: "invalid-filter-value",
  operator: "unsupported-filter-operator",
  conflict: "conflicting-filter-operators",
} as const satisfies Record<string, ContentReason>;

/** The names of a `filter=a,b` argument, without repeats; empty when the argument names none. */
export function filterNames(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),
  ];
}

/**
 * Resolves the names of a `filter=` argument against the model. A richtext or json field cannot be filtered, and a
 * name that is a fixed filter of the same step, or a request parameter of `content.list`, would be ambiguous.
 */
export function filterSpec(
  model: ContentModel,
  step: string,
  type: string,
  names: readonly string[],
  fixed: readonly string[],
): FilterSpec {
  const refuse = (message: string): never => {
    throw new KestrelBootError("content/default", `${step}: ${message}`, "step-argument");
  };
  if (names.length === 0) refuse("filter names no field");
  const declared = Object.hasOwn(model.types, type) ? model.types[type]?.fields : undefined;
  const spec = new Map<string, FilterField>();
  for (const name of names) {
    if (PARAMETERS.has(name)) refuse(`filter names "${name}", which is a request parameter of content.list`);
    if (fixed.includes(name)) refuse(`filter names "${name}", which the step argument already fixes`);
    if (name === "id") spec.set(name, { name, kind: "id", operators: EQUALITY, system: true });
    else if (SYSTEM_FIELDS.has(name)) spec.set(name, { name, kind: "timestamp", operators: ORDERED, system: true });
    else {
      const raw = declared !== undefined && Object.hasOwn(declared, name) ? declared[name] : undefined;
      if (raw === undefined) return refuse(`filter names "${name}", which "${type}" does not have`);
      const definition = contentFieldDefinition(raw);
      if (definition.type === "richtext" || definition.type === "json")
        refuse(`filter names "${name}", a ${definition.type} field, which cannot be filtered`);
      const kind: Kind =
        definition.type === "number" ||
        definition.type === "boolean" ||
        definition.type === "date" ||
        definition.type === "enum"
          ? definition.type
          : "text";
      spec.set(name, {
        name,
        kind,
        operators: kind === "number" || kind === "date" ? ORDERED : kind === "boolean" ? ["eq"] : EQUALITY,
        ...(kind === "enum" ? { options: definition.options ?? [] } : {}),
        system: false,
      });
    }
  }
  return spec;
}

function valueSchema(field: FilterField): JsonSchema {
  switch (field.kind) {
    case "number":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
    case "timestamp":
      return { type: "integer", description: "milliseconds since epoch" };
    case "date":
      return { type: "string", description: "an ISO-8601 date or date-time, or milliseconds since epoch" };
    case "enum":
      return { type: "string", enum: [...(field.options ?? [])] };
    default:
      return { type: "string" };
  }
}

/** The query parameters of the filterable fields: `field` and `field[eq]`, and the other operators the type allows. */
export function filterQuery(spec: FilterSpec): Record<string, JsonSchema> {
  const query: Record<string, JsonSchema> = {};
  for (const field of spec.values()) {
    const value = valueSchema(field);
    query[field.name] = {
      ...value,
      description: `${typeof value.description === "string" ? `${value.description}; ` : ""}keep the items whose ${field.name} equals it`,
    };
    for (const operator of field.operators) {
      if (operator === "in")
        query[`${field.name}[in]`] = {
          type: "string",
          description: `comma-separated; keep the items whose ${field.name} is one of them`,
        };
      else
        query[`${field.name}[${operator}]`] = {
          ...value,
          description:
            operator === "eq"
              ? `keep the items whose ${field.name} equals it`
              : `keep the items whose ${field.name} is ${operator === "gte" ? "at least" : "at most"} it`,
        };
    }
  }
  return query;
}

function scalar(field: FilterField, raw: string): { value: string | number | boolean } | undefined {
  switch (field.kind) {
    case "number": {
      const value = raw.trim() === "" ? Number.NaN : Number(raw);
      return Number.isFinite(value) ? { value } : undefined;
    }
    case "timestamp": {
      const value = raw.trim() === "" ? Number.NaN : Number(raw);
      return Number.isInteger(value) ? { value } : undefined;
    }
    case "boolean":
      return raw === "true" ? { value: true } : raw === "false" ? { value: false } : undefined;
    case "date": {
      const value = /^-?\d+$/.test(raw)
        ? Number(raw)
        : /^\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(raw)
          ? Date.parse(raw)
          : Number.NaN;
      return Number.isFinite(value) ? { value } : undefined;
    }
    case "enum":
      return (field.options ?? []).includes(raw) ? { value: raw } : undefined;
    default:
      return raw === "" ? undefined : { value: raw };
  }
}

function textOf(raw: unknown): string | undefined {
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return first(raw);
}

/** A refused filter parameter: the `details.reason` code, the field and operator it concerns, and the message. */
export interface FilterRefusal {
  reason: ContentReason;
  field: string;
  operator: string;
  message: string;
}

function refusal(
  reason: ContentReason,
  field: string,
  operator: string,
  message: string,
): Result<never, FilterRefusal> {
  return err({ reason, field, operator, message: `content/default: ${message}` });
}

/** What a request asks to filter on: the filter for the store, and the fields of the type it names. */
export interface AppliedFilter {
  filter: Filter;
  fields: string[];
}

/**
 * Reads the filter of a request from its payload: `field=value` and `field[eq]=value` are equality, `field[in]=a,b` is
 * membership, `field[gte]` and `field[lte]` are bounds. One field takes one operator per request, because the store
 * holds one condition per field. A value that does not fit the type, a repeated parameter and an operator the type
 * does not allow are refused with `details.reason`, never ignored.
 */
export function readFilter(payload: Record<string, unknown>, spec: FilterSpec): Result<AppliedFilter, FilterRefusal> {
  const used = new Map<string, { operator: Operator; condition: unknown }>();
  for (const key of Object.keys(payload)) {
    const bracket = BRACKETED.exec(key);
    const name = bracket?.[1] ?? key;
    const field = spec.get(name);
    if (field === undefined || payload[key] === undefined) continue;
    const written = bracket === null ? "eq" : (bracket[2] ?? "");
    const operator = field.operators.find((allowed) => allowed === written);
    if (operator === undefined)
      return refusal(
        FILTER_REFUSALS.operator,
        name,
        written,
        `${name} does not take the operator "${written}" (${field.operators.join(", ")})`,
      );
    const text = Array.isArray(payload[key]) ? undefined : textOf(payload[key]);
    if (text === undefined) return refusal(FILTER_REFUSALS.value, name, operator, `${key} takes one value`);
    const previous = used.get(name);
    if (previous !== undefined)
      return refusal(
        FILTER_REFUSALS.conflict,
        name,
        operator,
        `${name} is filtered by ${previous.operator} and ${operator}; one operator per field`,
      );
    if (operator === "in") {
      const parts = text.split(",").map((part) => part.trim());
      const values = parts.map((part) => scalar(field, part));
      if (parts.length === 0 || values.some((value) => value === undefined))
        return refusal(FILTER_REFUSALS.value, name, operator, `${key} is not a list of valid ${name} values`);
      used.set(name, {
        operator,
        condition: { in: values.flatMap((value) => (value === undefined ? [] : [value.value])) },
      });
      continue;
    }
    const parsed = scalar(field, text);
    if (parsed === undefined)
      return refusal(FILTER_REFUSALS.value, name, operator, `${key} is not a valid ${name} value`);
    used.set(name, { operator, condition: operator === "eq" ? parsed.value : { [operator]: parsed.value } });
  }
  const filter: Filter = {};
  for (const [name, { condition }] of used) filter[name] = condition;
  return ok({ filter, fields: [...used.keys()].filter((name) => spec.get(name)?.system !== true) });
}

export function assertSortableFields(model: ContentModel, step: string, type: string, fields: readonly string[]): void {
  if (fields.length === 0)
    throw new KestrelBootError("content/default", `${step}: sortable names no field`, "step-argument");
  const declared = Object.hasOwn(model.types, type) ? model.types[type]?.fields : undefined;
  if (declared === undefined) return;
  const unknown = fields.filter((f) => !SYSTEM_FIELDS.has(f) && !Object.hasOwn(declared, f));
  if (unknown.length > 0)
    throw new KestrelBootError(
      "content/default",
      `${step}: sortable names ${unknown.map((f) => `"${f}"`).join(", ")}, which "${type}" does not have`,
      "step-argument",
    );
}

export function sortValues(fields: readonly string[]): string[] {
  return fields.flatMap((f) => [f, `-${f}`]);
}
