import { isSchemaNode, typeTag, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { HTML_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk, type SchemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { matchesPattern } from "./patterns.ts";

/** A text two branches of a union can judge, by the places in the schema: the union, where the one branch says the text is HTML, and where the other takes it as a string. */
export interface MixedText {
  union: string;
  html: string;
  plain: string;
}

type Schemas = readonly unknown[];

interface Union {
  branches: Schemas;
  isTagged: boolean;
}

interface Way {
  nodes: readonly SchemaNode[];
  requiresType: boolean;
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const keysOf = (value: unknown): string[] => (isSchemaNode(value) ? Object.keys(value) : []);
const isScalar = (value: unknown): boolean => value !== undefined && (typeof value !== "object" || value === null);

function typesOf(nodes: readonly SchemaNode[]): unknown[] | undefined {
  const [first, ...rest] = nodes.flatMap(({ type }) => (type === undefined ? [] : [Array.isArray(type) ? type : [type]]));
  return first?.filter((name) => rest.every((names) => names.includes(name)));
}

function canMeet(a: Way, b: Way): boolean {
  const nodes = [...a.nodes, ...b.nodes];
  if (typesOf(nodes)?.length === 0) return false;
  return !(a.requiresType && b.requiresType) || new Set(nodes.map(typeTag).filter(isScalar)).size < 2;
}

const htmlIn = ({ nodes }: Way): SchemaNode | undefined => nodes.find(HTML_MARK.marks);

function plainIn({ nodes }: Way): SchemaNode | undefined {
  if (nodes.some((node) => HTML_MARK.marks(node) || Object.hasOwn(node, "const") || Object.hasOwn(node, "enum"))) return undefined;
  return typesOf(nodes)?.includes("string") === true ? nodes.find((node) => node.type !== undefined) : undefined;
}

function unionsOf(walk: SchemaWalk, node: SchemaNode): Union[] {
  const hasTag = (branch: unknown): boolean => isSchemaNode(branch) && walk.chainOf(branch).some((part) => isScalar(typeTag(part)));
  const [one, any] = [list(node.oneOf), list(node.anyOf)];
  return [{ branches: one, isTagged: one.every(hasTag) }, { branches: any, isTagged: false }].filter(({ branches }) => branches.length > 0);
}

function waysThrough(walk: SchemaWalk, schemas: Schemas, isTagged = false, passed: ReadonlySet<SchemaNode> = new Set()): Way[] {
  const nodes = new Set<SchemaNode>();
  const add = (schema: unknown): void => {
    if (!isSchemaNode(schema) || nodes.has(schema) || passed.has(schema)) return;
    for (const node of walk.chainOf(schema)) {
      nodes.add(node);
      list(node.allOf).forEach(add);
    }
  };
  schemas.forEach(add);
  const requiresType = isTagged || [...nodes].some((node) => list(node.required).includes("type"));
  const unions = [...nodes].flatMap((node) => unionsOf(walk, node));
  if (unions.length === 0) return [{ nodes: [...nodes], requiresType }];
  const taken = new Set([...passed, ...nodes]);
  return unions.flatMap(({ branches, isTagged: tagged }) =>
    branches.flatMap((branch) => waysThrough(walk, [branch], requiresType || tagged, taken).map((way) => ({ nodes: [...nodes, ...way.nodes], requiresType: way.requiresType }))),
  );
}

/**
 * The texts of `schema` that a branch of a union marks with `format: "html"` and another branch the same value can match
 * takes as a plain string, so that cleaning changes plain text. A branch that names no type takes no string here.
 */
export function mixedTexts(schema: SchemaNode): MixedText[] {
  const walk = schemaWalk(schema, matchesPattern);
  const places = new Map(walk.nodes().map(({ node, place }) => [node, place]));
  const numbers = new Map([...places.keys()].map((node, index) => [node, index]));
  const numbersOf = (schemas: Schemas): string => [...new Set(schemas.filter(isSchemaNode).map((node) => numbers.get(node) ?? -1))].sort((a, b) => a - b).join();
  const found = new Map<string, MixedText>();

  const compareAll = (union: string, left: readonly Way[], right: readonly Way[], seen: Set<string>): void => {
    for (const a of left) for (const b of right) if (canMeet(a, b)) compare(union, a, b, seen);
  };

  const compare = (union: string, a: Way, b: Way, seen: Set<string>): void => {
    const html = htmlIn(a) ?? htmlIn(b);
    const plain = plainIn(a) ?? plainIn(b);
    if (html !== undefined && plain !== undefined) {
      const mixed = { union, html: places.get(html) ?? union, plain: places.get(plain) ?? union };
      found.set(JSON.stringify(mixed), mixed);
    }
    const deeper = (say: (node: SchemaNode) => unknown[]): void => {
      const [left, right] = [a.nodes.flatMap(say), b.nodes.flatMap(say)];
      const pair = `${numbersOf(left)}|${numbersOf(right)}`;
      if (pair.startsWith("|") || pair.endsWith("|") || seen.has(pair)) return;
      seen.add(pair);
      compareAll(union, waysThrough(walk, left), waysThrough(walk, right), seen);
    };
    const nodes = [...a.nodes, ...b.nodes];
    for (const name of new Set(nodes.flatMap((node) => keysOf(node.properties)))) deeper((node) => walk.membersOf(node, name));
    for (const pattern of new Set(nodes.flatMap((node) => keysOf(node.patternProperties)))) deeper(({ patternProperties: named }) => (isSchemaNode(named) ? [named[pattern]] : []));
    deeper((node) => [node.additionalProperties]);
    const first = Math.max(0, ...nodes.map((node) => list(node.prefixItems).length));
    for (let index = 0; index <= first; index += 1) deeper((node) => [walk.entryOf(node, index)]);
  };

  for (const [node, place] of places) {
    for (const { branches, isTagged } of unionsOf(walk, node)) {
      const ways = branches.map((branch) => waysThrough(walk, [branch], isTagged));
      const seen = new Set<string>();
      ways.forEach((left, index) => ways.slice(index + 1).forEach((right) => compareAll(place, left, right, seen)));
    }
  }
  return [...found.values()];
}
