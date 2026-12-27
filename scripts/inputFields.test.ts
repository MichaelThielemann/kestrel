import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { silentLogger, type JsonSchema } from "../packages/core/src/index.ts";
import {
  compareInputFields,
  inputFieldReport,
  InputProbeError,
  type InputFinding,
} from "../packages/contracts/src/testing/inputFields.ts";
import { textOfAtMost } from "../packages/contracts/src/helpers/length-limits.ts";
import { createValidator } from "../packages/validate-jsonschema/impl.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";
import { KNOWN_DIFFERENCES, KNOWN_LIMITS } from "./inputFields/knownDifferences.ts";
import { lengthsNotJudged } from "./inputFields/judgedLengths.ts";
import {
  inputRegister,
  observeFields,
  registerText,
  type InputRegister,
  type RegisterTables,
} from "./inputFields/register.ts";
import { inputSources, undeclaredSteps, type InputSource } from "./inputFields/sources.ts";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const REPORT_DIR = "input-fields-report";
const REPORT = `${REPORT_DIR}/report.txt`;

const STATEMENTS = [
  "Every declared input field is sent the same values, and the fields of one kind are compared by what became of them.",
  "A run without findings does not prove that fields of one kind are treated alike. It covers the declared schemas and the check of the content model.",
  "The modules trim, clean and refuse values behind these, and nothing of that is seen here.",
  "A schema has no way to say that it corrected a value, so a change it makes is a silent one here. Only the checks of the content model and of the JSON fields name theirs.",
  "A group with a single field has nothing to differ from, so nothing is compared there.",
];

interface Run {
  register: InputRegister;
  unplaced: string[];
  unjudged: string[];
  findings: InputFinding[];
  short: string;
  report: string;
}

async function run(): Promise<Run> {
  const sources = await inputSources(root, tempDir("kestrel-input-fields-"));
  try {
    const register = inputRegister(sources.inputs);
    const observations = await observeFields(register);
    const findings = compareInputFields(observations, KNOWN_DIFFERENCES, KNOWN_LIMITS);
    const gaps = [...sources.gaps, ...register.gaps];
    const parts = {
      title: "Input fields",
      statements: STATEMENTS,
      fields: register.fields.map(({ field }) => field),
      observations,
      findings,
      known: KNOWN_DIFFERENCES,
      limits: KNOWN_LIMITS,
      gaps,
    };
    const report = `${inputFieldReport(parts)}\nEvery field and what became of each value:\n${registerText(observations)}`;
    return {
      register,
      unplaced: sources.unplaced,
      unjudged: await lengthsNotJudged(sources.kestrel, register),
      findings,
      short: inputFieldReport(parts, { short: true }),
      report,
    };
  } finally {
    await sources.stop();
  }
}

describe("input fields", { timeout: 60_000 }, () => {
  let first: Run;

  beforeAll(async () => {
    first = await run();
    mkdirSync(join(root, REPORT_DIR), { recursive: true });
    writeFileSync(join(root, REPORT), first.report);
    console.log(`${first.short}\nEverything these numbers count is in ${REPORT}`);
  }, 60_000);

  it("have a kind each, from their declaration or from the table, and the table has no entry nobody needs", () => {
    expect(first.register.withoutKind).toEqual([]);
    expect(first.register.unused).toEqual([]);
  });

  it("leave out no Zod schema and no undeclared body without a word about it", () => {
    expect(first.unplaced).toEqual([]);
  });

  it("are refused by their step above the limit where the declaration leaves the length to it", () => {
    expect(first.unjudged).toEqual([]);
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
    expect(second.short).toBe(first.short);
  });

  it("are reported with what a run without findings does not prove", () => {
    for (const text of [first.report, first.short]) {
      expect(text).toContain("does not prove that fields of one kind are treated alike");
      expect(text).toMatch(/^Compared with nothing: [1-9]\d* of \d+ groups have a single field$/m);
      expect(text).toMatch(/^Not covered: [1-9]/m);
    }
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
  const tables = (kinds: RegisterTables["kinds"], more: Partial<RegisterTables> = {}): RegisterTables => ({
    kinds,
    samples: {},
    leftOut: {},
    ...more,
  });
  const both = tables({ [kept.step]: { "$.label": "one-line text" }, [trimmed.step]: { "$.label": "one-line text" } });

  it("finds a schema that trims beside one that does not, though both declare the same", async () => {
    expect(trimmed.schema).toEqual(kept.schema);

    const findings = compareInputFields(await observeFields(inputRegister([kept, trimmed], both)));

    expect(findings.map(({ problem }) => problem)).toEqual(findings.map(() => "difference"));
    expect(findings.map(({ message }) => message)).toContain(
      'one-line text, probe "outer spaces"\n    changed: trimmed: planted/b trimmed $.label\n    unchanged: planted/a kept $.label',
    );
  });

  it("finds nothing among schemas that do the same", async () => {
    const twin = planted("planted/b trimmed", z.strictObject({ label: z.string() }));
    expect(compareInputFields(await observeFields(inputRegister([kept, twin], both)))).toEqual([]);
  });

  it("names a field without a kind and an entry of the table without a field", () => {
    const register = inputRegister(
      [kept],
      tables(
        { "planted/a gone": { "$.label": "one-line text" } },
        { samples: { "planted/a kept $.gone": "Text" }, leftOut: { "planted/a kept $.away": "$.label" } },
      ),
    );
    expect(register.withoutKind).toEqual(["planted/a kept $.label"]);
    expect(register.unused).toEqual(["planted/a gone $.label", "planted/a kept $.gone", "planted/a kept $.away"]);
  });

  it("names an entry of the table whose field declares its kind", () => {
    const choice = planted("planted/c choice", z.strictObject({ kind: z.enum(["a", "b"]) }));
    expect(inputRegister([choice], tables({ [choice.step]: { "$.kind": "one-line text" } })).unused).toEqual([
      "planted/c choice $.kind",
    ]);
  });

  it("compares the limit a step judges with the one a schema judges, and does not call the longer text accepted", async () => {
    const declared = planted("planted/c declared", z.strictObject({ label: z.string().max(20) }));
    const judging = (limit: number): InputSource => {
      const taking = planted("planted/d judged", z.strictObject({ label: z.string() }));
      return { ...taking, source: "step", schema: { ...taking.schema, properties: { label: textOfAtMost(limit) } } };
    };
    const compared = async (limit: number) => {
      const observations = await observeFields(
        inputRegister(
          [declared, judging(limit)],
          tables({
            [declared.step]: { "$.label": "one-line text" },
            "planted/d judged": { "$.label": "one-line text" },
          }),
        ),
      );
      return {
        findings: compareInputFields(observations, [], []),
        longer: observations.filter(({ probe }) => probe.name === "one over the limit").map(({ outcome }) => outcome),
      };
    };
    expect(await compared(20)).toEqual({
      findings: [],
      longer: ["refused", "not judged: the step judges the length, behind the declaration"],
    });
    expect((await compared(30)).findings.map(({ message }) => message)).toEqual([expect.stringContaining("30")]);
  });

  it("counts a longer text as accepted when a schema names the limit and does not judge it", async () => {
    const annotated = planted(
      "planted/d annotated",
      z.strictObject({ label: z.string().meta({ "x-kestrel-max-length": 20 }) }),
    );
    const observations = await observeFields(
      inputRegister([annotated], tables({ [annotated.step]: { "$.label": "one-line text" } })),
    );
    expect(
      observations.filter(({ probe }) => probe.name === "one over the limit").map(({ outcome }) => outcome),
    ).toEqual(["unchanged"]);
  });

  it("finds a step that declares a limit it does not judge, and an entry of the list no field needs", async () => {
    const sources = await inputSources(root, tempDir("kestrel-input-fields-"));
    try {
      const declaring = (step: string): InputSource => ({
        ...planted(step, z.strictObject({ path: z.string() })),
        source: "step",
        schema: {
          type: "object",
          properties: { path: textOfAtMost(20) },
          required: ["path"],
          additionalProperties: false,
        },
      });
      const register = inputRegister(
        [declaring("media/default media.createFolder"), declaring("planted/e unknown")],
        tables({}),
      );
      expect(
        await lengthsNotJudged(sources.kestrel, register, {
          "planted/e unknown": "planted",
          "planted/f gone": "planted",
        }),
      ).toEqual([
        "media/default media.createFolder $.path takes 21 characters",
        "planted/f gone is listed in NOT_RUN and declares no limit",
      ]);
    } finally {
      await sources.stop();
    }
  });

  it("stops at a check that throws instead of counting it as a refusal", async () => {
    const broken: InputSource = {
      ...kept,
      check: (input) => {
        if (JSON.stringify(input).includes("<b>")) throw new Error("no such table");
        return { value: input };
      },
    };
    const failure = await observeFields(inputRegister([broken], both)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InputProbeError);
    expect(failure).toMatchObject({
      field: "planted/a kept $.label",
      probe: "HTML",
      message: "planted/a kept $.label, HTML: no such table",
    });
  });

  it("stops at an input that is refused before any probe", async () => {
    const closed: InputSource = { ...kept, check: () => ({ refused: true }) };
    await expect(observeFields(inputRegister([closed], both))).rejects.toMatchObject({
      name: "InputProbeError",
      probe: "valid value",
    });
  });

  it("probes a field without the member that has a rule about it, and gives a field the rules its schema names", async () => {
    const inner: JsonSchema = {
      type: "object",
      properties: { text: { type: "string", "x-kestrel-rules": ["noEmptyContent"] }, origin: { type: "string" } },
      additionalProperties: false,
    };
    const seen: unknown[] = [];
    const texts: InputSource = {
      source: "step",
      step: "planted/d texts",
      schema: {
        type: "object",
        properties: { locales: { type: "object", additionalProperties: inner } },
        additionalProperties: false,
      },
      check: (input) => {
        seen.push(input);
        return { value: input };
      },
    };
    const register = inputRegister(
      [texts],
      tables(
        { [texts.step]: { "$.locales.*.text": "one-line text", "$.locales.*.origin": "one-line text" } },
        { leftOut: { [`${texts.step} $.locales.*.text`]: "$.locales.*.origin" } },
      ),
    );
    expect(register.fields.map(({ field }) => field.rules)).toEqual([["noEmptyContent"], undefined]);
    expect(register.unused).toEqual([]);
    await observeFields(register);
    expect(seen[0]).toEqual({ locales: { key: { text: "Text" } } });
    expect(seen.at(-1)).toMatchObject({ locales: { key: { text: "Text" } } });
  });

  it("gives a place behind a condition the kind of its field, and fills a list up to what the condition asks for", async () => {
    const text: JsonSchema = { type: "string", maxLength: 40 };
    const schema: JsonSchema = {
      type: "object",
      properties: {
        title: { ...text, if: { minLength: 1 }, then: { minLength: 1, maxLength: 20 } },
        tags: { type: ["array", "null"], items: text, if: { minItems: 1 }, then: { minItems: 2 } },
      },
      required: ["title"],
      additionalProperties: false,
    };
    const validator = await createValidator(
      { schemas: { "notes.body": schema }, maxDepth: 9, maxNodes: 99 },
      root,
      silentLogger,
    );
    const notes: InputSource = {
      source: "step",
      step: "planted/e notes",
      schema,
      check: (input) => (validator.check("notes.body", input).ok ? { value: input } : { refused: true }),
    };
    const register = inputRegister(
      [notes],
      tables({ [notes.step]: { "$.title": "one-line text", "$.tags[]": "one-line text" } }),
    );
    expect(register).toMatchObject({ withoutKind: [], unused: [] });
    expect(register.fields.map(({ field }) => [field.id, field.kind, field.maxLength])).toEqual([
      ["planted/e notes $.title", "one-line text", 40],
      ["planted/e notes $.title<then>", "one-line text", 20],
      ["planted/e notes $.tags[]", "one-line text", 40],
    ]);
    const observed = await observeFields(register);
    expect(observed.filter(({ probe }) => probe.name === "outer spaces").map(({ outcome }) => outcome)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
  });

  it("names a step that reads the body undeclared and is not listed, and a listed one that no longer does", () => {
    const step = (name: string, reads: string[], more: object = {}) => ({
      step: name,
      description: { effect: "read" as const, summary: "", reads, writes: [], ...more },
    });
    const steps = [
      step("a/b a.known:pages", ["payload.id?"]),
      step("a/b a.new", ["body"]),
      step("a/b a.declared", ["body"], { input: {} }),
      step("a/b a.other", ["params.id"]),
    ];
    const { unplaced, gaps } = undeclaredSteps(steps, { "a/b a.known": "why", "a/b a.gone": "why" });
    expect(unplaced).toEqual([
      "a/b a.gone is listed in STEPS_WITHOUT_INPUT, and no such step reads the body undeclared",
      "a/b a.new reads the body, declares no input and is not listed in STEPS_WITHOUT_INPUT",
    ]);
    expect(gaps).toEqual([{ reason: "Steps that read the body and declare no input: why", items: ["a/b a.known"] }]);
    expect(undeclaredSteps(steps.slice(0, 1), { "a/b a.known": " " }).unplaced).toEqual([
      "a/b a.known is listed in STEPS_WITHOUT_INPUT without a reason",
    ]);
  });
});
