import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { JsonSchema } from "../packages/core/src/index.ts";
import { compareInputFields, inputFieldReport, InputProbeError, type InputFinding } from "../packages/contracts/src/testing/inputFields.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";
import type { FIELD_KINDS } from "./inputFields/kinds.ts";
import { KNOWN_DIFFERENCES } from "./inputFields/knownDifferences.ts";
import { inputRegister, observeFields, registerText, type InputRegister } from "./inputFields/register.ts";
import { inputSources, type InputSource } from "./inputFields/sources.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FULL_REPORT = join("node_modules", ".cache", "kestrel-input-fields.txt");

const STATEMENTS = [
  "Every declared input field is sent the same values, and the fields of one kind are compared by what became of them.",
  "A run without findings does not prove that fields of one kind are treated alike. It covers the declared schemas and the check of the content model.",
  "The modules trim, clean and refuse values behind these, and nothing of that is seen here.",
  "A schema has no way to say that it corrected a value, so every change found here is a silent one.",
];

interface Run {
  register: InputRegister;
  findings: InputFinding[];
  report: string;
  observed: string;
}

async function run(): Promise<Run> {
  const sources = await inputSources(root, tempDir("kestrel-input-fields-"));
  try {
    const register = inputRegister(sources.inputs);
    const observations = await observeFields(register);
    const findings = compareInputFields(observations, KNOWN_DIFFERENCES);
    const report = inputFieldReport({ title: "Input fields", statements: STATEMENTS, fields: register.fields.map(({ field }) => field), findings, known: KNOWN_DIFFERENCES, gaps: [...sources.gaps, ...register.gaps] });
    return { register, findings, report, observed: registerText(observations) };
  } finally {
    await sources.stop();
  }
}

describe("input fields", { timeout: 60_000 }, () => {
  let first: Run;

  beforeAll(async () => {
    first = await run();
    mkdirSync(dirname(join(root, FULL_REPORT)), { recursive: true });
    writeFileSync(join(root, FULL_REPORT), `${first.report}\nEvery field and what became of each value:\n${first.observed}`);
  }, 60_000);

  afterAll(() => {
    console.log(`${first.report.split("\nKnown differences:")[0]}\n\nThe known differences, what is not covered and every field are in ${FULL_REPORT}`);
  });

  it("have a kind each, from their declaration or from the table, and the table has no entry nobody needs", () => {
    expect(first.register.withoutKind).toEqual([]);
    expect(first.register.unused).toEqual([]);
  });

  it("answer the same values alike within their kind, apart from the known differences", () => {
    expect(first.findings.map(({ problem, message }) => `${problem}: ${message}`)).toEqual([]);
  });

  it("come from all three kinds of source", () => {
    const sources = new Set(first.register.fields.map(({ field }) => field.source));
    expect([...sources].sort()).toEqual(["Zod schema", "content model", "step"]);
  });

  it("give the same report byte for byte in a second run", async () => {
    const second = await run();
    expect(second.report).toBe(first.report);
    expect(second.observed).toBe(first.observed);
  });

  it("are reported with what a run without findings does not prove", () => {
    expect(first.report).toContain("does not prove that fields of one kind are treated alike");
  });
});

function planted(step: string, schema: z.ZodType): InputSource {
  return {
    source: "Zod schema",
    step,
    schema: boundaryCast<JsonSchema>(z.toJSONSchema(schema, { io: "input" }), "json"),
    check: (input) => {
      const parsed = schema.safeParse(input);
      return parsed.success ? { value: parsed.data } : { refused: true };
    },
  };
}

describe("the register of input fields", () => {
  const kept = planted("planted/a kept", z.strictObject({ label: z.string() }));
  const trimmed = planted("planted/b trimmed", z.strictObject({ label: z.string().trim() }));
  const kinds: typeof FIELD_KINDS = { [kept.step]: { "$.label": "one-line text" }, [trimmed.step]: { "$.label": "one-line text" } };

  it("finds a schema that trims beside one that does not, though both declare the same", async () => {
    expect(trimmed.schema).toEqual(kept.schema);

    const findings = compareInputFields(await observeFields(inputRegister([kept, trimmed], kinds, {})));

    expect(findings.map(({ problem }) => problem)).toEqual(findings.map(() => "difference"));
    expect(findings.map(({ message }) => message)).toContain('one-line text, probe "outer spaces"\n    changed: trimmed: planted/b trimmed $.label\n    unchanged: planted/a kept $.label');
  });

  it("finds nothing among schemas that do the same", async () => {
    const twin = planted("planted/b trimmed", z.strictObject({ label: z.string() }));
    expect(compareInputFields(await observeFields(inputRegister([kept, twin], kinds, {})))).toEqual([]);
  });

  it("names a field without a kind and an entry of the table without a field", () => {
    const register = inputRegister([kept], { "planted/a gone": { "$.label": "one-line text" } }, { "planted/a kept $.gone": "Text" });
    expect(register.withoutKind).toEqual(["planted/a kept $.label"]);
    expect(register.unused).toEqual(["planted/a gone $.label", "planted/a kept $.gone"]);
  });

  it("names an entry of the table whose field declares its kind", () => {
    const choice = planted("planted/c choice", z.strictObject({ kind: z.enum(["a", "b"]) }));
    expect(inputRegister([choice], { [choice.step]: { "$.kind": "one-line text" } }, {}).unused).toEqual(["planted/c choice $.kind"]);
  });

  it("stops at a check that throws instead of counting it as a refusal", async () => {
    const broken: InputSource = {
      ...kept,
      check: (input) => {
        if (JSON.stringify(input).includes("<b>")) throw new Error("no such table");
        return { value: input };
      },
    };
    const failure = await observeFields(inputRegister([broken], kinds, {})).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InputProbeError);
    expect(failure).toMatchObject({ field: "planted/a kept $.label", probe: "HTML", message: "planted/a kept $.label, HTML: no such table" });
  });

  it("stops at an input that is refused before any probe", async () => {
    const closed: InputSource = { ...kept, check: () => ({ refused: true }) };
    await expect(observeFields(inputRegister([closed], kinds, {}))).rejects.toMatchObject({ name: "InputProbeError", probe: "valid value" });
  });
});
