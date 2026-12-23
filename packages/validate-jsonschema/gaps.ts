import type { Ajv2020, ErrorObject } from "ajv/dist/2020.js";
import { isEmptyValue } from "@michaelthielemann/kestrel-contracts/helpers/completeness";

const FILLED_KEYWORD = "x-kestrel-filled";
const FILLED_UNLESS_KEYWORD = "x-kestrel-filled-unless";

/** Lists the empty required places inside a value as JSON Pointers, in the order of the value. */
export type GapFinder = (value: unknown) => string[];

interface NamesValidate {
  (names: unknown, data: unknown, parent?: unknown, ctx?: { instancePath: string }): boolean;
  errors?: Partial<ErrorObject>[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asksForPlaces(schema: unknown): boolean {
  if (!isObject(schema)) return false;
  return Object.hasOwn(schema, FILLED_KEYWORD) || Object.hasOwn(schema, FILLED_UNLESS_KEYWORD) || Object.values(schema).some(asksForPlaces);
}

const validateFilled: NamesValidate = (names, data, _parent, ctx) => {
  const errors: Partial<ErrorObject>[] = [];
  validateFilled.errors = errors;
  if (!isObject(data) || !Array.isArray(names)) return true;
  for (const name of names.map(String)) {
    if (!isEmptyValue(data[name])) continue;
    errors.push({ keyword: FILLED_KEYWORD, instancePath: `${ctx?.instancePath ?? ""}/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`, params: {}, message: "holds nothing" });
  }
  return errors.length === 0;
};

function liesBelow(path: string, exempt: ReadonlySet<string>): boolean {
  if (exempt.size === 0) return false;
  for (let end = path.lastIndexOf("/"); end >= 0; end = path.lastIndexOf("/", end - 1)) {
    if (exempt.has(path.slice(0, end))) return true;
    if (end === 0) return false;
  }
  return false;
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
  const positionOf = (path: string): number[] => {
    let node = value;
    return path.split("/").slice(1).map((segment) => {
      if (!isObject(node)) return Number.POSITIVE_INFINITY;
      const name = segment.replaceAll("~1", "/").replaceAll("~0", "~");
      const place = placeOf(node, name);
      node = node[name];
      return place;
    });
  };
  const placed = paths.map((path) => ({ path, position: positionOf(path) }));
  placed.sort((a, b) => {
    const differs = a.position.findIndex((place, index) => place !== b.position[index]);
    if (differs === -1) return a.position.length - b.position.length;
    const other = b.position[differs];
    return other === undefined || (a.position[differs] ?? 0) > other ? 1 : -1;
  });
  return placed.map(({ path }) => path);
}

/**
 * Compiles the keywords `x-kestrel-filled` and `x-kestrel-filled-unless` of `schema` on `ajv`, an instance of its own
 * that nothing else compiles on; answers `undefined` for a schema without them. Throws where one has the wrong form.
 */
export function compileGaps(ajv: Ajv2020, schema: object): GapFinder | undefined {
  if (!asksForPlaces(schema)) return undefined;
  ajv.addKeyword({
    keyword: FILLED_KEYWORD,
    type: "object",
    schemaType: "array",
    errors: true,
    validate: validateFilled,
    metaSchema: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" } },
  });
  ajv.addKeyword({ keyword: FILLED_UNLESS_KEYWORD, type: "object", schemaType: ["object", "boolean"], macro: (condition: unknown) => ({ not: condition }) });
  const validate = ajv.compile(schema);
  return (value) => {
    if (validate(value)) return [];
    const errors = validate.errors ?? [];
    const exempt = new Set(errors.filter((error) => error.keyword === FILLED_UNLESS_KEYWORD).map((error) => error.instancePath));
    const found = new Set(errors.filter((error) => error.keyword === FILLED_KEYWORD).map((error) => error.instancePath));
    return inOrderOf(value, [...found].filter((path) => !liesBelow(path, exempt)));
  };
}
