import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { checkBoot } from "@michaelthielemann/kestrel";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { checkArgument } from "./argument.ts";
import { OWN_KEYWORDS } from "./bounds.ts";
import { createValidator, type Inspection } from "./impl.ts";
import module from "./module.ts";

type Schema = Record<string, unknown>;

async function judged(schema: Schema, value: unknown): Promise<{ input: Inspection; stored: Inspection }> {
  const validator = await createValidator(
    { schemas: { "docs.field": schema }, maxDepth: 5, maxNodes: 20 },
    process.cwd(),
    silentLogger,
  );
  return {
    input: validator.inspect("docs.field", value),
    stored: validator.restoredInspector("docs.field", "trash")(value),
  };
}

async function warningsOf(schema: Schema) {
  const validator = await createValidator(
    { schemas: { "docs.field": schema }, maxDepth: 5, maxNodes: 20 },
    process.cwd(),
    silentLogger,
  );
  return validator.warnings();
}

const block = {
  oneOf: [{ $ref: "#/$defs/quote" }],
  $defs: {
    quote: {
      type: "object",
      properties: { type: { const: "quote" }, text: { anyOf: [{ type: "string", maxLength: 3 }, { type: "null" }] } },
      required: ["type"],
      additionalProperties: false,
    },
  },
};

describe("a stored value under the bounds of its schema", () => {
  it.each<[string, Schema, unknown]>([
    ["maxLength", { type: ["string", "null"], maxLength: 2 }, "long"],
    ["minLength", { type: "string", minLength: 9 }, "short"],
    ["maximum", { type: "number", maximum: 2 }, 3],
    ["minimum", { type: "number", minimum: 2 }, 1],
    ["exclusiveMaximum", { type: "number", exclusiveMaximum: 2 }, 2],
    ["exclusiveMinimum", { type: "number", exclusiveMinimum: 2 }, 2],
    ["multipleOf", { type: "number", multipleOf: 5 }, 7],
    ["maxItems", { type: "array", maxItems: 1 }, [1, 2]],
    ["minItems", { type: "array", minItems: 3 }, [1, 2]],
    ["maxProperties", { type: "object", maxProperties: 1 }, { a: 1, b: 2 }],
    ["minProperties", { type: "object", minProperties: 1 }, {}],
    ["a whole number", { type: ["integer", "null"] }, 1.5],
    ["the decimal places", { type: ["number", "null"], "x-kestrel-decimals": 2 }, 1.239],
    ["the rule noEmptyContent", { type: ["string", "null"], "x-kestrel-rules": ["noEmptyContent"] }, " \n"],
    [
      "the rule noEmptyContent of rich text",
      { type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] },
      "<p>&nbsp;</p>",
    ],
    ["the rule email", { type: "string", "x-kestrel-rules": ["email"] }, "nobody"],
    ["the rule url", { type: "string", "x-kestrel-rules": ["url"] }, "/contact"],
    [
      "a pattern rule",
      { type: "string", maxLength: 6, "x-kestrel-rules": [{ pattern: "^[A-Z]{2}[0-9]{4}$" }] },
      "ab12",
    ],
    [
      "a rule in a row of a list",
      {
        type: "array",
        items: { type: "object", properties: { mail: { type: "string", "x-kestrel-rules": ["email"] } } },
      },
      [{ mail: "nobody" }],
    ],
    [
      "a bound behind a $ref into another container",
      {
        type: "object",
        properties: { code: { $ref: "#/shared/code" } },
        shared: { code: { type: "string", maxLength: 2 } },
      },
      { code: "long" },
    ],
    [
      "a bound on what another property asks for",
      { type: "object", dependencies: { a: { properties: { b: { type: "string", maxLength: 2 } } } } },
      { a: 1, b: "long" },
    ],
    ["a bound in the entries of a list", { type: "array", items: { type: "string", maxLength: 2 } }, ["long"]],
    [
      "a bound in an object",
      { type: "object", properties: { a: { type: "object", additionalProperties: { type: "string", maxLength: 2 } } } },
      { a: { b: "long" } },
    ],
    ["a bound in allOf", { allOf: [{ type: "string" }, { maxLength: 2 }] }, "long"],
    ["a bound behind a condition", { type: "array", if: { minItems: 1 }, then: { minItems: 3 } }, [1]],
    ["a bound in the branch of a union by type", block, { type: "quote", text: "long" }],
    [
      "a bound on a property named like a keyword",
      {
        type: "object",
        properties: { contains: { type: "string", maxLength: 2 }, maxLength: { type: "string", maxLength: 2 } },
      },
      { contains: "long", maxLength: "long" },
    ],
  ])("passes one that breaks %s, which refuses it as input", async (_name, schema, value) => {
    const { input, stored } = await judged(schema, value);
    expect(input.ok).toBe(false);
    expect(stored).toEqual({ ok: true, problems: [], unknownProperties: [] });
  });

  it.each<[string, Schema, unknown]>([
    ["another type", { type: "string", maxLength: 2 }, 5],
    ["a text for a whole number", { type: "integer" }, "1"],
    ["a missing member", { type: "object", required: ["a"] }, {}],
    ["a value of another type than the offered ones", { type: "string", enum: ["a"] }, 5],
    ["a value of another type than offered ones without a type", { enum: ["a"] }, 5],
    ["a text for offered numbers", { enum: [1, 2] }, "1"],
    ["a list for a single choice", { anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] }, ["a"]],
    ["another type in a list of choices", { type: "array", items: { type: "string", enum: ["a"] } }, ["a", 5]],
    ["a value under not", { type: "string", not: { enum: ["admin"] } }, "admin"],
    ["a pattern", { type: "string", pattern: "^https:", maxLength: 2 }, "script:"],
    ["a pattern beside a rule", { type: "string", pattern: "^https:", "x-kestrel-rules": ["url"] }, "script:"],
    ["a member another one asks for", { type: "object", dependencies: { a: ["b"] } }, { a: 1 }],
    [
      "a rule under not",
      { type: "string", not: { type: "string", "x-kestrel-rules": ["email"] } },
      "nobody@example.com",
    ],
    ["a format", { type: "string", format: "timezone", maxLength: 2 }, "Nowhere"],
    ["entries that are the same", { type: "array", uniqueItems: true, maxItems: 1 }, [1, 1]],
    ["an order", { type: "object", "x-kestrel-ascending": ["from", "to"] }, { from: 2, to: 1 }],
    ["not", { type: "string", not: { minLength: 3 } }, "long"],
    ["contains", { type: "array", contains: { type: "number", minimum: 5 } }, [1]],
    ["more nesting than the module takes", { type: "array" }, [[[[[[1]]]]]]],
    ["more nodes than the module takes", { type: "array", maxItems: 1 }, Array.from({ length: 30 }, () => 1)],
  ])("refuses one for %s as input is refused", async (_name, schema, value) => {
    const { input, stored } = await judged(schema, value);
    expect(input.ok).toBe(false);
    expect(stored.ok).toBe(false);
  });

  const chosen = (values: unknown[], more: Schema = {}): Schema => ({
    ...more,
    enum: values,
    "x-kestrel-choice": true,
  });
  const member = (values: unknown[]): Schema => ({ type: "object", properties: { tone: chosen(values) } });
  const card = {
    type: "object",
    properties: {
      type: { const: "card" },
      tone: chosen(["a"], { type: "string" }),
      rows: { type: "array", items: { type: "object", properties: { "a/b": chosen(["a"]) } } },
      inner: { type: "array", items: { $ref: "#/$defs/node" } },
    },
    required: ["type"],
  };
  const other = { type: "object", properties: { type: { const: "other" }, tone: chosen(["a"]) }, required: ["type"] };

  it.each<[string, Schema, unknown, string[]]>([
    ["a field that is one choice", { type: "string", enum: ["a"] }, "b", [""]],
    ["a field that is one choice or empty", { anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] }, "b", [""]],
    [
      "a field that is one choice or empty by oneOf",
      { oneOf: [{ type: "string", enum: ["a"] }, { type: "null" }] },
      "b",
      [""],
    ],
    ["a field without a type", { enum: ["a", null] }, "b", [""]],
    [
      "a field of several choices",
      { anyOf: [{ type: "array", items: { type: "string", enum: ["a"] } }, { type: "null" }] },
      ["b", "a", "c"],
      ["/0", "/2"],
    ],
    ["a field of offered numbers", { type: "number", enum: [1, 2] }, 3, [""]],
    [
      "a marked member that may be empty",
      { type: "object", properties: { tone: { anyOf: [chosen(["a"], { type: "string" }), { type: "null" }] } } },
      { tone: "b" },
      ["/tone"],
    ],
    [
      "a marked member that may be empty by oneOf",
      { type: "object", properties: { tone: { oneOf: [chosen(["a"], { type: "string" }), { type: "null" }] } } },
      { tone: "b" },
      ["/tone"],
    ],
    [
      "marked members in a block, its rows and a block inside it",
      { type: "array", items: { $ref: "#/$defs/node" }, $defs: { node: { oneOf: [card, other] } } },
      [{ type: "card", tone: "b", rows: [{ "a/b": "a" }, { "a/b": "b" }], inner: [{ type: "other", tone: "b" }] }],
      ["/0/tone", "/0/rows/1/a~1b", "/0/inner/0/tone"],
    ],
    [
      "a marked member a condition reads that only asks for filled places",
      {
        ...member(["a"]),
        allOf: [
          { if: { properties: { tone: { const: "a" } }, required: ["tone"] }, then: { "x-kestrel-filled": ["title"] } },
        ],
      },
      { tone: "b" },
      ["/tone"],
    ],
  ])("passes a value that is not offered in %s and names where it stands", async (_name, schema, value, unoffered) => {
    const { input, stored } = await judged(schema, value);
    expect(input.ok).toBe(false);
    expect(stored).toEqual({ ok: true, problems: [], unknownProperties: [], unoffered });
  });

  const url = { type: "string", pattern: "^https:" };
  const kind = (name: string, more: Schema = {}): Schema => ({
    type: "object",
    properties: { type: { enum: [name] }, ...more },
    required: ["type"],
  });

  it.each<[string, Schema, unknown]>([
    [
      "an enum without the mark in a member",
      { type: "object", properties: { tone: { type: "string", enum: ["a"] } } },
      { tone: "b" },
    ],
    [
      "an enum without the mark that tells the branches of anyOf apart",
      { anyOf: [kind("external", { url }), kind("note", { text: { type: "string" } })] },
      { type: "external", url: "javascript:alert(1)" },
    ],
    [
      "an enum without the mark that an if reads",
      {
        type: "object",
        properties: { type: { type: "string", enum: ["external", "mail"] }, url: { type: "string" } },
        if: { properties: { type: { const: "external" } } },
        then: { properties: { url } },
      },
      { type: "ftp", url: "javascript:x" },
    ],
  ])("refuses a stored value for %s", async (_name, schema, value) => {
    expect((await judged(schema, value)).stored.ok).toBe(false);
  });

  it("keeps what an enum tells apart where only a bound is broken", async () => {
    const schema = {
      oneOf: [kind("quote", { text: { type: "string", maxLength: 3 } }), kind("note", { text: { type: "string" } })],
    };
    expect((await judged(schema, { type: "quote", text: "long" })).stored).toEqual({
      ok: true,
      problems: [],
      unknownProperties: [],
    });
  });

  it("refuses a value over a bound in a union a value can match two branches of", async () => {
    const schema = {
      anyOf: [
        { type: "string", enum: ["a"] },
        { type: "string", maxLength: 2 },
      ],
    };
    expect((await judged(schema, "long")).stored.ok).toBe(false);
  });

  it("leaves the bounds out in a union with a branch that takes everything", async () => {
    const schema = { anyOf: [{ type: "object", properties: { text: { type: "string", maxLength: 2 } } }, {}] };
    expect(await warningsOf(schema)).toEqual([]);
  });

  const link = (more: Schema): Schema => ({
    type: "object",
    properties: { type: chosen(["external", "mail"], { type: "string" }), url: { type: "string" } },
    ...more,
  });
  const external = { properties: { type: { const: "external" } } };
  const safe = { properties: { url } };

  it.each<[string, Schema]>([
    ["if beside it", link({ if: external, then: safe })],
    [
      "if behind allOf and $ref",
      link({ allOf: [{ $ref: "#/$defs/rule" }], $defs: { rule: { if: external, then: safe } } }),
    ],
    ["if that is a $ref", link({ if: { $ref: "#/$defs/external" }, then: safe, $defs: { external } })],
    ["else", link({ if: { not: external }, else: safe })],
    ["a condition beside anyOf with null", { anyOf: [link({}), { type: "null" }], if: external, then: safe }],
    [
      "dependentSchemas",
      link({ dependentSchemas: { url: { anyOf: [{ properties: { type: { const: "mail" } } }, safe] } } }),
    ],
    ["dependencies", link({ dependencies: { url: safe } })],
    ["patternProperties", link({ if: { patternProperties: { "^ty": { const: "external" } } }, then: safe })],
    ["a rule written with not", link({ anyOf: [{ not: external }, safe] })],
    ["a then that asks for a member", link({ if: external, then: { required: ["url"] } })],
    [
      "a condition under names taken for keywords",
      link({ allOf: [{ $ref: "#/shared/default" }], shared: { default: { if: external, then: safe } } }),
    ],
    [
      "a condition under the name if",
      link({ allOf: [{ $ref: "#/shared/if" }], shared: { if: { if: external, then: safe } } }),
    ],
    [
      "a $ref that cannot be followed",
      link({ allOf: [{ $ref: "#rule" }], $defs: { rule: { $anchor: "rule", title: "rule" } } }),
    ],
    ["a union told apart by a pattern", link({ anyOf: [{ properties: { type: { pattern: "^[^e]" } } }, safe] })],
  ])("keeps a marked enum judged where the schema holds %s", async (_name, schema) => {
    const value = { type: "ftp", url: "javascript:x" };
    const { stored } = await judged(schema, value);
    expect(stored.ok).toBe(false);
    expect((await warningsOf(schema)).map(({ check }) => check)).toContain("choice-mark");
  });

  it.each<[string, Schema]>([
    ["asks for filled places", { if: external, then: { "x-kestrel-filled": ["url"] } }],
    [
      "bounds a list that is not empty",
      { allOf: [{ if: { properties: { url: { minLength: 1 } } }, then: { properties: { url: { minLength: 3 } } } }] },
    ],
    ["only requires members", { dependentRequired: { url: ["type"] } }],
  ])("leaves a marked enum unjudged beside a condition that %s", async (_name, more) => {
    expect((await judged(link(more), { type: "ftp" })).stored).toMatchObject({ ok: true, unoffered: ["/type"] });
    expect(await warningsOf(link(more))).toEqual([]);
  });

  const teaser = (more: Schema, members: Schema = {}): Schema => ({
    type: "object",
    properties: {
      type: { type: "string" },
      tone: chosen(["calm"], { type: "string" }),
      url: { type: "string" },
      ...members,
    },
    ...more,
  });
  const isTeaser = { properties: { type: { const: "teaser" } }, required: ["type"] };
  const isCalm = { properties: { tone: { const: "calm" } }, required: ["tone"] };

  describe("skipping a choice changes what a condition says only where the condition reads that choice", () => {
    it.each<[string, Schema, unknown, string[]]>([
      ["beside it", teaser({ if: isTeaser, then: safe }), { type: "teaser", tone: "loud" }, ["/tone"]],
      ["with an else", teaser({ if: isTeaser, else: safe }), { type: "teaser", tone: "loud" }, ["/tone"]],
      [
        "without asking for the type to be there",
        teaser({ if: { properties: { type: { const: "teaser" } } }, then: safe }),
        { tone: "loud" },
        ["/tone"],
      ],
      [
        "in the then of another",
        teaser({ if: isTeaser, then: { if: { properties: { type: { const: "quote" } } }, then: safe } }),
        { type: "teaser", tone: "loud" },
        ["/tone"],
      ],
      [
        "several beside one on filled places",
        teaser({
          allOf: [
            { if: isTeaser, then: safe },
            { if: { properties: { type: { const: "quote" } } }, then: { required: ["url"] } },
            { if: isCalm, then: { "x-kestrel-filled": ["url"] } },
          ],
        }),
        { type: "teaser", tone: "loud" },
        ["/tone"],
      ],
      [
        "in the entries of a list, with a list of choices inside",
        {
          type: "array",
          items: teaser({ if: isTeaser, then: safe }, { tones: { type: "array", items: chosen(["calm"]) } }),
        },
        [{ type: "teaser", tones: ["loud"] }],
        ["/0/tones/0"],
      ],
    ])(
      "leaves a marked enum unjudged beside a condition on the type alone: %s",
      async (_name, schema, value, unoffered) => {
        expect((await judged(schema, value)).stored).toEqual({
          ok: true,
          problems: [],
          unknownProperties: [],
          unoffered,
        });
        expect(await warningsOf(schema)).toEqual([]);
      },
    );

    it("judges what the condition on the type asks for", async () => {
      const schema = teaser({ if: isTeaser, then: safe });
      expect((await judged(schema, { type: "teaser", tone: "loud", url: "javascript:x" })).stored).toMatchObject({
        ok: false,
        problems: [{ path: "/url" }],
      });
      expect((await judged(schema, { type: "quote", tone: "loud", url: "javascript:x" })).stored).toMatchObject({
        ok: true,
        unoffered: ["/tone"],
      });
    });

    const offered = chosen(["teaser"], { type: "string" });

    it.each<[string, Schema]>([
      ["another member", teaser({ if: isCalm, then: safe })],
      ["another member without a mark", teaser({ if: { properties: { wide: { const: true } } }, then: safe })],
      [
        "another member beside the type",
        teaser({ if: { properties: { type: { const: "teaser" }, tone: { const: "calm" } } }, then: safe }),
      ],
      ["whether another member is there", teaser({ if: { ...isTeaser, required: ["type", "tone"] }, then: safe })],
      [
        "another member, beside a condition on the type",
        teaser({
          allOf: [
            { if: isTeaser, then: safe },
            { if: isCalm, then: safe },
          ],
        }),
      ],
      [
        "another member, in the then of a condition on the type",
        teaser({ if: isTeaser, then: { if: isCalm, then: safe } }),
      ],
      ["the type and more by another keyword", teaser({ if: { ...isTeaser, not: isCalm }, then: safe })],
      ["a type that is a choice", teaser({ if: isTeaser, then: safe }, { type: offered })],
      [
        "a type that is a choice behind a $ref",
        teaser({ if: isTeaser, then: safe, $defs: { type: { allOf: [offered] } } }, { type: { $ref: "#/$defs/type" } }),
      ],
      [
        "a type that is a choice by patternProperties",
        { type: "object", patternProperties: { "^ty": offered }, if: isTeaser, then: { required: ["url"] } },
      ],
      [
        "a type that is a choice by additionalProperties",
        { type: "object", additionalProperties: offered, if: isTeaser, then: safe },
      ],
    ])("keeps a marked enum judged where a condition reads %s", async (_name, schema) => {
      expect((await judged(schema, { type: "ftp", tone: "loud", url: "javascript:x" })).stored.ok).toBe(false);
      const warning = (await warningsOf(schema)).find(({ check }) => check === "choice-mark");
      expect(warning?.hint).toContain("or let the if ask only for the const of type, with no choice on type");
    });
  });

  const text = (more: Schema): Schema => ({
    type: "object",
    properties: { type: { type: "string" }, url: { type: "string" } },
    ...more,
  });

  it.each<[string, Schema]>([
    ["anyOf a maxLength tells apart", text({ anyOf: [{ properties: { type: { maxLength: 0 } } }, safe] })],
    [
      "oneOf a maxProperties tells apart",
      {
        oneOf: [
          { type: "object", maxProperties: 1 },
          { type: "object", properties: { url }, required: ["url"] },
        ],
      },
    ],
    [
      "a union behind $ref",
      {
        anyOf: [{ $ref: "#/$defs/short" }, safe],
        $defs: { short: { type: "object", properties: { type: { maxLength: 0 } } } },
      },
    ],
  ])("judges the bounds of %s and names the place", async (_name, schema) => {
    expect((await judged(schema, { type: "ftp", url: "javascript:x" })).stored.ok).toBe(false);
    expect((await warningsOf(schema)).map(({ check }) => check)).toContain("bound-in-union");
  });

  it.each<[string, Schema, RegExp]>([
    [
      "tells the branches of a union apart",
      {
        anyOf: [{ type: "object", properties: { type: chosen(["external"]), url }, required: ["type"] }, kind("note")],
      },
      /x-kestrel-choice at #\/anyOf\/0\/properties\/type tells the alternatives/,
    ],
    [
      "stands in a branch beside free text",
      { anyOf: [chosen(["a"], { type: "string" }), url] },
      /tells the alternatives/,
    ],
    [
      "stands in a block no constant tells from another",
      { type: "array", items: { anyOf: [member(["a"]), { type: "object", properties: { tone: url } }] } },
      /tells the alternatives/,
    ],
    [
      "stands under if",
      { type: "object", if: { properties: { tone: chosen(["a"]) } }, then: { required: ["url"] } },
      /decides which rule applies/,
    ],
    ["has no enum beside it", { type: "string", "x-kestrel-choice": true }, /enum of single values/],
    ["is not true", { type: "string", enum: ["a"], "x-kestrel-choice": "yes" }, /must be true/],
  ])("refuses a schema whose mark %s", async (_name, schema, cause) => {
    await expect(judged(schema, null)).rejects.toThrow(cause);
  });

  it("names only what still refuses it", async () => {
    const schema = {
      type: "object",
      properties: { text: { type: "string", maxLength: 2 }, size: { type: "number" } },
      additionalProperties: false,
    };
    const { input, stored } = await judged(schema, { text: "long", size: "big", old: 1 });
    expect(input.problems.map(({ path }) => path).sort()).toEqual(["/", "/size", "/text"]);
    expect(stored).toEqual({
      ok: false,
      problems: [{ path: "/size", message: "must be number" }],
      unknownProperties: [],
      undeclared: [{ path: "/old", kind: "member", name: "old" }],
    });
  });

  it("keeps a bound that decides which rule applies, also behind a $ref", async () => {
    const ordered = {
      type: "object",
      properties: { amount: { type: "number" }, reason: { type: "string" } },
      if: { properties: { amount: { minimum: 10 } }, required: ["amount"] },
      then: { required: ["reason"] },
    };
    expect((await judged(ordered, { amount: 3 })).stored.ok).toBe(true);
    expect((await judged(ordered, { amount: 12 })).stored.ok).toBe(false);
    const shared = {
      ...ordered,
      if: { properties: { amount: { $ref: "#/$defs/much~1more" } }, required: ["amount"] },
      $defs: { "much/more": { $ref: "#/$defs/ten" }, ten: { minimum: 10 } },
    };
    expect((await judged(shared, { amount: 3 })).stored.ok).toBe(true);
    expect((await judged(shared, { amount: 12 })).stored.ok).toBe(false);
  });

  it("passes what passes as input where only a bound tells the alternatives apart", async () => {
    const schema = {
      oneOf: [
        { type: "number", maximum: 5 },
        { type: "number", minimum: 10 },
      ],
    };
    const { input, stored } = await judged(schema, 3);
    expect(input.ok).toBe(true);
    expect(stored.ok).toBe(true);
  });

  it("refuses a value outside the bounds where only a bound tells the alternatives apart, and where a condition refers to the same definition", async () => {
    expect(
      (
        await judged(
          {
            oneOf: [
              { type: "number", maximum: 5 },
              { type: "number", minimum: 10 },
            ],
          },
          7,
        )
      ).stored.ok,
    ).toBe(false);
    const short = { $ref: "#/$defs/short" };
    const shared = {
      type: "object",
      properties: { text: short },
      if: { properties: { kind: short }, required: ["kind"] },
      then: { required: ["text"] },
      $defs: { short: { type: "string", maxLength: 3 } },
    };
    expect((await judged(shared, { text: "too long" })).stored.ok).toBe(false);
    expect((await judged({ ...shared, if: true }, { text: "too long" })).stored.ok).toBe(true);
  });
});

describe("the x-kestrel keywords", () => {
  afterEach(() => vi.restoreAllMocks());

  function writtenIn(name: string): string[] {
    const dir = fileURLToPath(new URL(`../${name}/`, import.meta.url));
    const sources = readdirSync(dir)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "bounds.ts")
      .map((file) => readFileSync(join(dir, file), "utf8"));
    return sources.flatMap((source) =>
      [...source.matchAll(/"(x-kestrel-[a-z-]+(?::[a-z]+)?)"/g)].map(([, keyword = ""]) => keyword),
    );
  }

  it("are each decided on as a bound or as structure, so a restore from the trash treats a new one on purpose", async () => {
    const add = vi.spyOn(Ajv2020.prototype, "addKeyword");
    await judged({}, "");
    const registered = add.mock.calls
      .flatMap(([definition]) => (typeof definition === "string" ? [definition] : definition.keyword))
      .filter((keyword) => keyword.startsWith("x-"));
    expect(registered).toEqual(expect.arrayContaining(["x-kestrel-rules", "x-kestrel-filled"]));
    const known = new Set([...registered, ...writtenIn("validate-jsonschema"), ...writtenIn("references-default")]);
    expect(
      [...known].filter((keyword) => !Object.hasOwn(OWN_KEYWORDS, keyword)),
      "decide in OWN_KEYWORDS of bounds.ts whether the keyword is a bound",
    ).toEqual([]);
    expect(
      Object.keys(OWN_KEYWORDS).filter((keyword) => !known.has(keyword)),
      "remove the keyword from OWN_KEYWORDS of bounds.ts: no other source names it",
    ).toEqual([]);
  });
});

describe("validate.check with origin=trash", () => {
  const entries = defineModule({
    name: "content/entries",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => ({}),
    steps: () => ({ loadTrash: stepFactory(() => async (ctx: Context) => ok(ctx)) }),
    describe: () => ({ loadTrash: () => ({ summary: "an entry of the trash", reads: [], writes: ["payload"] }) }),
  });

  async function problemsOf(...steps: string[]): Promise<string> {
    const { errors } = await checkBoot(
      {
        config: {
          modules: [
            { use: "./content" },
            { use: "./validate", config: { schemas: { "docs.field": { type: "string", maxLength: 2 } } } },
          ],
          triggers: [],
          http: null,
        },
        modules: { "./content": entries, "./validate": module },
        pipelines: [definePipeline({ name: "restoreDoc", steps })],
        logger: silentLogger,
      },
      { setup: "all" },
    );
    return errors.map((error) => error.reason).join("\n");
  }

  it("takes no other argument", () => {
    for (const arg of [
      "docs.field?origin=import",
      "docs.field?origin=trash&strict=true",
      "docs.field?bounds=false",
      "docs.field?",
    ])
      expect(() => checkArgument(arg), arg).toThrow("after the field it takes origin=trash");
  });

  it("stops the boot in a pipeline that loads no entry of the trash of that type before it", async () => {
    const refusal =
      'pipeline "restoreDoc" runs validate.check:docs.field?origin=trash without content.loadTrash:docs before it';
    expect(await problemsOf("validate.check:docs.field?origin=trash")).toContain(refusal);
    expect(
      await problemsOf("content.loadTrash:pages?kind=document", "validate.check:docs.field?origin=trash"),
    ).toContain(refusal);
    expect(await problemsOf("validate.check:docs.field?origin=trash", "content.loadTrash:docs")).toContain(refusal);
    expect(await problemsOf("content.loadTrash:docs?kind=document", "validate.check:docs.field?origin=trash")).toBe("");
    expect(await problemsOf("validate.check:docs.field")).toBe("");
  });

  it("stops the boot for another argument", async () => {
    expect(await problemsOf("content.loadTrash:docs", "validate.check:docs.field?origin=import")).toContain(
      "validate.check:docs.field?origin=import: after the field it takes origin=trash",
    );
  });
});
