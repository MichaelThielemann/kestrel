import { describe, expect, it } from "vitest";
import type { SchemaNode } from "./json-schema.ts";
import { FILLED_MARKS, HTML_MARK, REFERENCE_MARKS } from "./schema-marks.ts";
import { schemaWalk, UNKNOWN_READER, unreadMarksText } from "./schema-walk.ts";

const matches = (pattern: string, value: string): boolean => value.startsWith(pattern);
const mark = (name: string) => ({ type: "string", mark: name });

function marksAt(schema: SchemaNode, value: unknown, isStored = false): Record<string, unknown[]> {
  const found = new Map<string, unknown[]>();
  schemaWalk(schema, matches).mapStrings(
    value,
    (text, judges, path) => {
      const names = judges.flatMap((judge) =>
        judge.flatMap((node) => (typeof node.mark === "string" ? [node.mark] : [])),
      );
      if (names.length > 0) found.set(path.join("/"), names);
      return text;
    },
    isStored,
  );
  return Object.fromEntries(found);
}

const unread = (schema: SchemaNode, marks = [HTML_MARK]): string[] =>
  schemaWalk(schema, matches)
    .unread(marks)
    .map(({ place }) => place);

const row = (properties: SchemaNode): SchemaNode => ({ type: "object", properties, additionalProperties: false });
const kindOf = (type: string, props: SchemaNode, slots: SchemaNode = {}): SchemaNode => ({
  ...row({ id: {}, type: { const: type }, props: row(props), slots: row(slots) }),
  required: ["type"],
});
const blocks: SchemaNode = {
  type: "array",
  items: { $ref: "#/$defs/node" },
  $defs: {
    node: { oneOf: [{ $ref: "#/$defs/hero" }, { $ref: "#/$defs/columns" }] },
    hero: kindOf("hero", {
      heading: { anyOf: [{ type: "string", maxLength: 3 }, { type: "null" }] },
      tone: { enum: ["calm"] },
      link: {
        anyOf: [
          { ...row({ type: { type: "string", enum: ["url", "mail"] }, href: {}, to: {} }), required: ["type"] },
          { type: "null" },
        ],
      },
      media: {
        anyOf: [
          { oneOf: [row({ type: { const: "image" }, id: {} }), row({ type: { const: "video" }, id: {}, poster: {} })] },
          { type: "null" },
        ],
      },
      rows: { anyOf: [{ type: "array", items: row({ text: { type: "string" } }) }, { type: "null" }] },
    }),
    columns: kindOf("columns", {}, { main: { type: "array", items: { $ref: "#/$defs/node" } } }),
  },
};
const undeclaredAt = (schema: SchemaNode, value: unknown): string[] =>
  schemaWalk(schema, matches)
    .undeclared(value)
    .map(({ path, kind, name }) => `${path.join("/")} ${kind} ${name}`);
const declaredPart = (schema: SchemaNode, value: unknown): unknown =>
  schemaWalk(schema, matches).withoutUndeclared(value);

describe("undeclared", () => {
  it.each([
    [
      "a block whose type is gone, with its slots",
      [
        { type: "hero" },
        { type: "quote", props: { text: "x" }, slots: { main: [{ type: "hero", props: { old: 1 } }] } },
      ],
      ["1 type quote"],
      [{ type: "hero" }],
    ],
    [
      "a field of a block, whatever it holds",
      [{ type: "hero", props: { heading: "x", old: null } }],
      ["0/props/old member old"],
      [{ type: "hero", props: { heading: "x" } }],
    ],
    [
      "a field of a row",
      [{ type: "hero", props: { rows: [{ text: "x", note: "y" }, { text: "z" }] } }],
      ["0/props/rows/0/note member note"],
      [{ type: "hero", props: { rows: [{ text: "x" }, { text: "z" }] } }],
    ],
    [
      "a slot",
      [{ type: "columns", slots: { side: [{ type: "hero" }], main: [] } }],
      ["0/slots/side member side"],
      [{ type: "columns", slots: { main: [] } }],
    ],
    [
      "a member beside those of the block",
      [{ type: "hero", alias: "x" }],
      ["0/alias member alias"],
      [{ type: "hero" }],
    ],
    [
      "what stands in a slot",
      [{ type: "columns", slots: { main: [{ type: "quote" }, { type: "hero", props: { old: 1 } }] } }],
      ["0/slots/main/0 type quote", "0/slots/main/1/props/old member old"],
      [{ type: "columns", slots: { main: [{ type: "hero", props: {} }] } }],
    ],
    [
      "a member of a link",
      [{ type: "hero", props: { link: { type: "url", href: "/", rel: "x" } } }],
      ["0/props/link/rel member rel"],
      [{ type: "hero", props: { link: { type: "url", href: "/" } } }],
    ],
    [
      "an object in a field whose type is gone",
      [{ type: "hero", props: { media: { type: "audio", id: "m1" } } }],
      ["0/props/media type audio"],
      [{ type: "hero", props: {} }],
    ],
    [
      "a member only an object of another type has",
      [{ type: "hero", props: { media: { type: "image", id: "m1", poster: "m2" } } }],
      ["0/props/media/poster member poster"],
      [{ type: "hero", props: { media: { type: "image", id: "m1" } } }],
    ],
  ])("finds %s", (_what, value, places, left) => {
    const before = structuredClone(value);
    expect(undeclaredAt(blocks, value)).toEqual(places);
    expect(declaredPart(blocks, value)).toEqual(left);
    expect(value).toEqual(before);
    expect(undeclaredAt(blocks, left)).toEqual([]);
  });

  it.each([
    ["an option that is no longer offered", [{ type: "hero", props: { tone: "loud" } }]],
    [
      "a type that is one of an enum, such as that of a link",
      [{ type: "hero", props: { link: { type: "file", href: "x" } } }],
    ],
    ["a text over its bound", [{ type: "hero", props: { heading: "too long" } }]],
    ["a value of another type", [{ type: "hero", props: { heading: 5, rows: {}, link: "x" } }, "text", 7, null]],
    ["a block without a type or with one that is no text", [{ props: {} }, { type: 5 }]],
    ["no value", null],
  ])("leaves %s, and answers the same object", (_what, value) => {
    expect(undeclaredAt(blocks, value)).toEqual([]);
    expect(declaredPart(blocks, value)).toBe(value);
  });

  it("answers the parts it does not touch as they are, and null for a value that is undeclared as a whole", () => {
    const kept = { type: "hero", props: { heading: "x" } };
    const left = declaredPart(blocks, [kept, { type: "quote" }]);
    expect(left).toEqual([kept]);
    expect(Array.isArray(left) && left[0] === kept).toBe(true);
    const single = { oneOf: [kindOf("hero", {})] };
    expect(undeclaredAt(single, { type: "quote" })).toEqual([" type quote"]);
    expect(declaredPart(single, { type: "quote" })).toBeNull();
  });

  it("declares everything an open schema admits, and what one of the branches the object can be meant for knows", () => {
    expect(undeclaredAt({ properties: { a: {} } }, { b: 1 })).toEqual([]);
    expect(undeclaredAt({ properties: { a: {} }, additionalProperties: { type: "string" } }, { b: 1 })).toEqual([]);
    expect(undeclaredAt({ oneOf: [kindOf("hero", {}), { type: "object" }] }, { type: "quote" })).toEqual([]);
    expect(undeclaredAt({ oneOf: [kindOf("hero", {}), true] }, { type: "quote" })).toEqual([]);
    expect(undeclaredAt({ anyOf: [row({ a: {} }), row({ b: {} })] }, { a: 1, b: 2, c: 3 })).toEqual(["c member c"]);
    expect(
      undeclaredAt(
        { anyOf: [row({ a: row({ x: {} }) }), row({ a: row({ x: {}, y: {} }) })] },
        { a: { x: 1, y: 2, z: 3 } },
      ),
    ).toEqual(["a/z member z"]);
    expect(
      undeclaredAt({ properties: { type: { const: "hero" } }, additionalProperties: false }, { type: "quote" }),
    ).toEqual([]);
  });

  it.each([
    [
      "the type beside null",
      { anyOf: [row({ type: { enum: ["primary"] }, label: {} }), { type: "null" }] },
      { type: "secondary", label: "x" },
    ],
    [
      "a member that tells branches apart",
      { anyOf: [row({ size: { enum: ["s"] }, label: {} }), row({ href: {} })] },
      { size: "xl", label: "x" },
    ],
    [
      "a member of a branch with a type",
      { anyOf: [row({ type: { const: "a" }, size: { enum: ["s"] }, body: {} }), row({ href: {} })] },
      { type: "a", size: "xl", body: "x" },
    ],
    [
      "a member of two branches of one type",
      {
        oneOf: [
          row({ type: { const: "a" }, size: { enum: ["s"] }, page: {} }),
          row({ type: { const: "a" }, size: { enum: ["m"] } }),
        ],
      },
      { type: "a", size: "m", page: "x" },
    ],
    [
      "a constant other than the type",
      { oneOf: [row({ kind: { const: "a" }, x: {} }), row({ kind: { const: "b" }, y: {} })] },
      { kind: "c", x: 1, y: 2 },
    ],
  ])("declares what a branch knows after its enum or constant was changed: %s", (_what, schema, value) => {
    expect(undeclaredAt(schema, value)).toEqual([]);
    expect(undeclaredAt(schema, { ...value, old: 1 })).toEqual(["old member old"]);
  });

  it("tells types apart by a const behind allOf or a reference", () => {
    const composed = {
      oneOf: [
        { allOf: [{ properties: { type: { $ref: "#/$defs/a" } } }, { properties: { x: {} } }] },
        { properties: { type: { const: "b" } } },
      ],
    };
    expect(
      undeclaredAt({ items: composed, $defs: { a: { const: "a" } } }, [{ type: "a" }, { type: "b" }, { type: "c" }]),
    ).toEqual(["2 type c"]);
  });

  it("keeps an entry at a place of prefixItems, since the others would move to schemas that are not theirs", () => {
    const schema = {
      prefixItems: [{ oneOf: [kindOf("a", {})] }, { oneOf: [kindOf("b", {})] }],
      items: { oneOf: [kindOf("c", {})] },
    };
    const value = [
      { type: "gone", props: { old: 1 } },
      { type: "b", props: { old: 1 } },
      { type: "gone" },
      { type: "c" },
    ];
    expect(undeclaredAt(schema, value)).toEqual(["1/props/old member old", "2 type gone"]);
    expect(declaredPart(schema, value)).toEqual([value[0], { type: "b", props: {} }, { type: "c" }]);
  });

  it("looks into blocks nested a hundred levels deep", () => {
    const nested = (levels: number): unknown =>
      Array.from({ length: levels }).reduce<unknown>((inner) => ({ type: "columns", slots: { main: [inner] } }), {
        type: "quote",
      });
    expect(
      schemaWalk(blocks, matches)
        .undeclared([nested(100)])
        .map(({ kind, name }) => `${kind} ${name}`),
    ).toEqual(["type quote"]);
    expect(schemaWalk(blocks, matches).withoutUndeclared([nested(1)])).toEqual([
      { type: "columns", slots: { main: [] } },
    ]);
  });

  it("asks every schema of a part: behind a reference, beside it, in allOf and by a pattern", () => {
    const schema = {
      allOf: [{ $ref: "#/$defs/part" }, { properties: { a: { properties: { gone: false } } } }],
      $defs: { part: { properties: { a: {} }, patternProperties: { x: {} }, additionalProperties: false } },
    };
    expect(undeclaredAt(schema, { a: { gone: 1, kept: 1 }, xy: 1, b: 1 })).toEqual([
      "a/gone member gone",
      "b member b",
    ]);
  });

  it("follows schemas and values that refer to themselves", () => {
    const tree = { ...row({ name: {}, child: { $ref: "#" } }) };
    expect(undeclaredAt(tree, { child: { child: { old: 1 }, name: "x" } })).toEqual(["child/child/old member old"]);
    expect(
      undeclaredAt({ $ref: "#/$defs/a", $defs: { a: { anyOf: [{ $ref: "#/$defs/a" }, row({})] } } }, { b: 1 }),
    ).toEqual([]);
  });
});

describe("declaredRest", () => {
  const restOf = (schema: SchemaNode, value: unknown) => schemaWalk(schema, matches).declaredRest(value);

  it("answers where each place of the rest stands in the value, past every entry that was left out before it", () => {
    const value = [
      { type: "gone" },
      { type: "hero", props: { old: 1, rows: [{ text: "a" }] } },
      { type: "gone" },
      { type: "gone" },
      { type: "columns", slots: { side: [], main: [{ type: "gone" }, { type: "hero", props: {} }] } },
    ];
    const { rest, places, placeOf } = restOf(blocks, value);
    expect(rest).toEqual([
      { type: "hero", props: { rows: [{ text: "a" }] } },
      { type: "columns", slots: { main: [{ type: "hero", props: {} }] } },
    ]);
    expect(places.map(({ path }) => path.join("/"))).toEqual([
      "0",
      "1/props/old",
      "2",
      "3",
      "4/slots/side",
      "4/slots/main/0",
    ]);
    expect(placeOf([0, "props", "rows", 0, "text"])).toEqual([1, "props", "rows", 0, "text"]);
    expect(placeOf([1, "slots", "main", 0, "props", "heading"])).toEqual([4, "slots", "main", 1, "props", "heading"]);
    expect(placeOf(["1", "slots", "main", "0"])).toEqual([4, "slots", "main", 1]);
    expect(placeOf([2])).toEqual([5]);
    expect(placeOf([])).toEqual([]);
  });

  it("keeps a hidden block that loses its mark, which giving out leaves out as a whole", () => {
    const value = [{ type: "hero", hidden: true, props: { heading: "x" } }];
    expect(restOf(blocks, value)).toMatchObject({
      rest: [{ type: "hero", props: { heading: "x" } }],
      places: [{ path: [0, "hidden"], hides: true }],
    });
    expect(declaredPart(blocks, value)).toEqual([]);
  });

  it("answers the value itself without undeclared parts, and null for one that is such a part as a whole", () => {
    const value = [{ type: "hero" }];
    expect(restOf(blocks, value)).toMatchObject({ places: [] });
    expect(restOf(blocks, value).rest).toBe(value);
    expect(restOf({ oneOf: [kindOf("hero", {})] }, { type: "quote" })).toMatchObject({
      rest: null,
      places: [{ path: [], kind: "type", name: "quote" }],
    });
  });
});

describe("mapStrings", () => {
  it("gives a string every schema that judges it", () => {
    const schema = {
      ...mark("own"),
      allOf: [mark("all")],
      anyOf: [mark("any"), { type: "number", mark: "number" }],
      oneOf: [{ $ref: "#/$defs/one", mark: "beside" }],
      $defs: { one: mark("one") },
    };
    expect(new Set(marksAt(schema, "a")[""])).toEqual(new Set(["all", "any", "beside", "one", "own"]));
  });

  it("leads to members by name, else by every matching pattern, else by the rest, and to entries by index, else by the rest", () => {
    const members = {
      properties: { ab: mark("name") },
      patternProperties: { a: mark("a"), aa: mark("aa") },
      additionalProperties: mark("rest"),
    };
    expect(marksAt(members, { ab: "x", aab: "x", b: "x", toString: "x" })).toEqual({
      ab: ["name", "a"],
      aab: ["a", "aa"],
      b: ["rest"],
      toString: ["rest"],
    });
    expect(marksAt({ prefixItems: [mark("first"), true], items: mark("rest") }, ["x", "x", "x"])).toEqual({
      "0": ["first"],
      "2": ["rest"],
    });
  });

  it("leads a stored value to the rest as well where a more specific schema may be newer than the value", () => {
    expect(
      marksAt(
        { properties: { ab: mark("name") }, patternProperties: { a: mark("a") }, additionalProperties: mark("rest") },
        { ab: "x", aa: "x" },
        true,
      ),
    ).toEqual({ ab: ["name", "a"], aa: ["a", "rest"] });
    expect(marksAt({ prefixItems: [mark("first")], items: mark("rest") }, ["x"], true)).toEqual({
      "0": ["first", "rest"],
    });
    const beside = {
      $ref: "#/$defs/base",
      properties: { b: mark("b") },
      $defs: { base: { properties: { a: mark("a") }, additionalProperties: mark("rest") } },
    };
    expect([marksAt(beside, { a: "x", b: "x" }), marksAt(beside, { a: "x", b: "x" }, true)]).toEqual([
      { a: ["a"], b: ["b", "rest"] },
      { a: ["a", "rest"], b: ["b", "rest"] },
    ]);
  });

  it("leaves a branch out only for a type that contradicts the value", () => {
    const branch = (type: unknown, name: string) => ({
      type: "object",
      properties: { type: { const: type }, text: mark(name) },
    });
    const schema = {
      oneOf: [branch("a", "a"), branch("b", "b"), branch(["c"], "c"), { type: "array", items: mark("list") }],
    };
    expect(marksAt(schema, { type: "a", text: "x" })).toEqual({ text: ["a", "c"] });
    expect(marksAt(schema, { text: "x" })).toEqual({ text: ["a", "b", "c"] });
    expect(marksAt(schema, ["x"])).toEqual({ "0": ["list"] });
  });

  it("tells branches apart by any member with const or enum, also behind a reference", () => {
    const branch = (kind: unknown, name: string) => ({ properties: { kind, text: mark(name) } });
    const schema = {
      oneOf: [
        branch({ const: "a" }, "a"),
        branch({ enum: ["b", null] }, "b"),
        branch({ $ref: "#/$defs/c" }, "c"),
        branch({ enum: ["d", {}] }, "open"),
      ],
      $defs: { c: { const: "c" } },
    };
    expect(["a", "b", null, "c", "x"].map((kind) => marksAt(schema, { kind, text: "x" })["text"])).toEqual([
      ["a", "open"],
      ["b", "open"],
      ["b", "open"],
      ["c", "open"],
      ["open"],
    ]);
    expect(marksAt({ oneOf: schema.oneOf.slice(0, 2) }, { kind: "a", text: "x" })).toEqual({ text: ["a"] });
    expect(schemaWalk(schema, matches).fixedOf({ properties: { kind: { const: 1 } } })).toEqual([
      { name: "kind", values: [1] },
    ]);
  });

  it("takes every branch of the right type when the value fits none of a union, as content saved before the schema was narrowed", () => {
    const branch = (properties: SchemaNode, name: string) => ({
      type: "object",
      properties: { ...properties, text: mark(name) },
    });
    const hero = branch({ type: { const: "hero" }, size: { enum: ["s", "m"] } }, "hero");
    const schema = {
      oneOf: [hero, branch({ type: { const: "note" } }, "note"), { type: "array", items: mark("list") }],
    };
    expect(marksAt(schema, { type: "hero", size: "l", text: "x" })).toEqual({ text: ["hero", "note"] });
    expect(marksAt(schema, { type: "gone", text: "x" })).toEqual({ text: ["hero", "note"] });
    expect(marksAt(schema, { type: "hero", size: "s", text: "x" })).toEqual({ text: ["hero"] });
  });

  it("takes a branch for fitting only when its own unions and members of allOf have one that fits", () => {
    const group = (...kinds: string[]) => ({
      allOf: [{ oneOf: kinds.map((kind) => ({ properties: { kind: { const: kind }, text: mark(kind) } })) }],
    });
    const schema = {
      oneOf: [{ $ref: "#/$defs/first" }, { $ref: "#/$defs/second" }],
      $defs: { first: group("a", "b"), second: group("c", "d") },
    };
    expect(marksAt(schema, { kind: "c", text: "x" })).toEqual({ text: ["c"] });
    expect(marksAt(schema, { kind: "gone", text: "x" })).toEqual({ text: ["a", "b", "c", "d"] });
  });

  it("does not take another branch of a value that fits only because one of several unions has none for it", () => {
    const group = (...types: string[]) => ({
      oneOf: types.map((type) => ({ type: "object", properties: { type: { const: type }, text: mark(type) } })),
    });
    const grouped = {
      oneOf: [{ $ref: "#/$defs/first" }, { $ref: "#/$defs/second" }],
      $defs: { first: group("a", "b"), second: group("c", "d") },
    };
    expect([false, true].map((isStored) => marksAt(grouped, { type: "c", text: "x" }, isStored))).toEqual([
      { text: ["c"] },
      { text: ["c"] },
    ]);
    const closed = {
      oneOf: [
        { properties: { part: { properties: { type: { const: "e" }, text: { type: "string" } } } } },
        { properties: { part: group("a") }, required: ["other"] },
      ],
    };
    expect([false, true].map((isStored) => marksAt(closed, { part: { type: "e", text: "x" } }, isStored))).toEqual([
      {},
      { "part/text": ["a"] },
    ]);
    const twice = { properties: { part: { type: "object" } }, allOf: [{ properties: { part: group("a") } }] };
    expect(marksAt(twice, { part: { type: "e", text: "x" } }, true)).toEqual({ "part/text": ["a"] });
  });

  it("takes for a stored value also a branch another member than type tells apart, since the value may fit none for a reason the walk does not know", () => {
    const branch = (properties: SchemaNode, name: string) => ({ properties: { ...properties, text: mark(name) } });
    const schema = {
      oneOf: [
        branch({ kind: { const: "a" } }, "a"),
        branch({ kind: { const: "b" } }, "b"),
        branch({ type: { const: "c" } }, "c"),
      ],
    };
    expect(marksAt(schema, { kind: "a", type: "d", text: "x" })).toEqual({ text: ["a"] });
    expect(marksAt(schema, { kind: "a", type: "d", text: "x" }, true)).toEqual({ text: ["a", "b"] });
  });

  it("reads a member named __proto__ as the validator does, which leaves such an entry of a schema out", () => {
    const named = (keyword: string, part: SchemaNode): SchemaNode => ({
      [keyword]: Object.fromEntries([["__proto__", part]]),
    });
    const value: unknown = JSON.parse('{ "__proto__": "b", "text": "x" }');
    const branch = { ...named("properties", { const: "a" }), type: "object", additionalProperties: mark("rest") };
    expect(marksAt({ oneOf: [branch, { type: "object" }] }, value)).toEqual({
      ["__proto__"]: ["rest"],
      text: ["rest"],
    });
    expect(
      marksAt({ ...named("patternProperties", mark("ignored")), additionalProperties: mark("rest") }, value),
    ).toEqual({ ["__proto__"]: ["rest"], text: ["rest"] });
  });

  it("tells whether every schema of a place lets null take the place of the string", () => {
    const text = { type: ["string", "null"] };
    const $defs = { text, plain: { type: "string" } };
    const nulled = (schema: SchemaNode): unknown =>
      schemaWalk({ $defs, ...schema }, matches).mapStrings("", (value, _judges, _path, mayBeNull) =>
        mayBeNull() ? null : value,
      );
    const allow: SchemaNode[] = [
      text,
      {},
      { $ref: "#/$defs/text" },
      { anyOf: [{ type: "string" }, { type: "null" }] },
      { oneOf: [{ $ref: "#/$defs/text" }, { type: "number" }] },
      { allOf: [text, { maxLength: 5 }] },
    ];
    const refuse: SchemaNode[] = [
      { type: "string" },
      { $ref: "#/$defs/plain" },
      { $ref: "#/$defs/text", type: "string" },
      { anyOf: [{ type: "string" }, { type: "number" }] },
      { allOf: [text, { $ref: "#/$defs/plain" }] },
    ];
    expect(allow.map(nulled)).toEqual(allow.map(() => null));
    expect(refuse.map(nulled)).toEqual(refuse.map(() => ""));
  });

  it("names the schemas a condition around a string reads it with, also below lists and through every branch and not", () => {
    const [plain, wide, listed, whole] = [{ const: "" }, { const: "wide" }, { minLength: 1 }, { pattern: "^a" }];
    const schema: SchemaNode = {
      $defs: { condition: { anyOf: [{ properties: { layout: plain } }, { not: { properties: { layout: wide } } }] } },
      type: "object",
      properties: { layout: { type: "string" }, rows: { type: "array", items: { type: "string" }, contains: listed } },
      allOf: [{ if: { $ref: "#/$defs/condition" }, then: { if: { properties: { rows: { items: whole } } } } }],
    };
    const read: Record<string, readonly SchemaNode[]> = {};
    schemaWalk(schema, matches).mapStrings({ layout: "", rows: ["a"] }, (text, _judges, path, _mayBeNull, readers) => {
      read[path.join("/")] = readers();
      return text;
    });
    expect(read).toEqual({ layout: [plain, wide], "rows/0": [whole, listed] });
    schemaWalk({ properties: { layout: {} }, if: { $dynamicRef: "#other" } }, matches).mapStrings(
      { layout: "" },
      (text, _judges, _path, _mayBeNull, readers) => {
        expect(readers()).toEqual([UNKNOWN_READER]);
        return text;
      },
    );
  });

  it("answers a copy with the strings replaced and everything else as it was, a member named __proto__ included", () => {
    const value: unknown = JSON.parse('{ "__proto__": "a", "n": 1, "list": ["a", null, true], "free": "a" }');
    const schema = {
      additionalProperties: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
      properties: { free: false },
    };
    const answer = schemaWalk(schema, matches).mapStrings(value, (text) => `${text}!`);
    expect(JSON.stringify(answer)).toBe('{"__proto__":"a!","n":1,"list":["a!",null,true],"free":"a"}');
  });

  it("follows a chain of references, however long, without the call stack", () => {
    const parts = Array.from({ length: 20_000 }, (_, index): [string, SchemaNode] => [
      `p${index}`,
      { allOf: [{ $ref: `#/$defs/p${index + 1}` }] },
    ]);
    const schema = { $ref: "#/$defs/p0", $defs: { ...Object.fromEntries(parts), p20000: mark("end") } };
    expect(marksAt(schema, "x")).toEqual({ "": ["end"] });
    expect(schemaWalk(schema, matches).nodes()).toHaveLength(40_002);
  });

  it("ends for references in a circle", () => {
    expect(
      marksAt({ $ref: "#/$defs/a", $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a", ...mark("b") } } }, "x"),
    ).toEqual({ "": ["b"] });
    expect(marksAt({ anyOf: [{ $ref: "#" }, mark("text")] }, "x")).toEqual({ "": ["text"] });
  });

  it("follows a reference by pointer, by anchor and inside a part with an $id of its own", () => {
    const part = {
      $id: "https://example.org/part",
      properties: { a: { $ref: "#/$defs/x" }, b: { $ref: "#x" } },
      $defs: { x: { $anchor: "x", ...mark("part") } },
    };
    const schema = {
      properties: { a: { $ref: "#/$defs/x" }, b: { $ref: "#x" }, c: { $ref: "#/$defs/a~1b%20c/0" }, part },
      $defs: { x: { $anchor: "x", ...mark("root") }, "a/b c": [mark("list")] },
    };
    expect(marksAt(schema, { a: "x", b: "x", c: "x", part: { a: "x", b: "x" } })).toEqual({
      a: ["root"],
      b: ["root"],
      c: ["list"],
      "part/a": ["part"],
      "part/b": ["part"],
    });
  });
});

describe("unread", () => {
  const html = { type: "string", format: "html" };
  const holder = { properties: { text: html } };

  it("finds nothing under the keywords the walk follows, in the data of a schema and in a definition nothing names", () => {
    const schema = {
      allOf: [holder],
      anyOf: [holder],
      oneOf: [holder],
      prefixItems: [html],
      items: html,
      properties: { text: html, not: html },
      patternProperties: { a: html },
      additionalProperties: html,
      const: html,
      enum: [html],
      default: html,
      examples: [html],
      $defs: { unused: { not: html } },
      definitions: { unused: { if: html } },
    };
    expect(unread(schema)).toEqual([]);
  });

  it.each([
    "if",
    "then",
    "else",
    "not",
    "contains",
    "propertyNames",
    "contentSchema",
    "unevaluatedItems",
    "unevaluatedProperties",
    "x-kestrel-filled-unless",
    "a-new-keyword",
  ])("finds a mark under %s", (keyword) => {
    expect(unread({ [keyword]: holder })).toEqual([`#/${keyword}/properties/text`]);
    expect(
      unread({ [keyword]: { $ref: "#/$defs/holder" }, items: { $ref: "#/$defs/holder" }, $defs: { holder } }),
    ).toEqual(["#/$defs/holder/properties/text"]);
    expect(unread({ properties: { [keyword]: holder } })).toEqual([]);
  });

  it.each(["dependentSchemas", "dependencies", "a-new-keyword"])(
    "finds a mark in a part %s names, also one named like a keyword for data",
    (keyword) => {
      expect(unread({ [keyword]: { default: holder } })).toEqual([`#/${keyword}/default/properties/text`]);
    },
  );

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
    expect(unread({ properties: { a: holder }, "a-new-keyword": { any: holder } })).toEqual([
      "#/a-new-keyword/any/properties/text",
    ]);
  });

  it("finds each reference that cannot be followed while the schema carries a mark", () => {
    const at = (part: SchemaNode): string[] => unread({ properties: { a: part, text: html } });
    expect(at({ $ref: "https://example.org/part" })).toEqual(["#/properties/a/$ref"]);
    expect(at({ $ref: "#/$defs/gone" })).toEqual(["#/properties/a/$ref"]);
    expect(at({ $ref: "#gone" })).toEqual(["#/properties/a/$ref"]);
    expect(at({ $dynamicRef: "#text" })).toEqual(["#/properties/a/$dynamicRef"]);
    expect(at({ $recursiveRef: "#" })).toEqual(["#/properties/a/$recursiveRef"]);
    expect(at({ $ref: "#two", $defs: { a: { $anchor: "two" }, b: { $anchor: "two" } } })).toEqual([
      "#/properties/a/$ref",
    ]);
    expect(unread({ properties: { a: { $ref: "https://example.org/part" } } })).toEqual([]);
  });

  it("finds a mark of the validator only where the validator does not judge the value itself", () => {
    const filled = { "x-kestrel-filled": ["text"] };
    const read = {
      if: filled,
      then: filled,
      else: filled,
      contains: filled,
      dependentSchemas: { a: filled },
      unevaluatedProperties: filled,
      unevaluatedItems: filled,
    };
    expect(unread(read, [...FILLED_MARKS])).toEqual([]);
    expect(
      unread({ not: filled, propertyNames: filled, contentSchema: filled, other: filled }, [...FILLED_MARKS]),
    ).toEqual(["#/not", "#/propertyNames", "#/contentSchema", "#/other"]);
  });

  it("finds a reference in a part whose $id the validator leaves out", () => {
    const part = { $id: "https://example.org/part", properties: { text: { $ref: "#/$defs/x" } }, $defs: { x: html } };
    for (const name of ["properties", "patternProperties", "enum", "dependencies", "definitions"]) {
      expect(unread({ properties: { a: { $ref: `#/$defs/${name}` } }, $defs: { [name]: part, x: {} } }), name).toEqual([
        `#/$defs/${name}/properties/text/$ref`,
      ]);
    }
    const [found] = schemaWalk({ properties: { enum: part } }, matches).unread([HTML_MARK]);
    expect(found?.message).toContain(
      "because it stands in a part with an $id that is named properties, patternProperties, enum, dependencies or definitions, where the validator leaves the $id out, so ",
    );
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
