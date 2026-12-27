import { describe, expect, it } from "vitest";
import { mixedTexts as compare } from "./unions.ts";

const html = { type: "string", format: "html" };
const text = { type: "string" };
const none = { type: "null" };
const mixedTexts = (schema: Record<string, unknown>) => {
  const { found, isComplete } = compare(schema);
  expect(isComplete).toBe(true);
  return found;
};
const block = (type: string, body: Record<string, unknown>, required: string[] = ["type"]) => ({
  type: "object",
  properties: { type: { const: type }, body },
  required,
});

describe("mixedTexts", () => {
  it("names the union and both places where one branch says HTML and another takes a string", () => {
    expect(mixedTexts({ properties: { body: { anyOf: [{ type: "string", maxLength: 3 }, none, html] } } })).toEqual([
      { union: "#/properties/body", html: "#/properties/body/anyOf/2", plain: "#/properties/body/anyOf/0" },
    ]);
  });

  it("looks at every part both branches judge", () => {
    const both = (left: Record<string, unknown>, right: Record<string, unknown>) =>
      mixedTexts({ oneOf: [left, right] }).map(({ html: marked, plain }) => [marked, plain]);
    expect(both({ properties: { a: html } }, { properties: { a: text } })).toEqual([
      ["#/oneOf/0/properties/a", "#/oneOf/1/properties/a"],
    ]);
    expect(both({ properties: { a: html } }, { additionalProperties: text })).toEqual([
      ["#/oneOf/0/properties/a", "#/oneOf/1/additionalProperties"],
    ]);
    expect(both({ patternProperties: { "^a": text } }, { patternProperties: { "^a": html } })).toEqual([
      ["#/oneOf/1/patternProperties/^a", "#/oneOf/0/patternProperties/^a"],
    ]);
    expect(both({ items: html }, { prefixItems: [none, text] })).toEqual([
      ["#/oneOf/0/items", "#/oneOf/1/prefixItems/1"],
    ]);
    expect(both({ allOf: [{ properties: { a: html } }] }, { anyOf: [{ properties: { a: text } }, none] })).toEqual([
      ["#/oneOf/0/allOf/0/properties/a", "#/oneOf/1/anyOf/0/properties/a"],
    ]);
    expect(both({ additionalProperties: html }, { oneOf: [{ properties: { a: text } }] })).toEqual([
      ["#/oneOf/0/additionalProperties", "#/oneOf/1/oneOf/0/properties/a"],
    ]);
    expect(both({ items: html }, { oneOf: [{ prefixItems: [none, text] }] })).toEqual([
      ["#/oneOf/0/items", "#/oneOf/1/oneOf/0/prefixItems/1"],
    ]);
  });

  it("finds two branches with different types when one of them does not require its type", () => {
    expect(mixedTexts({ anyOf: [block("text", html), block("note", text, [])] })).toHaveLength(1);
    expect(mixedTexts({ anyOf: [block("text", html), block("note", text)] })).toEqual([]);
    expect(mixedTexts({ oneOf: [block("text", html, []), block("note", text, [])] })).toEqual([]);
  });

  it("finds nothing where the branches cannot judge the same text or agree about it", () => {
    expect(mixedTexts({ anyOf: [html, none, { type: "string", enum: ["a"] }] })).toEqual([]);
    expect(mixedTexts({ anyOf: [html, { type: "string", allOf: [{ format: "html" }] }] })).toEqual([]);
    expect(
      mixedTexts({
        anyOf: [
          { type: "object", properties: { a: html } },
          { type: "array", items: text },
        ],
      }),
    ).toEqual([]);
    expect(mixedTexts({ anyOf: [{ properties: { a: html } }, { properties: { b: text } }] })).toEqual([]);
  });

  it("takes a branch that names no type, or a property beside the union, for plain text too", () => {
    expect(mixedTexts({ anyOf: [html, {}] })).toEqual([{ union: "#", html: "#/anyOf/0", plain: "#/anyOf/1" }]);
    expect(mixedTexts({ anyOf: [html, true] })).toHaveLength(1);
    expect(mixedTexts({ anyOf: [{ properties: { a: html } }, { properties: { a: { maxLength: 9 } } }] })).toEqual([
      { union: "#", html: "#/anyOf/0/properties/a", plain: "#/anyOf/1/properties/a" },
    ]);
    const beside = {
      type: "object",
      properties: { a: text },
      anyOf: [{ properties: { a: html }, required: ["b"] }, { required: ["c"] }],
    };
    expect(mixedTexts(beside)).toEqual([{ union: "#", html: "#/anyOf/0/properties/a", plain: "#/properties/a" }]);
    expect(
      mixedTexts({
        allOf: [{ properties: { a: text } }, { oneOf: [{ properties: { a: html }, required: ["b"] }, {}] }],
      }),
    ).toEqual([{ union: "#/allOf/1", html: "#/allOf/1/oneOf/0/properties/a", plain: "#/allOf/0/properties/a" }]);
    expect(
      mixedTexts({
        properties: { a: text },
        oneOf: [{ properties: { a: html, b: { const: 1 } } }, { properties: { a: html, b: { const: 2 } } }],
      }),
    ).toEqual([]);
    expect(
      mixedTexts({
        anyOf: [{ properties: { a: html } }, {}],
        oneOf: [{ properties: { a: text }, required: ["b"] }, { required: ["c"] }],
      }),
    ).toEqual([{ union: "#", html: "#/anyOf/0/properties/a", plain: "#/oneOf/0/properties/a" }]);
  });

  it("tells branches apart by any member with const or enum that the branch for plain text requires", () => {
    const by = (name: string, left: unknown, right: unknown, required: string[] = [name]) =>
      mixedTexts({
        anyOf: [{ properties: { [name]: left, body: html } }, { properties: { [name]: right, body: text }, required }],
      }).length;
    expect(by("kind", { const: "a" }, { const: "b" })).toBe(0);
    expect(by("type", { enum: ["a", "b"] }, { enum: ["c"] })).toBe(0);
    expect(by("isRich", { const: true }, { const: false })).toBe(0);
    expect(by("kind", { enum: ["a", "b"] }, { enum: ["b", "c"] })).toBe(1);
    expect(by("kind", { const: "a" }, { const: "b" }, [])).toBe(1);
    expect(by("kind", { const: "a" }, { type: "string" })).toBe(1);
    expect(by("kind", { const: ["a"] }, { const: ["b"] })).toBe(1);
  });

  const nested = (tag: Record<string, unknown>[], union: string, count = tag.length) => {
    const names = Array.from({ length: count }, (_, index) => `block${index}`);
    const children = { type: "array", items: { [union]: names.map((name) => ({ $ref: `#/$defs/${name}` })) } };
    const defs = names.map((name, index): [string, unknown] => [
      name,
      {
        type: "object",
        properties: { ...tag[index], body: index % 2 === 0 ? html : text, children },
        required: Object.keys(tag[index] ?? {}),
      },
    ]);
    return { ...children, $defs: Object.fromEntries(defs) };
  };
  const FORMS = {
    "a const under type": (name: string) => ({ type: { const: name } }),
    "a const under another member": (name: string) => ({ kind: { const: name } }),
    "an enum under type": (name: string) => ({ type: { enum: [name] } }),
  };

  it.each(Object.entries(FORMS))(
    "compares 60 nested blocks told apart by %s in steps that grow with the schema",
    (_form, tagOf) => {
      const tags = Array.from({ length: 60 }, (_, index) => tagOf(`block${index}`));
      for (const union of ["oneOf", "anyOf"]) {
        const [half, whole] = [compare(nested(tags.slice(0, 30), union)), compare(nested(tags, union))];
        expect([half, whole].map(({ found, isComplete }) => [found, isComplete])).toEqual([
          [[], true],
          [[], true],
        ]);
        expect(whole.steps).toBeLessThan(10_000);
        expect(whole.steps).toBeLessThan(half.steps * 4);
      }
    },
  );

  it("stops at its limit, says so and answers what it found until then", () => {
    const combined = {
      allOf: Array.from({ length: 40 }, (_, index) => ({
        anyOf: [{ properties: { [`a${index}`]: html } }, { properties: { [`a${index}`]: text } }],
      })),
    };
    const { found, isComplete, steps } = compare(combined);
    expect([found.length > 0, isComplete]).toEqual([true, false]);
    expect(steps).toBeLessThan(1_010_000);
  });

  it("finds each block whose HTML another one takes for plain text where nothing tells them apart", () => {
    expect(
      mixedTexts(
        nested(
          Array.from({ length: 60 }, () => ({})),
          "anyOf",
        ),
      ),
    ).toHaveLength(30);
  });

  it("follows a chain of unions, however long, without the call stack", () => {
    const chain = (length: number) => {
      const unions = Array.from({ length }, (_, index): [string, unknown] => [
        `u${index}`,
        { anyOf: [none, { $ref: `#/$defs/u${index + 1}` }] },
      ]);
      return { $ref: "#/$defs/u0", $defs: { ...Object.fromEntries(unions), [`u${length}`]: { anyOf: [html, text] } } };
    };
    expect(mixedTexts(chain(300))).toHaveLength(1);
    expect(compare(chain(20_000)).isComplete).toBe(false);
  });

  it("ends for a schema that leads back to itself", () => {
    const tree = {
      anyOf: [
        { properties: { body: html, child: { $ref: "#" } } },
        { properties: { child: { $ref: "#" }, body: text } },
        { $ref: "#" },
      ],
    };
    expect(mixedTexts(tree)).toEqual([
      { union: "#", html: "#/anyOf/0/properties/body", plain: "#/anyOf/1/properties/body" },
    ]);
  });
});
