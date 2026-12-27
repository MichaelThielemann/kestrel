import { describe, expect, it } from "vitest";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createValidator, withoutEmptyTexts, type Validator } from "./impl.ts";

type Schema = Record<string, unknown>;

const validatorOf = (schema: Schema): Promise<Validator> =>
  createValidator({ schemas: { "notes.body": schema }, maxDepth: 32, maxNodes: 20_000 }, ".", silentLogger);
const without = async (schema: Schema, value: unknown): Promise<unknown> =>
  (await validatorOf(schema)).withoutEmptyTexts("notes.body", value);

const TEXT: Schema = { type: ["string", "null"] };
const member = (schema: Schema): Schema => ({ type: "object", properties: { text: schema } });

describe("which places are texts that may be null", () => {
  it.each<[string, Schema]>([
    ["a type list", TEXT],
    ["a union with null", { anyOf: [{ type: "string" }, { type: "null" }] }],
    ["a oneOf with null", { oneOf: [{ type: "null" }, { type: "string", maxLength: 80 }] }],
    ["bounds beside the type list", { ...TEXT, minLength: 1, maxLength: 80, pattern: "^[a-z]" }],
    ["HTML", { ...TEXT, format: "html" }],
    ["allOf that narrows the text", { allOf: [TEXT, { maxLength: 80 }] }],
  ])("replaces the empty text of %s", async (_name, schema) => {
    expect(await without(member(schema), { text: "" })).toEqual({ text: null });
    expect(await without({ type: "array", items: schema }, ["a", ""])).toEqual(["a", null]);
  });

  it.each<[string, Schema]>([
    ["a text that may not be null", { type: "string" }],
    ["a place without a type", {}],
    ["a choice with the empty text among it", { type: ["string", "null"], enum: ["", "left", null] }],
    ["a union with a choice in it", { anyOf: [{ type: "string", enum: ["", "left"] }, { type: "null" }] }],
    ["a constant", { anyOf: [{ const: "" }, { type: "null" }] }],
    ["a reference", { ...TEXT, "x-kestrel-ref": "media" }],
    ["a date", { ...TEXT, format: "date" }],
    ["an allOf in which one part refuses null", { allOf: [TEXT, { type: "string" }] }],
  ])("keeps the empty text of %s", async (_name, schema) => {
    const value = { text: "" };
    expect(await without(member(schema), value)).toBe(value);
  });
});

describe("the way to a text", () => {
  it("follows a $ref, one into itself included", async () => {
    const tree: Schema = {
      $defs: {
        node: {
          type: "object",
          properties: { text: { $ref: "#/$defs/line" }, children: { type: "array", items: { $ref: "#/$defs/node" } } },
        },
        line: TEXT,
      },
      $ref: "#/$defs/node",
    };
    expect(await without(tree, { text: "", children: [{ text: "a", children: [{ text: "" }] }] })).toEqual({
      text: null,
      children: [{ text: "a", children: [{ text: null }] }],
    });
  });

  it("follows patternProperties, additionalProperties and prefixItems", async () => {
    const schema: Schema = {
      type: "object",
      patternProperties: { "^t_": TEXT },
      additionalProperties: { type: "array", prefixItems: [{ type: "string" }, TEXT], items: TEXT },
    };
    expect(await without(schema, { t_a: "", list: ["", "", ""] })).toEqual({ t_a: null, list: ["", null, null] });
  });

  it("asks the branch of a union that the type member names", async () => {
    const block = (type: string, text: Schema): Schema => ({
      type: "object",
      properties: { type: { const: type }, props: { type: "object", properties: { text } } },
      required: ["type"],
    });
    const schema: Schema = {
      type: "array",
      items: { anyOf: [block("hero", TEXT), block("code", { type: "string" })] },
    };
    const value = [
      { type: "hero", props: { text: "" } },
      { type: "code", props: { text: "" } },
    ];
    expect(await without(schema, value)).toEqual([
      { type: "hero", props: { text: null } },
      { type: "code", props: { text: "" } },
    ]);
  });

  it("keeps the empty text where the branches a value can match disagree", async () => {
    const schema: Schema = { anyOf: [member({ type: "string" }), member(TEXT)] };
    const value = { text: "" };
    expect(await without(schema, value)).toBe(value);
  });
});

describe("a composed schema", () => {
  const $defs = {
    line: TEXT,
    fixed: { const: "hero" },
    base: { type: "object", properties: { id: { type: "string" }, text: { $ref: "#/$defs/line" } } },
  };
  const object = (properties: Schema): Schema => ({ type: "object", properties });

  it.each<[string, Schema]>([
    ["a $ref with a bound beside it", object({ text: { $ref: "#/$defs/line", maxLength: 80 } })],
    ["a $ref in an allOf", { allOf: [{ $ref: "#/$defs/base" }, { properties: { text: { maxLength: 80 } } }] }],
    ["a $ref as the branch of a union", { oneOf: [{ $ref: "#/$defs/base" }, { type: "array" }] }],
    ["a $ref to a union", object({ text: { anyOf: [{ $ref: "#/$defs/line" }, { type: "number" }] } })],
    [
      "a union in an allOf in a union",
      { anyOf: [{ allOf: [{ oneOf: [{ $ref: "#/$defs/base" }] }] }, { type: "null" }] },
    ],
  ])("replaces the empty text behind %s, and only that one", async (_name, schema) => {
    expect(await without({ $defs, ...schema }, { id: "", text: "" })).toEqual({ id: "", text: null });
  });

  it.each<[string, Schema]>([
    ["a $ref has a type beside it", object({ text: { $ref: "#/$defs/line", type: "string" } })],
    ["another part of an allOf has", { allOf: [{ $ref: "#/$defs/base" }, object({ text: { type: "string" } })] }],
    [
      "one of two branches the value matches has",
      { anyOf: [{ $ref: "#/$defs/base" }, object({ text: { type: "string" } })] },
    ],
  ])("keeps the empty text where %s that refuses null", async (_name, schema) => {
    const value = { text: "" };
    expect(await without({ $defs, ...schema }, value)).toBe(value);
  });

  it("tells branches apart by a constant behind a $ref", async () => {
    const schema: Schema = {
      $defs,
      anyOf: [
        object({ type: { $ref: "#/$defs/fixed" }, text: TEXT }),
        object({ type: { const: "code" }, text: { type: "string" } }),
      ],
    };
    expect(await without(schema, { type: "hero", text: "" })).toEqual({ type: "hero", text: null });
    expect(await without(schema, { type: "code", text: "" })).toEqual({ type: "code", text: "" });
  });

  it("reads a value that no longer fits in every branch it may have been saved for", async () => {
    const branch = (size: Schema, text: Schema): Schema => ({
      type: "object",
      properties: { size, text },
      required: ["size"],
    });
    const old = { size: "xl", text: "" };
    const sizes: [Schema, Schema] = [{ const: "s" }, { const: "m" }];
    expect(await without({ anyOf: [branch(sizes[0], TEXT), branch(sizes[1], TEXT)] }, old)).toEqual({
      size: "xl",
      text: null,
    });
    expect(await without({ anyOf: [branch(sizes[0], TEXT), branch(sizes[1], { type: "string" })] }, old)).toBe(old);
    expect(
      await without({ anyOf: [branch(sizes[0], TEXT), branch(sizes[1], { type: "string" })] }, { ...old, size: "s" }),
    ).toEqual({ size: "s", text: null });
  });
});

describe("a text a condition of the schema reads", () => {
  const LAYOUT = {
    type: "object",
    properties: {
      layout: TEXT,
      title: TEXT,
      rows: { type: "array", items: { type: "object", properties: { kind: TEXT } } },
    },
  };
  const holds = (schema: Schema): Schema => ({ properties: { layout: schema }, required: ["layout"] });
  const EMPTY: Schema = { anyOf: [{ type: "null" }, { const: "" }, { type: "array", maxItems: 0 }] };
  const then = { "x-kestrel-filled": ["title"] };

  it.each<[string, Schema]>([
    ["x-kestrel-filled-unless", { "x-kestrel-filled": ["title"], "x-kestrel-filled-unless": holds({ const: "" }) }],
    ["if", { if: holds({ const: "" }), then }],
    ["if with an enum", { if: holds({ enum: ["", "wide"] }), then }],
    ["if with not", { if: holds({ not: { const: "" } }), then }],
    ["if with a pattern that matches the empty text", { if: holds({ type: "string", pattern: "^(wide)?$" }), then }],
    ["if with a pattern alone, which null passes", { if: holds({ pattern: "^wide" }), then }],
    ["if with a bound, which null passes", { if: holds({ minLength: 1 }), then }],
    ["if with a type", { if: holds({ type: "string" }), then }],
    ["if with x-kestrel-rules", { if: holds({ type: "string", "x-kestrel-rules": ["email"] }), then }],
    ["if with x-kestrel-ascending", { if: { "x-kestrel-ascending": ["title", "layout"] }, then }],
    ["if with a const that is the whole object", { if: { const: { layout: "", title: "" } }, then }],
    ["if with unevaluatedProperties", { if: { unevaluatedProperties: { const: "" } }, then }],
    ["if behind a $ref", { $defs: { plain: holds({ const: "" }) }, if: { $ref: "#/$defs/plain" }, then }],
    ["if in an allOf", { allOf: [{ if: holds({ const: "" }), then }] }],
    ["if in an else", { if: { required: ["kind"] }, else: { if: holds({ const: "" }), then } }],
    ["if in dependentSchemas", { dependentSchemas: { layout: { if: holds({ const: "" }), then } } }],
    ["if in an anyOf of the condition", { if: { anyOf: [holds({ const: "" }), holds({ const: "wide" })] }, then }],
  ])("stays as it is where %s tells it from null", (_name, schema) => {
    const read = { ...LAYOUT, ...schema };
    expect(withoutEmptyTexts(read, { layout: "", rows: [{ kind: "" }] })).toEqual({
      layout: "",
      rows: [{ kind: null }],
    });
  });

  it.each<[string, Schema]>([
    [
      "contains",
      { if: { properties: { rows: { contains: { properties: { kind: { const: "" } }, required: ["kind"] } } } }, then },
    ],
    [
      "a contains beside the entries",
      {
        properties: {
          ...LAYOUT.properties,
          rows: { ...LAYOUT.properties.rows, contains: { properties: { kind: { const: "" } } }, minContains: 0 },
        },
      },
    ],
    ["items", { if: { properties: { rows: { items: { properties: { kind: { const: "" } } } } } }, then }],
    ["uniqueItems", { if: { properties: { rows: { uniqueItems: true } } }, then }],
  ])("stays as it is in the entries of a list %s reads", (_name, schema) => {
    const read = { ...LAYOUT, ...schema };
    expect(withoutEmptyTexts(read, { layout: "", rows: [{ kind: "" }] })).toEqual({
      layout: null,
      rows: [{ kind: "" }],
    });
  });

  it.each<[string, Schema]>([
    ["asks whether it is filled, as null is not either", { if: holds({ not: EMPTY }), then }],
    ["asks for another text", { if: holds({ const: "wide" }), then }],
    ["asks for a pattern only another text matches", { if: holds({ type: "string", pattern: "^wide" }), then }],
    ["names it only as present", { if: { required: ["layout"] }, then }],
    ["reads another member", { if: { properties: { rows: { const: [] } } }, then }],
  ])("becomes null where the condition %s", async (_name, schema) => {
    const read = { ...LAYOUT, ...schema };
    const validator = await validatorOf(read);
    const value = { layout: "", title: "", rows: [] };
    expect(validator.withoutEmptyTexts("notes.body", value)).toEqual({ layout: null, title: null, rows: [] });
    expect(validator.gaps("notes.body", { ...value, layout: null, title: null }, 9)).toEqual(
      validator.gaps("notes.body", value, 9),
    );
  });

  it("stays as it is everywhere below a condition behind a $ref nothing can follow", () => {
    const value = { layout: "", rows: [{ kind: "" }] };
    expect(withoutEmptyTexts({ ...LAYOUT, if: { $ref: "https://example.com/plain.json" }, then: true }, value)).toBe(
      value,
    );
  });

  it("keeps a complete entry without a gap", async () => {
    const validator = await validatorOf({
      ...LAYOUT,
      "x-kestrel-filled": ["title"],
      "x-kestrel-filled-unless": holds({ const: "" }),
    });
    const value = { layout: "", title: "" };
    expect(validator.gaps("notes.body", value, 9).total).toBe(0);
    const after = validator.withoutEmptyTexts("notes.body", value);
    expect(after).toEqual({ layout: "", title: null });
    expect(validator.gaps("notes.body", after, 9).total).toBe(0);
  });
});

describe("the value after it", () => {
  it("is as valid as before, where null would break a rule beside the place", async () => {
    const schema: Schema = {
      type: "object",
      properties: { text: TEXT, link: TEXT },
      not: { properties: { link: { type: "null" } }, required: ["link"] },
    };
    const validator = await validatorOf(schema);
    const value = { text: "", link: "" };
    expect(validator.check("notes.body", value).ok).toBe(true);
    expect(validator.withoutEmptyTexts("notes.body", value)).toBe(value);
  });

  describe("of one that is only over a bound or holds an option that is not offered any more", () => {
    const tone: Schema = { type: "string", enum: ["kept"], "x-kestrel-choice": true };
    const card = (more: Schema): Schema => ({
      type: "object",
      properties: { type: { const: "card" }, tone, title: { type: "string", maxLength: 2 }, text: TEXT, link: TEXT },
      required: ["type"],
      additionalProperties: false,
      ...more,
    });
    const prose: Schema = {
      type: "object",
      properties: { type: { const: "prose" }, text: { type: "string" } },
      required: ["type"],
      additionalProperties: false,
    };
    const NO_NULL_LINK: Schema = {
      allOf: [{ if: { properties: { type: { const: "card" } } }, then: { properties: { link: { type: "string" } } } }],
    };

    it.each([{ tone: "old" }, { title: "long" }])(
      "is null where the branch it was saved for lets it be, %o",
      async (more) => {
        const cards: Schema = { type: "array", items: { oneOf: [card({}), prose] } };
        const validator = await validatorOf(cards);
        const after = validator.withoutEmptyTexts("notes.body", [
          { type: "card", ...more, text: "" },
          { type: "prose", text: "" },
        ]);
        expect(after).toEqual([
          { type: "card", ...more, text: null },
          { type: "prose", text: "" },
        ]);
        expect(validator.restoredInspector("notes.body", "trash")(after).ok).toBe(true);
      },
    );

    it("stays where null would break a rule beside the place", async () => {
      const schema = card(NO_NULL_LINK);
      const validator = await validatorOf(schema);
      const value = { type: "card", title: "long", text: "", link: "" };
      expect(validator.restoredInspector("notes.body", "trash")(value).ok).toBe(true);
      expect(validator.withoutEmptyTexts("notes.body", value)).toBe(value);
      expect(withoutEmptyTexts(schema, value)).toBe(value);
    });
  });

  it("is replaced as well when the schema refuses the value for something else", async () => {
    const schema: Schema = { type: "object", properties: { text: TEXT, count: { type: "number" } } };
    expect(await without(schema, { text: "", count: "many" })).toEqual({ text: null, count: "many" });
  });

  it("keeps a member named __proto__ a member", async () => {
    const value: unknown = JSON.parse('{"__proto__":{"text":"a"},"text":""}');
    expect(JSON.stringify(await without(member(TEXT), value))).toBe('{"__proto__":{"text":"a"},"text":null}');
  });
});
