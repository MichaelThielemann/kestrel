import { describe, expect, it } from "vitest";
import { mixedTexts } from "./unions.ts";

const html = { type: "string", format: "html" };
const text = { type: "string" };
const none = { type: "null" };
const block = (type: string, body: Record<string, unknown>, required: string[] = ["type"]) => ({ type: "object", properties: { type: { const: type }, body }, required });

describe("mixedTexts", () => {
  it("names the union and both places where one branch says HTML and another takes a string", () => {
    expect(mixedTexts({ properties: { body: { anyOf: [{ type: "string", maxLength: 3 }, none, html] } } })).toEqual([{ union: "#/properties/body", html: "#/properties/body/anyOf/2", plain: "#/properties/body/anyOf/0" }]);
  });

  it("looks at every part both branches judge", () => {
    const both = (left: Record<string, unknown>, right: Record<string, unknown>) => mixedTexts({ oneOf: [left, right] }).map(({ html: marked, plain }) => [marked, plain]);
    expect(both({ properties: { a: html } }, { properties: { a: text } })).toEqual([["#/oneOf/0/properties/a", "#/oneOf/1/properties/a"]]);
    expect(both({ properties: { a: html } }, { additionalProperties: text })).toEqual([["#/oneOf/0/properties/a", "#/oneOf/1/additionalProperties"]]);
    expect(both({ patternProperties: { "^a": text } }, { patternProperties: { "^a": html } })).toEqual([["#/oneOf/1/patternProperties/^a", "#/oneOf/0/patternProperties/^a"]]);
    expect(both({ items: html }, { prefixItems: [none, text] })).toEqual([["#/oneOf/0/items", "#/oneOf/1/prefixItems/1"]]);
    expect(both({ allOf: [{ properties: { a: html } }] }, { anyOf: [{ properties: { a: text } }, none] })).toEqual([["#/oneOf/0/allOf/0/properties/a", "#/oneOf/1/anyOf/0/properties/a"]]);
  });

  it("finds two branches with different types when one of them does not require its type", () => {
    expect(mixedTexts({ anyOf: [block("text", html), block("note", text, [])] })).toHaveLength(1);
    expect(mixedTexts({ anyOf: [block("text", html), block("note", text)] })).toEqual([]);
    expect(mixedTexts({ oneOf: [block("text", html, []), block("note", text, [])] })).toEqual([]);
  });

  it("finds nothing where the branches cannot judge the same text or agree about it", () => {
    expect(mixedTexts({ anyOf: [html, none, {}, { type: "string", enum: ["a"] }] })).toEqual([]);
    expect(mixedTexts({ anyOf: [html, { type: "string", allOf: [{ format: "html" }] }] })).toEqual([]);
    expect(mixedTexts({ anyOf: [{ type: "object", properties: { a: html } }, { type: "array", items: text }] })).toEqual([]);
    expect(mixedTexts({ anyOf: [{ properties: { a: html } }, { properties: { b: text } }] })).toEqual([]);
  });

  it("ends for a schema that leads back to itself", () => {
    const tree = { anyOf: [{ properties: { body: html, child: { $ref: "#" } } }, { properties: { child: { $ref: "#" }, body: text } }, { $ref: "#" }] };
    expect(mixedTexts(tree)).toEqual([{ union: "#", html: "#/anyOf/0/properties/body", plain: "#/anyOf/1/properties/body" }]);
  });
});
