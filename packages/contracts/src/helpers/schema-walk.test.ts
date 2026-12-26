import { describe, expect, it } from "vitest";
import type { SchemaNode } from "./json-schema.ts";
import { FILLED_MARKS, HTML_MARK, REFERENCE_MARKS } from "./schema-marks.ts";
import { schemaWalk, unreadMarksText } from "./schema-walk.ts";

const matches = (pattern: string, value: string): boolean => value.startsWith(pattern);
const mark = (name: string) => ({ type: "string", mark: name });

function marksAt(schema: SchemaNode, value: unknown, isStored = false): Record<string, unknown[]> {
  const found = new Map<string, unknown[]>();
  schemaWalk(schema, matches).mapStrings(value, (text, judges, path) => {
    const names = judges.flatMap((judge) => judge.flatMap((node) => (typeof node.mark === "string" ? [node.mark] : [])));
    if (names.length > 0) found.set(path.join("/"), names);
    return text;
  }, isStored);
  return Object.fromEntries(found);
}

const unread = (schema: SchemaNode, marks = [HTML_MARK]): string[] => schemaWalk(schema, matches).unread(marks).map(({ place }) => place);

describe("mapStrings", () => {
  it("gives a string every schema that judges it", () => {
    const schema = { ...mark("own"), allOf: [mark("all")], anyOf: [mark("any"), { type: "number", mark: "number" }], oneOf: [{ $ref: "#/$defs/one", mark: "beside" }], $defs: { one: mark("one") } };
    expect(new Set(marksAt(schema, "a")[""])).toEqual(new Set(["all", "any", "beside", "one", "own"]));
  });

  it("leads to members by name, else by every matching pattern, else by the rest, and to entries by index, else by the rest", () => {
    const members = { properties: { ab: mark("name") }, patternProperties: { a: mark("a"), aa: mark("aa") }, additionalProperties: mark("rest") };
    expect(marksAt(members, { ab: "x", aab: "x", b: "x", toString: "x" })).toEqual({ ab: ["name", "a"], aab: ["a", "aa"], b: ["rest"], toString: ["rest"] });
    expect(marksAt({ prefixItems: [mark("first"), true], items: mark("rest") }, ["x", "x", "x"])).toEqual({ "0": ["first"], "2": ["rest"] });
  });

  it("leads a stored value to the rest as well where a more specific schema may be newer than the value", () => {
    expect(marksAt({ properties: { ab: mark("name") }, patternProperties: { a: mark("a") }, additionalProperties: mark("rest") }, { ab: "x", aa: "x" }, true)).toEqual({ ab: ["name", "a"], aa: ["a", "rest"] });
    expect(marksAt({ prefixItems: [mark("first")], items: mark("rest") }, ["x"], true)).toEqual({ "0": ["first", "rest"] });
    const beside = { $ref: "#/$defs/base", properties: { b: mark("b") }, $defs: { base: { properties: { a: mark("a") }, additionalProperties: mark("rest") } } };
    expect([marksAt(beside, { a: "x", b: "x" }), marksAt(beside, { a: "x", b: "x" }, true)]).toEqual([{ a: ["a"], b: ["b", "rest"] }, { a: ["a", "rest"], b: ["b", "rest"] }]);
  });

  it("leaves a branch out only for a type that contradicts the value", () => {
    const branch = (type: unknown, name: string) => ({ type: "object", properties: { type: { const: type }, text: mark(name) } });
    const schema = { oneOf: [branch("a", "a"), branch("b", "b"), branch(["c"], "c"), { type: "array", items: mark("list") }] };
    expect(marksAt(schema, { type: "a", text: "x" })).toEqual({ text: ["a", "c"] });
    expect(marksAt(schema, { text: "x" })).toEqual({ text: ["a", "b", "c"] });
    expect(marksAt(schema, ["x"])).toEqual({ "0": ["list"] });
  });

  it("tells branches apart by any member with const or enum, also behind a reference", () => {
    const branch = (kind: unknown, name: string) => ({ properties: { kind, text: mark(name) } });
    const schema = { oneOf: [branch({ const: "a" }, "a"), branch({ enum: ["b", null] }, "b"), branch({ $ref: "#/$defs/c" }, "c"), branch({ enum: ["d", {}] }, "open")], $defs: { c: { const: "c" } } };
    expect(["a", "b", null, "c", "x"].map((kind) => marksAt(schema, { kind, text: "x" })["text"])).toEqual([["a", "open"], ["b", "open"], ["b", "open"], ["c", "open"], ["open"]]);
    expect(marksAt({ oneOf: schema.oneOf.slice(0, 2) }, { kind: "a", text: "x" })).toEqual({ text: ["a"] });
    expect(schemaWalk(schema, matches).fixedOf({ properties: { kind: { const: 1 } } })).toEqual([{ name: "kind", values: [1] }]);
  });

  it("takes every branch of the right type when the value fits none of a union, as content saved before the schema was narrowed", () => {
    const branch = (properties: SchemaNode, name: string) => ({ type: "object", properties: { ...properties, text: mark(name) } });
    const hero = branch({ type: { const: "hero" }, size: { enum: ["s", "m"] } }, "hero");
    const schema = { oneOf: [hero, branch({ type: { const: "note" } }, "note"), { type: "array", items: mark("list") }] };
    expect(marksAt(schema, { type: "hero", size: "l", text: "x" })).toEqual({ text: ["hero", "note"] });
    expect(marksAt(schema, { type: "gone", text: "x" })).toEqual({ text: ["hero", "note"] });
    expect(marksAt(schema, { type: "hero", size: "s", text: "x" })).toEqual({ text: ["hero"] });
  });

  it("takes a branch for fitting only when its own unions and members of allOf have one that fits", () => {
    const group = (...kinds: string[]) => ({ allOf: [{ oneOf: kinds.map((kind) => ({ properties: { kind: { const: kind }, text: mark(kind) } })) }] });
    const schema = { oneOf: [{ $ref: "#/$defs/first" }, { $ref: "#/$defs/second" }], $defs: { first: group("a", "b"), second: group("c", "d") } };
    expect(marksAt(schema, { kind: "c", text: "x" })).toEqual({ text: ["c"] });
    expect(marksAt(schema, { kind: "gone", text: "x" })).toEqual({ text: ["a", "b", "c", "d"] });
  });

  it("does not take another branch of a value that fits only because one of several unions has none for it", () => {
    const group = (...types: string[]) => ({ oneOf: types.map((type) => ({ type: "object", properties: { type: { const: type }, text: mark(type) } })) });
    const grouped = { oneOf: [{ $ref: "#/$defs/first" }, { $ref: "#/$defs/second" }], $defs: { first: group("a", "b"), second: group("c", "d") } };
    expect([false, true].map((isStored) => marksAt(grouped, { type: "c", text: "x" }, isStored))).toEqual([{ text: ["c"] }, { text: ["c"] }]);
    const closed = { oneOf: [{ properties: { part: { properties: { type: { const: "e" }, text: { type: "string" } } } } }, { properties: { part: group("a") }, required: ["other"] }] };
    expect([false, true].map((isStored) => marksAt(closed, { part: { type: "e", text: "x" } }, isStored))).toEqual([{}, { "part/text": ["a"] }]);
    const twice = { properties: { part: { type: "object" } }, allOf: [{ properties: { part: group("a") } }] };
    expect(marksAt(twice, { part: { type: "e", text: "x" } }, true)).toEqual({ "part/text": ["a"] });
  });

  it("takes for a stored value also a branch another member than type tells apart, since the value may fit none for a reason the walk does not know", () => {
    const branch = (properties: SchemaNode, name: string) => ({ properties: { ...properties, text: mark(name) } });
    const schema = { oneOf: [branch({ kind: { const: "a" } }, "a"), branch({ kind: { const: "b" } }, "b"), branch({ type: { const: "c" } }, "c")] };
    expect(marksAt(schema, { kind: "a", type: "d", text: "x" })).toEqual({ text: ["a"] });
    expect(marksAt(schema, { kind: "a", type: "d", text: "x" }, true)).toEqual({ text: ["a", "b"] });
  });

  it("reads a member named __proto__ as the validator does, which leaves such an entry of a schema out", () => {
    const named = (keyword: string, part: SchemaNode): SchemaNode => ({ [keyword]: Object.fromEntries([["__proto__", part]]) });
    const value: unknown = JSON.parse('{ "__proto__": "b", "text": "x" }');
    const branch = { ...named("properties", { const: "a" }), type: "object", additionalProperties: mark("rest") };
    expect(marksAt({ oneOf: [branch, { type: "object" }] }, value)).toEqual({ ["__proto__"]: ["rest"], text: ["rest"] });
    expect(marksAt({ ...named("patternProperties", mark("ignored")), additionalProperties: mark("rest") }, value)).toEqual({ ["__proto__"]: ["rest"], text: ["rest"] });
  });

  it("answers a copy with the strings replaced and everything else as it was, a member named __proto__ included", () => {
    const value: unknown = JSON.parse('{ "__proto__": "a", "n": 1, "list": ["a", null, true], "free": "a" }');
    const schema = { additionalProperties: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] }, properties: { free: false } };
    const answer = schemaWalk(schema, matches).mapStrings(value, (text) => `${text}!`);
    expect(JSON.stringify(answer)).toBe('{"__proto__":"a!","n":1,"list":["a!",null,true],"free":"a"}');
  });

  it("follows a chain of references, however long, without the call stack", () => {
    const parts = Array.from({ length: 20_000 }, (_, index): [string, SchemaNode] => [`p${index}`, { allOf: [{ $ref: `#/$defs/p${index + 1}` }] }]);
    const schema = { $ref: "#/$defs/p0", $defs: { ...Object.fromEntries(parts), p20000: mark("end") } };
    expect(marksAt(schema, "x")).toEqual({ "": ["end"] });
    expect(schemaWalk(schema, matches).nodes()).toHaveLength(40_002);
  });

  it("ends for references in a circle", () => {
    expect(marksAt({ $ref: "#/$defs/a", $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a", ...mark("b") } } }, "x")).toEqual({ "": ["b"] });
    expect(marksAt({ anyOf: [{ $ref: "#" }, mark("text")] }, "x")).toEqual({ "": ["text"] });
  });

  it("follows a reference by pointer, by anchor and inside a part with an $id of its own", () => {
    const part = { $id: "https://example.org/part", properties: { a: { $ref: "#/$defs/x" }, b: { $ref: "#x" } }, $defs: { x: { $anchor: "x", ...mark("part") } } };
    const schema = { properties: { a: { $ref: "#/$defs/x" }, b: { $ref: "#x" }, c: { $ref: "#/$defs/a~1b%20c/0" }, part }, $defs: { x: { $anchor: "x", ...mark("root") }, "a/b c": [mark("list")] } };
    expect(marksAt(schema, { a: "x", b: "x", c: "x", part: { a: "x", b: "x" } })).toEqual({ a: ["root"], b: ["root"], c: ["list"], "part/a": ["part"], "part/b": ["part"] });
  });
});

describe("unread", () => {
  const html = { type: "string", format: "html" };
  const holder = { properties: { text: html } };

  it("finds nothing under the keywords the walk follows, in the data of a schema and in a definition nothing names", () => {
    const schema = {
      allOf: [holder], anyOf: [holder], oneOf: [holder], prefixItems: [html], items: html, properties: { text: html, not: html }, patternProperties: { a: html }, additionalProperties: html,
      const: html, enum: [html], default: html, examples: [html], $defs: { unused: { not: html } }, definitions: { unused: { if: html } },
    };
    expect(unread(schema)).toEqual([]);
  });

  it.each(["if", "then", "else", "not", "contains", "propertyNames", "contentSchema", "unevaluatedItems", "unevaluatedProperties", "x-kestrel-filled-unless", "a-new-keyword"])("finds a mark under %s", (keyword) => {
    expect(unread({ [keyword]: holder })).toEqual([`#/${keyword}/properties/text`]);
    expect(unread({ [keyword]: { $ref: "#/$defs/holder" }, items: { $ref: "#/$defs/holder" }, $defs: { holder } })).toEqual(["#/$defs/holder/properties/text"]);
    expect(unread({ properties: { [keyword]: holder } })).toEqual([]);
  });

  it.each(["dependentSchemas", "dependencies", "a-new-keyword"])("finds a mark in a part %s names, also one named like a keyword for data", (keyword) => {
    expect(unread({ [keyword]: { default: holder } })).toEqual([`#/${keyword}/default/properties/text`]);
  });

  it("finds a mark in a list of schemas where one schema belongs, and in a list of an unknown keyword", () => {
    expect(unread({ items: [html] })).toEqual(["#/items/0"]);
    expect(unread({ "a-new-keyword": [[holder]] })).toEqual(["#/a-new-keyword/0/0/properties/text"]);
  });

  it("counts a part under an unknown keyword where a reference leads to it, and still finds the parts beside it", () => {
    const parts = { used: holder, unused: holder };
    expect(unread({ items: { $ref: "#/parts/used" }, parts })).toEqual(["#/parts/unused/properties/text"]);
    expect(unread({ items: { $ref: "#/then/properties/text" }, then: holder })).toEqual(["#/then/properties/text"]);
  });

  it("finds a schema that code uses at a place that is read and at one that is not", () => {
    expect(unread({ properties: { a: holder }, "a-new-keyword": { any: holder } })).toEqual(["#/a-new-keyword/any/properties/text"]);
  });

  it("finds each reference that cannot be followed while the schema carries a mark", () => {
    const at = (part: SchemaNode): string[] => unread({ properties: { a: part, text: html } });
    expect(at({ $ref: "https://example.org/part" })).toEqual(["#/properties/a/$ref"]);
    expect(at({ $ref: "#/$defs/gone" })).toEqual(["#/properties/a/$ref"]);
    expect(at({ $ref: "#gone" })).toEqual(["#/properties/a/$ref"]);
    expect(at({ $dynamicRef: "#text" })).toEqual(["#/properties/a/$dynamicRef"]);
    expect(at({ $recursiveRef: "#" })).toEqual(["#/properties/a/$recursiveRef"]);
    expect(at({ $ref: "#two", $defs: { a: { $anchor: "two" }, b: { $anchor: "two" } } })).toEqual(["#/properties/a/$ref"]);
    expect(unread({ properties: { a: { $ref: "https://example.org/part" } } })).toEqual([]);
  });

  it("finds a mark of the validator only where the validator does not judge the value itself", () => {
    const filled = { "x-kestrel-filled": ["text"] };
    const read = { if: filled, then: filled, else: filled, contains: filled, dependentSchemas: { a: filled }, unevaluatedProperties: filled, unevaluatedItems: filled };
    expect(unread(read, [...FILLED_MARKS])).toEqual([]);
    expect(unread({ not: filled, propertyNames: filled, contentSchema: filled, other: filled }, [...FILLED_MARKS])).toEqual(["#/not", "#/propertyNames", "#/contentSchema", "#/other"]);
  });

  it("finds a reference in a part whose $id the validator leaves out", () => {
    const part = { $id: "https://example.org/part", properties: { text: { $ref: "#/$defs/x" } }, $defs: { x: html } };
    for (const name of ["properties", "patternProperties", "enum", "dependencies", "definitions"]) {
      expect(unread({ properties: { a: { $ref: `#/$defs/${name}` } }, $defs: { [name]: part, x: {} } }), name).toEqual([`#/$defs/${name}/properties/text/$ref`]);
    }
    const [found] = schemaWalk({ properties: { enum: part } }, matches).unread([HTML_MARK]);
    expect(found?.message).toContain("because it stands in a part with an $id that is named properties, patternProperties, enum, dependencies or definitions, where the validator leaves the $id out, so ");
    expect(found?.hint).toBe("give that part another name, or take its $id out");
  });

  it("says what is not read, why, what follows and what to change", () => {
    const found = schemaWalk({ then: { "x-kestrel-ref": "pages" } }, matches).unread(REFERENCE_MARKS);
    expect(unreadMarksText(found)).toBe(
      "x-kestrel-ref at #/then is not read, because nothing looks for it under #/then, so an id there would be missing from the index, and its target could be deleted; state the mark for the same part of the value through properties, patternProperties, additionalProperties, prefixItems, items, allOf, anyOf, oneOf or a $ref, not under #/then",
    );
    const many = schemaWalk({ other: Array.from({ length: 7 }, () => html) }, matches).unread([HTML_MARK]);
    expect(unreadMarksText(many)).toContain("#/other/4 ");
    expect(unreadMarksText(many)).toMatch(/; and 2 more$/);
  });
});
