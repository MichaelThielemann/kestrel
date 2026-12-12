import { declaresType, isSchemaNode, resolveSchema, typeTag, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { isMediaTypePattern, mediaTypeEssence } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";

/** The JSON Schema keyword that marks a string position as holding an id of a references target. */
export const REF_KEYWORD = "x-kestrel-ref";

/**
 * The JSON Schema keyword that, next to an `x-kestrel-ref` naming a media target, lists the media type patterns
 * (`"video/*"`, `"video/mp4"`) a file referenced at that position may have, matched as `mediaTypeMatches` does.
 */
export const ACCEPT_KEYWORD = "x-kestrel-accept";

/** An id found at a marked position of a json field, with the target the schema names for it. */
export interface SchemaRef {
  target: string;
  id: string;
}

/** Where a marked id sits in a json field value: the keys and indexes from the value's root. */
export type ValuePath = ReadonlyArray<string | number>;

/** A marked id and the position it was found at. */
export interface SchemaRefAt extends SchemaRef {
  path: ValuePath;
  /** The patterns `x-kestrel-accept` lists next to the marker; absent without the keyword, empty when it lists none. */
  accept?: readonly string[];
}

/** Whether `pattern` is an `isMediaTypePattern` pattern without parameters, the form `accept` and `x-kestrel-accept` take. */
export function isAcceptPattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  return isMediaTypePattern(pattern) && (trimmed === "*" || mediaTypeEssence(pattern) === trimmed.toLowerCase());
}

function acceptList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((pattern): pattern is string => typeof pattern === "string") : [];
}

const WALKED_KEYWORDS = new Set(["$ref", "$defs", "definitions", "oneOf", "anyOf", "allOf", "properties", "additionalProperties", "items", "type", "const", REF_KEYWORD]);
const NAME_MAPS = new Set(["$defs", "definitions", "properties"]);

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function branches(root: SchemaNode, candidates: unknown[], value: unknown): unknown[] {
  const resolved = candidates.map((candidate) => ({ candidate, schema: resolveSchema(root, candidate) }));
  const tag = isSchemaNode(value) ? value.type : undefined;
  return resolved
    .filter(({ schema }) => {
      if (schema === undefined) return false;
      const own = typeTag(schema);
      if (own !== undefined) return own === tag;
      return schema.type === undefined || declaresType(schema, value);
    })
    .map(({ candidate }) => candidate);
}

function walk(root: SchemaNode, schema: unknown, value: unknown, path: ValuePath, out: SchemaRefAt[], seen: Set<unknown>): void {
  if (seen.has(schema)) return;
  seen.add(schema);
  const s = resolveSchema(root, schema);
  if (!s) return;
  if (seen.has(s) && s !== schema) return;
  seen.add(s);
  const target = s[REF_KEYWORD];
  if (typeof value === "string" && typeof target === "string" && target !== "" && value !== "") {
    out.push(Object.hasOwn(s, ACCEPT_KEYWORD) ? { target, id: value, path, accept: acceptList(s[ACCEPT_KEYWORD]) } : { target, id: value, path });
  }
  for (const member of list(s.allOf)) walk(root, member, value, path, out, seen);
  for (const union of [s.oneOf, s.anyOf]) {
    for (const branch of branches(root, list(union), value)) walk(root, branch, value, path, out, seen);
  }
  if (Array.isArray(value)) {
    if (s.items !== undefined) for (const [index, item] of value.entries()) walk(root, s.items, item, [...path, index], out, new Set());
    return;
  }
  if (isSchemaNode(value)) {
    const properties = isSchemaNode(s.properties) ? s.properties : {};
    for (const [key, child] of Object.entries(value)) {
      const childSchema = properties[key] ?? (isSchemaNode(s.additionalProperties) ? s.additionalProperties : undefined);
      if (childSchema !== undefined) walk(root, childSchema, child, [...path, key], out, new Set());
    }
  }
}

/**
 * Every non-empty string in `value` whose position in `schema` carries `"x-kestrel-ref": "<target>"`, deduped.
 * The walk follows local `$ref`s (a marker next to a `$ref` counts), every `allOf` member, every `oneOf`/`anyOf`
 * branch that fits the value (by its `type` const, else by its `type`), `properties`, `additionalProperties` and
 * `items`. It errs towards finding an id: a branch without `type` is walked for any value.
 */
export function collectSchemaRefs(schema: Record<string, unknown>, value: unknown): SchemaRef[] {
  const out = new Map<string, SchemaRef>();
  for (const { target, id } of schemaRefPositions(schema, value)) if (!out.has(`${target}\u0000${id}`)) out.set(`${target}\u0000${id}`, { target, id });
  return [...out.values()];
}

/** Every position `collectSchemaRefs` finds an id at, in walk order, one entry per visit and not deduped. */
export function schemaRefPositions(schema: Record<string, unknown>, value: unknown): SchemaRefAt[] {
  const out: SchemaRefAt[] = [];
  walk(schema, schema, value, [], out, new Set());
  return out;
}

/** The keywords of `schema` that decide what `collectSchemaRefs` finds, dropping annotations and validation-only keywords. */
export function walkedProjection(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(walkedProjection);
  if (!isSchemaNode(schema)) return schema;
  const out: SchemaNode = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!WALKED_KEYWORDS.has(key)) continue;
    out[key] = NAME_MAPS.has(key) && isSchemaNode(value) ? Object.fromEntries(Object.entries(value).map(([name, child]) => [name, walkedProjection(child)])) : walkedProjection(value);
  }
  return out;
}

function pointerPart(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function refTarget(root: SchemaNode, ref: string): unknown {
  return ref
    .slice(2)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>((node, key) => (isSchemaNode(node) ? node[key] : undefined), root);
}

function eachAccept(root: SchemaNode, node: unknown, pointer: string, visit: (node: SchemaNode, pointer: string) => void, seen: Set<unknown>): void {
  if (!isSchemaNode(node) || seen.has(node)) return;
  seen.add(node);
  if (Object.hasOwn(node, ACCEPT_KEYWORD)) visit(node, pointer);
  if (typeof node.$ref === "string" && node.$ref.startsWith("#/")) eachAccept(root, refTarget(root, node.$ref), node.$ref, visit, seen);
  for (const key of NAME_MAPS) {
    const map = node[key];
    if (isSchemaNode(map)) for (const [name, child] of Object.entries(map)) eachAccept(root, child, `${pointer}/${key}/${pointerPart(name)}`, visit, seen);
  }
  for (const key of ["allOf", "oneOf", "anyOf"]) for (const [index, child] of list(node[key]).entries()) eachAccept(root, child, `${pointer}/${key}/${index}`, visit, seen);
  for (const key of ["items", "additionalProperties"]) eachAccept(root, node[key], `${pointer}/${key}`, visit, seen);
}

/**
 * Every `x-kestrel-accept` in `schema`, under a keyword or a local `$ref` the walk follows, that cannot work: one that is not a
 * non-empty list of {@link isAcceptPattern} patterns, one without an `x-kestrel-ref` next to it (after `$ref`s),
 * and one whose marker names a target `mediaTarget` answers `false` for. A target it answers `undefined` for is
 * not configured, and its marker is ignored like the ids it marks.
 */
export function acceptProblems(schema: Record<string, unknown>, mediaTarget: (target: string) => boolean | undefined): string[] {
  const out: string[] = [];
  eachAccept(
    schema,
    schema,
    "#",
    (node, pointer) => {
      const patterns = node[ACCEPT_KEYWORD];
      const target = (resolveSchema(schema, node) ?? node)[REF_KEYWORD];
      const where = `${ACCEPT_KEYWORD} at ${pointer}`;
      if (!Array.isArray(patterns) || patterns.length === 0 || !patterns.every((pattern) => typeof pattern === "string" && isAcceptPattern(pattern))) {
        out.push(`${where} must be a non-empty list of media type patterns such as "video/*" or "video/mp4"`);
      } else if (typeof target !== "string" || target === "") {
        out.push(`${where} needs ${REF_KEYWORD} next to it`);
      } else if (mediaTarget(target) === false) {
        out.push(`${where} sits next to ${REF_KEYWORD} "${target}", which is not a media target`);
      }
    },
    new Set(),
  );
  return out;
}

/** Whether `schema` has an `x-kestrel-accept` under a keyword or a local `$ref` the walk follows, the ones {@link acceptProblems} checks. */
export function carriesAccept(schema: Record<string, unknown>): boolean {
  let found = false;
  eachAccept(
    schema,
    schema,
    "#",
    () => {
      found = true;
    },
    new Set(),
  );
  return found;
}
