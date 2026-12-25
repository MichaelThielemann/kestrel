import { readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createValidator } from "@michaelthielemann/kestrel-validate-jsonschema/impl";
import type { RuleContext } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { schemaPatternRule } from "./ruleSchemaPattern.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { classEscapeIn, schemaPatterns } from "./schemaPatterns.ts";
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
  return boundaryCast<RuleContext>({ root: dir, scratch: dir, readFile: readFileOrUndefined, answers: new Map(), project: { input, configFile: join(dir, "kestrel.config.ts") } }, "host");
}

describe("validate/schema-pattern", () => {
  it("is a rule of the 7.0 jump and one of the built-in rules", () => {
    expect(schemaPatternRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("validate/schema-pattern");
  });

  it("reports a pattern that does not compile as an error, in an inline schema and in a file", async () => {
    await writeFile(join(dir, "code.json"), JSON.stringify({ type: "object", patternProperties: { "(?!a)": true } }));
    const findings = await schemaPatternRule.check(context({ "notes.code": "./code.json", "notes.text": { type: "string", pattern: "(a)\\1" } }));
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
    expect(findings[0]?.suggestion).toContain("[^\\s\\v\\p{Z}\\x{feff}]");
  });

  it("stays silent for other patterns, a schema file that cannot be read and a project without the module", async () => {
    expect(await schemaPatternRule.check(context({ "notes.text": { type: "string", pattern: "^[a-z]+$" }, "notes.gone": "./gone.json" }))).toEqual([]);
    const without = boundaryCast<RuleContext>({ project: { input: { config: { modules: [] } } } }, "host");
    expect(await schemaPatternRule.check(without)).toEqual([]);
  });
});

describe("what the rule shares with validate-jsonschema", () => {
  const bad = { pattern: "(?=a)" };
  it.each([
    { $defs: { a: bad } },
    { definitions: { b: bad } },
    { properties: { "a/b~": { items: bad } } },
    { items: [bad] },
    { contains: bad },
    { propertyNames: bad },
    { additionalProperties: bad },
    { patternProperties: { "(?=a)": true } },
    { allOf: [{ then: bad }] },
    { prefixItems: [{ else: bad }] },
    { "x-kestrel-filled-unless": bad },
  ])("finds a pattern where the start of the module finds it: %j", async (schema) => {
    const logger = { step() {}, info() {}, error() {} };
    const started = createValidator({ schemas: { "notes.field": schema }, maxDepth: 32, maxNodes: 20_000 }, ".", logger);
    const failure = await started.then(() => "", (err: unknown) => String(err));
    expect(schemaPatterns(schema)).toHaveLength(1);
    expect(failure).toContain(`the pattern at ${schemaPatterns(schema)[0]?.place} does not compile`);
  });

  it("compiles with the same version of the engine", () => {
    const version = (name: string) => boundaryCast<{ dependencies: Record<string, string> }>(JSON.parse(readFileSync(new URL(`../../${name}/package.json`, import.meta.url), "utf8")), "json").dependencies.re2js;
    expect(version("upgrade")).toMatch(/^\d+\.\d+\.\d+$/);
    expect(version("upgrade")).toBe(version("validate-jsonschema"));
  });

  it("names \\s and \\S as class escapes, not an escaped backslash before an s", () => {
    expect(["\\s", "a[^\\S]", "\\\\\\s"].map(classEscapeIn)).toEqual([true, true, true]);
    expect(["s", "\\\\s", "\\d"].map(classEscapeIn)).toEqual([false, false, false]);
  });
});
