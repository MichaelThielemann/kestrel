import { REDACTED, type JsonSchema, type Manifest } from "@michaelthielemann/kestrel";
import type { ContentModel } from "../content.ts";
import { contentFieldDefinition, isTextField } from "./content-schema.ts";
import { parseStepArgument } from "./step-argument.ts";

/** A condition a project declares on a text field that answers differently for the empty text than for `null`. */
export interface DeclaredCondition {
  /** Where it stands and what it says, or that it is not shown whole. */
  place: string;
  /** How the project states it so that both get the same answer, see {@link alikeForEmptyAndNull}. */
  fix: string;
}

/** Per type, the text fields a declared condition reads and answers differently for the empty text than for `null`, each with those conditions. */
export type ConditionFields = ReadonlyMap<string, ReadonlyMap<string, readonly DeclaredCondition[]>>;

/**
 * The places a project declares conditions on stored entries in: the config of its modules and the steps of its pipelines.
 * The `schema` of a config says which of its options can hold a condition where a manifest cuts off their value.
 */
export interface ConditionSources {
  configs: Iterable<{ module: string; config: unknown; schema?: JsonSchema }>;
  steps: Iterable<{ pipeline: string; spec: string }>;
}

const LIVE_WHEN = "liveWhen";
const CONDITION_OPTIONS = [LIVE_WHEN, "statusField"];
const LEFT_OUT = "…";
const CUT_OFF = new Set([REDACTED, "[object]", "[array]"]);
const SHORTENED = /^…\[\+\d+ /;
const NOTHING_BUT_WILDCARDS = /^%*$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCutOff = (value: unknown): boolean =>
  typeof value === "string" && (CUT_OFF.has(value) || SHORTENED.test(value));

function matchesEmptyText(operator: string, operand: unknown): boolean {
  switch (operator) {
    case "eq":
    case "gte":
      return operand === "";
    case "ne":
      return operand !== "";
    case "lt":
      return operand !== "" && operand !== null;
    case "lte":
      return operand !== null;
    case "in":
      return (
        !Array.isArray(operand) ||
        operand.some((item) => item === "" || (typeof item === "string" && SHORTENED.test(item)))
      );
    case "like":
      return typeof operand === "string" && NOTHING_BUT_WILDCARDS.test(operand);
    default:
      return operator !== "gt";
  }
}

const matchesNull = (operator: string, operand: unknown): boolean => operator === "eq" && operand === null;

/**
 * Whether a condition on a text field answers differently for an entry with the empty text there than for one with `null`:
 * `{ ne: "a" }` matches `""` and never `null`, `{ eq: "a" }` matches neither. A condition that is shortened or withheld,
 * as a manifest shows some, counts as one that does.
 */
export function tellsEmptyTextFromNull(expected: unknown): boolean {
  if (isCutOff(expected)) return true;
  const operators = isRecord(expected) ? Object.entries(expected) : [["eq", expected] as const];
  const matches = (one: (operator: string, operand: unknown) => boolean): boolean =>
    operators.every(([operator, operand]) => one(operator, operand));
  return operators.some(([, operand]) => operand === REDACTED) || matches(matchesEmptyText) !== matches(matchesNull);
}

const FIXED_VALUES = "let it compare a field with fixed values, such as a choice or a yes/no field";
const SHOWN_WHOLE =
  "keep the option short enough for the manifest to show it whole (at most 20 keys or entries, 5 levels and 200 characters in a text, and no name that sounds like a secret), or let the condition compare a field with fixed values";

/** How to state a condition that {@link tellsEmptyTextFromNull} so that an empty text and `null` get the same answer, as a clause. */
export function alikeForEmptyAndNull(expected: unknown): string {
  const operators = isRecord(expected) ? expected : { eq: expected };
  const { in: items } = operators;
  if (
    isCutOff(expected) ||
    Object.values(operators).some((operand) => isCutOff(operand) || (Array.isArray(operand) && operand.some(isCutOff)))
  )
    return SHOWN_WHOLE;
  if (Array.isArray(items)) {
    const others = { ...operators, in: items.filter((item) => item !== "") };
    return others.in.length === 0
      ? FIXED_VALUES
      : `take "" out of the list, as in ${JSON.stringify(others)}, which an entry without a text does not meet`;
  }
  const meetsNothingElse = ["eq", "lte", "like"].some(
    (operator) => operators[operator] === "" || (operator === "eq" && operators.eq === null),
  );
  return meetsNothingElse
    ? FIXED_VALUES
    : `${FIXED_VALUES}, or name the values that count, as in { "in": ["a", "b"] }, which an entry without a text does not meet`;
}

/**
 * The text fields of `model` that a declared condition reads and answers differently for the empty text than for `null`, so
 * that storing one for the other would take an entry in or out. A condition is a `liveWhen` in the config of any module, for
 * the type its place names or for every type when it names none, the `statusField` and `publishedValue` of a type, and a
 * fixed value in a step argument such as `content.list:pages?note=`. Where a manifest cuts off a part of an option that
 * can hold a condition, every text field of the types it no longer shows is answered.
 */
export function emptyTextConditions(model: ContentModel, { configs, steps }: ConditionSources): ConditionFields {
  const found = new Map<string, Map<string, DeclaredCondition[]>>();
  const types = Object.keys(model.types);
  const isType = (name: string): boolean => Object.hasOwn(model.types, name);
  const textsOf = (type: string): string[] =>
    Object.entries(model.types[type]?.fields ?? {}).flatMap(([field, raw]) =>
      isTextField(contentFieldDefinition(raw).type) ? [field] : [],
    );
  const add = (type: string, field: string, place: string, expected: unknown): void => {
    if (!textsOf(type).includes(field)) return;
    const fields = found.get(type) ?? new Map<string, DeclaredCondition[]>();
    const known = fields.get(field) ?? [];
    if (!known.some((condition) => condition.place === place))
      known.push({ place, fix: alikeForEmptyAndNull(expected) });
    found.set(type, fields.set(field, known));
  };

  const readOption = (module: string, option: string, config: unknown, schema: unknown): void => {
    const cutOff: Array<{ named: readonly string[]; path: readonly string[] }> = [];
    let declares = CONDITION_OPTIONS.some(
      (name) => name === option || JSON.stringify(schema ?? {}).includes(`"${name}"`),
    );

    const judge = (named: readonly string[], conditions: Record<string, unknown>, path: readonly string[]): void => {
      if (Object.hasOwn(conditions, LEFT_OUT)) cutOff.push({ named, path });
      for (const [field, expected] of Object.entries(conditions)) {
        if (tellsEmptyTextFromNull(expected))
          for (const type of named)
            add(type, field, `${[...path, field].join(".")} of ${module}: ${JSON.stringify(expected)}`, expected);
      }
    };
    const walk = (value: unknown, path: readonly string[]): void => {
      const type = [...path].reverse().find(isType);
      const named = type === undefined ? types : [type];
      if (isCutOff(value)) return void cutOff.push({ named, path });
      if (Array.isArray(value)) return value.forEach((item, index) => walk(item, [...path, String(index)]));
      if (!isRecord(value)) return;
      if (Object.hasOwn(value, LEFT_OUT))
        cutOff.push({ named: type === undefined ? types.filter((name) => !Object.hasOwn(value, name)) : named, path });
      const byType = path.at(-1) === LIVE_WHEN && type === undefined && Object.keys(value).some(isType);
      if (path.at(-1) === LIVE_WHEN && !byType) return judge(named, value, path);
      for (const [key, member] of Object.entries(value)) {
        if (key === LIVE_WHEN) declares = true;
        if (byType && isType(key) && isRecord(member)) judge([key], member, [...path, key]);
        else walk(member, [...path, key]);
      }
      if (type === undefined || typeof value.statusField !== "string" || typeof value.publishedValue !== "string")
        return;
      declares = true;
      judge([type], { [value.statusField]: value.publishedValue }, path);
    };

    walk(config, [option]);
    if (!declares) return;
    for (const { named, path } of cutOff)
      for (const type of named)
        for (const field of textsOf(type))
          add(type, field, `${path.join(".")} of ${module}, which is not shown whole`, REDACTED);
  };

  for (const { module, config, schema } of configs) {
    const options = isRecord(schema?.properties) ? schema.properties : {};
    if (isRecord(config))
      for (const [option, value] of Object.entries(config)) readOption(module, option, value, options[option]);
  }
  for (const { pipeline, spec } of steps) {
    const colon = spec.indexOf(":");
    if (colon === -1) continue;
    const { target, fixed } = parseStepArgument(spec.slice(colon + 1));
    for (const [field, value] of Object.entries(fixed))
      if (tellsEmptyTextFromNull(value)) add(target, field, `${spec} in the pipeline "${pipeline}"`, value);
  }
  return found;
}

/** The {@link ConditionSources} of a booted instance. */
export function conditionsOfManifest(manifest: Pick<Manifest, "modules" | "pipelines">): ConditionSources {
  return {
    configs: manifest.modules.map(({ name, config: { schema, variables } }) => ({
      module: name,
      config: Object.fromEntries(
        variables.flatMap(({ path, value, redacted }) =>
          path.includes(".") ? [] : [[path, redacted ? REDACTED : value] as const],
        ),
      ),
      schema,
    })),
    steps: manifest.pipelines.flatMap(({ name, steps }) => steps.map(({ spec }) => ({ pipeline: name, spec }))),
  };
}
