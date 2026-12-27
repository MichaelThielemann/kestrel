import { describe, it, expect } from "vitest";
import type { StepDescription } from "./defineModule.ts";
import {
  coerceQuery,
  findMissingRequired,
  findSchemaKeywordProblems,
  resolveOutputSchema,
  resolveResultSchema,
  validateSchema,
  type UnknownProperty,
} from "./schema.ts";

const step = (partial: Partial<StepDescription>): StepDescription => ({
  summary: "s",
  reads: [],
  writes: [],
  ...partial,
});

const paths = (schema: Record<string, unknown>, value: unknown) => validateSchema(schema, value).map((p) => p.path);
const ok = (schema: Record<string, unknown>, value: unknown) => validateSchema(schema, value);

describe("validateSchema", () => {
  it("type accepts the matching value and rejects the others", () => {
    expect(ok({ type: "string" }, "x")).toEqual([]);
    expect(ok({ type: "number" }, 1.5)).toEqual([]);
    expect(ok({ type: "boolean" }, false)).toEqual([]);
    expect(ok({ type: "null" }, null)).toEqual([]);
    expect(ok({ type: "array" }, [])).toEqual([]);
    expect(ok({ type: "object" }, {})).toEqual([]);
    expect(ok({ type: "string" }, 1)).toEqual([{ path: "$", message: "expected string, got number" }]);
    expect(ok({ type: "object" }, [])).toEqual([{ path: "$", message: "expected object, got array" }]);
    expect(ok({ type: "object" }, null)).toEqual([{ path: "$", message: "expected object, got null" }]);
  });

  it("type integer rejects a fractional number", () => {
    expect(ok({ type: "integer" }, 3)).toEqual([]);
    expect(ok({ type: "integer" }, 3.5)).toEqual([{ path: "$", message: "expected integer, got number" }]);
  });

  it("type accepts an array of names", () => {
    expect(ok({ type: ["string", "null"] }, null)).toEqual([]);
    expect(ok({ type: ["string", "null"] }, 1)).toEqual([
      { path: "$", message: "expected string or null, got number" },
    ]);
  });

  it("properties validates the keys that are present and names their path", () => {
    const schema = {
      type: "object",
      properties: { title: { type: "string" }, meta: { type: "object", properties: { hits: { type: "integer" } } } },
    };
    expect(ok(schema, { title: "x", meta: { hits: 1 } })).toEqual([]);
    expect(ok(schema, {})).toEqual([]);
    expect(ok(schema, { title: 1 })).toEqual([{ path: "$.title", message: "expected string, got number" }]);
    expect(paths(schema, { meta: { hits: 1.5 } })).toEqual(["$.meta.hits"]);
  });

  it("required reports a missing key at its own path", () => {
    const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"] };
    expect(ok(schema, { title: "x" })).toEqual([]);
    expect(ok(schema, {})).toEqual([{ path: "$.title", message: "is required" }]);
    expect(ok(schema, { title: undefined })).toEqual([{ path: "$.title", message: "is required" }]);
  });

  it("hands each refused key and the object that carries it to the collector, nested objects and array items included", () => {
    const schema = {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false },
        },
      },
      additionalProperties: false,
    };
    const refused: UnknownProperty[] = [];
    validateSchema(schema, { rows: [{ a: "x" }, { a: "y", "b-c": 1 }], extra: 1 }, refused);
    expect(refused).toEqual([
      { path: "$.rows[1]", property: "b-c" },
      { path: "$", property: "extra" },
    ]);
    const none: UnknownProperty[] = [];
    validateSchema({ ...schema, additionalProperties: true }, { rows: [], extra: 1 }, none);
    expect(none).toEqual([]);
  });

  it("additionalProperties false rejects unknown keys and true ignores them", () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, additionalProperties: false };
    expect(ok(schema, { a: "x" })).toEqual([]);
    expect(ok(schema, { a: "x", b: 1 })).toEqual([
      { path: "$.b", message: "is not allowed by additionalProperties: false" },
    ]);
    expect(ok({ ...schema, additionalProperties: true }, { a: "x", b: 1 })).toEqual([]);
  });

  it("items validates every element and indexes the path", () => {
    const schema = { type: "array", items: { type: "string" } };
    expect(ok(schema, ["a", "b"])).toEqual([]);
    expect(ok(schema, ["a", 2])).toEqual([{ path: "$[1]", message: "expected string, got number" }]);
  });

  it("items in tuple form validates positionally", () => {
    const schema = { type: "array", items: [{ type: "string" }, { type: "integer" }] };
    expect(ok(schema, ["a", 1])).toEqual([]);
    expect(paths(schema, ["a", 1.5])).toEqual(["$[1]"]);
  });

  it("enum accepts a listed value and rejects anything else", () => {
    const schema = { enum: ["draft", "live"] };
    expect(ok(schema, "live")).toEqual([]);
    expect(ok(schema, "gone")).toEqual([{ path: "$", message: 'expected one of "draft", "live"' }]);
  });

  it("const compares deeply", () => {
    expect(ok({ const: { a: [1] } }, { a: [1] })).toEqual([]);
    expect(ok({ const: { a: [1] } }, { a: [2] })).toEqual([{ path: "$", message: 'expected {"a":[1]}' }]);
    expect(ok({ const: null }, null)).toEqual([]);
  });

  it("pattern applies to strings only", () => {
    const schema = { type: "string", pattern: "^[a-z]+$" };
    expect(ok(schema, "abc")).toEqual([]);
    expect(ok(schema, "ab1")).toEqual([{ path: "$", message: "does not match ^[a-z]+$" }]);
    expect(ok({ pattern: "^[a-z]+$" }, 5)).toEqual([]);
  });

  it("minimum and maximum bound numbers", () => {
    const schema = { type: "number", minimum: 1, maximum: 10 };
    expect(ok(schema, 1)).toEqual([]);
    expect(ok(schema, 10)).toEqual([]);
    expect(ok(schema, 0)).toEqual([{ path: "$", message: "below minimum 1" }]);
    expect(ok(schema, 11)).toEqual([{ path: "$", message: "above maximum 10" }]);
  });

  it("minLength and maxLength bound strings by code point", () => {
    const schema = { type: "string", minLength: 2, maxLength: 3 };
    expect(ok(schema, "ab")).toEqual([]);
    expect(ok(schema, "😀😀")).toEqual([]);
    expect(ok(schema, "a")).toEqual([{ path: "$", message: "shorter than minLength 2" }]);
    expect(ok(schema, "abcd")).toEqual([{ path: "$", message: "longer than maxLength 3" }]);
  });

  it("minItems bounds arrays", () => {
    const schema = { type: "array", minItems: 1 };
    expect(ok(schema, ["a"])).toEqual([]);
    expect(ok(schema, [])).toEqual([{ path: "$", message: "fewer than minItems 1" }]);
  });

  it("oneOf requires exactly one match", () => {
    const schema = { oneOf: [{ type: "string" }, { type: "integer" }] };
    expect(ok(schema, "x")).toEqual([]);
    expect(ok(schema, true)).toEqual([{ path: "$", message: "matches 0 of 2 oneOf schemas, expected exactly 1" }]);
    expect(ok({ oneOf: [{ type: "number" }, { type: "integer" }] }, 3)).toEqual([
      { path: "$", message: "matches 2 of 2 oneOf schemas, expected exactly 1" },
    ]);
  });

  it("anyOf requires at least one match", () => {
    const schema = { anyOf: [{ type: "string" }, { type: "integer" }] };
    expect(ok(schema, 3)).toEqual([]);
    expect(ok(schema, true)).toEqual([{ path: "$", message: "matches none of the 2 anyOf schemas" }]);
  });

  it.each([
    ["text", { type: "string", minLength: 2 }, "a", [{ path: "$", message: "shorter than minLength 2" }]],
    ["number", { type: "number", minimum: 1 }, 0, [{ path: "$", message: "below minimum 1" }]],
    ["boolean", { type: "boolean" }, "yes", [{ path: "$", message: "expected boolean, got string" }]],
    ["enum", { type: "string", enum: ["a", "b"] }, "c", [{ path: "$", message: 'expected one of "a", "b"' }]],
    [
      "ref",
      { type: "string", description: "id of a page" },
      5,
      [{ path: "$", message: "expected string, got number" }],
    ],
    [
      "slug",
      { type: "string", pattern: "^[a-z]+$", maxLength: 3 },
      "abcd",
      [{ path: "$", message: "longer than maxLength 3" }],
    ],
    [
      "nested object",
      { type: "object", properties: { a: { anyOf: [{ type: "number" }, { type: "null" }] } }, required: ["b"] },
      { a: "x" },
      [
        { path: "$.b", message: "is required" },
        { path: "$.a", message: "expected number, got string" },
      ],
    ],
  ])("a nullable %s reports the problems of its one branch that is not null", (_kind, branch, value, problems) => {
    expect(ok({ anyOf: [branch, { type: "null" }] }, value)).toEqual(problems);
    expect(ok({ type: "object", properties: { f: { anyOf: [{ type: "null" }, branch] } } }, { f: value })).toEqual(
      problems.map((p) => ({ ...p, path: `$.f${p.path.slice(1)}` })),
    );
  });

  it("a null value in a place that is not nullable, and several branches that are not null, keep their message", () => {
    expect(ok({ anyOf: [{ type: "string" }] }, null)).toEqual([
      { path: "$", message: "matches none of the 1 anyOf schemas" },
    ]);
    expect(ok({ type: "string" }, null)).toEqual([{ path: "$", message: "expected string, got null" }]);
    expect(ok({ anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] }, true)).toEqual([
      { path: "$", message: "matches none of the 3 anyOf schemas" },
    ]);
  });

  it("collects the properties a closed nullable object refuses", () => {
    const refused: UnknownProperty[] = [];
    validateSchema(
      { anyOf: [{ type: "object", properties: {}, additionalProperties: false }, { type: "null" }] },
      { x: 1 },
      refused,
    );
    expect(refused).toEqual([{ path: "$", property: "x" }]);
  });

  it("exclusiveMinimum and exclusiveMaximum bound numbers without their limit", () => {
    const schema = { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 };
    expect(ok(schema, 0.5)).toEqual([]);
    expect(ok(schema, 0)).toEqual([{ path: "$", message: "not above exclusiveMinimum 0" }]);
    expect(ok(schema, 1)).toEqual([{ path: "$", message: "not below exclusiveMaximum 1" }]);
    expect(ok(schema, -1)).toEqual([{ path: "$", message: "not above exclusiveMinimum 0" }]);
  });

  it("maxItems bounds arrays", () => {
    const schema = { type: "array", maxItems: 2 };
    expect(ok(schema, ["a", "b"])).toEqual([]);
    expect(ok(schema, ["a", "b", "c"])).toEqual([{ path: "$", message: "more than maxItems 2" }]);
  });

  it("maxProperties bounds the keys an object carries", () => {
    const schema = { type: "object", maxProperties: 1 };
    expect(ok(schema, { a: 1 })).toEqual([]);
    expect(ok(schema, { a: 1, b: undefined })).toEqual([]);
    expect(ok(schema, { a: 1, b: 2 })).toEqual([{ path: "$", message: "more than maxProperties 1" }]);
  });

  it("a schema-valued additionalProperties validates every key properties does not name", () => {
    const schema = {
      type: "object",
      properties: { id: { type: "string" } },
      additionalProperties: { type: "integer", minimum: 0 },
    };
    expect(ok(schema, { id: "x", a: 1, b: 0 })).toEqual([]);
    expect(ok(schema, { id: "x", a: -1, "b-c": "two" })).toEqual([
      { path: "$.a", message: "below minimum 0" },
      { path: '$["b-c"]', message: "expected integer, got string" },
    ]);
  });

  it("ignores format and x- extensions", () => {
    expect(ok({ type: "string", format: "date-time" }, "not a date")).toEqual([]);
    expect(ok({ type: "string", "x-kestrel": { anything: true } }, "x")).toEqual([]);
  });

  it("reports every problem of a payload, not just the first", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "integer" } },
      required: ["c"],
      additionalProperties: false,
    };
    expect(paths(schema, { a: 1, b: 1.5, d: true })).toEqual(["$.c", "$.a", "$.b", "$.d"]);
  });

  it("quotes a key that is not an identifier", () => {
    expect(
      paths({ type: "object", properties: { "content-type": { type: "string" } } }, { "content-type": 1 }),
    ).toEqual(['$["content-type"]']);
  });
});

describe("coerceQuery", () => {
  const query = {
    limit: { type: "integer" },
    ratio: { type: "number" },
    deep: { type: "boolean" },
    ids: { type: "array", items: { type: "string" } },
    sort: { type: "string" },
    sizes: { type: "array", items: { type: "integer" } },
  };

  it("converts strings to the declared integer, number and boolean types", () => {
    expect(coerceQuery(query, { limit: "10", ratio: "1.5", deep: "true" })).toEqual({
      limit: 10,
      ratio: 1.5,
      deep: true,
    });
    expect(coerceQuery(query, { deep: "false" })).toEqual({ deep: false });
  });

  it("leaves text that does not convert untouched so validation reports it", () => {
    expect(coerceQuery(query, { limit: "abc", ratio: "", deep: "yes", limit2: "1" })).toEqual({
      limit: "abc",
      ratio: "",
      deep: "yes",
    });
    expect(coerceQuery(query, { limit: "1.5" })).toEqual({ limit: "1.5" });
    expect(validateSchema(query.limit, coerceQuery(query, { limit: "abc" }).limit)).toEqual([
      { path: "$", message: "expected integer, got string" },
    ]);
  });

  it("wraps a single value for an array parameter and converts array items", () => {
    expect(coerceQuery(query, { ids: "a" })).toEqual({ ids: ["a"] });
    expect(coerceQuery(query, { ids: ["a", "b"] })).toEqual({ ids: ["a", "b"] });
    expect(coerceQuery(query, { sizes: ["1", "2"] })).toEqual({ sizes: [1, 2] });
    expect(coerceQuery(query, { sizes: "3" })).toEqual({ sizes: [3] });
  });

  it("copies only declared keys and never the strings themselves", () => {
    const values = { limit: "10", other: "x" };
    expect(coerceQuery(query, values)).toEqual({ limit: 10 });
    expect(values.limit).toBe("10");
    expect(coerceQuery(query, { sort: 5 })).toEqual({ sort: 5 });
  });
});

describe("resolveOutputSchema", () => {
  it("takes the last declared output", () => {
    const first = { type: "object", properties: { a: { type: "string" } } };
    const second = { type: "object", properties: { b: { type: "string" } } };
    expect(resolveOutputSchema([step({ output: first }), step({ output: second })])).toEqual(second);
  });

  it("merges extendsOutput into the preceding output", () => {
    const output = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const extension = { type: "object", properties: { b: { type: "string" } }, required: ["b"] };
    expect(resolveOutputSchema([step({ output }), step({ extendsOutput: extension })])).toEqual({
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" } },
      required: ["a", "b"],
    });
  });

  it("leaves the active output unchanged through a step with neither output nor extendsOutput", () => {
    const output = { type: "object", properties: { a: { type: "string" } } };
    expect(resolveOutputSchema([step({ output }), step({})])).toEqual(output);
  });

  it("returns undefined when nothing declares an output", () => {
    expect(resolveOutputSchema([step({}), step({})])).toBeUndefined();
  });

  it("merges extendsOutput into the properties of the preceding extendsOutput merge, without an output in between", () => {
    const a = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const b = { type: "object", properties: { b: { type: "string" } }, required: ["b"] };
    expect(resolveOutputSchema([step({ extendsOutput: a }), step({ extendsOutput: b })])).toEqual({
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" } },
      required: ["a", "b"],
    });
  });

  it("extendsOutput onto a union merges into every branch and keeps oneOf/anyOf", () => {
    const a = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const b = { type: "object", properties: { b: { type: "string" } }, required: ["b"] };
    const extra = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    expect(resolveOutputSchema([step({ output: { oneOf: [a, b] } }), step({ extendsOutput: extra })])).toEqual({
      oneOf: [
        { type: "object", properties: { a: { type: "string" }, tag: { type: "string" } }, required: ["a", "tag"] },
        { type: "object", properties: { b: { type: "string" }, tag: { type: "string" } }, required: ["b", "tag"] },
      ],
    });
    expect(resolveOutputSchema([step({ output: { anyOf: [a, b] } }), step({ extendsOutput: extra })])).toEqual({
      anyOf: [
        { type: "object", properties: { a: { type: "string" }, tag: { type: "string" } }, required: ["a", "tag"] },
        { type: "object", properties: { b: { type: "string" }, tag: { type: "string" } }, required: ["b", "tag"] },
      ],
    });
  });

  it("ignores terminalOutput entirely", () => {
    const terminal = { type: "object", properties: { redirect: { type: "string" } }, required: ["redirect"] };
    const extension = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    expect(resolveOutputSchema([step({ terminalOutput: terminal }), step({ extendsOutput: extension })])).toEqual(
      extension,
    );
  });

  it("extendsItems onto a union merges into the items of list-shaped branches and at the root of the others", () => {
    const listBranch = {
      type: "object",
      properties: {
        items: { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
        total: { type: "integer" },
      },
      required: ["items", "total"],
    };
    const singleBranch = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const result = resolveOutputSchema([
      step({ output: { oneOf: [listBranch, singleBranch] } }),
      step({ extendsItems: extension }),
    ]);
    expect(result).toEqual({
      oneOf: [
        {
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                properties: { id: { type: "string" }, tag: { type: "string" } },
                required: ["id", "tag"],
              },
            },
            total: { type: "integer" },
          },
          required: ["items", "total"],
        },
        { type: "object", properties: { id: { type: "string" }, tag: { type: "string" } }, required: ["id", "tag"] },
      ],
    });
  });
});

describe("resolveOutputSchema fold contradictions", () => {
  it("reports extendsOutput onto a non-object, non-union schema without changing the fold", () => {
    const list = { type: "array", items: { type: "string" } };
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const hits: Array<{ index: number; keyword: string; reason: string; sourceIndex: number | undefined }> = [];
    const result = resolveOutputSchema(
      [step({ output: list }), step({ extendsOutput: extension })],
      (index, keyword, reason, sourceIndex) => hits.push({ index, keyword, reason, sourceIndex }),
    );
    expect(hits).toEqual([
      { index: 1, keyword: "extendsOutput", reason: 'type "array", not "object"', sourceIndex: 0 },
    ]);
    expect(result).toEqual(list);
  });

  it("reports the step that set the active schema, not just the immediately preceding one", () => {
    const list = { type: "array", items: { type: "string" } };
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const hits: Array<number | undefined> = [];
    resolveOutputSchema(
      [step({ output: list }), step({}), step({}), step({ extendsOutput: extension })],
      (_index, _keyword, _reason, sourceIndex) => hits.push(sourceIndex),
    );
    expect(hits).toEqual([0]);
  });

  it("reports a type array and an allOf schema as a contradiction, each naming the shape", () => {
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const hitsA: string[] = [];
    resolveOutputSchema(
      [step({ output: { type: ["object", "null"] } }), step({ extendsOutput: extension })],
      (_i, _k, reason) => hitsA.push(reason),
    );
    expect(hitsA).toEqual(['a type array ("object", "null")']);
    const hitsB: string[] = [];
    resolveOutputSchema(
      [step({ output: { allOf: [{ type: "object" }] } }), step({ extendsOutput: extension })],
      (_i, _k, reason) => hitsB.push(reason),
    );
    expect(hitsB).toEqual(["an allOf schema"]);
    const hitsC: string[] = [];
    resolveOutputSchema([step({ output: {} }), step({ extendsOutput: extension })], (_i, _k, reason) =>
      hitsC.push(reason),
    );
    expect(hitsC).toEqual(["a schema without a declared type"]);
  });

  it("reports extendsOutput onto a union with a non-object branch", () => {
    const union = {
      oneOf: [{ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, { type: "string" }],
    };
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const hits: string[] = [];
    resolveOutputSchema([step({ output: union }), step({ extendsOutput: extension })], (_i, keyword, reason) =>
      hits.push(`${keyword}: ${reason}`),
    );
    expect(hits).toEqual(["extendsOutput: a union with a non-object branch"]);
  });

  it("reports a non-object extension for both extendsOutput and extendsItems", () => {
    const hitsA: string[] = [];
    resolveOutputSchema([step({ extendsOutput: { type: "array" } })], (_i, keyword, reason) =>
      hitsA.push(`${keyword}: ${reason}`),
    );
    expect(hitsA).toEqual(["extendsOutput: the extension is not an object schema"]);
    const hitsB: string[] = [];
    resolveOutputSchema(
      [step({ output: { type: "object", properties: {}, required: [] } }), step({ extendsItems: { type: "array" } })],
      (_i, keyword, reason) => hitsB.push(`${keyword}: ${reason}`),
    );
    expect(hitsB).toEqual(["extendsItems: the extension is not an object schema"]);
  });

  it("reports extendsItems onto a union with no list-shaped branch", () => {
    const union = {
      oneOf: [
        { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
        { type: "object", properties: { b: { type: "string" } }, required: ["b"] },
      ],
    };
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const hits: string[] = [];
    resolveOutputSchema([step({ output: union }), step({ extendsItems: extension })], (_i, keyword, reason) =>
      hits.push(`${keyword}: ${reason}`),
    );
    expect(hits).toEqual(["extendsItems: a union with no list-shaped branch"]);
  });

  it("reports extendsItems root fallback onto a non-object schema", () => {
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const hits: string[] = [];
    resolveOutputSchema(
      [step({ output: { type: "array", items: { type: "string" } } }), step({ extendsItems: extension })],
      (_i, keyword, reason) => hits.push(`${keyword}: ${reason}`),
    );
    expect(hits).toEqual(['extendsItems: type "array", not "object"']);
  });

  it("does not report a contradiction for an object-only union, or extendsItems onto a single non-list object", () => {
    const hits: unknown[] = [];
    const collect = () => hits.push(1);
    const a = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const b = { type: "object", properties: { b: { type: "string" } }, required: ["b"] };
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    resolveOutputSchema([step({ output: { oneOf: [a, b] } }), step({ extendsOutput: extension })], collect);
    resolveOutputSchema([step({ output: a }), step({ extendsItems: extension })], collect);
    expect(hits).toEqual([]);
  });

  it("reports type: object combined with oneOf/anyOf/allOf instead of merging and losing the combinator", () => {
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const cases = [
      { type: "object", oneOf: [{ properties: { a: { type: "string" } } }] },
      { type: "object", anyOf: [{ properties: { a: { type: "string" } } }] },
      { type: "object", allOf: [{ properties: { a: { type: "string" } } }] },
    ];
    for (const active of cases) {
      const hits: string[] = [];
      resolveOutputSchema([step({ output: active }), step({ extendsOutput: extension })], (_i, _k, reason) =>
        hits.push(reason),
      );
      expect(hits).toEqual([`type "object" together with oneOf/anyOf/allOf`]);
    }
  });

  it("reports a schema with both oneOf and anyOf at the root instead of silently merging only oneOf", () => {
    const branch = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const hits: string[] = [];
    resolveOutputSchema(
      [step({ output: { oneOf: [branch], anyOf: [branch] } }), step({ extendsOutput: extension })],
      (_i, _k, reason) => hits.push(reason),
    );
    expect(hits).toEqual(["a schema with both oneOf and anyOf"]);
  });

  it("reports a boolean union branch instead of silently dropping it from the merge", () => {
    const branch = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const hits: string[] = [];
    resolveOutputSchema(
      [step({ output: { oneOf: [branch, true] } }), step({ extendsOutput: extension })],
      (_i, keyword, reason) => hits.push(`${keyword}: ${reason}`),
    );
    expect(hits).toEqual(["extendsOutput: a union with a non-object branch"]);
  });

  it("reports extendsItems onto a schema whose items are not an object schema, instead of coercing them", () => {
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const stringItems = {
      type: "object",
      properties: { items: { type: "array", items: { type: "string" } } },
      required: ["items"],
    };
    const hitsA: string[] = [];
    resolveOutputSchema([step({ output: stringItems }), step({ extendsItems: extension })], (_i, keyword, reason) =>
      hitsA.push(`${keyword}: ${reason}`),
    );
    expect(hitsA).toEqual(["extendsItems: list items are not an object schema"]);

    const unionItems = {
      type: "object",
      properties: { items: { type: "array", items: { oneOf: [{ type: "object" }, { type: "string" }] } } },
      required: ["items"],
    };
    const hitsB: string[] = [];
    resolveOutputSchema([step({ output: unionItems }), step({ extendsItems: extension })], (_i, keyword, reason) =>
      hitsB.push(`${keyword}: ${reason}`),
    );
    expect(hitsB).toEqual(["extendsItems: list items are not an object schema"]);
  });

  it("reports a union branch whose items are not an object schema", () => {
    const extension = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    const listBranch = {
      type: "object",
      properties: { items: { type: "array", items: { type: "string" } }, total: { type: "integer" } },
      required: ["items", "total"],
    };
    const singleBranch = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
    const hits: string[] = [];
    resolveOutputSchema(
      [step({ output: { oneOf: [listBranch, singleBranch] } }), step({ extendsItems: extension })],
      (_i, keyword, reason) => hits.push(`${keyword}: ${reason}`),
    );
    expect(hits).toEqual(["extendsItems: a union branch's list items are not an object schema"]);
  });
});

describe("resolveResultSchema", () => {
  const page = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
  const terminal = {
    type: "object",
    properties: { redirect: { type: "object", properties: { to: { type: "string" } }, required: ["to"] } },
    required: ["redirect"],
  };

  it("lists the fold, then each distinct terminalOutput, as anyOf", () => {
    expect(resolveResultSchema([step({ output: page }), step({ terminalOutput: terminal })])).toEqual({
      anyOf: [page, terminal],
    });
  });

  it("returns the fold as is when no step declares a distinct terminalOutput", () => {
    expect(resolveResultSchema([step({ output: page })])).toEqual(page);
  });

  it("leaves out a terminalOutput equal to one already listed, keys sorted", () => {
    const reordered = {
      required: ["redirect"],
      type: "object",
      properties: { redirect: { required: ["to"], type: "object", properties: { to: { type: "string" } } } },
    };
    expect(resolveResultSchema([step({ output: terminal }), step({ terminalOutput: reordered })])).toEqual(terminal);
  });

  it("returns undefined when there is neither a fold nor a terminalOutput", () => {
    expect(resolveResultSchema([step({}), step({})])).toBeUndefined();
  });

  it("returns undefined when there is a terminalOutput but no fold", () => {
    expect(resolveResultSchema([step({ terminalOutput: terminal })])).toBeUndefined();
  });
});

describe("findMissingRequired", () => {
  it("reports the root schema when it declares properties without required", () => {
    expect(findMissingRequired({ type: "object", properties: { a: { type: "string" } } })).toEqual(["$"]);
  });

  it("stays quiet once required is declared, even as an empty array", () => {
    expect(findMissingRequired({ type: "object", properties: { a: { type: "string" } }, required: [] })).toEqual([]);
    expect(findMissingRequired({ type: "object", properties: { a: { type: "string" } }, required: ["a"] })).toEqual([]);
  });

  it("ignores a schema with no properties", () => {
    expect(findMissingRequired({ type: "string" })).toEqual([]);
    expect(findMissingRequired({ type: "object" })).toEqual([]);
  });

  it("recurses into nested object properties", () => {
    const schema = {
      type: "object",
      properties: { meta: { type: "object", properties: { hits: { type: "integer" } } } },
      required: ["meta"],
    };
    expect(findMissingRequired(schema)).toEqual(["$.properties.meta"]);
  });

  it("recurses into array items, single and tuple", () => {
    const single = { type: "array", items: { type: "object", properties: { id: { type: "string" } } } };
    expect(findMissingRequired(single)).toEqual(["$.items"]);
    const tuple = { type: "array", items: [{ type: "object", properties: { id: { type: "string" } } }] };
    expect(findMissingRequired(tuple)).toEqual(["$.items[0]"]);
  });

  it("recurses into oneOf/anyOf/allOf branches", () => {
    const branch = { type: "object", properties: { id: { type: "string" } } };
    expect(findMissingRequired({ oneOf: [branch] })).toEqual(["$.oneOf[0]"]);
    expect(findMissingRequired({ anyOf: [branch] })).toEqual(["$.anyOf[0]"]);
    expect(findMissingRequired({ allOf: [branch] })).toEqual(["$.allOf[0]"]);
  });

  it("recurses into an object-valued additionalProperties", () => {
    const schema = { type: "object", additionalProperties: { type: "object", properties: { id: { type: "string" } } } };
    expect(findMissingRequired(schema)).toEqual(["$.additionalProperties"]);
  });

  it("ignores a boolean additionalProperties", () => {
    expect(
      findMissingRequired({
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a"],
        additionalProperties: false,
      }),
    ).toEqual([]);
  });

  it("collects every offending path in one pass, prefixed by the given root", () => {
    const schema = {
      type: "object",
      properties: {
        items: { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
        meta: { type: "object", properties: { hits: { type: "integer" } } },
      },
    };
    expect(findMissingRequired(schema, "$.output")).toEqual(["$.output", "$.output.properties.meta"]);
  });
});

describe("pattern and length", () => {
  const messages = (schema: Record<string, unknown>, value: string): string[] =>
    validateSchema(schema, value).map((p) => p.message);

  it("reports only the length problem above maxLength, without running the pattern", () => {
    expect(messages({ type: "string", pattern: "^(a+)+$", maxLength: 5 }, `${"a".repeat(22)}!`)).toEqual([
      "longer than maxLength 5",
    ]);
  });

  it("reports only the length problem below minLength", () => {
    expect(messages({ pattern: "^b+$", minLength: 3, maxLength: 9 }, "a")).toEqual(["shorter than minLength 3"]);
  });

  it("runs the pattern once the length holds, and also on a schema without maxLength", () => {
    expect(messages({ pattern: "^b+$", maxLength: 9 }, "a")).toEqual(["does not match ^b+$"]);
    expect(messages({ pattern: "^b+$" }, "a")).toEqual(["does not match ^b+$"]);
  });
});

describe("findSchemaKeywordProblems", () => {
  const found = (schema: Record<string, unknown>, side: "input" | "output" = "input", path?: string) =>
    findSchemaKeywordProblems(schema, side, path).map(({ path: at, keyword }) => ({ path: at, keyword }));
  const message = (schema: Record<string, unknown>, side: "input" | "output" = "input") =>
    findSchemaKeywordProblems(schema, side, "$.input")[0]?.message;

  it("names a keyword outside the supported set with its path", () => {
    expect(found({ type: "object", allOf: [{ required: ["a"] }] }, "input", "$.input")).toEqual([
      { path: "$.input", keyword: "allOf" },
    ]);
    expect(message({ type: "object", allOf: [] })).toBe(
      'the schema keyword "allOf" at $.input, which the validator does not evaluate',
    );
  });

  it("reports every keyword of a schema, in the order it declares them", () => {
    expect(found({ type: "array", uniqueItems: true, multipleOf: 2 })).toEqual([
      { path: "$", keyword: "uniqueItems" },
      { path: "$", keyword: "multipleOf" },
    ]);
  });

  it("accepts the evaluated keywords, the annotations and x- extensions on either side", () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string", enum: ["x"], const: "x", pattern: "x", minLength: 1, maxLength: 2 } },
      required: ["a"],
      additionalProperties: false,
      oneOf: [{ type: "object" }],
      anyOf: [{ type: "object" }],
      minimum: 1,
      maximum: 2,
      minItems: 1,
      items: { type: "string" },
      maxItems: 2,
      maxProperties: 2,
      exclusiveMinimum: 0,
      exclusiveMaximum: 3,
      description: "d",
      title: "t",
      default: {},
      examples: [{}],
      format: "uri",
      $comment: "c",
      deprecated: true,
      "x-internal": true,
    };
    expect(found(schema, "input")).toEqual([]);
    expect(found(schema, "output")).toEqual([]);
  });

  it("accepts readOnly on the output side and refuses it on the input side", () => {
    const schema = { type: "object", properties: { id: { type: "string", readOnly: true } }, required: [] };
    expect(found(schema, "output")).toEqual([]);
    expect(found(schema, "input", "$.input")).toEqual([{ path: "$.input.properties.id", keyword: "readOnly" }]);
    expect(findSchemaKeywordProblems(schema, "input", "$.input")[0]?.message).toBe(
      '"readOnly" at $.input.properties.id, which an input or query schema does not allow; take the property out of that schema',
    );
  });

  it("accepts writeOnly on the input side and refuses it on the output side", () => {
    const schema = { type: "object", properties: { secret: { type: "string", writeOnly: true } }, required: [] };
    expect(found(schema, "input")).toEqual([]);
    expect(found(schema, "output", "$.output")).toEqual([{ path: "$.output.properties.secret", keyword: "writeOnly" }]);
    expect(findSchemaKeywordProblems(schema, "output", "$.output")[0]?.message).toMatch(
      /which an output schema does not allow; take the property out of that schema$/,
    );
  });

  it("accepts $schema at the root with the 2020-12, 2019-09 or draft-07 dialect", () => {
    for (const dialect of [
      "https://json-schema.org/draft/2020-12/schema",
      "https://json-schema.org/draft/2019-09/schema",
      "http://json-schema.org/draft-07/schema#",
      "http://json-schema.org/draft-07/schema",
    ]) {
      expect(found({ $schema: dialect, type: "string" })).toEqual([]);
    }
  });

  it("refuses $schema with another dialect or below the root, naming the accepted values", () => {
    expect(found({ $schema: "http://json-schema.org/draft-04/schema#", type: "string" })).toEqual([
      { path: "$", keyword: "$schema" },
    ]);
    expect(message({ $schema: "http://json-schema.org/draft-04/schema#" })).toMatch(
      /the accepted values are "https:\/\/json-schema\.org\/draft\/2020-12\/schema", "https:\/\/json-schema\.org\/draft\/2019-09\/schema", "http:\/\/json-schema\.org\/draft-07\/schema#"$/,
    );
    expect(
      found({
        type: "object",
        properties: { a: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "string" } },
      }),
    ).toEqual([{ path: "$.properties.a", keyword: "$schema" }]);
  });

  it("refuses an array items under a 2020-12 $schema and accepts it under the other dialects", () => {
    const tuple = { type: "array", items: [{ type: "string" }] };
    expect(found({ ...tuple, $schema: "https://json-schema.org/draft/2019-09/schema" })).toEqual([]);
    expect(found(tuple)).toEqual([]);
    expect(
      found({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { pair: tuple } }),
    ).toEqual([{ path: "$.properties.pair", keyword: "items" }]);
    expect(
      found({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "array", items: { type: "string" } }),
    ).toEqual([]);
  });

  it("refuses a pattern without maxLength at the same node on either side, with the fix for zod", () => {
    const schema = {
      type: "object",
      properties: {
        a: { type: "string", pattern: "^x$" },
        b: { type: "array", items: { anyOf: [{ type: "string", pattern: "y" }] }, maxItems: 1 },
      },
    };
    for (const side of ["input", "output"] as const) {
      expect(found(schema, side)).toEqual([
        { path: "$.properties.a", keyword: "pattern" },
        { path: "$.properties.b.items.anyOf[0]", keyword: "pattern" },
      ]);
    }
    expect(message({ type: "string", pattern: "x" })).toBe(
      '"pattern" at $.input without "maxLength" at the same node, so it would run on a string of any length; add "maxLength" there (with zod: .max(n))',
    );
    expect(found({ type: "object", maxLength: 3, properties: { a: { type: "string", pattern: "x" } } })).toEqual([
      { path: "$.properties.a", keyword: "pattern" },
    ]);
  });

  it("refuses $id", () => {
    expect(found({ $id: "thing", type: "string" })).toEqual([{ path: "$", keyword: "$id" }]);
  });

  it("refuses a supported keyword whose value the validator cannot evaluate", () => {
    expect(found({ type: "number", minimum: 0, exclusiveMinimum: true })).toEqual([
      { path: "$", keyword: "exclusiveMinimum" },
    ]);
    expect(message({ type: "array", maxItems: "10" })).toBe(
      '"maxItems" at $.input with a value the validator cannot evaluate: expected a non-negative integer, got "10"',
    );
    expect(found({ type: "any" })).toEqual([{ path: "$", keyword: "type" }]);
    expect(found({ type: "string", pattern: "(" })).toEqual([{ path: "$", keyword: "pattern" }]);
    expect(found({ type: "object", required: "a" })).toEqual([{ path: "$", keyword: "required" }]);
    expect(found({ oneOf: [true] })).toEqual([{ path: "$", keyword: "oneOf" }]);
    expect(found({ type: "object", properties: { b: null } })).toEqual([{ path: "$", keyword: "properties" }]);
    expect(found({ type: "array", minItems: 1.5 })).toEqual([{ path: "$", keyword: "minItems" }]);
    expect(found({ type: "object", additionalProperties: "no" })).toEqual([
      { path: "$", keyword: "additionalProperties" },
    ]);
  });

  it("accepts the same keywords with values of the right kind", () => {
    expect(found({ type: ["number", "null"], minimum: 0, exclusiveMinimum: 0, maximum: 1.5 })).toEqual([]);
    expect(found({ type: "array", minItems: 0, maxItems: 10, items: [{ type: "string" }, true] })).toEqual([]);
    expect(found({ type: "string", pattern: "^[a-z]+$", maxLength: 9 })).toEqual([]);
    expect(
      found({
        type: "object",
        required: ["a"],
        properties: { a: true },
        additionalProperties: { type: "string" },
        maxProperties: 3,
      }),
    ).toEqual([]);
    expect(found({ anyOf: [{ type: "string" }, { type: "null" }], enum: [] })).toEqual([]);
  });

  it("walks properties, items, a schema-valued additionalProperties and the oneOf/anyOf branches", () => {
    const schema = {
      type: "object",
      properties: {
        list: { type: "array", items: { type: "object", not: {} } },
        tuple: { type: "array", items: [{ type: "string", contains: {} }] },
      },
      additionalProperties: { type: "string", multipleOf: 2 },
      oneOf: [{ type: "object", if: {} }],
      anyOf: [{ type: "object", $ref: "#/x" }],
    };
    expect(found(schema, "output", "$.output")).toEqual([
      { path: "$.output.properties.list.items", keyword: "not" },
      { path: "$.output.properties.tuple.items[0]", keyword: "contains" },
      { path: "$.output.additionalProperties", keyword: "multipleOf" },
      { path: "$.output.oneOf[0]", keyword: "if" },
      { path: "$.output.anyOf[0]", keyword: "$ref" },
    ]);
  });

  it("does not read a property named like a keyword, nor the values of enum, const, default and examples, as schemas", () => {
    const schema = {
      type: "object",
      properties: { allOf: { type: "string" }, not: { type: "string" } },
      default: { allOf: [] },
      examples: [{ not: 1 }],
      enum: [{ allOf: 1 }],
      const: { not: 1 },
    };
    expect(found(schema)).toEqual([]);
  });

  it("does not descend into a keyword it reports", () => {
    expect(found({ allOf: [{ uniqueItems: true }] })).toEqual([{ path: "$", keyword: "allOf" }]);
    expect(found({ type: "object", properties: { a: null, b: { not: {} } } })).toEqual([
      { path: "$", keyword: "properties" },
    ]);
  });

  it("skips a true sub-schema", () => {
    expect(found({ type: "object", additionalProperties: true, items: true, properties: { a: true } })).toEqual([]);
  });
});
