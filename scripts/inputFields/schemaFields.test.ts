import { describe, expect, it } from "vitest";
import type { JsonSchema } from "../../packages/core/src/index.ts";
import { MISSING } from "../../packages/contracts/src/testing/inputFields.ts";
import { schemaFields, type SchemaField, type SchemaFields } from "./schemaFields.ts";

const TEXT: JsonSchema = { type: "string" };
const object = (properties: Record<string, JsonSchema>, more: JsonSchema = {}): JsonSchema => ({
  type: "object",
  properties,
  additionalProperties: false,
  ...more,
});
const read = (schema: JsonSchema): SchemaFields => schemaFields(schema, (path) => `sample of ${path}`);

function fieldAt(schema: JsonSchema, path: string): SchemaField {
  const found = read(schema).fields.find((field) => field.path === path);
  if (found === undefined) throw new Error(`no field at ${path}`);
  return found;
}

describe("schemaFields", () => {
  it("finds the members of objects, lists and maps, and says which are required and have a name", () => {
    const schema = object(
      {
        title: TEXT,
        tags: { type: "array", items: TEXT },
        texts: { type: "object", additionalProperties: object({ alt: TEXT }) },
      },
      { required: ["title"] },
    );
    expect(read(schema).fields.map(({ path, required, named }) => [path, required, named])).toEqual([
      ["$.title", true, true],
      ["$.tags[]", false, false],
      ["$.texts.*.alt", false, true],
    ]);
  });

  it("puts a value into one place of a whole input, leaves a member out, and reads the place again", () => {
    const place = fieldAt(
      object({ title: TEXT, rules: { type: "array", items: object({ from: TEXT, to: TEXT }) } }),
      "$.rules[].from",
    );
    expect(place.whole("x")).toEqual({
      title: "sample of $.title",
      rules: [{ from: "x", to: "sample of $.rules[].to" }],
    });
    expect(place.whole(MISSING)).toEqual({ title: "sample of $.title", rules: [{ to: "sample of $.rules[].to" }] });
    expect(place.read(place.whole("x"))).toBe("x");
    expect(place.read(place.whole(MISSING))).toBe(MISSING);
    expect(place.read({ rules: [] })).toBe(MISSING);
  });

  it("follows every alternative, and `null` beside one is no alternative of its own", () => {
    const branch = (type: string, more: Record<string, JsonSchema>): JsonSchema =>
      object({ type: { const: type }, ...more });
    const schema = object({
      block: { oneOf: [branch("text", { body: TEXT }), branch("image", { alt: TEXT })] },
      note: { anyOf: [TEXT, { type: "null" }] },
      owner: { type: ["string", "object", "null"], properties: { id: TEXT }, additionalProperties: false },
    });
    expect(read(schema).fields.map(({ path }) => path)).toEqual([
      "$.block<text>.type",
      "$.block<text>.body",
      "$.block<image>.type",
      "$.block<image>.alt",
      "$.note",
      "$.owner",
      "$.owner<object>.id",
    ]);
  });

  it("reads the members of an object and the entries of a list that may be `null`", () => {
    const schema = object({
      owner: { ...object({ id: TEXT }), type: ["object", "null"] },
      tags: { type: ["array", "null"], items: TEXT },
    });
    expect(read(schema).fields.map(({ path }) => path)).toEqual(["$.owner.id", "$.tags[]"]);
    expect(fieldAt(schema, "$.owner.id").whole("x")).toEqual({ owner: { id: "x" }, tags: ["sample of $.tags[]"] });
  });

  it("reads a schema that contains itself once", () => {
    const schema: JsonSchema = {
      $ref: "#/$defs/node",
      $defs: { node: object({ id: TEXT, children: { type: "array", items: { $ref: "#/$defs/node" } } }) },
    };
    expect(read(schema).fields.map(({ path }) => path)).toEqual(["$.id"]);
    expect(fieldAt(schema, "$.id").whole("x")).toEqual({ id: "x", children: [] });
  });

  it("reads a bound behind a condition as one more place of a text, and as none of a list whose entries it does not describe", () => {
    const text = { type: ["string", "null"], maxLength: 9, if: { minLength: 1 }, then: { minLength: 3 } };
    const list = { type: ["array", "null"], items: TEXT, maxItems: 5, if: { minItems: 1 }, then: { minItems: 3 } };
    const schema = object({ text, list });
    expect(read(schema).fields.map((field) => [field.path, field.schema])).toEqual([
      ["$.text", { type: ["string", "null"], maxLength: 9 }],
      ["$.text<then>", { type: ["string", "null"], maxLength: 9, minLength: 3 }],
      ["$.list[]", TEXT],
    ]);
    expect(fieldAt(schema, "$.list[]").whole("x")).toEqual({
      text: "sample of $.text",
      list: ["x", "sample of $.list[]", "sample of $.list[]"],
    });
    expect(fieldAt(schema, "$.text<then>").whole("x")).toEqual({
      text: "x",
      list: ["sample of $.list[]", "sample of $.list[]", "sample of $.list[]"],
    });
  });

  it("reads what then and else say of the members, and leaves out what they repeat", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { kind: TEXT, label: { type: "string", maxLength: 9 }, link: TEXT },
      if: { properties: { kind: { const: "short" } } },
      then: { required: ["link"], properties: { label: { maxLength: 3 } } },
      else: { $ref: "#/$defs/noted" },
      $defs: { noted: { properties: { note: TEXT } } },
    };
    const { fields, open } = read(schema);
    expect(fields.map(({ path, required, schema: own }) => [path, required, own.maxLength])).toEqual([
      ["$.kind", false, undefined],
      ["$.label", false, 9],
      ["$.link", false, undefined],
      ["$<then>.label", false, 3],
      ["$<then>.link", true, undefined],
      ["$<else>.note", false, undefined],
    ]);
    expect(open).toEqual(["$"]);
    expect(fieldAt(schema, "$<then>.link").whole("x")).toEqual({
      kind: "sample of $<then>.kind",
      label: "sample of $<then>.label",
      link: "x",
    });
  });

  it("takes the narrower of two bounds, and a condition that allows everything or nothing adds no place", () => {
    const text = (then: unknown): JsonSchema => ({
      type: "string",
      minLength: 2,
      maxLength: 5,
      if: { minLength: 1 },
      then,
    });
    expect(fieldAt(text({ minLength: 1, maxLength: 9 }), "$").schema).toEqual({
      type: "string",
      minLength: 2,
      maxLength: 5,
    });
    expect(read(text({ minLength: 1, maxLength: 9 })).fields).toHaveLength(1);
    expect(fieldAt(text({ minLength: 3, maxLength: 4 }), "$<then>").schema).toEqual({
      type: "string",
      minLength: 3,
      maxLength: 4,
    });
    for (const then of [true, false]) expect(read(text(then)).fields.map(({ path }) => path)).toEqual(["$"]);
  });

  it("fills a list up to the entries it needs", () => {
    expect(fieldAt({ type: "array", items: TEXT, minItems: 2 }, "$[]").whole("x")).toEqual(["x", "sample of $[]"]);
    expect(
      fieldAt(object({ title: TEXT, tags: { type: "array", items: TEXT, minItems: 2 } }), "$.title").whole("x"),
    ).toEqual({ title: "x", tags: ["sample of $.tags[]", "sample of $.tags[]"] });
  });

  it("names the objects that take other members and those whose members have any name", () => {
    const found = read({
      type: "object",
      properties: { body: { type: "object" }, texts: { type: "object", additionalProperties: TEXT } },
    });
    expect(found.open).toEqual(["$", "$.body"]);
    expect(found.named).toEqual(["$.texts"]);
  });

  it("refuses a schema whose members it would miss", () => {
    expect(() => read(object({ a: { allOf: [object({ b: TEXT })] } }))).toThrow(
      "$.a: the keyword allOf is not read, so a field behind it would be missed",
    );
    expect(() => read(object({ a: { properties: { b: TEXT } } }))).toThrow(
      "$.a: properties without a type is not read, so a field behind it would be missed",
    );
    expect(() => read(object({ a: { items: TEXT } }))).toThrow("$.a: items without a type is not read");
    expect(() => read(object({ a: { ...object({ b: TEXT }), oneOf: [{ required: ["b"] }] } }))).toThrow(
      "$.a: type beside oneOf is not read, so a field behind it would be missed",
    );
    expect(() => read(object({ a: { anyOf: [TEXT], properties: { b: TEXT } } }))).toThrow(
      "$.a: properties beside anyOf is not read",
    );
    expect(() => read(object({ a: { anyOf: [TEXT], oneOf: [object({ b: TEXT })] } }))).toThrow(
      "$.a: anyOf beside oneOf is not read",
    );
    expect(() => read(object({ a: { ...TEXT, then: { minLength: 1 } } }))).toThrow("$.a: the keyword then is not read");
    expect(() => read(object({ a: { ...TEXT, pattern: "a", if: { minLength: 1 }, then: { pattern: "b" } } }))).toThrow(
      "$.a<then>: pattern in the condition as well as around it is not read, so a field behind it would be missed",
    );
    expect(() => read(object({ a: { ...TEXT, if: { minLength: 1 }, then: { oneOf: [TEXT] } } }))).toThrow(
      "$.a<then>: type beside oneOf is not read",
    );
    expect(() => read(object({ a: { $ref: "other.json#/b" } }))).toThrow(
      "$.a: the reference other.json#/b leaves the schema",
    );
  });
});
