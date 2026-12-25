import { isNode, targetOf, type Node } from "./pointer.ts";

const BOUNDS: ReadonlySet<string> = new Set(["maxLength", "minLength", "maximum", "minimum", "exclusiveMaximum", "exclusiveMinimum", "multipleOf", "maxItems", "minItems", "maxProperties", "minProperties"]);
const CONDITIONS: ReadonlySet<string> = new Set(["if", "not", "contains", "propertyNames"]);
const SCHEMAS: ReadonlySet<string> = new Set(["then", "else", "items", "additionalProperties", "unevaluatedItems", "unevaluatedProperties"]);
const LISTS: ReadonlySet<string> = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const NAMED: ReadonlySet<string> = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"]);

function mapSchemas(schema: Node, map: (part: unknown) => unknown): Node {
  return Object.fromEntries(
    Object.entries(schema).map(([key, part]) => {
      if (SCHEMAS.has(key)) return [key, map(part)];
      if (LISTS.has(key) && Array.isArray(part)) return [key, part.map((entry) => map(entry))];
      if (NAMED.has(key) && isNode(part)) return [key, Object.fromEntries(Object.entries(part).map(([name, entry]) => [name, map(entry)]))];
      return [key, part];
    }),
  );
}

function partsOfConditions(root: Node): ReadonlySet<unknown> {
  const parts = new Set<unknown>();
  const hold = (part: unknown): void => {
    if (!isNode(part) || parts.has(part)) return;
    parts.add(part);
    if (typeof part.$ref === "string") hold(targetOf(root, part.$ref) ?? root);
    for (const inner of Object.values(part)) hold(inner);
  };
  const seek = (schema: unknown): unknown => {
    if (!isNode(schema)) return schema;
    for (const [key, part] of Object.entries(schema)) if (CONDITIONS.has(key)) hold(part);
    return mapSchemas(schema, seek);
  };
  seek(root);
  return parts;
}

function withoutWholeNumber(type: unknown): unknown {
  if (Array.isArray(type)) return [...new Set(type.map(withoutWholeNumber))];
  return type === "integer" ? "number" : type;
}

/**
 * A copy of `root` that says the same of the type, the structure and the allowed values, and nothing of how long, how
 * large or how many: without the bounds, and with `number` for `integer`. A bound in `if`, `not`, `contains` or
 * `propertyNames`, or in a part such a condition refers to, decides which rule applies and stays.
 */
export function withoutBounds(root: Node): Node {
  const held = partsOfConditions(root);
  const strip = (schema: unknown): unknown => {
    if (!isNode(schema) || held.has(schema)) return schema;
    const { type, ...rest } = Object.fromEntries(Object.entries(mapSchemas(schema, strip)).filter(([key]) => !BOUNDS.has(key)));
    return type === undefined ? rest : { ...rest, type: withoutWholeNumber(type) };
  };
  const stripped = strip(root);
  return isNode(stripped) ? stripped : root;
}
