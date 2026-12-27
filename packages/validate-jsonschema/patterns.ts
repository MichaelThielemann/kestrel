import { RE2JS } from "re2js";

/** A compiled pattern in RE2 syntax. */
export interface Pattern {
  /** Whether the pattern occurs in `value`. Anchors `^` and `$` make it judge the whole value. */
  test(value: string): boolean;
}

/** A pattern that is not valid RE2 syntax; `cause` is the engine's error. */
export class PatternError extends Error {
  /** The pattern as it was given. */
  readonly pattern: string;

  constructor(pattern: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.pattern = pattern;
  }
}

/** Compiles `pattern`, or throws a {@link PatternError}. */
export function compilePattern(pattern: string): Pattern {
  try {
    const compiled = RE2JS.compile(pattern);
    return { test: (value) => compiled.test(value) };
  } catch (err) {
    throw new PatternError(pattern, err);
  }
}

const compiled = new Map<string, Pattern>();

/**
 * Whether `pattern` occurs in `value`: the matcher of `brokenValueRules`. Keeps each compiled pattern, so pass only
 * patterns from code, never one a user typed. Throws a {@link PatternError} like {@link compilePattern}.
 */
export function matchesPattern(pattern: string, value: string): boolean {
  let known = compiled.get(pattern);
  if (known === undefined) {
    known = compilePattern(pattern);
    compiled.set(pattern, known);
  }
  return known.test(value);
}

/** A regular expression of a JSON Schema and the JSON pointer, behind `#`, of where it stands. */
export interface SchemaPattern {
  place: string;
  pattern: string;
}

interface Located {
  node: unknown;
  place: string;
}

const SCHEMA = [
  "items",
  "additionalItems",
  "additionalProperties",
  "propertyNames",
  "contains",
  "not",
  "if",
  "then",
  "else",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contentSchema",
  "x-kestrel-filled-unless",
];
const SCHEMA_LISTS = ["allOf", "anyOf", "oneOf", "prefixItems", "items"];
const SCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pointer(place: string, segment: string): string {
  return `${place}/${segment.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function resolvePointer(root: Located, ref: string): Located | undefined {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined;
  let { node, place } = root;
  for (const encoded of ref.split("/").slice(1)) {
    let segment: string;
    try {
      segment = decodeURIComponent(encoded).replaceAll("~1", "/").replaceAll("~0", "~");
    } catch {
      return undefined;
    }
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, segment)) return undefined;
    node = Reflect.get(node, segment);
    place = pointer(place, segment);
  }
  return { node, place };
}

function walk(schema: unknown): { patterns: SchemaPattern[]; unfollowed: string[] } {
  const found: SchemaPattern[] = [];
  const unfollowed: string[] = [];
  const seen = new Set<object>();
  const visit = (node: unknown, place: string, base: Located): void => {
    if (!isObject(node) || seen.has(node)) return;
    seen.add(node);
    const root = typeof node.$id === "string" ? { node, place } : base;
    if (typeof node.pattern === "string") found.push({ place: pointer(place, "pattern"), pattern: node.pattern });
    for (const key of SCHEMA) visit(node[key], pointer(place, key), root);
    for (const key of SCHEMA_LISTS) {
      const list = node[key];
      if (Array.isArray(list))
        list.forEach((part, index) => visit(part, pointer(pointer(place, key), String(index)), root));
    }
    for (const key of SCHEMA_MAPS) {
      const map = node[key];
      if (!isObject(map)) continue;
      for (const [name, part] of Object.entries(map)) {
        const at = pointer(pointer(place, key), name);
        if (key === "patternProperties") found.push({ place: at, pattern: name });
        visit(part, at, root);
      }
    }
    if (typeof node.$ref !== "string") return;
    const target = resolvePointer(root, node.$ref);
    if (target === undefined) unfollowed.push(pointer(place, "$ref"));
    else visit(target.node, target.place, root);
  };
  visit(schema, "#", { node: schema, place: "#" });
  return { patterns: found, unfollowed };
}

/**
 * Every `pattern` and key of `patternProperties` in `schema`, each once, also behind a `$ref` by JSON pointer into any
 * container. The data of `const`, `enum`, `default` or `examples` is not read.
 */
export function schemaPatterns(schema: unknown): SchemaPattern[] {
  return walk(schema).patterns;
}

/** The places of each `$ref` in `schema` that {@link schemaPatterns} does not follow: by anchor, `$id` or address. */
export function unfollowedRefs(schema: unknown): string[] {
  return walk(schema).unfollowed;
}
