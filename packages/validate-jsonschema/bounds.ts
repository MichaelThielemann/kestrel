import { choiceNodes, conditionOnChoices, mixedUnions, typesOfChoice } from "./choices.ts";
import { isNode, targetOf, type Node } from "./pointer.ts";

/** Each keyword kestrel defines itself: a `bound`, which an entry of the trash may break, or `structure`, which it may not. */
export const OWN_KEYWORDS: Readonly<Record<string, "bound" | "structure">> = {
  "x-kestrel-accept": "structure",
  "x-kestrel-ascending": "structure",
  "x-kestrel-choice": "structure",
  "x-kestrel-decimals": "bound",
  "x-kestrel-filled": "structure",
  "x-kestrel-filled-unless": "structure",
  "x-kestrel-filled-unless:matched": "structure",
  "x-kestrel-ref": "structure",
  "x-kestrel-rules": "bound",
};

const BOUNDS: ReadonlySet<string> = new Set([
  "maxLength",
  "minLength",
  "maximum",
  "minimum",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "multipleOf",
  "maxItems",
  "minItems",
  "maxProperties",
  "minProperties",
  ...Object.keys(OWN_KEYWORDS).filter((keyword) => OWN_KEYWORDS[keyword] === "bound"),
]);
const CONDITIONS = ["if", "not", "contains", "propertyNames"];
const SCHEMAS = ["then", "else", "items", "additionalProperties", "unevaluatedItems", "unevaluatedProperties"];
const LISTS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const NAMED = ["properties", "patternProperties", "dependentSchemas", "dependencies", "$defs", "definitions"];

interface Parts {
  judging: ReadonlySet<unknown>;
  deciding: ReadonlySet<unknown>;
}

const FILLED = /^x-kestrel-filled(-unless)?$/;

function asksNothing(schema: unknown): boolean {
  if (schema === undefined) return true;
  if (!isNode(schema)) return schema === true;
  return Object.entries(schema).every(
    ([key, part]) =>
      BOUNDS.has(key) ||
      FILLED.test(key) ||
      (key === "properties" && isNode(part) && Object.values(part).every(asksNothing)) ||
      (key === "allOf" && Array.isArray(part) && part.every(asksNothing)),
  );
}

/** The place of the condition of `root` that keeps its `x-kestrel-choice` marks from counting, `undefined` where they count. */
export function heldBackChoices(root: Node): string | undefined {
  return conditionOnChoices(root, asksNothing);
}

const holdsBound = (node: Node): boolean => Object.keys(node).some((key) => BOUNDS.has(key));

/** The place of the first union of `root` whose bounds a restore judges because nothing else tells its branches apart. */
export function heldBounds(root: Node): string | undefined {
  return mixedUnions(root, holdsBound)[0]?.place;
}

function partsOf(root: Node): Parts {
  const judging = new Set<unknown>();
  const deciding = new Set<unknown>();
  const decide = (part: unknown): void => {
    if (!isNode(part) || deciding.has(part)) return;
    deciding.add(part);
    if (typeof part.$ref === "string") decide(targetOf(root, part.$ref) ?? root);
    Object.values(part).forEach(decide);
  };
  const judge = (schema: unknown): void => {
    if (!isNode(schema) || Array.isArray(schema) || judging.has(schema)) return;
    judging.add(schema);
    if (typeof schema.$ref === "string") judge(targetOf(root, schema.$ref));
    for (const key of CONDITIONS) decide(schema[key]);
    for (const key of SCHEMAS) judge(schema[key]);
    for (const key of [...LISTS, ...NAMED]) if (isNode(schema[key])) Object.values(schema[key]).forEach(judge);
  };
  for (const { branches } of mixedUnions(root, holdsBound)) branches.forEach(decide);
  judge(root);
  return { judging, deciding };
}

function withoutWholeNumber(type: unknown): unknown {
  if (Array.isArray(type)) return [...new Set(type.map(withoutWholeNumber))];
  return type === "integer" ? "number" : type;
}

/**
 * A copy of `root` that says the same of the type and the structure, and nothing of which options a choice offers, how
 * long, how large or how many, nor of the rules of an input: without the bounds, with `number` for `integer`, and with
 * the type of its options for the `enum` of a choice that names no type. An `enum` is a choice where its node carries
 * `x-kestrel-choice` or is the whole field; every other `enum` stays. A bound or a choice in `if`, `not`, `contains` or
 * `propertyNames`, or in a part such a condition refers to, decides which rule applies and stays.
 */
export function withoutBounds(root: Node): Node {
  const { judging, deciding } = partsOf(root);
  const choices = choiceNodes(root, heldBackChoices(root) === undefined);
  const copy = (part: unknown): unknown => {
    if (Array.isArray(part)) return part.map(copy);
    if (!isNode(part) || deciding.has(part)) return part;
    const judges = judging.has(part);
    const offered = judges && choices.has(part) && Array.isArray(part.enum) ? part.enum : undefined;
    const kept = Object.entries(part)
      .filter(([key]) => !judges || (!BOUNDS.has(key) && !(key === "enum" && offered !== undefined)))
      .map(([key, value]): [string, unknown] => [
        key,
        judges && key === "type" ? withoutWholeNumber(value) : copy(value),
      ]);
    if (offered !== undefined && part.type === undefined) kept.push(["type", typesOfChoice(offered)]);
    return Object.fromEntries(kept);
  };
  const copied = copy(root);
  return isNode(copied) ? copied : root;
}
