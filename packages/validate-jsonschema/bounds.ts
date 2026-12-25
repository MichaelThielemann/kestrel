import { isNode, targetOf, type Node } from "./pointer.ts";

/** Each keyword kestrel defines itself: a `bound`, which an entry of the trash may break, or `structure`, which it may not. */
export const OWN_KEYWORDS: Readonly<Record<string, "bound" | "structure">> = {
  "x-kestrel-accept": "structure",
  "x-kestrel-ascending": "structure",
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
  judge(root);
  return { judging, deciding };
}

function withoutWholeNumber(type: unknown): unknown {
  if (Array.isArray(type)) return [...new Set(type.map(withoutWholeNumber))];
  return type === "integer" ? "number" : type;
}

/**
 * A copy of `root` that says the same of the type, the structure and the allowed values, and nothing of how long, how
 * large or how many, nor of the rules of an input: without the bounds, and with `number` for `integer`. A bound in `if`,
 * `not`, `contains` or `propertyNames`, or in a part such a condition refers to, decides which rule applies and stays.
 */
export function withoutBounds(root: Node): Node {
  const { judging, deciding } = partsOf(root);
  const copy = (part: unknown): unknown => {
    if (Array.isArray(part)) return part.map(copy);
    if (!isNode(part) || deciding.has(part)) return part;
    const judges = judging.has(part);
    return Object.fromEntries(
      Object.entries(part)
        .filter(([key]) => !judges || !BOUNDS.has(key))
        .map(([key, value]) => [key, judges && key === "type" ? withoutWholeNumber(value) : copy(value)]),
    );
  };
  const copied = copy(root);
  return isNode(copied) ? copied : root;
}
