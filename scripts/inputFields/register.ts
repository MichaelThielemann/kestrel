import { isRecord } from "../../packages/core/src/guards.ts";
import type { JsonSchema } from "../../packages/core/src/index.ts";
import {
  DATE_PROBES,
  INPUT_PROBES,
  MISSING,
  probeInputField,
  type InputField,
  type InputObservation,
} from "../../packages/contracts/src/testing/inputFields.ts";
import { isLongerThan, MAX_LENGTH_KEYWORD } from "../../packages/contracts/src/helpers/length-limits.ts";
import { derivedKind, FIELD_KINDS, FIELD_SAMPLES, KINDS, LEFT_OUT, type Kind } from "./kinds.ts";
import { schemaFields, unconditioned, type SchemaField } from "./schemaFields.ts";
import { gapByModule, type Gap, type InputSource } from "./sources.ts";

/** One field, its place in the input and the input that holds it. */
export interface RegisteredField {
  field: InputField;
  place: SchemaField;
  input: InputSource;
}

/** Every input field with its kind, and what stands in the way of that. */
export interface InputRegister {
  fields: RegisteredField[];
  /** The ids of the fields without a kind: neither their declaration nor the table says what is entered there. */
  withoutKind: string[];
  /** The entries of the table no field of its own needs: the field is gone, or its declaration says the kind. */
  unused: string[];
  gaps: Gap[];
}

/** The lists beside the test that say what the declarations do not. A place behind a condition has the entry of its field. */
export interface RegisterTables {
  kinds: typeof FIELD_KINDS;
  samples: typeof FIELD_SAMPLES;
  leftOut: typeof LEFT_OUT;
}

const TABLES: RegisterTables = { kinds: FIELD_KINDS, samples: FIELD_SAMPLES, leftOut: LEFT_OUT };
const NO_KIND = "no kind";
const DATE_KINDS: ReadonlySet<string> = new Set<Kind>(["date", "point in time"]);

function without(value: unknown, path: readonly string[]): unknown {
  const [name, ...rest] = path;
  if (name === undefined || !isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([member, own]): Array<[string, unknown]> => {
      if (name !== "*" && member !== name) return [[member, own]];
      return rest.length === 0 ? [] : [[member, without(own, rest)]];
    }),
  );
}

function rulesOf(schema: JsonSchema): string[] {
  const rules: unknown[] = Array.isArray(schema["x-kestrel-rules"]) ? schema["x-kestrel-rules"] : [];
  return rules.map((rule) => (typeof rule === "string" ? rule : JSON.stringify(rule)));
}

function contentTypeOf(input: InputSource, path: string) {
  return input.contentField?.(unconditioned(path).slice("$.".length))?.type;
}

function sampleOfKind(kind: Kind | undefined, schema: JsonSchema): unknown {
  if (kind === "choice")
    return Object.hasOwn(schema, "const") ? schema.const : Array.isArray(schema.enum) ? schema.enum[0] : undefined;
  if (kind === "number")
    return typeof schema.minimum === "number" ? Math.max(KINDS.number.sample, schema.minimum) : KINDS.number.sample;
  return kind === undefined ? "Text" : KINDS[kind].sample;
}

/** Reads the fields of every input and gives each its kind, from its declaration where that says it, else from the table. */
export function inputRegister(
  inputs: readonly InputSource[],
  { kinds, samples: ownSamples, leftOut }: RegisterTables = TABLES,
): InputRegister {
  const fields: RegisteredField[] = [];
  const withoutKind: string[] = [];
  const entries = new Set(
    Object.entries(kinds).flatMap(([step, paths]) => Object.keys(paths).map((path) => `${step} ${path}`)),
  );
  const samples = new Set([...Object.keys(ownSamples), ...Object.keys(leftOut)]);
  const open: Array<{ step: string; what: string[] }> = [];
  const anyName: typeof open = [];
  for (const input of inputs) {
    const kindOf = (path: string, schema: JsonSchema): Kind | undefined =>
      derivedKind(schema, contentTypeOf(input, path)) ?? kinds[input.step]?.[unconditioned(path)];
    const sampleOf = (path: string, schema: JsonSchema): unknown => {
      const id = `${input.step} ${unconditioned(path)}`;
      return Object.hasOwn(ownSamples, id) ? ownSamples[id] : sampleOfKind(kindOf(path, schema), schema);
    };
    const read = schemaFields(input.schema, sampleOf);
    const named = (paths: readonly string[]) => ({
      step: input.step,
      what: paths.map((path) => `${input.step.slice(input.step.indexOf(" ") + 1)} ${path}`),
    });
    open.push(named(read.open));
    anyName.push(named(read.named));
    for (const place of read.fields) {
      const id = `${input.step} ${place.path}`;
      const listed = `${input.step} ${unconditioned(place.path)}`;
      const kind = kindOf(place.path, place.schema);
      if (kind === undefined) withoutKind.push(id);
      if (derivedKind(place.schema, contentTypeOf(input, place.path)) === undefined) entries.delete(listed);
      samples.delete(listed);
      const maxLength = place.schema.maxLength ?? place.schema[MAX_LENGTH_KEYWORD];
      const rules = rulesOf(place.schema);
      const away = leftOut[listed]?.split(".").slice(1);
      fields.push({
        place: away === undefined ? place : { ...place, whole: (value) => without(place.whole(value), away) },
        input,
        field: {
          id,
          source: input.source,
          kind: kind ?? NO_KIND,
          required: place.required,
          sample: sampleOf(place.path, place.schema),
          ...(rules.length === 0 ? {} : { rules }),
          ...(typeof maxLength === "number" ? { maxLength } : {}),
          ...(place.types === undefined ? {} : { types: place.types }),
        },
      });
    }
  }
  return {
    fields,
    withoutKind,
    unused: [...entries, ...samples],
    gaps: [
      gapByModule("Objects that take members the schema does not name: such a member is no field here", open),
      gapByModule("Objects whose members may have any name: their values are fields, the names are not", anyName),
    ],
  };
}

/** Sends every probe through the check of the input that holds the field, in an otherwise valid whole input. */
export async function observeFields(register: InputRegister): Promise<InputObservation[]> {
  const observations: InputObservation[] = [];
  for (const { field, place, input } of register.fields) {
    const found = await probeInputField(
      field,
      async (value) => {
        if (value === MISSING && !place.named)
          return { notJudged: "an entry of a list or a member of any name, which has no place of its own" };
        const checked = await input.check(place.whole(value));
        if ("refused" in checked) return checked;
        const judgedByStep = place.schema[MAX_LENGTH_KEYWORD];
        if (
          input.source === "step" &&
          typeof judgedByStep === "number" &&
          typeof value === "string" &&
          isLongerThan(value, judgedByStep)
        )
          return { notJudged: "the step judges the length, behind the declaration" };
        return { ...checked, value: place.read(checked.value) };
      },
      { probes: DATE_KINDS.has(field.kind) ? [...INPUT_PROBES, ...DATE_PROBES] : INPUT_PROBES },
    );
    observations.push(...found);
  }
  return observations;
}

/** Every field with its kind and what each probe came to, one line per outcome. */
export function registerText(observations: readonly InputObservation[]): string {
  const byField = new Map<InputField, Map<string, string[]>>();
  for (const { field, probe, outcome } of observations) {
    const outcomes = byField.get(field) ?? new Map<string, string[]>();
    outcomes.set(outcome, [...(outcomes.get(outcome) ?? []), probe.name]);
    byField.set(field, outcomes);
  }
  const lines = [...byField].map(([field, outcomes]) => {
    const about = [
      field.kind,
      field.required ? "required" : "optional",
      ...(field.maxLength === undefined ? [] : [`at most ${field.maxLength}`]),
    ].join(", ");
    return [
      `${field.id} (${about})`,
      ...[...outcomes].map(([outcome, probes]) => `  ${outcome}: ${probes.join(", ")}`),
    ].join("\n");
  });
  return `${lines.sort((a, b) => (a < b ? -1 : 1)).join("\n")}\n`;
}
