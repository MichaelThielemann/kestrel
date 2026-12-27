import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { collectInLists, ErrorList, ERRORS_HELD, withErrorLists } from "./errorList.ts";

type Define = (ajv: Ajv2020) => void;

function generated(schema: object, define: Define = () => {}): string {
  const sources: string[] = [];
  const ajv = new Ajv2020({
    allErrors: true,
    strict: false,
    validateSchema: false,
    code: { process: (code) => (sources.push(code), code) },
  });
  define(ajv);
  ajv.compile(schema);
  return sources.join("\n");
}

const LISTS = /\bvErrors(?:\.concat\(| = \[|\[| === null \? (?!self\.))/g;
const own: Define = (ajv) =>
  ajv.addKeyword({
    keyword: "own",
    errors: true,
    validate: Object.assign(() => false, { errors: [{ keyword: "own", params: {}, message: "is not one" }] }),
  });

describe("the code ajv generates", () => {
  it.each<[string, object, Define?]>([
    ["a keyword of its own", { type: "array", items: { type: "string", minLength: 2 } }],
    [
      "a $ref",
      {
        type: "array",
        items: { $ref: "#/$defs/node" },
        $defs: { node: { type: "object", properties: { below: { $ref: "#/$defs/node" } } } },
      },
    ],
    ["a keyword that is added", { type: "array", items: { own: true } }, own],
  ])(
    "holds the errors of %s the way withErrorLists expects, so an ajv update cannot bring the array back unseen",
    (_what, schema, define) => {
      const code = generated(schema, define);
      expect(code.match(LISTS)?.length ?? 0).toBeGreaterThan(0);
      expect(withErrorLists(code).match(LISTS)).toBeNull();
    },
  );
});

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    const mixed = Math.imul(state ^ (state >>> 15), state | 1);
    const last = mixed ^ (mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61));
    return ((last ^ (last >>> 14)) >>> 0) / 2 ** 32;
  };
}

const NAMES = ["a", "b", "c", "d/e"];
const KEYWORDS: ReadonlyArray<(next: () => number, schema: () => object) => object> = [
  () => ({ type: "string" }),
  (next) => ({ type: "object", required: NAMES.filter(() => next() < 0.5) }),
  (_next, schema) => ({ anyOf: [schema(), schema()] }),
  (_next, schema) => ({ oneOf: [schema(), schema()] }),
  (_next, schema) => ({ allOf: [schema(), schema()] }),
  (_next, schema) => ({ not: schema() }),
  (_next, schema) => ({ if: schema(), then: schema(), else: schema() }),
  (_next, schema) => ({ type: "array", items: schema() }),
  (_next, schema) => ({ type: "object", properties: { a: schema(), b: schema() }, additionalProperties: false }),
  () => ({ enum: ["x", 1] }),
  () => ({ $ref: "#/$defs/node" }),
  () => ({ own: true }),
];

function anySchema(next: () => number, depth: number): object {
  const one = KEYWORDS[depth === 0 ? 0 : Math.floor(next() * KEYWORDS.length)] ?? (() => ({}));
  return one(next, () => anySchema(next, depth - 1));
}

function anyValue(next: () => number, depth: number): unknown {
  const kind = next();
  if (depth === 0 || kind < 0.3) return ["x", 1, null][Math.floor(next() * 3)];
  if (kind < 0.6) return Array.from({ length: Math.floor(next() * 5) }, () => anyValue(next, depth - 1));
  return Object.fromEntries(NAMES.filter(() => next() < 0.5).map((name) => [name, anyValue(next, depth - 1)]));
}

const OPTIONS = { allErrors: true, strict: false, allowUnionTypes: true, verbose: true } as const;

describe("the errors of a check", () => {
  it("are those of ajv itself, for any schema and value", { timeout: 60_000 }, () => {
    const next = random(5);
    let found = 0;
    for (let round = 0; round < 400; round++) {
      const schema = { ...anySchema(next, 3), $defs: { node: anySchema(next, 2) } };
      if (JSON.stringify(schema.$defs).includes("$ref")) continue;
      const plain = new Ajv2020(OPTIONS);
      const listing = collectInLists(new Ajv2020({ ...OPTIONS, code: { process: withErrorLists } }), () => false);
      own(plain);
      own(listing);
      const expected = plain.compile(schema);
      const actual = listing.compile(schema);
      for (let i = 0; i < 20; i++) {
        const value = anyValue(next, 4);
        expect(actual(value)).toBe(expected(value));
        const list = boundaryCast<ErrorList | null>(actual.errors, "host");
        expect(list?.held() ?? null).toEqual(expected.errors ?? null);
        expect(list?.isCut ?? false).toBe(false);
        found += list?.length ?? 0;
      }
    }
    expect(found).toBeGreaterThan(5000);
  });

  it("are counted behind the first ones, where only those of the whole value and the needed ones are held", () => {
    const error = (instancePath: string, keyword = "type"): ErrorObject => ({
      instancePath,
      keyword,
      schemaPath: "",
      params: {},
    });
    const list = new ErrorList(({ keyword }) => keyword === "needed");
    for (let i = 0; i < ERRORS_HELD; i++) list.push(error(`/${i}`));
    expect(list.isCut).toBe(false);
    const branch = list.length;
    list
      .push(error("/x"))
      .push(error(""))
      .append([error("/y", "needed"), error("/z")]);
    list.append(new ErrorList(() => false).append([error("/q", "needed"), error("/r")]));
    expect([list.length, list.isCut]).toEqual([branch + 6, true]);
    expect(
      list
        .held()
        .slice(branch)
        .map(({ instancePath }) => instancePath),
    ).toEqual(["", "/y", "/q"]);
    list.length = branch + 2;
    expect(
      list
        .held()
        .slice(branch)
        .map(({ instancePath }) => instancePath),
    ).toEqual([""]);
    list.length = branch;
    expect([list.length, list.isCut, list.held().length]).toEqual([branch, false, branch]);
    list.length = 3;
    list.push(error("/again"));
    expect(list.held().map(({ instancePath }) => instancePath)).toEqual(["/0", "/1", "/2", "/again"]);
  });

  it("of an added keyword get their place after they were added, which decides whether one behind the first ones is held", () => {
    const ajv = collectInLists(new Ajv2020({ ...OPTIONS, code: { process: withErrorLists } }), () => false);
    own(ajv);
    const check = ajv.compile({
      allOf: [{ type: "array", items: { type: "string" } }, { type: "array", items: { own: true } }, { own: true }],
    });
    expect(check(Array.from({ length: ERRORS_HELD }, () => 1))).toBe(false);
    const list = boundaryCast<ErrorList>(check.errors, "host");
    expect(list.length).toBe(2 * ERRORS_HELD + 1);
    expect(
      list
        .held()
        .slice(ERRORS_HELD)
        .map(({ instancePath, keyword }) => [instancePath, keyword]),
    ).toEqual([["", "own"]]);
  });
});
