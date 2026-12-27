import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { RuleContext } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { schemaMarkRule } from "./ruleSchemaMark.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const VALIDATE = "@michaelthielemann/kestrel-validate-jsonschema";
const REFERENCES = "@michaelthielemann/kestrel-references-default";

let dir: string;
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-schema-mark-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function context(schemas: Record<string, Record<string, unknown>>): RuleContext {
  const modules = Object.entries(schemas).map(([use, own]) => ({ use, config: { schemas: own } }));
  return boundaryCast<RuleContext>(
    {
      root: dir,
      scratch: dir,
      readFile: readFileOrUndefined,
      answers: new Map(),
      project: {
        input: { config: { modules, triggers: [] }, modules: {}, pipelines: [] },
        configFile: join(dir, "kestrel.config.ts"),
      },
    },
    "host",
  );
}

describe("validate/schema-mark", () => {
  it("is a rule of the 7.0 jump and one of the built-in rules", () => {
    expect(schemaMarkRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((rule) => rule.id)).toContain("validate/schema-mark");
  });

  it("reports a mark at a place the start refuses, in an inline schema and in a file, for each module by its own marks", async () => {
    const schema = {
      type: "object",
      if: { required: ["a"] },
      then: { properties: { text: { format: "html" }, page: { "x-kestrel-ref": "pages" } } },
    };
    await writeFile(join(dir, "body.json"), JSON.stringify(schema));
    const findings = await schemaMarkRule.check(
      context({ [VALIDATE]: { "notes.body": schema }, [REFERENCES]: { "notes.body": "./body.json" } }),
    );
    expect(findings.map((found) => [found.severity, found.where.module, found.where.path, found.where.file])).toEqual([
      ["error", VALIDATE, "notes.body #/then/properties/text", join(dir, "kestrel.config.ts")],
      ["error", REFERENCES, "notes.body #/then/properties/page", join(dir, "body.json")],
    ]);
    expect(findings[0]?.message).toBe(
      'notes.body: format: "html" at #/then/properties/text is not read, because nothing looks for it under #/then, so HTML there would be stored as it was sent; from 7.0.0 on the start fails with it',
    );
    expect(findings[0]?.suggestion).toContain("state the mark for the same part of the value");
    expect(findings[0]?.docs).toBe(upgradingDocs("validate-schema-mark"));
    expect(new Set(findings.map((found) => found.id)).size).toBe(2);
  });

  it("stays silent for a mark 7.0 reads, a file that cannot be read and a project without the modules", async () => {
    const read = {
      allOf: [{ properties: { text: { format: "html" } } }],
      if: {},
      then: { "x-kestrel-filled": ["text"] },
    };
    expect(
      await schemaMarkRule.check(context({ [VALIDATE]: { "notes.body": read, "notes.gone": "./gone.json" } })),
    ).toEqual([]);
    expect(await schemaMarkRule.check(context({}))).toEqual([]);
  });
});
