import { describe, expect, it } from "vitest";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { ok } from "@michaelthielemann/kestrel/result";
import { createReferencesDefault, extractionHash, type References } from "./impl.ts";
import { schemaRefPositions } from "./schema-refs.ts";

type Schema = Record<string, unknown>;

const TARGET = "6a1d2c1e-3a57-4f0e-8a53-0d1b8f7f4b11";
const NEXT = "0b0f7a52-6f0e-4b7e-9f55-3a1f1c7d2e10";
const page = { type: "string", "x-kestrel-ref": "pages" };
const text = { type: "string" };
const model: ContentModel = { types: { pages: { kind: "multi", fields: { body: "json" } } } };

function contentWith(body: unknown): Content {
  const notNeeded = () => Promise.reject(new Error("not needed"));
  return {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    get: async (_type, id) => ok(boundaryCast<ContentDocument>({ id, body, createdAt: 1, updatedAt: 1 }, "host")),
    list: async () => ok({ items: [], total: 0 }),
    create: notNeeded,
    set: notNeeded,
    update: notNeeded,
    remove: notNeeded,
    removeTranslation: notNeeded,
  };
}

const setup = (schema: Schema, body: unknown = null): References =>
  createReferencesDefault(
    { targets: { pages: { content: "pages" } }, schemas: { "pages.body": { schema } } },
    contentWith(body),
    createFakePersistence(),
    () => 1,
  );

const FOUND: Record<string, { schema: Schema; body: (id: string) => unknown }> = {
  "a member of allOf": {
    schema: { allOf: [{ type: "object" }, { properties: { page } }] },
    body: (id) => ({ page: id }),
  },
  prefixItems: { schema: { type: "array", prefixItems: [text, page] }, body: (id) => ["plain", id] },
  patternProperties: {
    schema: { type: "object", patternProperties: { "^page_[a-z]+$": page } },
    body: (id) => ({ page_a: id }),
  },
  "additionalProperties for a member named like a method of every object": {
    schema: { type: "object", additionalProperties: page },
    body: (id) => ({ constructor: id }),
  },
  "the second branch of a type": { schema: { anyOf: [{ type: "string", maxLength: 3 }, page] }, body: (id) => id },
  "a union by type for a value without one": {
    schema: { anyOf: [{ type: "object", properties: { type: { const: "link" }, page } }] },
    body: (id) => ({ page: id }),
  },
  "the target of a $ref that has properties beside it": {
    schema: { $ref: "#/$defs/base", properties: { title: text }, $defs: { base: { properties: { page } } } },
    body: (id) => ({ page: id }),
  },
  "a $ref to the whole schema": {
    schema: { type: "object", properties: { page, child: { $ref: "#" } } },
    body: (id) => ({ child: { child: { page: id } } }),
  },
  "a $ref to an anchor": {
    schema: {
      type: "object",
      properties: { page: { $ref: "#target" } },
      $defs: { target: { $anchor: "target", ...page } },
    },
    body: (id) => ({ page: id }),
  },
};

describe("references in a composed schema", () => {
  for (const [form, { schema, body }] of Object.entries(FOUND)) {
    it(`are indexed and rewritten through ${form}`, async () => {
      const refs = setup(schema, body(TARGET));
      expect(expectOk(await refs.index("pages", "from"))).toBe(1);
      expect(expectOk(await refs.referrers("pages", TARGET)).map(({ id }) => id)).toEqual(["from"]);
      expect(expectOk(await refs.remap("pages", { body: body(TARGET) }, { [`pages:${TARGET}`]: NEXT })).data).toEqual({
        body: body(NEXT),
      });
    });
  }

  it.each([
    ["an enum was narrowed", { type: "hero", size: "l", page: TARGET }],
    ["the type of the block was renamed", { type: "banner", page: TARGET }],
    ["a member that tells the branches apart moved to another branch", { type: "hero", size: "m", page: TARGET }],
  ])("are found in content saved before %s", async (_change, block) => {
    const hero = { type: "object", properties: { type: { const: "hero" }, size: { enum: ["s"] }, page } };
    const large = {
      type: "object",
      properties: { type: { const: "hero" }, size: { enum: ["m"] } },
      additionalProperties: false,
    };
    const refs = setup(
      {
        type: "array",
        items: { oneOf: [hero, large, { type: "object", properties: { type: { const: "note" }, text } }] },
      },
      [block],
    );
    expect(expectOk(await refs.index("pages", "from"))).toBe(1);
    expect(expectOk(await refs.referrers("pages", TARGET)).map(({ id }) => id)).toEqual(["from"]);
  });

  it("are found also in an entry or a member a more specific schema describes, since it may have been saved before that one", async () => {
    const schema = {
      type: "object",
      properties: { list: { prefixItems: [text], items: page } },
      patternProperties: { "^plain_": text },
      additionalProperties: page,
    };
    expect(expectOk(await setup(schema, { list: ["a"], plain_a: "b" }).index("pages", "from"))).toBe(2);
  });
});

const REFUSED: Record<string, Schema> = {
  "#/then": { type: "object", if: { required: ["page"] }, then: { properties: { page } } },
  "#/not": { type: "object", not: { properties: { page } } },
  "#/dependentSchemas/page": { type: "object", dependentSchemas: { page: { properties: { page } } } },
  "#/contains": { type: "array", contains: page },
  "#/items/1": { type: "array", items: [text, page] },
  "#/x-parts": { type: "object", "x-parts": { any: { properties: { page } } } },
  "#/properties/page/$ref": { type: "object", properties: { page: { $ref: "#/$defs/missing" }, other: page } },
};

describe("a reference at a place of a schema the index does not read", () => {
  for (const [place, schema] of Object.entries(REFUSED)) {
    it(`fails the setup for ${place} and names it`, () => {
      expect(() => setup(schema)).toThrow('references/default: schema "pages.body": x-kestrel-ref ');
      expect(() => setup(schema)).toThrow(place);
    });
  }

  it("fails the setup for file types the check would not read", () => {
    expect(() =>
      setup({ type: "object", if: {}, then: { properties: { page: { ...page, "x-kestrel-accept": ["video/*"] } } } }),
    ).toThrow("x-kestrel-accept at #/then/properties/page is not read");
  });

  it("fails the setup for a pattern of patternProperties that does not compile", () => {
    expect(() => setup({ patternProperties: { "(?=a)": page } })).toThrow(
      'the pattern "(?=a)" of patternProperties at # does not compile',
    );
  });

  it("accepts the condition itself, a $defs entry nothing names and the data of an example", () => {
    const schema = {
      type: "object",
      properties: { page },
      if: { properties: { page: { minLength: 1 } } },
      then: { required: ["page"] },
      examples: [page],
      $defs: { unused: { if: page } },
    };
    expect(() => setup(schema)).not.toThrow();
  });
});

describe("the extraction hash", () => {
  const hash = (schema: Schema): string =>
    extractionHash({ targets: { pages: { content: "pages" } }, schemas: { "pages.body": { schema } } }, model);

  it("changes with a marker under prefixItems and patternProperties", () => {
    expect(hash({ prefixItems: [page] })).not.toBe(hash({ prefixItems: [text] }));
    expect(hash({ patternProperties: { "^a": page } })).not.toBe(hash({ patternProperties: { "^b": page } }));
  });

  it("changes with every keyword that changes what is found", () => {
    const ids = (schema: Schema, value: unknown): string => JSON.stringify(schemaRefPositions(schema, value));
    const values = [
      { type: "gone", size: "s", page: TARGET },
      { type: "a", page: TARGET },
      { page: TARGET },
      [TARGET, TARGET],
      TARGET,
    ];
    const branch = (type: Schema): Schema => ({ type: "object", properties: { type, page } });
    const sized = (sizes: string[]): Schema => ({ properties: { size: { enum: sizes } } });
    const pairs: Array<[Schema, Schema]> = [
      [{ oneOf: [branch({ const: "a" }), sized(["s"])] }, { oneOf: [branch({ const: "a" }), sized(["m"])] }],
      [{ oneOf: [branch({ const: "a" }), {}] }, { oneOf: [branch({ const: "b" }), {}] }],
      [{ anyOf: [{ ...branch({}), type: "object" }] }, { anyOf: [{ ...branch({}), type: "array" }] }],
      [
        { properties: { page: { $ref: "#a" }, x: { $anchor: "a", ...page } } },
        { properties: { page: { $ref: "#a" }, x: { ...page }, y: { $anchor: "a" } } },
      ],
      [{ prefixItems: [text, page] }, { prefixItems: [page] }],
      [{ items: page }, { prefixItems: [page] }],
      [{ additionalProperties: page }, { patternProperties: { "^k": page } }],
    ];
    for (const [before, after] of pairs) {
      expect(
        values.some((value) => ids(before, value) !== ids(after, value)),
        JSON.stringify(after),
      ).toBe(true);
      expect(hash(before), JSON.stringify(after)).not.toBe(hash(after));
    }
  });

  it("changes with a marker a $ref leads to, wherever it is kept, and not with a title there", () => {
    const kept = (target: Schema): Schema => ({
      properties: { page: { $ref: "#/components/page" } },
      components: { page: target },
    });
    expect(hash(kept(page))).not.toBe(hash(kept(text)));
    expect(hash(kept({ ...page, title: "A page" }))).toBe(hash(kept(page)));
  });
});
