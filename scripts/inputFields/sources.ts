import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { boundaryCast } from "../../packages/core/src/cast.ts";
import { createContext } from "../../packages/core/src/context.ts";
import { isRecord } from "../../packages/core/src/guards.ts";
import {
  boot,
  loadConfig,
  loadModules,
  loadPipelines,
  silentLogger,
  validateSchema,
  type JsonSchema,
  type Kestrel,
  type Logger,
  type StepDescription,
} from "../../packages/core/src/index.ts";
import { PLACEHOLDER_ARG } from "../../packages/core/src/registry.ts";
import { CONTENT, type Content, type FieldDefinition, type FieldType } from "../../packages/contracts/src/content.ts";
import { contentFieldDefinition } from "../../packages/contracts/src/helpers/content-schema.ts";
import { correctTexts } from "../../packages/contracts/src/helpers/corrections.texts.ts";
import { sizeSchema } from "../../packages/images-default/sizes.ts";
import * as transferFormat from "../../packages/transfer-default/format.ts";
import { withComments, withDataIn } from "../exampleData.ts";
import { descriptionOf, packageModules, standaloneSteps } from "../shippedSteps.ts";
import { STEPS_WITHOUT_INPUT, ZOD_PLACES } from "./places.ts";
import { placesOf, zodUses } from "./zodUses.ts";

/** What a check made of a whole input: refused, or the input as it goes on, with `corrected` when the answer of the step names what was changed. */
export type Checked = { refused: true } | { value: unknown; corrected?: boolean };

/** One input a schema describes, with the check that judges it. */
export interface InputSource {
  /** What the report counts its fields under. */
  source: "step" | "content model" | "Zod schema";
  /** The step that takes the input, or the schema that reads a file. The first part of a field's id. */
  step: string;
  schema: JsonSchema;
  check(input: unknown): Checked | Promise<Checked>;
  /** The content field behind a member of the input, where the model has one. */
  contentField?(member: string): FieldDefinition | undefined;
}

export interface Gap {
  reason: string;
  items: string[];
}

/** A gap with one line per module, whose name is the first word of a step's. */
export function gapByModule(reason: string, found: ReadonlyArray<{ step: string; what: readonly string[] }>): Gap {
  const modules = new Map<string, Set<string>>();
  for (const { step, what } of found) {
    const module = step.slice(0, step.indexOf(" "));
    const known = modules.get(module) ?? new Set<string>();
    for (const one of what) known.add(one);
    if (known.size > 0) modules.set(module, known);
  }
  return { reason, items: [...modules].map(([module, all]) => `${module}: ${[...all].sort().join(", ")}`) };
}

const nameOf = (step: string): string => step.slice(step.indexOf(" ") + 1);

export interface Sources {
  /** The example the inputs are read from, for a test that runs its pipelines. */
  kestrel: Kestrel;
  inputs: InputSource[];
  gaps: Gap[];
  /** What the lists of the places no field comes from say otherwise than the code, one line each. */
  unplaced: string[];
  stop(): Promise<void>;
}

const EXTRA_TYPE = "every_type";
const EVERY_FIELD_TYPE: Record<FieldType, Omit<FieldDefinition, "type">> = {
  text: {},
  richtext: {},
  slug: {},
  enum: { options: ["a", "b"] },
  ref: { to: "pages" },
  number: {},
  boolean: {},
  date: {},
  json: {},
};

function everyFieldType(): Record<string, FieldDefinition> {
  const fields: Record<string, FieldDefinition> = {};
  for (const [name, more] of Object.entries(EVERY_FIELD_TYPE)) {
    const type = boundaryCast<FieldType>(name, "host");
    fields[type] = { type, required: true, ...more };
    fields[`${type}_optional`] = { type, ...more };
  }
  return fields;
}

type ExampleConfig = Awaited<ReturnType<typeof loadConfig>>;

function withEveryFieldType(config: ExampleConfig): ExampleConfig {
  const modules = config.modules.map((entry) => {
    if (!entry.use.endsWith("/kestrel-content-default") || !isRecord(entry.config) || !isRecord(entry.config.types))
      return entry;
    return {
      ...entry,
      config: {
        ...entry.config,
        types: { ...entry.config.types, [EXTRA_TYPE]: { kind: "multi", fields: everyFieldType() } },
      },
    };
  });
  return { ...config, modules };
}

async function bootExample(
  root: string,
  data: string,
  logger: Logger,
): Promise<{ kestrel: Kestrel; schemas: Record<string, JsonSchema> }> {
  const example = join(root, "examples", "minimal");
  const config = withEveryFieldType(
    withComments(withDataIn(await loadConfig(join(example, "kestrel.config.ts")), data)),
  );
  const kestrel = await boot({
    config: { ...config, http: null },
    modules: await loadModules(example, config),
    pipelines: await loadPipelines(example, config.pipelinesDir ?? "./pipelines"),
    logger,
    root: example,
  });
  const configured = config.modules
    .map((entry) => entry.config)
    .find((entry) => isRecord(entry) && isRecord(entry.schemas));
  const files = isRecord(configured) && isRecord(configured.schemas) ? configured.schemas : {};
  const schemas = Object.entries(files).map(([target, file]) => [
    target,
    typeof file === "string"
      ? boundaryCast<JsonSchema>(JSON.parse(readFileSync(join(example, file), "utf8")), "json")
      : file,
  ]);
  return { kestrel, schemas: boundaryCast<Record<string, JsonSchema>>(Object.fromEntries(schemas), "json") };
}

const declared =
  (schema: JsonSchema) =>
  (input: unknown): Checked =>
    validateSchema(schema, input).length === 0 ? { value: input } : { refused: true };

function contentInputs(kestrel: Kestrel, content: Content): InputSource[] {
  const inputs: InputSource[] = [];
  for (const [type, { kind, fields }] of Object.entries(content.model().types)) {
    for (const verb of kind === "single" ? ["set"] : ["create", "update"]) {
      const step = kestrel.steps.resolve(`content.${verb}:${type}`);
      const schema = step.description.input;
      if (schema === undefined) throw new Error(`${step.name} declares no input`);
      inputs.push({
        source: "content model",
        step: `content/default ${step.name}`,
        schema,
        contentField: (member) => {
          const raw = Object.hasOwn(fields, member) ? fields[member] : undefined;
          return raw === undefined ? undefined : contentFieldDefinition(raw);
        },
        check: (input) => {
          if ("refused" in declared(schema)(input) || !isRecord(input)) return { refused: true };
          const { locale, ...data } = input;
          const result = content.validate(
            type,
            data,
            verb === "update" ? "update" : "create",
            typeof locale === "string" ? { locale } : {},
          );
          return result.ok
            ? {
                value: { ...result.data, ...(locale === undefined ? {} : { locale }) },
                corrected: correctTexts(data, "").corrected.length > 0,
              }
            : { refused: true };
        },
      });
    }
  }
  return inputs;
}

function fieldSchemaInputs(kestrel: Kestrel, schemas: Record<string, JsonSchema>): InputSource[] {
  return Object.entries(schemas).map(([name, schema]) => {
    const step = kestrel.steps.resolve(`validate.check:${name}`);
    const member = name.slice(name.indexOf(".") + 1);
    return {
      source: "content model",
      step: `validate/jsonschema ${step.name}`,
      schema,
      check: async (input) => {
        const result = await step.fn(
          createContext({ trigger: { kind: "http", name: "input fields" }, body: { [member]: input } }),
        );
        if (result.ok)
          return { value: result.value.payload[member], corrected: result.value.corrections !== undefined };
        if (result.error.code === "VALIDATION") return { refused: true };
        throw new Error(`${step.name}: ${result.error.message}`, { cause: result.error });
      },
    };
  });
}

const EVERY_IMPORT_TYPE = Object.fromEntries(transferFormat.FIELD_TYPES.map((type) => [type, type]));
const importCollection = (kind: "single" | "multi"): transferFormat.CollectionManifest => ({
  kind,
  locales: ["en"],
  fields: EVERY_IMPORT_TYPE,
  count: 1,
});

function readBy(schema: z.ZodType): { json: JsonSchema; parts: Set<unknown> } {
  const parts = new Set<unknown>();
  const json = z.toJSONSchema(schema, { io: "input", override: ({ zodSchema }) => void parts.add(zodSchema) });
  parts.delete(schema);
  return { json: boundaryCast<JsonSchema>(json, "json"), parts };
}

function zodInputs(): InputSource[] {
  const exported = Object.entries(transferFormat).flatMap(([name, value]) =>
    value instanceof z.ZodType ? [{ step: `transfer/default ${name}`, schema: value }] : [],
  );
  const parts = exported.map(({ schema }) => readBy(schema).parts);
  const schemas: Array<{ step: string; schema: z.ZodType }> = [
    ...exported.filter(({ schema }) => !parts.some((own) => own.has(schema))),
    {
      step: "transfer/default contentEntrySchema(multi)",
      schema: transferFormat.contentEntrySchema(importCollection("multi")),
    },
    {
      step: "transfer/default contentEntrySchema(single)",
      schema: transferFormat.contentEntrySchema(importCollection("single")),
    },
    { step: "images/default sizeSchema", schema: sizeSchema },
  ];
  return schemas.map(({ step, schema }) => ({
    source: "Zod schema",
    step,
    schema: readBy(schema).json,
    check: (input) => {
      const parsed = schema.safeParse(input);
      return parsed.success ? { value: parsed.data } : { refused: true };
    },
  }));
}

function packageSources(root: string): Map<string, string> {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "packages/*.ts"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).split("\0");
  return new Map(
    files
      .filter(
        (file) =>
          file !== "" &&
          !file.includes("/__fixtures__/") &&
          !/\.(?:test|fixture)\.ts$/.test(file) &&
          existsSync(join(root, file)),
      )
      .map((file) => [file, readFileSync(join(root, file), "utf8")]),
  );
}

interface DescribedStep {
  step: string;
  description: StepDescription;
}

async function describedSteps(root: string, kestrel: Kestrel): Promise<{ steps: DescribedStep[]; gaps: Gap[] }> {
  const steps = new Map<string, StepDescription>();
  const called = new Set<string>();
  const placeholder: string[] = [];
  for (const pipeline of kestrel.describe().pipelines) {
    for (const { spec, name, module, description } of pipeline.steps) {
      steps.set(`${module} ${spec}`, description);
      called.add(name);
    }
  }
  const unconfigured: string[] = [];
  const without: string[] = [];
  const owners = new Set(kestrel.describe().modules.map((mod) => mod.name));
  const rest = kestrel.steps.list().filter((step) => !called.has(step.name));
  for (const mod of await packageModules()) {
    if (mod.steps === undefined) without.push(mod.name);
    if (owners.has(mod.name)) continue;
    const own = standaloneSteps(mod);
    if (mod.steps !== undefined && own.length === 0)
      throw new Error(`${mod.name} describes no step without a configuration`);
    if (own.length > 0) unconfigured.push(mod.name);
    rest.push(...own);
  }
  for (const step of rest) {
    const name = `${step.owner} ${step.name}${step.factory ? `:${PLACEHOLDER_ARG}` : ""}`;
    steps.set(name, descriptionOf(step));
    if (step.factory) placeholder.push(name);
  }
  return {
    steps: [...steps].map(([step, description]) => ({ step, description })),
    gaps: [
      {
        reason:
          "Modules the example does not configure: their steps are read as they describe themselves without a configuration",
        items: unconfigured,
      },
      { reason: "Modules without a step", items: without },
      gapByModule(
        "Steps with an argument that no pipeline of the example calls: what their input owes to the argument is missing",
        placeholder.map((step) => ({ step, what: [nameOf(step)] })),
      ),
    ],
  };
}

function stepGaps(steps: readonly DescribedStep[]): Gap[] {
  const gap = (reason: string, whatOf: (step: string, description: StepDescription) => readonly string[]): Gap =>
    gapByModule(
      reason,
      steps.map(({ step, description }) => ({ step, what: whatOf(step, description) })),
    );
  return [
    gap("Query parameters", (_step, { query }) => Object.keys(query ?? {})),
    gap("Path parameters", (_step, description) => reads(description, "params")),
    gap("Uploaded files", (step, { multipart }) => (multipart === true ? [nameOf(step)] : [])),
  ];
}

const reads = (description: StepDescription, member: string): string[] =>
  description.reads
    .map((path) => path.replace(/\?$/, ""))
    .filter((path) => path === member || path.startsWith(`${member}.`));

/** Compares the steps that read the body and declare no input with the listed ones. */
export function undeclaredSteps(
  steps: ReadonlyArray<{ step: string; description: StepDescription }>,
  known: Readonly<Record<string, string>>,
): { unplaced: string[]; gaps: Gap[] } {
  const found = new Set(
    steps
      .filter(
        ({ description }) =>
          description.input === undefined &&
          [...reads(description, "body"), ...reads(description, "payload")].length > 0,
      )
      .map(({ step }) => step.replace(/^(\S+ [^:]+):.*$/, "$1")),
  );
  const byReason = new Map<string, string[]>();
  for (const [step, reason] of Object.entries(known))
    if (found.has(step)) byReason.set(reason, [...(byReason.get(reason) ?? []), step]);
  return {
    unplaced: [
      ...[...found]
        .filter((step) => !Object.hasOwn(known, step))
        .map((step) => `${step} reads the body, declares no input and is not listed in STEPS_WITHOUT_INPUT`),
      ...Object.keys(known)
        .filter((step) => !found.has(step))
        .map((step) => `${step} is listed in STEPS_WITHOUT_INPUT, and no such step reads the body undeclared`),
      ...Object.entries(known)
        .filter(([, reason]) => reason.trim() === "")
        .map(([step]) => `${step} is listed in STEPS_WITHOUT_INPUT without a reason`),
    ].sort(),
    gaps: [...byReason].map(([reason, items]) => ({
      reason: `Steps that read the body and declare no input: ${reason}`,
      items,
    })),
  };
}

/**
 * Every input of the repository a schema describes, and what no schema reaches. A step the example calls is read as its
 * pipelines call it, any other as it describes itself without a configuration. The example gets one more content type
 * that has every field type, required and optional. A Zod schema that is part of another one is read there only.
 */
export async function inputSources(root: string, data: string, logger: Logger = silentLogger): Promise<Sources> {
  const { kestrel, schemas } = await bootExample(root, data, logger);
  const { steps, gaps } = await describedSteps(root, kestrel);
  const content = [...contentInputs(kestrel, kestrel.contracts.get(CONTENT)), ...fieldSchemaInputs(kestrel, schemas)];
  const judged = new Set(content.map(({ step }) => step));
  const declaredInputs = steps.flatMap(({ step, description }): InputSource[] =>
    description.input === undefined || judged.has(step)
      ? []
      : [{ source: "step", step, schema: description.input, check: declared(description.input) }],
  );
  const inputs = [...declaredInputs, ...content, ...zodInputs()];
  const undeclared = undeclaredSteps(steps, STEPS_WITHOUT_INPUT);
  const zod = placesOf(zodUses(packageSources(root)), ZOD_PLACES, new Set(inputs.map(({ step }) => step)));
  return {
    kestrel,
    inputs,
    unplaced: [
      ...undeclared.unplaced,
      ...zod.unlisted.map((id) => `${id} is not listed in ZOD_PLACES`),
      ...zod.unused.map((id) => `${id} is listed in ZOD_PLACES, and the code has nothing like it`),
      ...zod.empty.map((id) => `${id} is listed in ZOD_PLACES with neither an input that reads it nor a reason`),
      ...zod.notRead.map((id) => `${id} is no input of the register, though ZOD_PLACES says so`),
    ],
    gaps: [
      ...gaps,
      ...stepGaps(steps),
      ...undeclared.gaps,
      ...zod.gaps,
      {
        reason: "Input no step takes",
        items: ["accounts and settings in the configuration of a module", "arguments of the command line tools"],
      },
    ],
    stop: async () => {
      await kestrel.stop();
    },
  };
}
