import type { Ajv2020, ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import { isEmptyMember } from "@michaelthielemann/kestrel-contracts/helpers/completeness";

const FILLED_KEYWORD = "x-kestrel-filled";
const FILLED_UNLESS_KEYWORD = "x-kestrel-filled-unless";
const EXEMPT_KEYWORD = "x-kestrel-filled-unless:matched";

/** Lists the empty required places inside a value as JSON Pointers, in the order `completeness@1` gives them. */
export type GapFinder = (value: unknown) => string[];

/** A schema compiled once for both questions. */
export interface CompiledWithGaps {
  /** The check of a write, to which both keywords say nothing. */
  fn: ValidateFunction;
  /** Missing for a schema that asks for no filled place. */
  findGaps: GapFinder | undefined;
}

interface KeywordValidate {
  (schema: unknown, data: unknown, parent?: unknown, ctx?: { instancePath: string }): boolean;
  errors?: Partial<ErrorObject>[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asksForPlaces(schema: unknown): boolean {
  return isObject(schema) && (Object.hasOwn(schema, FILLED_KEYWORD) || Object.values(schema).some(asksForPlaces));
}

function isExempt(path: string, exempt: ReadonlySet<string>): boolean {
  if (exempt.size === 0) return false;
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) if (exempt.has(path.slice(0, end))) return true;
  return exempt.has("");
}

interface Segment {
  name: string;
  place: number;
}

function compareSegments(a: readonly Segment[], b: readonly Segment[]): number {
  for (const [index, { name, place }] of a.entries()) {
    const other = b[index];
    if (other === undefined) return 1;
    if (name === other.name) continue;
    if (place !== other.place) return place < other.place ? -1 : 1;
    return name < other.name ? -1 : 1;
  }
  return a.length - b.length;
}

function inOrderOf(value: unknown, paths: readonly string[]): string[] {
  const places = new Map<object, Map<string, number>>();
  const placeOf = (node: object, name: string): number => {
    let known = places.get(node);
    if (known === undefined) {
      known = new Map(Object.keys(node).map((key, index) => [key, index]));
      places.set(node, known);
    }
    return known.get(name) ?? Number.POSITIVE_INFINITY;
  };
  const segmentsOf = (path: string): Segment[] => {
    let node = value;
    return path.split("/").slice(1).map((segment) => {
      const name = segment.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!isObject(node)) return { name, place: Number.POSITIVE_INFINITY };
      const place = placeOf(node, name);
      node = node[name];
      return { name, place };
    });
  };
  return paths
    .map((path) => ({ path, segments: segmentsOf(path) }))
    .sort((a, b) => compareSegments(a.segments, b.segments))
    .map(({ path }) => path);
}

/**
 * Compiles `schema` on `ajv`, an instance of its own that nothing else compiles on, with the keywords `x-kestrel-filled`
 * and `x-kestrel-filled-unless`. Throws for an invalid schema, one with a keyword of the wrong form included.
 */
export function compileWithGaps(ajv: Ajv2020, schema: object): CompiledWithGaps {
  let exempt: Set<string> | undefined;

  const validateFilled: KeywordValidate = (names, data, _parent, ctx) => {
    if (exempt === undefined || !isObject(data) || !Array.isArray(names)) return true;
    const empty = names.map(String).filter((name) => isEmptyMember(data, name));
    const path = ctx?.instancePath ?? "";
    if (empty.length === 0 || isExempt(path, exempt)) return true;
    validateFilled.errors = empty.map((name) => ({ keyword: FILLED_KEYWORD, instancePath: `${path}/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`, params: {}, message: "holds nothing" }));
    return false;
  };
  const validateExempt: KeywordValidate = (_schema, _data, _parent, ctx) => {
    exempt?.add(ctx?.instancePath ?? "");
    return false;
  };
  ajv.addKeyword({
    keyword: FILLED_KEYWORD,
    type: "object",
    schemaType: "array",
    errors: true,
    validate: validateFilled,
    metaSchema: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" } },
  });
  ajv.addKeyword({ keyword: EXEMPT_KEYWORD, schemaType: "boolean", errors: false, validate: validateExempt });
  ajv.addKeyword({
    keyword: FILLED_UNLESS_KEYWORD,
    type: "object",
    schemaType: ["object", "boolean"],
    macro: (condition: unknown) => ({ not: { if: condition, then: { [EXEMPT_KEYWORD]: true }, else: false } }),
  });
  const fn = ajv.compile(schema);
  if (!asksForPlaces(schema)) return { fn, findGaps: undefined };

  return {
    fn,
    findGaps(value) {
      const matched = new Set<string>();
      exempt = matched;
      try {
        let known: number;
        do {
          known = matched.size;
          if (fn(value)) return [];
        } while (matched.size > known);
      } finally {
        exempt = undefined;
      }
      const found = new Set((fn.errors ?? []).filter((error) => error.keyword === FILLED_KEYWORD).map((error) => error.instancePath));
      return inOrderOf(value, [...found]);
    },
  };
}
