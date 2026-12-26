import { declaresType, isSchemaNode, type SchemaNode } from "./json-schema.ts";
import type { SchemaMark } from "./schema-marks.ts";
import type { PatternMatcher } from "./value-rules.ts";

/** The keys and indexes that lead from a value down to one inside it. */
export type ValuePath = ReadonlyArray<string | number>;

/** A schema that judges a value: its node, then the nodes its chain of `$ref`s leads to. The value has to pass each of them. */
export type Judge = readonly SchemaNode[];

/** A mark nothing reads where it stands. */
export interface UnreadMark {
  /** The JSON Pointer, behind `#`, of the node that carries the mark, or of the `$ref` that cannot be followed. */
  place: string;
  /** What does not work and why. */
  message: string;
  /** What to change. */
  hint: string;
}

const NAMED = 5;

/** `found` in one sentence, each with its hint, as the reason a start is refused with: the first five and how many more there are. */
export function unreadMarksText(found: readonly UnreadMark[]): string {
  const more = found.length > NAMED ? [`and ${found.length - NAMED} more`] : [];
  return [...found.slice(0, NAMED).map(({ message, hint }) => `${message}; ${hint}`), ...more].join("; ");
}

/** A node of a schema and the JSON Pointer, behind `#`, of where it stands. */
export interface NodeAt {
  node: SchemaNode;
  place: string;
}

/** A member an object schema gives fixed values: a `const`, or an `enum`, that is no object and no list. */
export interface FixedMember {
  name: string;
  values: readonly unknown[];
}

/** What a schema says about each part of a value: the one walk for everything that reads marks. */
export interface SchemaWalk {
  /**
   * `value` with every string the schema says something about replaced by the answer of `visit`, which gets all schemas
   * that judge the string: through `$ref`, every member of `allOf`, and every branch of `oneOf` and `anyOf` the value
   * can match. A branch is left out only when its `type`, or a `const` or `enum` of one of its `properties`, contradicts
   * the value, so an object without that member is taken to match the branch. Of a member the schemas are
   * those of `properties` and of each matching name of `patternProperties`, else `additionalProperties`; of an entry
   * that of `prefixItems` at its index, else `items`.
   */
  mapStrings(value: unknown, visit: (text: string, judges: readonly Judge[], path: ValuePath) => string): unknown;
  /** The nodes `node` leads to by `$ref`, itself first. */
  chainOf(node: SchemaNode): Judge;
  /** The members `node` itself gives fixed values, those behind a `$ref` in its `properties` included. */
  fixedOf(node: SchemaNode): readonly FixedMember[];
  /** What `node` itself says about the member `key` of an object: its schemas, `undefined` where it says nothing. */
  membersOf(node: SchemaNode, key: string): unknown[];
  /** What `node` itself says about the entry at `index` of a list: a schema, or `undefined`. */
  entryOf(node: SchemaNode, index: number): unknown;
  /** Every node some value can lead `mapStrings` to, each once. */
  nodes(): NodeAt[];
  /**
   * The marks that stand where `mapStrings`, or the validator for a mark it reads, never looks: under every keyword it
   * does not follow, unknown ones included. A `$defs` entry, or a part under an unknown keyword, that a `$ref` leads to
   * counts where the `$ref` stands.
   */
  unread(marks: readonly SchemaMark[]): UnreadMark[];
}

interface Origin {
  place: string;
  base: SchemaNode;
  isDisputed: boolean;
}

interface Part {
  node: unknown;
  place: string;
  isSchema: boolean;
}

interface Lost {
  part: Part;
  keyword: string;
  isKnown: boolean;
}

const LISTS: ReadonlySet<string> = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const MAPS: ReadonlySet<string> = new Set(["properties", "patternProperties", "dependentSchemas", "dependencies"]);
const FOLLOWED: ReadonlySet<string> = new Set(["allOf", "anyOf", "oneOf", "properties", "patternProperties", "additionalProperties", "prefixItems", "items"]);
const JUDGED: ReadonlySet<string> = new Set([...FOLLOWED, "if", "then", "else", "contains", "dependentSchemas", "dependencies", "unevaluatedItems", "unevaluatedProperties", "x-kestrel-filled-unless"]);
const KNOWN: ReadonlySet<string> = new Set([...JUDGED, "not", "propertyNames", "contentSchema"]);
const SINGLE: ReadonlySet<string> = new Set([...KNOWN].filter((keyword) => !LISTS.has(keyword) && !MAPS.has(keyword)));
const NOT_JUDGING: ReadonlySet<string> = new Set(["$defs", "definitions", "const", "enum", "default", "examples"]);
const ID_IGNORED: ReadonlySet<string> = new Set(["properties", "patternProperties", "enum", "dependencies", "definitions"]);
const REFS = ["$ref", "$dynamicRef", "$recursiveRef"];
const READ = "through properties, patternProperties, additionalProperties, prefixItems, items, allOf, anyOf, oneOf or a $ref";

const under = (place: string, segment: string): string => `${place}/${segment.replaceAll("~", "~0").replaceAll("/", "~1")}`;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function visitAll<T extends object>(start: readonly T[], next: (item: T) => readonly T[]): void {
  const open: T[] = [];
  const add = (items: readonly T[]): void => [...items].reverse().forEach((item) => open.push(item));
  add(start);
  for (let item = open.pop(); item !== undefined; item = open.pop()) add(next(item));
}

function partsOf(keyword: string, value: unknown, place: string): Part[] {
  if (LISTS.has(keyword) && Array.isArray(value)) return value.map((node: unknown, index) => ({ node, place: under(place, String(index)), isSchema: true }));
  if (MAPS.has(keyword) && isSchemaNode(value)) return Object.entries(value).map(([name, node]) => ({ node, place: under(place, name), isSchema: true }));
  return [{ node: value, place, isSchema: SINGLE.has(keyword) && isSchemaNode(value) }];
}

function withoutSharedNodes(node: SchemaNode): SchemaNode {
  const copy = (part: unknown): unknown => (Array.isArray(part) ? part.map(copy) : isSchemaNode(part) ? withoutSharedNodes(part) : part);
  return Object.fromEntries(Object.entries(node).map(([key, part]) => [key, copy(part)]));
}

function originsOf(root: SchemaNode): { origins: Map<object, Origin>; anchors: Map<SchemaNode, Map<string, SchemaNode | undefined>> } {
  const origins = new Map<object, Origin>();
  const anchors = new Map<SchemaNode, Map<string, SchemaNode | undefined>>();
  const visit = (node: unknown, place: string, around: SchemaNode, name = "", wasDisputed = false): void => {
    if (typeof node !== "object" || node === null) return;
    const hasId = isSchemaNode(node) && typeof node.$id === "string";
    const base = hasId ? node : around;
    const isDisputed = wasDisputed || (hasId && ID_IGNORED.has(name));
    origins.set(node, { place, base, isDisputed });
    if (isSchemaNode(node)) {
      const known = anchors.get(base) ?? new Map<string, SchemaNode | undefined>();
      for (const name of [node.$anchor, node.$dynamicAnchor]) if (typeof name === "string") anchors.set(base, known.set(name, known.has(name) ? undefined : node));
    }
    for (const [key, part] of Object.entries(node)) visit(part, under(place, key), base, key, isDisputed);
  };
  visit(root, "#", root);
  return { origins, anchors };
}

function atPointer(base: SchemaNode, pointer: string): unknown {
  let node: unknown = base;
  for (const encoded of pointer.split("/").slice(1)) {
    let key: string;
    try {
      key = decodeURIComponent(encoded).replaceAll("~1", "/").replaceAll("~0", "~");
    } catch {
      return undefined;
    }
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, key)) return undefined;
    node = Reflect.get(node, key);
  }
  return node;
}

function fixedValues(node: SchemaNode): readonly unknown[] | undefined {
  const values = Object.hasOwn(node, "const") ? [node.const] : node.enum;
  return Array.isArray(values) && values.every((value) => typeof value !== "object" || value === null) ? values : undefined;
}

function createWalk(given: SchemaNode, matches: PatternMatcher): SchemaWalk {
  const root = withoutSharedNodes(given);
  const { origins, anchors } = originsOf(root);
  const chains = new Map<SchemaNode, Judge>();

  const targetOf = (node: SchemaNode): unknown => {
    if (typeof node.$ref !== "string") return undefined;
    const { base, isDisputed } = origins.get(node) ?? { base: root, isDisputed: false };
    if (isDisputed) return undefined;
    if (node.$ref === "#" || node.$ref === "#/") return base;
    if (node.$ref.startsWith("#/")) return atPointer(base, node.$ref);
    return node.$ref.startsWith("#") ? anchors.get(base)?.get(node.$ref.slice(1)) : undefined;
  };

  const chainOf = (node: SchemaNode): Judge => {
    const known = chains.get(node);
    if (known !== undefined) return known;
    const chain = [node];
    for (let next = targetOf(node); isSchemaNode(next) && !chain.includes(next); next = targetOf(next)) chain.push(next);
    chains.set(node, chain);
    return chain;
  };

  const fixed = new Map<SchemaNode, readonly FixedMember[]>();
  const fixedOf = (node: SchemaNode): readonly FixedMember[] => {
    const known = fixed.get(node);
    if (known !== undefined) return known;
    const members = isSchemaNode(node.properties) ? Object.entries(node.properties) : [];
    const found = members.flatMap(([name, member]) =>
      (isSchemaNode(member) ? chainOf(member) : []).flatMap((part) => {
        const values = fixedValues(part);
        return values === undefined ? [] : [{ name, values }];
      }),
    );
    fixed.set(node, found);
    return found;
  };

  const fixedAllow = (node: SchemaNode, value: unknown): boolean => !isSchemaNode(value) || fixedOf(node).every(({ name, values }) => !Object.hasOwn(value, name) || values.includes(value[name]));
  const canMatch = (branch: SchemaNode, value: unknown): boolean => chainOf(branch).every((node) => (node.type === undefined || declaresType(node, value)) && fixedAllow(node, value));

  const judgesOf = (schemas: readonly unknown[], value: unknown): Judge[] => {
    const judges = new Map<SchemaNode, Judge>();
    visitAll(schemas.filter(isSchemaNode), (schema) => {
      if (judges.has(schema)) return [];
      const chain = chainOf(schema);
      judges.set(schema, chain);
      return chain.flatMap((node) => [...list(node.allOf).filter(isSchemaNode), ...[...list(node.oneOf), ...list(node.anyOf)].filter(isSchemaNode).filter((branch) => canMatch(branch, value))]);
    });
    return [...judges.values()];
  };

  const membersOf = (node: SchemaNode, key: string): unknown[] => {
    const named = isSchemaNode(node.properties) && Object.hasOwn(node.properties, key) ? [node.properties[key]] : [];
    const patterned = isSchemaNode(node.patternProperties) ? Object.entries(node.patternProperties).flatMap(([pattern, schema]) => (matches(pattern, key) ? [schema] : [])) : [];
    return named.length + patterned.length > 0 ? [...named, ...patterned] : [node.additionalProperties];
  };

  const entryOf = (node: SchemaNode, index: number): unknown => {
    const first = list(node.prefixItems);
    return index < first.length ? first[index] : node.items;
  };

  const survey = (followed: ReadonlySet<string>, on: { reached?: (at: NodeAt) => void; lost?: (at: NodeAt, keyword: string) => void; unfollowed?: (place: string, isDisputed: boolean) => void }): void => {
    const reached = new Set<object>();
    const beside: Lost[] = [];
    const targetsOf = (node: SchemaNode, place: string): Part[] => {
      const target = targetOf(node);
      for (const ref of REFS) if (typeof node[ref] === "string" && (ref !== "$ref" || target === undefined)) on.unfollowed?.(under(place, ref), origins.get(node)?.isDisputed === true);
      return typeof target === "object" && target !== null ? [{ node: target, place: origins.get(target)?.place ?? place, isSchema: true }] : [];
    };
    visitAll<Part>([{ node: root, place: "#", isSchema: true }], ({ node, place }) => {
      if (!isSchemaNode(node) || reached.has(node)) return [];
      reached.add(node);
      on.reached?.({ node, place });
      const next = targetsOf(node, place);
      for (const [keyword, value] of Object.entries(node)) {
        if (NOT_JUDGING.has(keyword)) continue;
        const at = under(place, keyword);
        for (const part of partsOf(keyword, value, at)) {
          if (followed.has(keyword) && part.isSchema) next.push(part);
          else beside.push({ part, keyword: at, isKnown: KNOWN.has(keyword) });
        }
      }
      return next;
    });
    for (const { part: start, keyword, isKnown } of beside) {
      const seen = new Set<object>();
      visitAll<{ part: Part; isTarget: boolean }>([{ part: start, isTarget: false }], ({ part: { node, place, isSchema }, isTarget }) => {
        if (typeof node !== "object" || node === null || seen.has(node)) return [];
        if (!isKnown && !isTarget && reached.has(node)) return [];
        seen.add(node);
        if (!isSchemaNode(node)) return list(node).map((entry, index) => ({ part: { node: entry, place: under(place, String(index)), isSchema: false }, isTarget }));
        on.lost?.({ node, place }, keyword);
        const parts = Object.entries(node).flatMap(([key, value]) => (isSchema && NOT_JUDGING.has(key) ? [] : partsOf(key, value, under(place, key))));
        return [...targetsOf(node, place).map((part) => ({ part, isTarget: true })), ...parts.map((part) => ({ part, isTarget }))];
      });
    }
  };

  return {
    chainOf,
    fixedOf,
    membersOf,
    entryOf,
    mapStrings(whole, visit) {
      const map = (schemas: readonly unknown[], value: unknown, path: ValuePath): unknown => {
        if (typeof value !== "string" && (typeof value !== "object" || value === null)) return value;
        const judges = judgesOf(schemas, value);
        if (judges.length === 0) return value;
        if (typeof value === "string") return visit(value, judges, path);
        const nodes = [...new Set(judges.flat())];
        if (Array.isArray(value)) return value.map((entry, index) => map(nodes.map((node) => entryOf(node, index)), entry, [...path, index]));
        return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, map(nodes.flatMap((node) => membersOf(node, key)), member, [...path, key])]));
      };
      return map([root], whole, []);
    },
    nodes() {
      const found: NodeAt[] = [];
      survey(FOLLOWED, { reached: (at) => found.push(at) });
      return found;
    },
    unread(marks) {
      const found: UnreadMark[] = [];
      const lostTo = (readers: readonly SchemaMark[]) => ({ node, place }: NodeAt, keyword: string): void => {
        for (const { name, marks: on, consequence } of readers) {
          if (!on(node)) continue;
          found.push({ place, message: `${name} at ${place} is not read, because nothing looks for it under ${keyword}, so ${consequence}`, hint: `state the mark for the same part of the value ${READ}, not under ${keyword}` });
        }
      };
      const walked = marks.filter((mark) => mark.byValidator !== true);
      const present = walked.filter((mark) => [...origins.keys()].some((node) => isSchemaNode(node) && mark.marks(node)));
      const unfollowed = (place: string, isDisputed: boolean): void => {
        const cause = isDisputed ? `it stands in a part with an $id that is named ${[...ID_IGNORED].join(", ").replace(/, (?=\w+$)/, " or ")}, where the validator leaves the $id out` : "it cannot be followed";
        const hint = isDisputed ? "give that part another name, or take its $id out" : "refer by a JSON Pointer such as #/$defs/name";
        for (const { name, consequence } of present) {
          found.push({ place, message: `${name} behind the ${place.endsWith("/$ref") ? "$ref" : "reference"} at ${place} is not read, because ${cause}, so ${consequence}`, hint });
        }
      };
      survey(FOLLOWED, { lost: lostTo(walked), unfollowed });
      survey(JUDGED, { lost: lostTo(marks.filter((mark) => mark.byValidator === true)) });
      return [...new Map(found.map((mark) => [mark.message, mark])).values()];
    },
  };
}

const walks = new WeakMap<SchemaNode, { matches: PatternMatcher; walk: SchemaWalk }>();

/**
 * The walk through the schema `root`, which must not change any more. `matches` tells whether a pattern of
 * `patternProperties` occurs in the name of a member; it has to be the engine the schema is checked with.
 */
export function schemaWalk(root: SchemaNode, matches: PatternMatcher): SchemaWalk {
  const known = walks.get(root);
  if (known?.matches === matches) return known.walk;
  const walk = createWalk(root, matches);
  walks.set(root, { matches, walk });
  return walk;
}
