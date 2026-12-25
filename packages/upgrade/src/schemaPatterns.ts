/** A regular expression of a JSON Schema and the JSON pointer, behind `#`, of where it stands. */
export interface SchemaPattern {
  place: string;
  pattern: string;
}

const SCHEMA = ["items", "additionalItems", "additionalProperties", "propertyNames", "contains", "not", "if", "then", "else", "unevaluatedItems", "unevaluatedProperties", "contentSchema", "x-kestrel-filled-unless"];
const SCHEMA_LISTS = ["allOf", "anyOf", "oneOf", "prefixItems", "items"];
const SCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pointer(place: string, segment: string): string {
  return `${place}/${segment.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

/** Every `pattern` and key of `patternProperties` in `schema`, without the data of `const`, `enum`, `default` or `examples`. */
export function schemaPatterns(schema: unknown): SchemaPattern[] {
  const found: SchemaPattern[] = [];
  const visit = (node: unknown, place: string): void => {
    if (!isObject(node)) return;
    if (typeof node.pattern === "string") found.push({ place: pointer(place, "pattern"), pattern: node.pattern });
    for (const key of SCHEMA) visit(node[key], pointer(place, key));
    for (const key of SCHEMA_LISTS) {
      const list = node[key];
      if (Array.isArray(list)) list.forEach((part, index) => visit(part, pointer(pointer(place, key), String(index))));
    }
    for (const key of SCHEMA_MAPS) {
      const map = node[key];
      if (!isObject(map)) continue;
      for (const [name, part] of Object.entries(map)) {
        const at = pointer(pointer(place, key), name);
        if (key === "patternProperties") found.push({ place: at, pattern: name });
        visit(part, at);
      }
    }
  };
  visit(schema, "#");
  return found;
}

/** Whether `pattern` uses `\s` or `\S`, which RE2 reads as ASCII white space only. */
export function classEscapeIn(pattern: string): boolean {
  return /(?<!\\)(?:\\\\)*\\[sS]/.test(pattern);
}
