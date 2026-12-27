import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { prepareRecord } from "./evaluated.ts";
import { createValidator } from "./impl.ts";
import module, { configSchema } from "./module.ts";

type Schema = Record<string, unknown>;

const TEXT = { type: "string" };
const NAMED = { type: "object", patternProperties: { "^x-": TEXT } };
const TITLED = { required: ["title"], properties: { title: TEXT } };
const OPEN = { required: ["title"], additionalProperties: true };
const PLAIN = { required: ["x-code"] };

const BRANCHES: Readonly<Record<string, Schema>> = {
  then: { if: { required: ["title"] }, then: TITLED },
  else: { if: { required: ["x-code"] }, else: TITLED },
  anyOf: { anyOf: [TITLED, PLAIN] },
  oneOf: { oneOf: [TITLED, PLAIN] },
  dependentSchemas: { dependentSchemas: { title: TITLED } },
  "then that takes every property": { if: { required: ["title"] }, then: OPEN },
  "anyOf with a branch that takes every property": { anyOf: [OPEN, PLAIN] },
};
const SKIPS = { "x-code": "a", "x-note": "b" };
const TAKES = { title: "a", "x-note": "b" };

const validatorFor = (schema: Schema) =>
  createValidator(configSchema.parse({ schemas: { "docs.field": schema } }), process.cwd(), silentLogger);
const problemsOf = async (schema: Schema, value: unknown): Promise<string[]> =>
  (await validatorFor(schema)).check("docs.field", value).problems.map(({ path, message }) => `${path} ${message}`);

describe("a schema with patternProperties beside a branch that need not apply", () => {
  it.each(Object.entries(BRANCHES))("judges a value with and without the branch: %s", async (_name, branch) => {
    const schema = { ...NAMED, ...branch };
    expect(await problemsOf(schema, SKIPS)).toEqual([]);
    expect(await problemsOf(schema, TAKES)).toEqual([]);
    expect(await problemsOf(schema, { ...SKIPS, "x-note": 1 })).toEqual(["/x-note must be string"]);
    expect(await problemsOf(schema, { ...TAKES, "x-note": 1 })).toEqual(["/x-note must be string"]);
  });

  it.each(Object.entries(BRANCHES))("judges it by unevaluatedProperties as well: %s", async (name, branch) => {
    const schema = { ...NAMED, ...branch, unevaluatedProperties: false };
    const refused = ["/ must NOT have unevaluated properties"];
    expect(await problemsOf(schema, SKIPS)).toEqual([]);
    expect(await problemsOf(schema, TAKES)).toEqual([]);
    expect(await problemsOf(schema, { ...SKIPS, other: "c" })).toEqual(refused);
    expect(await problemsOf(schema, { ...TAKES, other: "c" })).toEqual(
      name.endsWith("takes every property") ? [] : refused,
    );
  });

  it("judges a list by unevaluatedItems", async () => {
    const schema = { type: "array", prefixItems: [{ ...NAMED, ...BRANCHES.then }], unevaluatedItems: false };
    expect(await problemsOf(schema, [SKIPS])).toEqual([]);
    expect(await problemsOf(schema, [SKIPS, SKIPS])).toEqual(["/ must NOT have more than 1 items"]);
  });

  it("takes a property that is only named like the keyword", async () => {
    const schema = { ...NAMED, ...BRANCHES.then, properties: { unevaluatedProperties: TEXT } };
    expect(await problemsOf(schema, { ...SKIPS, unevaluatedProperties: "c" })).toEqual([]);
  });

  it.each([
    ["without unevaluatedProperties", {}],
    ["with unevaluatedProperties", { unevaluatedProperties: false }],
  ])("lets the check of a save and of a restore pass, and name a wrong value: %s", async (_name, more) => {
    const instance = await validatorFor({ ...NAMED, ...BRANCHES.then, ...more });
    for (const step of ["validate.check:docs.field", "validate.check:docs.field?origin=trash"]) {
      const saved = (field: unknown) =>
        runPipeline(
          definePipeline({ name: "save", steps: [step] }),
          { body: { field }, payload: { field } },
          { modules: [{ module, instance }] },
        );
      expect(await saved(SKIPS), step).toMatchObject({ status: 200 });
      expect(await saved({ ...SKIPS, "x-note": 1 }), step).toMatchObject({
        status: 400,
        details: { problems: [{ path: "/x-note" }] },
      });
    }
  });
});

describe("the patternProperties of its own", () => {
  const plain = (schema: Schema, allErrors: boolean): ValidateFunction =>
    new Ajv2020({ allErrors, strict: false }).compile(schema);
  const prepared = (schema: Schema, allErrors: boolean): ValidateFunction => {
    const ajv = new Ajv2020({ allErrors, strict: false });
    prepareRecord(ajv, schema);
    return ajv.compile(schema);
  };
  const outcome = (validate: ValidateFunction, value: unknown): unknown => ({
    valid: validate(value),
    errors: validate.errors?.map(({ instancePath, schemaPath, message, params }) => [
      instancePath,
      schemaPath,
      message,
      params,
    ]),
  });

  it("is needed: ajv alone still throws for a valid value, and it can go once this no longer holds", () => {
    expect(() => plain({ ...NAMED, ...BRANCHES.then, unevaluatedProperties: false }, true)(SKIPS)).toThrow(TypeError);
    expect(() => plain({ ...NAMED, ...BRANCHES.then }, true)(SKIPS)).toThrow(TypeError);
  });

  it("refuses with the same errors in the same order as that of ajv where ajv does not throw", () => {
    const patterns = { "^x-": TEXT, note$: { type: "string", minLength: 2 } };
    const schemas: Schema[] = [
      { patternProperties: patterns, unevaluatedProperties: false },
      {
        properties: { title: TEXT },
        patternProperties: patterns,
        dependentSchemas: { title: { required: ["x-code"], properties: { more: TEXT } } },
        unevaluatedProperties: { type: "number" },
      },
      {
        allOf: [{ patternProperties: patterns }, { properties: { title: TEXT } }],
        patternProperties: { "^y-": TEXT },
        unevaluatedProperties: false,
      },
      {
        $defs: { named: { patternProperties: patterns } },
        $ref: "#/$defs/named",
        properties: { in: { $ref: "#/$defs/named", unevaluatedProperties: false } },
        unevaluatedProperties: false,
      },
      {
        additionalProperties: { type: "number" },
        patternProperties: patterns,
        properties: { in: { type: "array", items: { patternProperties: patterns }, unevaluatedItems: false } },
      },
    ];
    const values = [
      {},
      null,
      [],
      SKIPS,
      TAKES,
      { "x-note": "" },
      { "x-code": 1, "x-note": 2, title: 3, other: "c" },
      { title: "a", more: 1, "y-a": 1 },
      { in: { "x-note": 1, other: "c" } },
      { in: [{ "x-note": 1 }, SKIPS] },
    ];
    for (const schema of schemas)
      for (const allErrors of [true, false])
        for (const value of values)
          expect(outcome(prepared(schema, allErrors), value), JSON.stringify([schema, value])).toEqual(
            outcome(plain(schema, allErrors), value),
          );
  });
});
