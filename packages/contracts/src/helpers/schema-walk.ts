import { HIDDEN_BLOCK_KEY, isHiddenBlock } from "./blocks.ts";
import { declaresType, isSchemaNode, typeTag, type SchemaNode } from "./json-schema.ts";
import type { SchemaMark } from "./schema-marks.ts";
import type { PatternMatcher } from "./value-rules.ts";

/** The keys and indexes that lead from a value down to one inside it. */
export type ValuePath = ReadonlyArray<string | number>;

/** A schema that judges a value: its node, then the nodes its chain of `$ref`s leads to. The value has to pass each of them. */
export type Judge = readonly SchemaNode[];

/** A part of a value its schema does not declare. */
export interface UndeclaredPlace {
  path: ValuePath;
  /** `type`: an object whose `type` none of the schemas for its place has. `member`: a member the object around it does not know. */
  kind: "type" | "member";
  /** The value of that `type`, or the name of the member. */
  name: string;
  /** The member is what hides the block around it. */
  hides?: true;
}

/**
 * What `mapStrings` asks for a string: its replacement. `judges` are the schemas that judge it, and `mayBeNull` tells
 * whether the `type` of every schema of its place lets it be `null` instead, a union by one of its branches. `readers` are
 * the schemas a condition around the string reads it with, such as an `if` of the object it stands in; see
 * {@link UNKNOWN_READER}.
 */
export type StringVisit = (text: string, judges: readonly Judge[], path: ValuePath, mayBeNull: () => boolean, readers: () => readonly SchemaNode[]) => string | null;

/** Among the `readers` of a {@link StringVisit}: a condition reads the string in a way no schema of its own says, such as a `const` that is the whole object, `uniqueItems`, or a `$ref` nothing can follow. */
export const UNKNOWN_READER: SchemaNode = Object.freeze({});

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
   * can match. A branch is left out when its `type`, or a `const` or `enum` of one of its `properties`, contradicts
   * the value, or when no branch of a union in it is left; an object without that member is taken to match the branch.
   * Where a part of the value fits none of its schemas, such as a block saved before an `enum` was narrowed, a union of
   * which no branch is left counts with every branch whose `type` the part has. Of a member the schemas are those of
   * `properties` and of each matching name of `patternProperties`, else `additionalProperties`; of an entry that of
   * `prefixItems` at its index, else `items`.
   *
   * With `isStored` the value may break its schema in ways the walk does not look at, so that the branch it seems to
   * match is the wrong one. Then a part that breaks one of its schemas is enough for the rule above, and more schemas
   * count: every branch whose `type` property is a `const` with the value of its `type`, every one without such a `const`
   * whose `type` it has, `items` for an entry `prefixItems` describes, and `additionalProperties` for a member no
   * `properties` describes, of which those beside a `$ref` hide those at its target.
   *
   * The `readers` of a string are what `if`, `contains` and `x-kestrel-filled-unless` of the parts around it say about it,
   * wherever in the schemas of such a part they stand, and through every branch and every `not` of the condition.
   */
  mapStrings(value: unknown, visit: StringVisit, isStored?: boolean): unknown;
  /**
   * The parts of `value` the schema does not declare, in the order of the value and each without the parts inside it:
   *
   * - an object in a union of which every branch that takes an object has a `const` for `type`, none of them the `type`
   *   of the object, such as a block whose type is gone;
   * - a member that no branch knows, those with a `const` for another `type` aside, while the schema admits no others by
   *   `additionalProperties: false`, or that it forbids by `false`.
   *
   * Everything else is declared, also where it breaks the schema: a value outside an `enum`, that of a `type` included,
   * over a bound or of another JSON type, an entry too many, an object without a `type`, and whatever a schema that is
   * open or missing says nothing about. An object closed by `unevaluatedProperties`, `then` or `dependentSchemas` alone
   * counts as open. An entry at a place of `prefixItems` is declared as well, since the entries behind it would move to
   * schemas that are not theirs; unless its own `type` is gone, the undeclared parts inside it are named.
   */
  undeclared(value: unknown): UndeclaredPlace[];
  /**
   * `value` without the parts {@link SchemaWalk.undeclared} names: members and entries are left out, and a `value` that
   * is such a part itself becomes `null`. A hidden block whose mark `hidden` is such a member is left out as a whole, or
   * it would be taken for a visible one, also at a place of `prefixItems`, where the entries behind it move up. So the
   * answer is for giving out, never for saving. Nothing to leave out answers `value` itself, which is never changed.
   */
  withoutUndeclared(value: unknown): unknown;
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

interface Shape {
  own: Judge;
  members: readonly SchemaNode[];
  unions: ReadonlyArray<readonly unknown[]>;
  tag: unknown;
}

type Beyond = UndeclaredPlace["kind"] | ReadonlyMap<string | number, Beyond>;

const DECLARED: Beyond = new Map();
const isWhole = (beyond: Beyond): beyond is UndeclaredPlace["kind"] => typeof beyond === "string";

function beyondEvery(a: Beyond, b: Beyond): Beyond {
  if (isWhole(a) || isWhole(b)) return isWhole(a) ? a : b;
  if (a.size === 0 || b.size === 0) return a.size === 0 ? b : a;
  return new Map([...a, ...[...b].map(([key, inner]): [string | number, Beyond] => [key, beyondEvery(a.get(key) ?? DECLARED, inner)])]);
}

function beyondAny(a: Beyond, b: Beyond): Beyond {
  if (isWhole(a) || isWhole(b)) return isWhole(a) ? b : a;
  return new Map([...a].map(([key, inner]): [string | number, Beyond] => [key, beyondAny(inner, b.get(key) ?? DECLARED)]).filter(([, beyond]) => isWhole(beyond) || beyond.size > 0));
}

const LEFT_OUT = Symbol("a part that is left out as a whole");

function losesItsHiddenMark(value: unknown, beyond: ReadonlyMap<string | number, Beyond>): boolean {
  return isWhole(beyond.get(HIDDEN_BLOCK_KEY) ?? DECLARED) && isHiddenBlock(value) && isSchemaNode(value) && typeof value.type === "string";
}

function without(value: unknown, beyond: Beyond): unknown {
  if (isWhole(beyond) || losesItsHiddenMark(value, beyond)) return LEFT_OUT;
  if (beyond.size === 0 || typeof value !== "object" || value === null) return value;
  const kept = Object.entries(value)
    .map(([name, part]: [string, unknown]): [string, unknown] => [name, without(part, beyond.get(Array.isArray(value) ? Number(name) : name) ?? DECLARED)])
    .filter(([, part]) => part !== LEFT_OUT);
  return Array.isArray(value) ? kept.map(([, part]) => part) : Object.fromEntries(kept);
}

function placesOf(value: unknown, beyond: Beyond, path: ValuePath): UndeclaredPlace[] {
  if (isWhole(beyond)) return [{ path, kind: beyond, name: beyond === "type" && isSchemaNode(value) ? String(value.type) : String(path.at(-1)) }];
  if (beyond.size === 0 || typeof value !== "object" || value === null) return [];
  const isUnhidden = losesItsHiddenMark(value, beyond);
  return Object.entries(value).flatMap(([name, part]: [string, unknown]) => {
    const key = Array.isArray(value) ? Number(name) : name;
    return placesOf(part, beyond.get(key) ?? DECLARED, [...path, key]).map((place) => (isUnhidden && key === HIDDEN_BLOCK_KEY ? { ...place, hides: true } : place));
  });
}

const CONDITIONS = ["if", "x-kestrel-filled-unless"];
const SAME_PLACE = ["allOf", "anyOf", "oneOf", "if", "then", "else", "not", "dependentSchemas", "dependencies", "x-kestrel-filled-unless"];
const NOTHING: () => readonly SchemaNode[] = () => [];

const LISTS: ReadonlySet<string> = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const MAPS: ReadonlySet<string> = new Set(["properties", "patternProperties", "dependentSchemas", "dependencies"]);
const FOLLOWED: ReadonlySet<string> = new Set(["allOf", "anyOf", "oneOf", "properties", "patternProperties", "additionalProperties", "prefixItems", "items"]);

/**
 * The keywords that decide which schemas `mapStrings` hands over for a string. A change to one of them, or to the place
 * of a schema, can change what a reader of marks finds in the same value.
 */
export const WALK_KEYWORDS: readonly string[] = [...FOLLOWED, "$ref", "$id", "$anchor", "$dynamicAnchor", "$defs", "definitions", "type", "const", "enum", "x-kestrel-choice"];

const JUDGED: ReadonlySet<string> = new Set([...FOLLOWED, "if", "then", "else", "contains", "dependentSchemas", "dependencies", "unevaluatedItems", "unevaluatedProperties", "x-kestrel-filled-unless"]);
const KNOWN: ReadonlySet<string> = new Set([...JUDGED, "not", "propertyNames", "contentSchema"]);
const SINGLE: ReadonlySet<string> = new Set([...KNOWN].filter((keyword) => !LISTS.has(keyword) && !MAPS.has(keyword)));
const NOT_JUDGING: ReadonlySet<string> = new Set(["$defs", "definitions", "const", "enum", "default", "examples"]);
const ID_IGNORED: ReadonlySet<string> = new Set(["properties", "patternProperties", "enum", "dependencies", "definitions"]);
const IGNORED = "__proto__";
const REFS = ["$ref", "$dynamicRef", "$recursiveRef"];
const READ = "through properties, patternProperties, additionalProperties, prefixItems, items, allOf, anyOf, oneOf or a $ref";

const holdsEmpty = (value: unknown): boolean => (typeof value === "object" && value !== null ? Object.values(value).some(holdsEmpty) : value === "" || value === null);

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

function memoized<K extends object, V>(answer: (key: K) => V): (key: K) => V {
  const known = new Map<K, V>();
  return (key) => {
    const found = known.get(key);
    if (found !== undefined) return found;
    const value = answer(key);
    known.set(key, value);
    return value;
  };
}

function fixedValues(node: SchemaNode): readonly unknown[] | undefined {
  const values = Object.hasOwn(node, "const") ? [node.const] : node["x-kestrel-choice"] === true ? undefined : node.enum;
  return Array.isArray(values) && values.every((value) => typeof value !== "object" || value === null) ? values : undefined;
}

function createWalk(given: SchemaNode, matches: PatternMatcher): SchemaWalk {
  const root = withoutSharedNodes(given);
  const { origins, anchors } = originsOf(root);

  const targetOf = (node: SchemaNode): unknown => {
    if (typeof node.$ref !== "string") return undefined;
    const { base, isDisputed } = origins.get(node) ?? { base: root, isDisputed: false };
    if (isDisputed) return undefined;
    if (node.$ref === "#" || node.$ref === "#/") return base;
    if (node.$ref.startsWith("#/")) return atPointer(base, node.$ref);
    return node.$ref.startsWith("#") ? anchors.get(base)?.get(node.$ref.slice(1)) : undefined;
  };

  const chainOf = memoized((node: SchemaNode): Judge => {
    const chain = [node];
    for (let next = targetOf(node); isSchemaNode(next) && !chain.includes(next); next = targetOf(next)) chain.push(next);
    return chain;
  });

  const fixedOf = memoized((node: SchemaNode): readonly FixedMember[] => {
    const members = isSchemaNode(node.properties) ? Object.entries(node.properties).filter(([name]) => name !== IGNORED) : [];
    return members.flatMap(([name, member]) =>
      (isSchemaNode(member) ? chainOf(member) : []).flatMap((part) => {
        const values = fixedValues(part);
        return values === undefined ? [] : [{ name, values }];
      }),
    );
  });

  const fixedAllow = (node: SchemaNode, value: unknown): boolean => !isSchemaNode(value) || fixedOf(node).every(({ name, values }) => !Object.hasOwn(value, name) || values.includes(value[name]));
  const meantBy = memoized((schema: SchemaNode): SchemaNode => chainOf(schema).find((node) => Object.keys(node).some((keyword) => keyword !== "$ref")) ?? schema);
  const distinct = (schemas: readonly unknown[]): unknown[] => [...new Set(schemas.map((schema) => (isSchemaNode(schema) ? meantBy(schema) : schema)))];
  const distinctOnce = memoized(distinct);

  const shapeOf = memoized((schema: SchemaNode): Shape => {
    const own = chainOf(schema);
    const unions = own.flatMap(({ oneOf, anyOf }) => [oneOf, anyOf]).flatMap((union) => (Array.isArray(union) && union.length > 0 ? [distinctOnce(union)] : []));
    return { own, members: distinct(own.flatMap((node) => list(node.allOf))).filter(isSchemaNode), unions, tag: typeTag(own.find((node) => Object.hasOwn(node, "properties"))) };
  });

  const hasType = (schema: SchemaNode, value: unknown): boolean => chainOf(schema).every((node) => node.type === undefined || declaresType(node, value));

  const misfitsOf = (schemas: readonly SchemaNode[], value: unknown): ReadonlySet<unknown> => {
    const reached = new Set<SchemaNode>();
    const seen = new Set<readonly unknown[]>();
    visitAll(schemas, (schema) => {
      if (reached.has(schema)) return [];
      reached.add(schema);
      const { members, unions } = shapeOf(schema);
      const open = unions.filter((branches) => !seen.has(branches));
      open.forEach((branches) => seen.add(branches));
      return [...members, ...open.flat().filter(isSchemaNode)];
    });
    const inner = [...reached].reverse();
    const misfits = new Set<unknown>([false, ...inner.filter((schema) => !hasType(schema, value) || !chainOf(schema).every((node) => fixedAllow(node, value)))]);
    const isMisfit = ({ members, unions }: Shape): boolean => members.some((member) => misfits.has(member)) || unions.some((branches) => branches.every((branch) => misfits.has(branch)));
    for (let size = -1; size !== misfits.size; ) {
      size = misfits.size;
      for (const schema of inner) if (!misfits.has(schema) && isMisfit(shapeOf(schema))) misfits.add(schema);
    }
    return misfits;
  };

  const mayBeNull = (schemas: readonly unknown[]): boolean => {
    const misfits = misfitsOf(distinct(schemas).filter(isSchemaNode), null);
    return distinct(schemas).every((schema) => !misfits.has(schema));
  };

  const judgesOf = (schemas: readonly unknown[], value: unknown, isStored: boolean): Judge[] => {
    const start = distinct(schemas).filter(isSchemaNode);
    const misfits = misfitsOf(start, value);
    const isMisfit = isStored ? start.some((schema) => misfits.has(schema)) : start.every((schema) => misfits.has(schema));
    const tag = isSchemaNode(value) ? value.type : undefined;
    const isMeant = (branch: SchemaNode): boolean => (shapeOf(branch).tag === undefined ? hasType(branch, value) : shapeOf(branch).tag === tag);
    const taken = (branches: readonly unknown[]): SchemaNode[] => {
      const isLost = isMisfit && branches.every((branch) => misfits.has(branch));
      return branches.filter(isSchemaNode).filter((branch) => !misfits.has(branch) || (isLost && hasType(branch, value)) || (isStored && isMeant(branch)));
    };
    const judges = new Map<SchemaNode, Judge>();
    const done = new Set<readonly unknown[]>();
    visitAll(start, (schema) => {
      if (judges.has(schema)) return [];
      const { own, members, unions } = shapeOf(schema);
      judges.set(schema, own);
      const open = unions.filter((branches) => !done.has(branches));
      open.forEach((branches) => done.add(branches));
      return [...members, ...open.flatMap(taken)];
    });
    return [...judges.values()];
  };

  const membersOf = (node: SchemaNode, key: string): unknown[] => {
    const named = isSchemaNode(node.properties) && key !== IGNORED && Object.hasOwn(node.properties, key) ? [node.properties[key]] : [];
    const patterned = isSchemaNode(node.patternProperties) ? Object.entries(node.patternProperties).flatMap(([pattern, schema]) => (pattern !== IGNORED && matches(pattern, key) ? [schema] : [])) : [];
    return named.length + patterned.length > 0 ? [...named, ...patterned] : [node.additionalProperties];
  };

  const restOf = (judge: Judge, key: string): unknown[] => {
    const named = judge.find((node) => Object.hasOwn(node, "properties"))?.properties;
    return isSchemaNode(named) && Object.hasOwn(named, key) ? [] : [judge.find((node) => Object.hasOwn(node, "additionalProperties"))?.additionalProperties];
  };

  const entryOf = (node: SchemaNode, index: number): unknown => {
    const first = list(node.prefixItems);
    return index < first.length ? first[index] : node.items;
  };

  const passedFor = memoized((schema: SchemaNode): readonly Shape[] => {
    const reached = new Set<SchemaNode>();
    visitAll([schema], (part) => {
      if (reached.has(part)) return [];
      reached.add(part);
      return shapeOf(part).members;
    });
    return [...reached].map(shapeOf);
  });

  const typesOf = memoized((schema: SchemaNode): readonly unknown[] =>
    passedFor(schema)
      .flatMap(({ own }) => own)
      .flatMap((node) => (isSchemaNode(node.properties) && isSchemaNode(node.properties.type) ? chainOf(node.properties.type) : []))
      .flatMap((node) => (Object.hasOwn(node, "const") ? [node.const] : [])),
  );

  const tupleOf = memoized((schema: SchemaNode): number => Math.max(0, ...passedFor(schema).flatMap(({ own }) => own.map((node) => list(node.prefixItems).length))));

  const beyondOf = (whole: unknown): Beyond => {
    const known = new Map<object, Map<SchemaNode, Beyond>>();
    const byKey = (node: SchemaNode, key: string, member: unknown): Beyond => {
      const schemas = membersOf(node, key);
      if (schemas.includes(false)) return "member";
      let beyond = DECLARED;
      for (const schema of schemas) beyond = beyondEvery(beyond, bySchema(schema, member));
      return beyond;
    };
    const byNode = (node: SchemaNode, part: object, tuple: number): Beyond => {
      const inside = new Map<string | number, Beyond>();
      for (const [name, member] of Object.entries(part)) {
        const key = Array.isArray(part) ? Number(name) : name;
        const beyond = typeof key === "number" ? bySchema(entryOf(node, key), member) : byKey(node, key, member);
        if (isWhole(beyond) ? typeof key === "string" || key >= tuple : beyond.size > 0) inside.set(key, beyond);
      }
      return inside;
    };
    const byUnion = (branches: readonly unknown[], part: object): Beyond => {
      const open = branches.filter(isSchemaNode).filter((branch) => hasType(branch, part));
      if (open.length === 0 || branches.includes(true)) return DECLARED;
      const type = isSchemaNode(part) && typeof part.type === "string" ? part.type : undefined;
      let beyond: Beyond = "type";
      for (const branch of open) {
        if (type === undefined || typesOf(branch).every((fixed) => fixed === type)) beyond = beyondAny(beyond, bySchema(branch, part));
        if (!isWhole(beyond) && beyond.size === 0) break;
      }
      return beyond;
    };
    const bySchema = (given: unknown, part: unknown): Beyond => {
      if (!isSchemaNode(given) || typeof part !== "object" || part === null) return DECLARED;
      const schema = meantBy(given);
      const judged = known.get(part) ?? new Map<SchemaNode, Beyond>();
      known.set(part, judged);
      const found = judged.get(schema);
      if (found !== undefined) return found;
      judged.set(schema, DECLARED);
      let beyond = DECLARED;
      for (const { own, unions } of passedFor(schema)) {
        for (const node of own) beyond = beyondEvery(beyond, byNode(node, part, tupleOf(schema)));
        for (const branches of unions) beyond = beyondEvery(beyond, byUnion(branches, part));
      }
      judged.set(schema, beyond);
      return beyond;
    };
    return bySchema(root, whole);
  };

  const samePlace = memoized((start: SchemaNode): readonly SchemaNode[] => {
    const reached = new Set<SchemaNode>();
    visitAll([start], (node) => {
      if (reached.has(node)) return [];
      reached.add(node);
      const target = targetOf(node);
      const isLost = REFS.some((ref) => typeof node[ref] === "string" && (ref !== "$ref" || target === undefined));
      const parts = SAME_PLACE.flatMap((keyword) => (Object.hasOwn(node, keyword) ? partsOf(keyword, node[keyword], "") : []));
      return [...parts.map((part) => part.node), target, ...(isLost ? [UNKNOWN_READER] : [])].filter(isSchemaNode);
    });
    return [...reached];
  });

  const readBelow = (node: SchemaNode, key: string | number): unknown[] => {
    if (node === UNKNOWN_READER) return [node];
    const whole = [node.const, ...list(node.enum)].filter((value) => typeof value === "object" && value !== null).map((value): unknown => Reflect.get(Object(value), key));
    const isUnknown = whole.some(holdsEmpty) || (typeof key === "number" ? node.uniqueItems === true : list(node["x-kestrel-ascending"]).includes(key));
    const parts = typeof key === "number" ? [entryOf(node, key), node.items, node.contains, node.unevaluatedItems] : [...membersOf(node, key), node.unevaluatedProperties];
    return isUnknown ? [...parts, UNKNOWN_READER] : parts;
  };

  const readersBelow = (judges: readonly SchemaNode[], around: () => readonly SchemaNode[]): ((key: string | number) => () => readonly SchemaNode[]) => {
    let known: { conditions: readonly SchemaNode[]; contained: readonly unknown[] } | undefined;
    const read = () => {
      const here = judges.flatMap(samePlace);
      const conditions = [...around(), ...here.flatMap((node) => CONDITIONS.map((keyword) => node[keyword])).filter(isSchemaNode)];
      known ??= { conditions: [...new Set(conditions.flatMap(samePlace))], contained: here.map((node) => node.contains) };
      return known;
    };
    return (key) => () => {
      const { conditions, contained } = read();
      return [...new Set([...conditions.flatMap((node) => readBelow(node, key)), ...(typeof key === "number" ? contained : [])].filter(isSchemaNode))];
    };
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
    undeclared: (value) => placesOf(value, beyondOf(value), []),
    withoutUndeclared(value) {
      const kept = without(value, beyondOf(value));
      return kept === LEFT_OUT ? null : kept;
    },
    chainOf,
    fixedOf,
    membersOf,
    entryOf,
    mapStrings(whole, visit, isStored = false) {
      const map = (schemas: readonly unknown[], value: unknown, path: ValuePath, readers: () => readonly SchemaNode[]): unknown => {
        if (typeof value !== "string" && (typeof value !== "object" || value === null)) return value;
        const judges = judgesOf(schemas, value, isStored);
        if (judges.length === 0) return value;
        if (typeof value === "string") return visit(value, judges, path, () => mayBeNull(schemas), readers);
        const nodes = [...new Set(judges.flat())];
        const below = readersBelow(nodes, readers);
        const entries = (index: number): unknown[] => [...nodes.map((node) => entryOf(node, index)), ...(isStored ? nodes.map((node) => node.items) : [])];
        const members = (key: string): unknown[] => [...nodes.flatMap((node) => membersOf(node, key)), ...(isStored ? judges.flatMap((judge) => restOf(judge, key)) : [])];
        if (Array.isArray(value)) return value.map((entry, index) => map(entries(index), entry, [...path, index], below(index)));
        return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, map(members(key), member, [...path, key], below(key))]));
      };
      return map([root], whole, [], NOTHING);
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
