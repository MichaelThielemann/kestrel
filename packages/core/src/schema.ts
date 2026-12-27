import { boundaryCast } from "./cast.ts";
import type { JsonSchema, StepDescription } from "./defineModule.ts";
import { isRecord } from "./guards.ts";

export interface SchemaProblem {
  path: string;
  message: string;
}

/** A property a schema with `additionalProperties: false` refuses: `path` is the object that carries it, in the form of {@link SchemaProblem.path}. */
export interface UnknownProperty {
  path: string;
  property: string;
}

const ROOT = "$";

function child(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function subSchema(value: unknown): JsonSchema | undefined {
  return isRecord(value) ? value : undefined;
}

function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isRecord(value);
  return jsonType(value) === type;
}

function typeNames(type: unknown): string[] {
  if (typeof type === "string") return [type];
  if (Array.isArray(type)) return type.filter((t): t is string => typeof t === "string");
  return [];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function present(object: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(object, key) && object[key] !== undefined;
}

function onlyNonNull(branches: unknown[]): JsonSchema | undefined {
  const [first, ...others] = branches.filter((raw) => subSchema(raw)?.type !== "null");
  return others.length === 0 ? subSchema(first) : undefined;
}

function check(
  schema: JsonSchema,
  value: unknown,
  path: string,
  problems: SchemaProblem[],
  refused?: UnknownProperty[],
): void {
  const types = typeNames(schema.type);
  if (types.length > 0 && !types.some((t) => matchesType(value, t))) {
    problems.push({ path, message: `expected ${types.join(" or ")}, got ${jsonType(value)}` });
    return;
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => deepEqual(allowed, value))) {
    problems.push({ path, message: `expected one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}` });
  }
  if (Object.hasOwn(schema, "const") && !deepEqual(schema.const, value)) {
    problems.push({ path, message: `expected ${JSON.stringify(schema.const)}` });
  }

  if (typeof value === "string") {
    const length = [...value].length;
    let lengthHolds = true;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      problems.push({ path, message: `shorter than minLength ${schema.minLength}` });
      lengthHolds = false;
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      problems.push({ path, message: `longer than maxLength ${schema.maxLength}` });
      lengthHolds = false;
    }
    if (lengthHolds && typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      problems.push({ path, message: `does not match ${schema.pattern}` });
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum)
      problems.push({ path, message: `below minimum ${schema.minimum}` });
    if (typeof schema.maximum === "number" && value > schema.maximum)
      problems.push({ path, message: `above maximum ${schema.maximum}` });
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum)
      problems.push({ path, message: `not above exclusiveMinimum ${schema.exclusiveMinimum}` });
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum)
      problems.push({ path, message: `not below exclusiveMaximum ${schema.exclusiveMaximum}` });
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      problems.push({ path, message: `fewer than minItems ${schema.minItems}` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      problems.push({ path, message: `more than maxItems ${schema.maxItems}` });
    }
    const items = schema.items;
    if (Array.isArray(items)) {
      items.forEach((item, i) => {
        const sub = subSchema(item);
        if (sub && i < value.length) check(sub, value[i], `${path}[${i}]`, problems, refused);
      });
    } else {
      const sub = subSchema(items);
      if (sub) value.forEach((item, i) => check(sub, item, `${path}[${i}]`, problems, refused));
    }
  }

  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !present(value, key))
          problems.push({ path: child(path, key), message: "is required" });
      }
    }
    for (const [key, raw] of Object.entries(properties)) {
      const sub = subSchema(raw);
      if (sub && present(value, key)) check(sub, value[key], child(path, key), problems, refused);
    }
    const additional = schema.additionalProperties;
    const additionalSchema = subSchema(additional);
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) continue;
      if (additional === false) {
        problems.push({ path: child(path, key), message: "is not allowed by additionalProperties: false" });
        refused?.push({ path, property: key });
      } else if (additionalSchema && present(value, key))
        check(additionalSchema, value[key], child(path, key), problems, refused);
    }
    const count = Object.keys(value).filter((key) => present(value, key)).length;
    if (typeof schema.maxProperties === "number" && count > schema.maxProperties) {
      problems.push({ path, message: `more than maxProperties ${schema.maxProperties}` });
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter((raw) => {
      const sub = subSchema(raw);
      return sub !== undefined && validateSchema(sub, value).length === 0;
    }).length;
    if (matched !== 1)
      problems.push({
        path,
        message: `matches ${String(matched)} of ${String(schema.oneOf.length)} oneOf schemas, expected exactly 1`,
      });
  }
  const only = Array.isArray(schema.anyOf) && value !== null ? onlyNonNull(schema.anyOf) : undefined;
  if (only !== undefined) check(only, value, path, problems, refused);
  else if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((raw) => {
      const sub = subSchema(raw);
      return sub !== undefined && validateSchema(sub, value).length === 0;
    });
    if (!matched) problems.push({ path, message: `matches none of the ${String(schema.anyOf.length)} anyOf schemas` });
  }
}

function coerceValue(schema: JsonSchema, value: unknown): unknown {
  const types = typeNames(schema.type);
  if (typeof value === "string") {
    if (types.includes("integer") && /^-?\d+$/.test(value)) return Number(value);
    if (types.includes("number") && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
    if (types.includes("boolean") && (value === "true" || value === "false")) return value === "true";
    if (types.includes("array") && !types.includes("string"))
      return [coerceValue(subSchema(schema.items) ?? {}, value)];
  }
  if (Array.isArray(value) && types.includes("array")) {
    const items = subSchema(schema.items);
    return items ? value.map((item) => coerceValue(items, item)) : value;
  }
  return value;
}

/** Query parameters arrive as strings (or string arrays); this returns a copy converted to the declared types where the text allows it, leaving everything else untouched. */
export function coerceQuery(
  query: Record<string, JsonSchema>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(query)) {
    if (!present(values, key)) continue;
    out[key] = coerceValue(schema, values[key]);
  }
  return out;
}

/**
 * Checks `value` against the subset of JSON Schema a step declaration may use: `type`, `enum`, `const`,
 * `pattern`, `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
 * `minItems`, `maxItems`, `items`, `properties`, `required`, `additionalProperties` (boolean or schema),
 * `maxProperties`, `oneOf` and `anyOf`. Annotations and any other keyword are not evaluated; `boot()` refuses
 * a step declaration that carries a keyword outside the supported set. A `pattern` is run only on a string whose
 * length holds `minLength` and `maxLength`. A value other than `null` under an `anyOf` with one branch that is not
 * `{ type: "null" }` gets that branch's problems. Each property a closed object schema
 * refuses is also appended to `refused`, when given.
 */
export function validateSchema(schema: JsonSchema, value: unknown, refused?: UnknownProperty[]): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  check(schema, value, ROOT, problems, refused);
  return problems;
}

function mergeObjects(schemas: JsonSchema[]): JsonSchema | undefined {
  if (schemas.length === 0) return undefined;
  if (schemas.length === 1) return schemas[0];
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();
  for (const s of schemas) {
    Object.assign(properties, boundaryCast<Record<string, unknown>>(s.properties ?? {}, "json"));
    for (const r of boundaryCast<string[]>(s.required ?? [], "json")) required.add(r);
  }
  const merged: JsonSchema = { type: "object", properties };
  if (required.size > 0) merged.required = [...required].sort();
  if (schemas.some((s) => s.additionalProperties === false)) merged.additionalProperties = false;
  return merged;
}

function hasCombinator(schema: JsonSchema): boolean {
  return Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf) || Array.isArray(schema.allOf);
}

function isObjectSchema(schema: JsonSchema): boolean {
  return schema.type === "object" && !hasCombinator(schema);
}

function isObjectSchemaValue(value: unknown): value is JsonSchema {
  return isRecord(value) && isObjectSchema(value);
}

function isAmbiguousUnion(schema: JsonSchema): boolean {
  return schema.type === undefined && Array.isArray(schema.oneOf) && Array.isArray(schema.anyOf);
}

interface Union {
  keyword: "oneOf" | "anyOf";
  branches: unknown[];
}

function unionOf(schema: JsonSchema): Union | undefined {
  if (schema.type !== undefined) return undefined;
  if (Array.isArray(schema.oneOf)) return { keyword: "oneOf", branches: schema.oneOf };
  if (Array.isArray(schema.anyOf)) return { keyword: "anyOf", branches: schema.anyOf };
  return undefined;
}

function typeReason(schema: JsonSchema): string {
  if (Array.isArray(schema.type)) return `a type array (${schema.type.map((t) => JSON.stringify(t)).join(", ")})`;
  if (schema.type === "object" && hasCombinator(schema)) return `type "object" together with oneOf/anyOf/allOf`;
  if (typeof schema.type === "string") return `type "${schema.type}", not "object"`;
  if (Array.isArray(schema.allOf)) return "an allOf schema";
  return "a schema without a declared type";
}

function hasItemsArray(schema: JsonSchema): boolean {
  if (!isObjectSchema(schema)) return false;
  const properties = isRecord(schema.properties) ? schema.properties : undefined;
  const list = subSchema(properties?.items);
  return list !== undefined && list.type === "array";
}

function isListShaped(schema: JsonSchema): boolean {
  if (!hasItemsArray(schema)) return false;
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const list = subSchema(properties.items)!;
  return isObjectSchemaValue(list.items);
}

function mergeIntoListBranch(branch: JsonSchema, extension: JsonSchema): JsonSchema {
  const properties = isRecord(branch.properties) ? branch.properties : {};
  const list = subSchema(properties.items)!;
  const item = subSchema(list.items)!;
  return { ...branch, properties: { ...properties, items: { ...list, items: mergeObjects([item, extension])! } } };
}

function walkForMissingRequired(schema: unknown, path: string, hits: string[]): void {
  if (!isRecord(schema)) return;
  const properties = isRecord(schema.properties) ? schema.properties : undefined;
  if (properties !== undefined && !Object.hasOwn(schema, "required")) hits.push(path);
  if (properties !== undefined) {
    for (const [key, sub] of Object.entries(properties)) walkForMissingRequired(sub, `${path}.properties.${key}`, hits);
  }
  const items = schema.items;
  if (Array.isArray(items)) items.forEach((item, i) => walkForMissingRequired(item, `${path}.items[${i}]`, hits));
  else if (items !== undefined) walkForMissingRequired(items, `${path}.items`, hits);
  if (isRecord(schema.additionalProperties))
    walkForMissingRequired(schema.additionalProperties, `${path}.additionalProperties`, hits);
  for (const keyword of ["oneOf", "anyOf", "allOf"] as const) {
    const branches = schema[keyword];
    if (Array.isArray(branches))
      branches.forEach((branch, i) => walkForMissingRequired(branch, `${path}.${keyword}[${i}]`, hits));
  }
}

/** JSON paths (dotted, `$`-rooted) of every object schema under `schema` — including `schema` itself, its properties, array items, an object-valued `additionalProperties` and `oneOf`/`anyOf`/`allOf` branches — that declares `properties` without a `required` key. */
export function findMissingRequired(schema: JsonSchema, path = ROOT): string[] {
  const hits: string[] = [];
  walkForMissingRequired(schema, path, hits);
  return hits;
}

/** Which side of a step a declaration describes: what the step accepts (`input`, `query`) or what it answers (`output`, `extendsOutput`, `extendsItems`, `terminalOutput`). */
export type SchemaSide = "input" | "output";

/** A keyword a step declaration may not carry where it does, or not with its value. */
export interface SchemaKeywordProblem {
  /** The `$`-rooted JSON path of the schema that carries the keyword. */
  path: string;
  keyword: string;
  /** The keyword, the path and why it is refused, phrased to follow `declares`. */
  message: string;
}

const TYPE_NAMES: readonly string[] = ["string", "number", "integer", "boolean", "object", "array", "null"];
const DIALECTS: readonly string[] = [
  "https://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2019-09/schema",
  "http://json-schema.org/draft-07/schema#",
];
const ANNOTATIONS: ReadonlySet<string> = new Set([
  "description",
  "title",
  "default",
  "examples",
  "format",
  "$comment",
  "deprecated",
]);

type ValueCheck = (value: unknown) => string | undefined;

function isSchemaValue(value: unknown): boolean {
  return isRecord(value) || value === true;
}

function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

const count: ValueCheck = (v) =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? undefined : "a non-negative integer";
const bound: ValueCheck = (v) => (typeof v === "number" && Number.isFinite(v) ? undefined : "a number");
const branches: ValueCheck = (v) =>
  Array.isArray(v) && v.length > 0 && v.every(isRecord) ? undefined : "a non-empty array of schemas";
const isTypeName = (t: unknown): boolean => typeof t === "string" && TYPE_NAMES.includes(t);

const EVALUATED: ReadonlyMap<string, ValueCheck> = new Map<string, ValueCheck>([
  [
    "type",
    (v) =>
      isTypeName(v) || (Array.isArray(v) && v.length > 0 && v.every(isTypeName))
        ? undefined
        : `one of ${TYPE_NAMES.join(", ")} or a non-empty array of them`,
  ],
  ["enum", (v) => (Array.isArray(v) ? undefined : "an array")],
  ["const", () => undefined],
  ["pattern", (v) => (typeof v === "string" && compiles(v) ? undefined : "a regular expression as a string")],
  ["minLength", count],
  ["maxLength", count],
  ["minItems", count],
  ["maxItems", count],
  ["maxProperties", count],
  ["minimum", bound],
  ["maximum", bound],
  ["exclusiveMinimum", bound],
  ["exclusiveMaximum", bound],
  [
    "items",
    (v) =>
      isSchemaValue(v) || (Array.isArray(v) && v.every(isSchemaValue))
        ? undefined
        : "a schema, true or an array of them",
  ],
  [
    "properties",
    (v) =>
      isRecord(v) && Object.values(v).every(isSchemaValue) ? undefined : "an object whose members are schemas or true",
  ],
  ["required", (v) => (Array.isArray(v) && v.every((k) => typeof k === "string") ? undefined : "an array of strings")],
  ["additionalProperties", (v) => (typeof v === "boolean" || isRecord(v) ? undefined : "a boolean or a schema")],
  ["oneOf", branches],
  ["anyOf", branches],
]);

function dialectOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const bare = value.replace(/#$/, "");
  return DIALECTS.find((d) => d.replace(/#$/, "") === bare);
}

function shown(value: unknown): string {
  return isRecord(value) || Array.isArray(value) ? jsonType(value) : (JSON.stringify(value) ?? String(value));
}

const DIALECT_LIST = DIALECTS.map((d) => `"${d}"`).join(", ");

interface Walk {
  side: SchemaSide;
  tuplesRefused: boolean;
  hits: SchemaKeywordProblem[];
}

function keywordProblem(keyword: string, value: unknown, path: string, root: boolean, walk: Walk): string | undefined {
  if (keyword.startsWith("x-") || ANNOTATIONS.has(keyword)) return undefined;
  if (keyword === "readOnly")
    return walk.side === "input"
      ? `"readOnly" at ${path}, which an input or query schema does not allow; take the property out of that schema`
      : undefined;
  if (keyword === "writeOnly")
    return walk.side === "output"
      ? `"writeOnly" at ${path}, which an output schema does not allow; take the property out of that schema`
      : undefined;
  if (keyword === "$schema") {
    if (!root)
      return `"$schema" at ${path}, which only the root of a declaration may carry, with one of ${DIALECT_LIST}`;
    return dialectOf(value) === undefined
      ? `"$schema" ${shown(value)} at ${path}; the accepted values are ${DIALECT_LIST}`
      : undefined;
  }
  const check = EVALUATED.get(keyword);
  if (check === undefined) return `the schema keyword "${keyword}" at ${path}, which the validator does not evaluate`;
  const expected = check(value);
  if (expected !== undefined)
    return `"${keyword}" at ${path} with a value the validator cannot evaluate: expected ${expected}, got ${shown(value)}`;
  if (keyword === "items" && Array.isArray(value) && walk.tuplesRefused)
    return `"items" as an array at ${path} under the 2020-12 $schema, which spells a tuple prefixItems, a keyword the validator does not evaluate`;
  return undefined;
}

function walkKeywords(schema: unknown, path: string, root: boolean, walk: Walk): void {
  if (!isRecord(schema)) return;
  const refused = new Set<string>();
  for (const [keyword, value] of Object.entries(schema)) {
    const message = keywordProblem(keyword, value, path, root, walk);
    if (message === undefined) continue;
    walk.hits.push({ path, keyword, message });
    refused.add(keyword);
  }
  if (schema.pattern !== undefined && schema.maxLength === undefined && !refused.has("pattern")) {
    walk.hits.push({
      path,
      keyword: "pattern",
      message: `"pattern" at ${path} without "maxLength" at the same node, so it would run on a string of any length; add "maxLength" there (with zod: .max(n))`,
    });
  }
  if (!refused.has("properties") && isRecord(schema.properties)) {
    for (const [key, sub] of Object.entries(schema.properties))
      walkKeywords(sub, `${path}.properties.${key}`, false, walk);
  }
  const items = schema.items;
  if (!refused.has("items")) {
    if (Array.isArray(items)) items.forEach((item, i) => walkKeywords(item, `${path}.items[${i}]`, false, walk));
    else walkKeywords(items, `${path}.items`, false, walk);
  }
  if (!refused.has("additionalProperties"))
    walkKeywords(schema.additionalProperties, `${path}.additionalProperties`, false, walk);
  for (const keyword of ["oneOf", "anyOf"] as const) {
    const list = schema[keyword];
    if (!refused.has(keyword) && Array.isArray(list))
      list.forEach((branch, i) => walkKeywords(branch, `${path}.${keyword}[${i}]`, false, walk));
  }
}

/**
 * Every keyword under the declaration `schema` — at the schema itself, its properties, array items, a schema-valued
 * `additionalProperties` and `oneOf`/`anyOf` branches — that a step may not declare there: one {@link validateSchema}
 * does not evaluate, one it evaluates but with a value of the wrong kind, `readOnly` on the input side, `writeOnly` on
 * the output side, `$schema` below the root or naming a dialect it does not accept, an array `items` under the
 * newest accepted dialect, which spells a tuple `prefixItems`, and a `pattern` without `maxLength` beside it. The annotations `description`, `title`, `default`, `examples`, `format`,
 * `$comment`, `deprecated` and `x-*` are accepted everywhere. A keyword it reports is not descended into.
 */
export function findSchemaKeywordProblems(schema: JsonSchema, side: SchemaSide, path = ROOT): SchemaKeywordProblem[] {
  const walk: Walk = { side, tuplesRefused: dialectOf(schema.$schema) === DIALECTS[0], hits: [] };
  walkKeywords(schema, path, true, walk);
  return walk.hits;
}

/**
 * Folds a pipeline's step descriptions, in order, into the schema its result ends up matching: `output`
 * replaces the active schema; `extendsOutput` merges into it, becomes the output if there was none yet,
 * or merges into every branch of a `oneOf`/`anyOf`; `extendsItems` merges into a list output's
 * `items[]` — the list-shaped branches of a union, or the root of a non-list object schema. Every
 * schema an `extendsOutput`/`extendsItems` merges is itself required to be an object schema.
 *
 * `onFoldContradiction`, when given, is called instead of applying a merge that cannot be expressed this
 * way: the index of the step, which of the two keywords it used, a plain-text reason, and the index of
 * the earlier step that set the active schema it tried to fold onto (absent when there was none). The
 * active schema is left unchanged when this fires.
 */
export function resolveOutputSchema(
  descriptions: readonly StepDescription[],
  onFoldContradiction?: (
    index: number,
    keyword: "extendsOutput" | "extendsItems",
    reason: string,
    sourceIndex?: number,
  ) => void,
): JsonSchema | undefined {
  let current: JsonSchema | undefined;
  let sourceIndex = -1;
  const fail = (index: number, keyword: "extendsOutput" | "extendsItems", reason: string): void => {
    onFoldContradiction?.(index, keyword, reason, sourceIndex === -1 ? undefined : sourceIndex);
  };

  descriptions.forEach((d, index) => {
    if (d.output !== undefined) {
      current = d.output;
      sourceIndex = index;
    } else if (d.extendsOutput !== undefined) {
      const extension = d.extendsOutput;
      if (!isObjectSchema(extension)) {
        fail(index, "extendsOutput", "the extension is not an object schema");
      } else if (current === undefined) {
        current = extension;
        sourceIndex = index;
      } else if (isObjectSchema(current)) {
        current = mergeObjects([current, extension]);
      } else if (isAmbiguousUnion(current)) {
        fail(index, "extendsOutput", "a schema with both oneOf and anyOf");
      } else {
        const union = unionOf(current);
        if (union === undefined) fail(index, "extendsOutput", typeReason(current));
        else if (!union.branches.every(isObjectSchemaValue))
          fail(index, "extendsOutput", "a union with a non-object branch");
        else current = { ...current, [union.keyword]: union.branches.map((b) => mergeObjects([b, extension])) };
      }
    }
    if (d.extendsItems !== undefined) {
      const extension = d.extendsItems;
      if (!isObjectSchema(extension)) {
        fail(index, "extendsItems", "the extension is not an object schema");
      } else if (current === undefined) {
        current = extension;
        sourceIndex = index;
      } else if (isListShaped(current)) {
        current = mergeIntoListBranch(current, extension);
      } else if (hasItemsArray(current)) {
        fail(index, "extendsItems", "list items are not an object schema");
      } else if (isObjectSchema(current)) {
        current = mergeObjects([current, extension]);
      } else if (isAmbiguousUnion(current)) {
        fail(index, "extendsItems", "a schema with both oneOf and anyOf");
      } else {
        const union = unionOf(current);
        if (union === undefined) fail(index, "extendsItems", typeReason(current));
        else if (!union.branches.every(isObjectSchemaValue))
          fail(index, "extendsItems", "a union with a non-object branch");
        else if (union.branches.some((b) => hasItemsArray(b) && !isListShaped(b)))
          fail(index, "extendsItems", "a union branch's list items are not an object schema");
        else if (!union.branches.some(isListShaped)) fail(index, "extendsItems", "a union with no list-shaped branch");
        else
          current = {
            ...current,
            [union.keyword]: union.branches.map((b) =>
              isListShaped(b) ? mergeIntoListBranch(b, extension) : mergeObjects([b, extension]),
            ),
          };
      }
    }
  });
  return current;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isRecord(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys(value[key])]),
    );
  return value;
}

function sameSchema(a: JsonSchema, b: JsonSchema): boolean {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

/**
 * Every shape a successful run's `result` can take: the fold of {@link resolveOutputSchema}, then
 * each step's `terminalOutput` in pipeline order, as one `anyOf`. A schema equal to one already
 * listed (keys sorted) is left out; without a fold or without a distinct `terminalOutput` the fold
 * is returned as is.
 */
export function resolveResultSchema(descriptions: readonly StepDescription[]): JsonSchema | undefined {
  const fold = resolveOutputSchema(descriptions);
  if (fold === undefined) return undefined;
  const shapes: JsonSchema[] = [fold];
  for (const d of descriptions) {
    const terminal = d.terminalOutput;
    if (terminal === undefined || shapes.some((s) => sameSchema(s, terminal))) continue;
    shapes.push(terminal);
  }
  return shapes.length < 2 ? fold : { anyOf: shapes };
}
