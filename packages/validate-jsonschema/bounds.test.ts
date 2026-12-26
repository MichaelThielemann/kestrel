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
  const validator = await createValidator({ schemas: { "docs.field": schema }, maxDepth: 5, maxNodes: 20 }, process.cwd(), silentLogger);
  return { input: validator.inspect("docs.field", value), stored: validator.storedInspector("docs.field")(value) };
}

const block = { oneOf: [{ $ref: "#/$defs/quote" }], $defs: { quote: { type: "object", properties: { type: { const: "quote" }, text: { anyOf: [{ type: "string", maxLength: 3 }, { type: "null" }] } }, required: ["type"], additionalProperties: false } } };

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
    ["the rule noEmptyContent of rich text", { type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] }, "<p>&nbsp;</p>"],
    ["the rule email", { type: "string", "x-kestrel-rules": ["email"] }, "nobody"],
    ["the rule url", { type: "string", "x-kestrel-rules": ["url"] }, "/contact"],
    ["a pattern rule", { type: "string", maxLength: 6, "x-kestrel-rules": [{ pattern: "^[A-Z]{2}[0-9]{4}$" }] }, "ab12"],
    ["a rule in a row of a list", { type: "array", items: { type: "object", properties: { mail: { type: "string", "x-kestrel-rules": ["email"] } } } }, [{ mail: "nobody" }]],
    ["a bound behind a $ref into another container", { type: "object", properties: { code: { $ref: "#/shared/code" } }, shared: { code: { type: "string", maxLength: 2 } } }, { code: "long" }],
    ["a bound on what another property asks for", { type: "object", dependencies: { a: { properties: { b: { type: "string", maxLength: 2 } } } } }, { a: 1, b: "long" }],
    ["a bound in the entries of a list", { type: "array", items: { type: "string", maxLength: 2 } }, ["long"]],
    ["a bound in an object", { type: "object", properties: { a: { type: "object", additionalProperties: { type: "string", maxLength: 2 } } } }, { a: { b: "long" } }],
    ["a bound in allOf", { allOf: [{ type: "string" }, { maxLength: 2 }] }, "long"],
    ["a bound behind a condition", { type: "array", if: { minItems: 1 }, then: { minItems: 3 } }, [1]],
    ["a bound in the branch of a union by type", block, { type: "quote", text: "long" }],
    ["a bound on a property named like a keyword", { type: "object", properties: { contains: { type: "string", maxLength: 2 }, maxLength: { type: "string", maxLength: 2 } } }, { contains: "long", maxLength: "long" }],
  ])("passes one that breaks %s, which refuses it as input", async (_name, schema, value) => {
    const { input, stored } = await judged(schema, value);
    expect(input.ok).toBe(false);
    expect(stored).toEqual({ ok: true, problems: [], unknownProperties: [] });
  });

  it.each<[string, Schema, unknown]>([
    ["another type", { type: "string", maxLength: 2 }, 5],
    ["a text for a whole number", { type: "integer" }, "1"],
    ["a missing member", { type: "object", required: ["a"] }, {}],
    ["an unknown property", { type: "object", properties: { a: { type: "string" } }, additionalProperties: false }, { b: 1 }],
    ["an unknown type of a union", block, { type: "gone" }],
    ["a value of another type than the offered ones", { type: "string", enum: ["a"] }, 5],
    ["a value of another type than offered ones without a type", { enum: ["a"] }, 5],
    ["a text for offered numbers", { enum: [1, 2] }, "1"],
    ["a list for a single choice", { anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] }, ["a"]],
    ["another type in a list of choices", { type: "array", items: { type: "string", enum: ["a"] } }, ["a", 5]],
    ["a value that is not offered under not", { type: "string", not: { enum: ["admin"] } }, "admin"],
    ["a pattern", { type: "string", pattern: "^https:", maxLength: 2 }, "script:"],
    ["a pattern beside a rule", { type: "string", pattern: "^https:", "x-kestrel-rules": ["url"] }, "script:"],
    ["a member another one asks for", { type: "object", dependencies: { a: ["b"] } }, { a: 1 }],
    ["a rule under not", { type: "string", not: { type: "string", "x-kestrel-rules": ["email"] } }, "nobody@example.com"],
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

  it.each<[string, Schema, unknown, string[]]>([
    ["a single choice", { type: "string", enum: ["a"] }, "b", [""]],
    ["a single choice that may be empty", { anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] }, "b", [""]],
    ["a choice without a type", { enum: ["a", null] }, "b", [""]],
    ["several choices", { anyOf: [{ type: "array", items: { type: "string", enum: ["a"] } }, { type: "null" }] }, ["b", "a", "c"], ["/0", "/2"]],
    ["offered numbers", { type: "number", enum: [1, 2] }, 3, [""]],
    ["choices in a block, its rows and a block inside it", { type: "array", items: { $ref: "#/$defs/node" }, $defs: { node: { oneOf: [{ type: "object", properties: { type: { const: "card" }, tone: { type: "string", enum: ["a"] }, rows: { type: "array", items: { type: "object", properties: { "a/b": { type: "string", enum: ["a"] } } } }, inner: { type: "array", items: { $ref: "#/$defs/node" } } }, required: ["type"] }] } } }, [{ type: "card", tone: "b", rows: [{ "a/b": "a" }, { "a/b": "b" }], inner: [{ type: "card", tone: "b" }] }], ["/0/tone", "/0/rows/1/a~1b", "/0/inner/0/tone"]],
  ])("passes a value that is not offered in %s and names where it stands", async (_name, schema, value, unoffered) => {
    const { input, stored } = await judged(schema, value);
    expect(input.ok).toBe(false);
    expect(stored).toEqual({ ok: true, problems: [], unknownProperties: [], unoffered });
  });

  it("names only what still refuses it", async () => {
    const schema = { type: "object", properties: { text: { type: "string", maxLength: 2 }, size: { type: "number" } }, additionalProperties: false };
    const { input, stored } = await judged(schema, { text: "long", size: "big", old: 1 });
    expect(input.problems.map(({ path }) => path).sort()).toEqual(["/", "/size", "/text"]);
    expect(stored).toEqual({ ok: false, problems: [{ path: "/", message: 'unexpected property "old"' }, { path: "/size", message: "must be number" }], unknownProperties: [{ path: "/", property: "old" }] });
  });

  it("keeps a bound that decides which rule applies, also behind a $ref", async () => {
    const ordered = { type: "object", properties: { amount: { type: "number" }, reason: { type: "string" } }, if: { properties: { amount: { minimum: 10 } }, required: ["amount"] }, then: { required: ["reason"] } };
    expect((await judged(ordered, { amount: 3 })).stored.ok).toBe(true);
    expect((await judged(ordered, { amount: 12 })).stored.ok).toBe(false);
    const shared = { ...ordered, if: { properties: { amount: { $ref: "#/$defs/much~1more" } }, required: ["amount"] }, $defs: { "much/more": { $ref: "#/$defs/ten" }, ten: { minimum: 10 } } };
    expect((await judged(shared, { amount: 3 })).stored.ok).toBe(true);
    expect((await judged(shared, { amount: 12 })).stored.ok).toBe(false);
  });

  it("passes what passes as input where only a bound tells the alternatives apart", async () => {
    const schema = { oneOf: [{ type: "number", maximum: 5 }, { type: "number", minimum: 10 }] };
    const { input, stored } = await judged(schema, 3);
    expect(input.ok).toBe(true);
    expect(stored.ok).toBe(true);
  });

  it("refuses a value outside the bounds where only a bound tells the alternatives apart, and where a condition refers to the same definition", async () => {
    expect((await judged({ oneOf: [{ type: "number", maximum: 5 }, { type: "number", minimum: 10 }] }, 7)).stored.ok).toBe(false);
    const short = { $ref: "#/$defs/short" };
    const shared = { type: "object", properties: { text: short }, if: { properties: { kind: short }, required: ["kind"] }, then: { required: ["text"] }, $defs: { short: { type: "string", maxLength: 3 } } };
    expect((await judged(shared, { text: "too long" })).stored.ok).toBe(false);
    expect((await judged({ ...shared, if: true }, { text: "too long" })).stored.ok).toBe(true);
  });
});

describe("the x-kestrel keywords", () => {
  afterEach(() => vi.restoreAllMocks());

  function writtenIn(name: string): string[] {
    const dir = fileURLToPath(new URL(`../${name}/`, import.meta.url));
    const sources = readdirSync(dir).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "bounds.ts").map((file) => readFileSync(join(dir, file), "utf8"));
    return sources.flatMap((source) => [...source.matchAll(/"(x-kestrel-[a-z-]+(?::[a-z]+)?)"/g)].map(([, keyword = ""]) => keyword));
  }

  it("are each decided on as a bound or as structure, so a restore from the trash treats a new one on purpose", async () => {
    const add = vi.spyOn(Ajv2020.prototype, "addKeyword");
    await judged({}, "");
    const registered = add.mock.calls.flatMap(([definition]) => (typeof definition === "string" ? [definition] : definition.keyword)).filter((keyword) => keyword.startsWith("x-"));
    expect(registered).toEqual(expect.arrayContaining(["x-kestrel-rules", "x-kestrel-filled"]));
    const known = new Set([...registered, ...writtenIn("validate-jsonschema"), ...writtenIn("references-default")]);
    expect([...known].filter((keyword) => !Object.hasOwn(OWN_KEYWORDS, keyword)), "decide in OWN_KEYWORDS of bounds.ts whether the keyword is a bound").toEqual([]);
    expect(Object.keys(OWN_KEYWORDS).filter((keyword) => !known.has(keyword)), "remove the keyword from OWN_KEYWORDS of bounds.ts: no other source names it").toEqual([]);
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
        config: { modules: [{ use: "./content" }, { use: "./validate", config: { schemas: { "docs.field": { type: "string", maxLength: 2 } } } }], triggers: [], http: null },
        modules: { "./content": entries, "./validate": module },
        pipelines: [definePipeline({ name: "restoreDoc", steps })],
        logger: silentLogger,
      },
      { setup: "all" },
    );
    return errors.map((error) => error.reason).join("\n");
  }

  it("takes no other argument", () => {
    for (const arg of ["docs.field?origin=import", "docs.field?origin=trash&strict=true", "docs.field?bounds=false", "docs.field?"]) expect(() => checkArgument(arg), arg).toThrow("after the field it takes origin=trash");
  });

  it("stops the boot in a pipeline that loads no entry of the trash of that type before it", async () => {
    const refusal = 'pipeline "restoreDoc" runs validate.check:docs.field?origin=trash without content.loadTrash:docs before it';
    expect(await problemsOf("validate.check:docs.field?origin=trash")).toContain(refusal);
    expect(await problemsOf("content.loadTrash:pages?kind=document", "validate.check:docs.field?origin=trash")).toContain(refusal);
    expect(await problemsOf("validate.check:docs.field?origin=trash", "content.loadTrash:docs")).toContain(refusal);
    expect(await problemsOf("content.loadTrash:docs?kind=document", "validate.check:docs.field?origin=trash")).toBe("");
    expect(await problemsOf("validate.check:docs.field")).toBe("");
  });

  it("stops the boot for another argument", async () => {
    expect(await problemsOf("content.loadTrash:docs", "validate.check:docs.field?origin=import")).toContain("validate.check:docs.field?origin=import: after the field it takes origin=trash");
  });
});
