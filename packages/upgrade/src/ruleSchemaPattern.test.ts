import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { compilePattern } from "@michaelthielemann/kestrel-validate-jsonschema/patterns";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { RuleContext } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { classEscapeIn, schemaPatternRule } from "./ruleSchemaPattern.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const USE = "@michaelthielemann/kestrel-validate-jsonschema";

let dir: string;
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-schema-pattern-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function context(schemas: Record<string, unknown>): RuleContext {
  const input = { config: { modules: [{ use: USE, config: { schemas } }], triggers: [] }, modules: {}, pipelines: [] };
  return boundaryCast<RuleContext>(
    {
      root: dir,
      scratch: dir,
      readFile: readFileOrUndefined,
      answers: new Map(),
      project: { input, configFile: join(dir, "kestrel.config.ts") },
    },
    "host",
  );
}

describe("validate/schema-pattern", () => {
  it("is a rule of the 7.0 jump and one of the built-in rules", () => {
    expect(schemaPatternRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("validate/schema-pattern");
  });

  it("reports a pattern that does not compile as an error, in an inline schema and in a file", async () => {
    await writeFile(join(dir, "code.json"), JSON.stringify({ type: "object", patternProperties: { "(?!a)": true } }));
    const findings = await schemaPatternRule.check(
      context({ "notes.code": "./code.json", "notes.text": { type: "string", pattern: "(a)\\1" } }),
    );
    expect(findings.map((f) => [f.severity, f.where.path, f.where.file])).toEqual([
      ["error", "notes.code #/patternProperties/(?!a)", join(dir, "code.json")],
      ["error", "notes.text #/pattern", join(dir, "kestrel.config.ts")],
    ]);
    expect(findings[1]?.message).toContain("invalid escape sequence");
    expect(findings[1]?.suggestion).toContain("RE2 syntax");
    expect(findings[1]?.docs).toBe(upgradingDocs("validate-schema-pattern"));
    expect(new Set(findings.map((f) => f.id)).size).toBe(2);
  });

  it("warns for \\s and \\S, with the written-out class", async () => {
    const findings = await schemaPatternRule.check(context({ "notes.text": { type: "string", pattern: "^\\S+$" } }));
    expect(findings.map((f) => [f.severity, f.where.path])).toEqual([["warning", "notes.text #/pattern"]]);
    expect(findings[0]?.suggestion).toContain("[^\\t\\n\\v\\f\\r\\p{Z}\ufeff]");
  });

  it("stays silent for other patterns, a schema file that cannot be read and a project without the module", async () => {
    expect(
      await schemaPatternRule.check(
        context({ "notes.text": { type: "string", pattern: "^[a-z]+$" }, "notes.gone": "./gone.json" }),
      ),
    ).toEqual([]);
    const without = boundaryCast<RuleContext>({ project: { input: { config: { modules: [] } } } }, "host");
    expect(await schemaPatternRule.check(without)).toEqual([]);
  });

  it("reports a pattern behind a reference into another container", async () => {
    const findings = await schemaPatternRule.check(
      context({ "notes.text": { properties: { a: { $ref: "#/shared/x" } }, shared: { x: { pattern: "(?=a)" } } } }),
    );
    expect(findings.map((f) => f.where.path)).toEqual(["notes.text #/shared/x/pattern"]);
  });

  async function findingsFor(pattern: string) {
    return schemaPatternRule.check(context({ "notes.text": { type: "string", pattern } }));
  }

  function compilesOnSix(pattern: string): boolean {
    const ajv = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true, discriminator: true });
    return typeof ajv.compile({ type: "string", pattern }) === "function";
  }

  it("advises classes for \\s and \\S that match what JavaScript matched, on both versions, and clear the finding", async () => {
    const [found] = await findingsFor("\\s");
    const forms = [...(found?.suggestion.matchAll(/\[\^?\\t\\n[^\]]*\]/g) ?? [])].map(([form]) => form);
    expect(forms).toHaveLength(2);
    const [space = "", other = ""] = forms;
    for (const [form, java] of [
      [space, /^\s$/u],
      [other, /^\S$/u],
    ] as const) {
      const anchored = `^${form}$`;
      expect(await findingsFor(anchored)).toEqual([]);
      expect(compilesOnSix(anchored)).toBe(true);
      const old = new RegExp(anchored, "u");
      const engine = compilePattern(anchored);
      const differing: number[] = [];
      for (let code = 0; code <= 0xffff; code += 1) {
        const char = String.fromCharCode(code);
        if (old.test(char) !== java.test(char) || engine.test(char) !== java.test(char)) differing.push(code);
      }
      expect(differing).toEqual([]);
    }
    const inside = `^[a${space.slice(1, -1)}]$`;
    expect(await findingsFor(inside)).toEqual([]);
    expect(compilesOnSix(inside)).toBe(true);
  });

  it.each([
    ["(?=a)b", "lookahead", ["^b$"]],
    ["(a)\\1", "back reference", ["(?:aa|bb)"]],
    ["\\u00e9", "\\u", ["\u00e9"]],
    ["a{1001}", "1000", ["a{1000}a"]],
    ["(a{100}){100}", "nested counts multiplied", ["(a{10}){100}"]],
    ["\\p{Letter}+", "\\p{L}", ["\\p{L}+"]],
    ["\\p{Script=Greek}", "characters themselves", ["[\u0370-\u03ff]"]],
    ["[^]", "[\\p{L}\\P{L}]", ["[\\p{L}\\P{L}]"]],
    ["\\cJ", "\\x0a", ["\\x0a"]],
    ["[\\b]", "\\x08", ["[\\x08]"]],
  ])("advises for %s a form that boots on both versions", async (pattern, named, forms) => {
    const [found] = await findingsFor(pattern);
    expect(found?.severity).toBe("error");
    expect(found?.suggestion).toContain(named);
    for (const form of forms) {
      expect(await findingsFor(form)).toEqual([]);
      expect(compilesOnSix(form)).toBe(true);
    }
  });

  it("names a schema with a reference it cannot follow as not judged", async () => {
    const findings = await schemaPatternRule.check(context({ "notes.text": { properties: { a: { $ref: "#text" } } } }));
    expect(findings.map((f) => [f.severity, f.where.path])).toEqual([["warning", "notes.text #/properties/a/$ref"]]);
    expect(findings[0]?.message).toContain("not judged");
    expect(findings[0]?.suggestion).toContain("#/$defs/");
  });

  it("names \\s and \\S as class escapes, not an escaped backslash before an s", () => {
    expect(["\\s", "a[^\\S]", "\\\\\\s"].map(classEscapeIn)).toEqual([true, true, true]);
    expect(["s", "\\\\s", "\\d"].map(classEscapeIn)).toEqual([false, false, false]);
  });
});
