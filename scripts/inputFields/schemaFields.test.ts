import { describe, expect, it } from "vitest";
import type { JsonSchema } from "../../packages/core/src/index.ts";
import { MISSING } from "../../packages/contracts/src/testing/inputFields.ts";
import { schemaFields, type SchemaField, type SchemaFields } from "./schemaFields.ts";

const TEXT: JsonSchema = { type: "string" };
const object = (properties: Record<string, JsonSchema>, more: JsonSchema = {}): JsonSchema => ({ type: "object", properties, additionalProperties: false, ...more });
const read = (schema: JsonSchema): SchemaFields => schemaFields(schema, (path) => `sample of ${path}`);

function fieldAt(schema: JsonSchema, path: string): SchemaField {
  const found = read(schema).fields.find((field) => field.path === path);
  if (found === undefined) throw new Error(`no field at ${path}`);
  return found;
}

describe("schemaFields", () => {
  it("finds the members of objects, lists and maps, and says which are required and have a name", () => {
    const schema = object({ title: TEXT, tags: { type: "array", items: TEXT }, texts: { type: "object", additionalProperties: object({ alt: TEXT }) } }, { required: ["title"] });
    expect(read(schema).fields.map(({ path, required, named }) => [path, required, named])).toEqual([
      ["$.title", true, true],
      ["$.tags[]", false, false],
      ["$.texts.*.alt", false, true],
    ]);
  });

  it("puts a value into one place of a whole input, leaves a member out, and reads the place again", () => {
    const place = fieldAt(object({ title: TEXT, rules: { type: "array", items: object({ from: TEXT, to: TEXT }) } }), "$.rules[].from");
    expect(place.whole("x")).toEqual({ title: "sample of $.title", rules: [{ from: "x", to: "sample of $.rules[].to" }] });
    expect(place.whole(MISSING)).toEqual({ title: "sample of $.title", rules: [{ to: "sample of $.rules[].to" }] });
    expect(place.read(place.whole("x"))).toBe("x");
    expect(place.read(place.whole(MISSING))).toBe(MISSING);
    expect(place.read({ rules: [] })).toBe(MISSING);
  });

  it("follows every alternative, and `null` beside one is no alternative of its own", () => {
    const branch = (type: string, more: Record<string, JsonSchema>): JsonSchema => object({ type: { const: type }, ...more });
    const schema = object({ block: { oneOf: [branch("text", { body: TEXT }), branch("image", { alt: TEXT })] }, note: { anyOf: [TEXT, { type: "null" }] }, owner: { type: ["string", "object", "null"], properties: { id: TEXT }, additionalProperties: false } });
    expect(read(schema).fields.map(({ path }) => path)).toEqual(["$.block<text>.type", "$.block<text>.body", "$.block<image>.type", "$.block<image>.alt", "$.note", "$.owner", "$.owner<object>.id"]);
  });

  it("reads a schema that contains itself once", () => {
    const schema: JsonSchema = { $ref: "#/$defs/node", $defs: { node: object({ id: TEXT, children: { type: "array", items: { $ref: "#/$defs/node" } } }) } };
    expect(read(schema).fields.map(({ path }) => path)).toEqual(["$.id"]);
    expect(fieldAt(schema, "$.id").whole("x")).toEqual({ id: "x", children: [] });
  });

  it("names the objects that take other members and those whose members have any name", () => {
    const found = read({ type: "object", properties: { body: { type: "object" }, texts: { type: "object", additionalProperties: TEXT } } });
    expect(found.open).toEqual(["$", "$.body"]);
    expect(found.named).toEqual(["$.texts"]);
  });

  it("refuses a schema whose members it would miss", () => {
    expect(() => read(object({ a: { allOf: [object({ b: TEXT })] } }))).toThrow("$.a: the keyword allOf is not read, so a field behind it would be missed");
    expect(() => read(object({ a: { properties: { b: TEXT } } }))).toThrow("$.a: properties without a type is not read, so a field behind it would be missed");
    expect(() => read(object({ a: { items: TEXT } }))).toThrow("$.a: items without a type is not read");
    expect(() => read(object({ a: { ...object({ b: TEXT }), oneOf: [{ required: ["b"] }] } }))).toThrow("$.a: type beside oneOf is not read, so a field behind it would be missed");
    expect(() => read(object({ a: { anyOf: [TEXT], properties: { b: TEXT } } }))).toThrow("$.a: properties beside anyOf is not read");
    expect(() => read(object({ a: { anyOf: [TEXT], oneOf: [object({ b: TEXT })] } }))).toThrow("$.a: anyOf beside oneOf is not read");
    expect(() => read(object({ a: { $ref: "other.json#/b" } }))).toThrow("$.a: the reference other.json#/b leaves the schema");
  });
});
