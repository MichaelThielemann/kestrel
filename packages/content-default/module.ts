import { z } from "zod";
import {
  CONTENT,
  type ContentModel,
  type FieldDefinition,
  type FieldType,
} from "@michaelthielemann/kestrel-contracts/content";
import { CONTENT_LOCALES } from "@michaelthielemann/kestrel-contracts/content-locales";
import {
  conditionsOfManifest,
  emptyTextConditions,
} from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import { narrowListTranslations, publishedLocale } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import {
  correctedOutput,
  NOTES_CORRECTIONS,
  unmergedCorrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import {
  deletePipelineSteps,
  STARTS_TRANSLATION,
  TRANSLATION_REFUSALS_SCHEMA,
  unstartedTranslationAnswers,
  type DeletePipelineRuns,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import {
  contentFieldDefinition,
  documentSchema,
  fieldSchema,
} from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { COMPLETENESS, type Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import "@michaelthielemann/kestrel-contracts/transferContext";
import "@michaelthielemann/kestrel-contracts/authn";
import "@michaelthielemann/kestrel-contracts/searchedFields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { WITHHELD_NOTICE } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { createContentDefault, LOCALE_CODE, SYSTEM_FIELDS, type ContentDefault } from "./impl.ts";
import { expectStep } from "./expect.step.ts";
import { DROP_UNDECLARED } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { withDropped } from "./undeclared.guard.ts";
import { dropUndeclaredStep, dropUndeclaredTexts } from "./undeclared.step.ts";
import { planCompleteStep } from "./complete.plan.ts";
import { completeStep, completeTexts, INCOMPLETE_OUTPUT, LEFT_ANSWER } from "./complete.step.ts";
import { checkCompleteWiring } from "./complete.wiring.ts";
import { refusesEmpty, type Presence } from "./modelRules.ts";
import { createArgument, EXPECTED, expectArgument, planArgument, writeArgument } from "./writeArguments.ts";
import { checkRestoreWiring } from "./trash.restore.ts";
import { expectedOf, idsOf, listOptions, localeOf } from "./request.ts";
import { createStep, createWithIdStep, planImportStep, setStep, updateStep, validateStep } from "./write.steps.ts";
import { assertNoFallbackWithFilter, emptyDocument } from "./stepDefaults.ts";
import {
  TRANSLATION_REFUSALS_STEP,
  translationRefusalsArgument,
  translationRefusalsStep,
} from "./translationRefusals.ts";
import { acknowledgementProblems, acknowledgementShape } from "./model.ts";
import { indexConfigProblems } from "./indexes.ts";
import { CONTENT_INSTANCE_STATE } from "./instanceState.ts";
import { createSettling, type Settling } from "./storage.ts";
import {
  assertSortableFields,
  filterNames,
  filterQuery,
  filterSpec,
  readFilter,
  sortValues,
  type FilterSpec,
} from "./list-filter.ts";
import { MODEL_SCHEMA, STATE_SCHEMA } from "./answerSchemas.ts";
import { conditionFindings } from "./emptyTextForms.ts";
import { emptyTextsOf } from "./emptyTexts.ts";
import { checkLiveWhenWiring, liveWhenConfigProblems, type LiveWhenConfig } from "./live-when.ts";
import { CANNOT_RETURN, OMIT_FIELDS_QUERY, OMITS_KEPT } from "./trash.omit.ts";
import {
  PURGE_INPUT,
  IDS_REFUSAL,
  ITEM_SCHEMA,
  PURGED_SCHEMA,
  SELECTION_SCHEMA,
  trashStep,
  trashTranslationStep,
  listTrashStep,
  loadTrashStep,
  dropTrashStep,
  anonymizeTrashActorStep,
  selectTrashStep,
  selectAllTrashStep,
  selectExpiredTrashStep,
  purgeTrashStep,
} from "./trash.steps.ts";
import { requireRestorableStep } from "./trash.restorable.steps.ts";
export { CONTENT_REASONS, type ContentReason } from "./reasons.ts";
export { CONTENT_INSTANCE_STATE } from "./instanceState.ts";

const LOCALE_ISSUE = {
  error: (issue: { input?: unknown }) =>
    `locale "${String(issue.input)}" is no valid code: a code may only contain letters, digits, "_" and "-"`,
};

const fieldType = z.enum(["text", "richtext", "number", "boolean", "date", "slug", "json", "enum", "ref"]);
const field = z.union([
  fieldType,
  z
    .object({
      type: fieldType,
      required: z.boolean().optional(),
      unique: z.boolean().optional(),
      localized: z.boolean().optional(),
      options: z.array(z.string().min(1)).optional(),
      to: z.string().min(1).optional(),
    })
    .strict(),
]);

export const configSchema = z
  .object({
    types: z
      .record(
        z.string(),
        z
          .object({
            kind: z.enum(["single", "multi"]),
            fields: z.record(z.string(), field).meta({ keys: "names" }),
            completeWhen: z
              .object({ field: z.string().min(1), equals: z.string().min(1) })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .meta({ keys: "names" }),
    locales: z.array(z.string().regex(LOCALE_CODE, LOCALE_ISSUE)).optional(),
    defaultLocale: z.string().regex(LOCALE_CODE, LOCALE_ISSUE).optional(),
    maxLimit: z.number().int().min(1).default(200),
    defaultLimit: z.number().int().min(1).optional(),
    rejectNullRequired: z.boolean().default(true),
    indexes: z.record(z.string(), z.array(z.array(z.string().min(1)).min(1))).default({}),
    liveWhen: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
    trashRetentionDays: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "How many days content.trash and content.trashTranslation keep what they take out of a document before content.selectExpiredTrash selects it for content.purgeTrash; without it the module has no trash and those steps refuse to boot",
      ),
    trashRecordsActor: z
      .boolean()
      .default(false)
      .describe(
        "Whether the trash records who deleted an entry, as its id and username; off by default, so a trash entry names no one. Needs trashRetentionDays",
      ),
    unfilteredPipelines: z.record(z.string(), z.array(z.string().min(1))).default({}),
    ...acknowledgementShape,
  })
  .strict()
  .refine((config) => config.defaultLimit === undefined || config.defaultLimit <= config.maxLimit, {
    message: "defaultLimit must not exceed maxLimit",
    path: ["defaultLimit"],
  })
  .refine((config) => !config.trashRecordsActor || config.trashRetentionDays !== undefined, {
    message: "trashRecordsActor needs trashRetentionDays",
    path: ["trashRecordsActor"],
  })
  .superRefine((config, ctx) => {
    const model: ContentModel = {
      types: boundaryCast<ContentModel["types"]>(config.types, "host"),
      ...(config.locales === undefined ? {} : { locales: config.locales }),
    };
    for (const problem of [
      ...liveWhenConfigProblems(model, config),
      ...indexConfigProblems(model, config.indexes),
      ...acknowledgementProblems(model, config),
    ])
      ctx.addIssue({ code: "custom", path: problem.path, message: problem.message });
  });

type ContentInstance = ContentDefault & {
  logger: Logger;
  settling: Settling;
  maxLimit: number;
  defaultLimit: number;
  rejectNullRequired: boolean;
  liveWhen: LiveWhenConfig;
  completeness?: Completeness;
  deletePipelineRuns?: DeletePipelineRuns;
};

function argumentProblems(model: ContentModel, type: string, raw: Record<string, string>, verb: string): string[] {
  const definition = Object.hasOwn(model.types, type) ? model.types[type] : undefined;
  if (definition === undefined) return [`the content model has no type "${type}"`];
  const problems: string[] = [];
  for (const [field, value] of Object.entries(raw)) {
    if (
      field === "fallback" ||
      SYSTEM_FIELDS.has(field) ||
      (verb === "list" && (field === SORTABLE || field === FILTER))
    )
      continue;
    const declared = Object.hasOwn(definition.fields, field) ? definition.fields[field] : undefined;
    if (declared === undefined) problems.push(`"${type}" has no field "${field}"`);
    else if (typeof declared !== "string" && declared.type === "enum" && !(declared.options ?? []).includes(value))
      problems.push(`"${type}.${field}" has no option "${value}" (${(declared.options ?? []).join(", ")})`);
  }
  return problems;
}

const FILTERED = new Set(["get", "list"]);
const GUARDED = new Set(["set", "update", "removeTranslation", "markTranslationCurrent"]);
const WITH_ORIGIN = new Set(["createWithId", "planImport"]);

const SORTABLE = "sortable";
const FILTER = "filter";

interface ListArgument {
  type: string;
  fixed: Record<string, unknown>;
  sortable?: string[];
  filterable?: string[];
}

function listArgument(arg: string): ListArgument {
  const { target, fixed, raw } = parseStepArgument(arg);
  const { [SORTABLE]: _sortable, [FILTER]: _filter, ...rest } = fixed;
  void _sortable;
  void _filter;
  const list: ListArgument = { type: target, fixed: rest };
  if (Object.hasOwn(raw, SORTABLE))
    list.sortable = [
      ...new Set(
        (raw[SORTABLE] ?? "")
          .split(",")
          .map((f) => f.trim())
          .filter((f) => f !== ""),
      ),
    ];
  if (Object.hasOwn(raw, FILTER)) list.filterable = filterNames(raw[FILTER] ?? "");
  return list;
}

function listFilterSpec(model: ContentModel, arg: string): FilterSpec | undefined {
  const { type, fixed, filterable } = listArgument(arg);
  return filterable === undefined
    ? undefined
    : filterSpec(model, `content.list:${arg}`, type, filterable, Object.keys(fixed));
}

function checked<S>(content: ContentInstance, verb: string, build: (arg: string) => S): (arg: string) => S {
  return (arg: string) => {
    const { target, raw } = FILTERED.has(verb)
      ? parseStepArgument(arg)
      : GUARDED.has(verb)
        ? { target: writeArgument(verb, arg).type, raw: {} }
        : { target: WITH_ORIGIN.has(verb) ? parseStepArgument(arg).target : arg, raw: {} };
    const problems = argumentProblems(content.model(), target, raw, verb);
    if (problems.length > 0)
      throw new KestrelBootError("content/default", `content.${verb}:${arg}: ${problems.join("; ")}`, "step-argument");
    return build(arg);
  };
}

const UNDECLARED =
  "; or the write would delete parts of the stored document that the site no longer declares, which `dropUndeclared` with that number allows (`details.reason` `undeclared`, with `places`, `total` and, for the blocks that visitors then see, `unhidden`)";
const LOSES_KEPT = ", or the write would delete content in one that the site no longer declares (`kept-undeclared`)";
const MAX_STATE_IDS = 200;
const WRITES = ["result", "payload?", NOTES_CORRECTIONS];
const KEPT = "keptFields";
const SENDS_KEPT =
  "; or, by `details.reason`, the request sends a field its caller must not change (`kept-field`, named in `details.fields`), a required one of these is empty (`kept-required`) or refused (`kept-invalid`)";

function assertTranslatable(content: ContentInstance, step: string, type: string): void {
  const model = content.model();
  const fields = Object.hasOwn(model.types, type) ? Object.values(model.types[type]?.fields ?? {}) : [];
  if ((model.locales ?? []).length === 0 || !fields.some((raw) => contentFieldDefinition(raw).localized === true))
    throw new KestrelBootError(
      "content/default",
      `${step}: "${type}" has no localized field, so it has no translation state`,
      "step-argument",
    );
}

function describeContent(content: ContentInstance) {
  const model = content.model();
  const docSchema = (type: string): JsonSchema => documentSchema(model, type);
  const answerSchema = (type: string): JsonSchema => correctedOutput(docSchema(type));
  const restoredSchema = (type: string): JsonSchema => {
    const fields = Object.fromEntries(
      Object.entries(model.types[type]?.fields ?? {}).map(([name, raw]) => [
        name,
        contentFieldDefinition(raw).type === "enum" ? { ...contentFieldDefinition(raw), type: "text" as const } : raw,
      ]),
    );
    return correctedOutput(
      documentSchema(
        { ...model, types: { ...model.types, [type]: { kind: "multi", ...model.types[type], fields } } },
        type,
      ),
    );
  };
  const writeSchema = (type: string, presence: Presence, stored = presence === "restore"): JsonSchema => {
    const fields = model.types[type]?.fields ?? {};
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [name, raw] of Object.entries(fields)) {
      const def = contentFieldDefinition(raw);
      properties[name] = writtenSchema(
        stored && def.type === "enum" ? "text" : raw,
        !refusesEmpty(def, null, presence, content.rejectNullRequired),
      );
      if (refusesEmpty(def, undefined, presence, content.rejectNullRequired)) required.push(name);
    }
    if (model.locales) properties.locale = { type: "string", enum: model.locales };
    const schema: JsonSchema = { type: "object", properties, additionalProperties: false };
    if (required.length > 0) schema.required = required;
    return schema;
  };
  const localeQuery = (): Record<string, JsonSchema> =>
    model.locales ? { locale: { type: "string", enum: model.locales } } : {};
  const writeQuery = (never = ""): Record<string, JsonSchema> => ({
    ...localeQuery(),
    expectedUpdatedAt: {
      type: "integer",
      minimum: 0,
      description: `updatedAt of the document as last read${never}; a different stored value answers 409`,
    },
  });
  const saveQuery = (never = ""): Record<string, JsonSchema> => ({
    ...writeQuery(never),
    [DROP_UNDECLARED]: {
      type: "integer",
      minimum: 0,
      description:
        "how many parts of the stored document that the site no longer declares the write may delete, as details.total of the refusal named it; another number answers 409 again",
    },
  });
  const savedSchema = (type: string): JsonSchema => withDropped(answerSchema(type));
  const requiredQuery = (verb: string, arg: string): string[] | undefined =>
    writeArgument(verb, arg).required ? [EXPECTED] : undefined;
  const missing = (verb: string, arg: string): string =>
    writeArgument(verb, arg).required ? `, missing ${EXPECTED}` : "";
  const STALE = 'expectedUpdatedAt is stale (details.reason "stale", details.updatedAt)';
  const pageSchema = (type: string): JsonSchema => ({
    type: "object",
    properties: { items: { type: "array", items: docSchema(type) }, total: { type: "number" } },
    required: ["items", "total"],
  });
  const typeOf = (arg: string): string => parseStepArgument(arg).target;
  const sortQuery = (arg: string): JsonSchema => {
    const { sortable } = listArgument(arg);
    const base: JsonSchema = { type: "string", description: "field name, prefix - for descending" };
    return sortable === undefined ? base : { ...base, enum: sortValues(sortable) };
  };
  const filterQueryOf = (arg: string): Record<string, JsonSchema> => {
    const spec = listFilterSpec(model, arg);
    return spec === undefined ? {} : filterQuery(spec);
  };
  const canMiss = (arg: string): boolean => {
    const { target: type, fixed } = parseStepArgument(arg);
    const { fallback: _fallback, ...filter } = fixed;
    void _fallback;
    return model.types[type]?.kind !== "single" || Object.keys(filter).length > 0;
  };
  const getOutput = (arg: string): JsonSchema => {
    const stored = docSchema(typeOf(arg));
    if (canMiss(arg)) return stored;
    const properties = isRecord(stored.properties) ? { ...stored.properties } : {};
    const absent = "absent while the single was never stored; its fields are null then";
    for (const key of ["id", "createdAt", "updatedAt"]) {
      const sub = properties[key];
      if (isRecord(sub)) properties[key] = { ...sub, description: absent };
    }
    return { ...stored, properties, required: [] };
  };
  const getErrors = (arg: string): Record<number, string> => {
    const errors: Record<number, string> = { 400: "unknown locale" };
    if (canMiss(arg)) errors[404] = "not found";
    return errors;
  };

  return {
    validate: (arg: string) => ({
      effect: "none" as const,
      summary: `Validate a ${typeOf(arg)} payload`,
      reads: [],
      writes: [],
      input: writeSchema(typeOf(arg), "create"),
      requiredUnless: KEPT,
      query: localeQuery(),
      errors: { 400: `validation failed${SENDS_KEPT}` },
      atomicSafe: true,
    }),
    create: (arg: string) => ({
      effect: "write" as const,
      summary: `Create a ${typeOf(arg)}`,
      reads: [],
      writes: WRITES,
      input: writeSchema(typeOf(arg), "create"),
      requiredUnless: KEPT,
      query: localeQuery(),
      output: answerSchema(typeOf(arg)),
      errors: { 400: `validation failed${SENDS_KEPT}`, 409: "a document with that id already exists" },
      atomicSafe: true,
    }),
    createWithId: (arg: string) =>
      createArgument(arg).origin === "trash"
        ? {
            effect: "write" as const,
            summary: `Store the deleted ${typeOf(arg)} of the trash entry params.entry again under its id; a required field may be empty, everything else is checked as in content.create`,
            reads: ["params.entry"],
            writes: WRITES,
            input: writeSchema(typeOf(arg), "restore"),
            query: localeQuery(),
            output: restoredSchema(typeOf(arg)),
            errors: {
              400: "missing entry, or validation failed",
              404: "no such entry",
              409: "the id is taken (`details.reason` `exists`)",
            },
            atomicSafe: true,
          }
        : {
            effect: "write" as const,
            summary: `Create a ${typeOf(arg)} under params.id, which must be a lower-case UUID; ${createArgument(arg).origin === "import" ? "a required field may be null where an update may set it to null" : "otherwise exactly content.create"}`,
            reads: ["params.id"],
            writes: WRITES,
            input: writeSchema(typeOf(arg), createArgument(arg).origin === "import" ? "draft" : "create"),
            requiredUnless: KEPT,
            query: localeQuery(),
            output: answerSchema(typeOf(arg)),
            errors: {
              400: `validation failed, or params.id is not a lower-case UUID${SENDS_KEPT}`,
              409: "the id is taken (`details.reason` `exists`)",
            },
            atomicSafe: true,
          },
    planImport: (arg: string) => ({
      effect: "read" as const,
      summary: `Compare a ${typeOf(arg)} to import with the stored document of params.id, else with the one holding the same value in a unique field, and write the verdict to importCheck, and to importLoss what the write would delete of the stored one that the site no longer declares${planArgument(arg).creates ? "; when none is stored, refuse what content.createWithId with origin=import refuses" : ""}${planArgument(arg).completes ? "; refuse what completeWhen keeps from being written" : ""}; writes nothing else`,
      reads:
        model.types[typeOf(arg)]?.kind === "single"
          ? ["importedDocument?", "unofferedRestore?"]
          : ["params.id", "unofferedRestore?"],
      writes: ["importCheck", "importLoss?"],
      input: writeSchema(typeOf(arg), "update", true),
      query: localeQuery(),
      errors: { 400: `validation failed, an unknown locale, or params.id is not a lower-case UUID${SENDS_KEPT}` },
      atomicSafe: true,
    }),
    set: (arg: string) => ({
      effect: "write" as const,
      summary: `Replace the ${typeOf(arg)} document`,
      reads: writeArgument("set", arg).imports ? ["removeUndeclared?"] : [],
      writes: WRITES,
      input: writeSchema(typeOf(arg), writeArgument("set", arg).imports ? "update" : "create"),
      requiredUnless: KEPT,
      query: saveQuery(", or 0 for a single that was never stored"),
      requiredQuery: requiredQuery("set", arg),
      output: savedSchema(typeOf(arg)),
      errors: {
        400: `validation failed${missing("set", arg)}${SENDS_KEPT}${LOSES_KEPT}`,
        409: `${STALE}${UNDECLARED}`,
      },
      atomicSafe: true,
    }),
    get: (arg: string) => ({
      effect: "read" as const,
      summary: `One ${typeOf(arg)} document`,
      reads: model.types[typeOf(arg)]?.kind === "single" ? [] : ["params.id"],
      writes: ["result"],
      query: localeQuery(),
      output: getOutput(arg),
      errors: getErrors(arg),
      atomicSafe: true,
    }),
    list: (arg: string) => ({
      effect: "read" as const,
      summary: `List ${typeOf(arg)}`,
      reads: listFilterSpec(model, arg) === undefined ? [] : ["searchedFields?"],
      writes: listFilterSpec(model, arg) === undefined ? ["result"] : ["result", "searchedFields?"],
      query: {
        ...localeQuery(),
        limit: { type: "integer", minimum: 1, maximum: content.maxLimit },
        offset: { type: "integer", minimum: 0 },
        sort: sortQuery(arg),
        ...filterQueryOf(arg),
      },
      output: pageSchema(typeOf(arg)),
      errors: {
        400:
          listFilterSpec(model, arg) === undefined
            ? "invalid limit, offset, sort or locale"
            : "invalid limit, offset, sort, locale or filter value (details.reason invalid-filter-value, unsupported-filter-operator or conflicting-filter-operators)",
      },
      atomicSafe: true,
    }),
    update: (arg: string) => ({
      effect: "write" as const,
      summary: writeArgument("update", arg).restores
        ? `Put the translation of the trash entry params.entry back into the stored ${typeOf(arg)}; neither an empty required field nor completeWhen refuses it`
        : `Update a ${typeOf(arg)}`,
      reads: [
        ...(writeArgument("update", arg).restores ? ["params.entry"] : ["params.id"]),
        ...(writeArgument("update", arg).imports ? ["removeUndeclared?"] : []),
      ],
      writes: WRITES,
      input: writeSchema(typeOf(arg), writeArgument("update", arg).restores ? "restore" : "update"),
      query: saveQuery(),
      requiredQuery: requiredQuery("update", arg),
      output: writeArgument("update", arg).restores
        ? withDropped(restoredSchema(typeOf(arg)))
        : savedSchema(typeOf(arg)),
      errors: {
        400: `validation failed${missing("update", arg)}${SENDS_KEPT}${LOSES_KEPT}`,
        404: "not found",
        409: `${STALE}${UNDECLARED}`,
      },
      atomicSafe: true,
    }),
    remove: (arg: string) => ({
      effect: "write" as const,
      summary: `Delete a ${typeOf(arg)}`,
      reads: ["params.id"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    removeTranslation: (arg: string) => ({
      effect: "write" as const,
      summary: `Remove one translation of a ${typeOf(arg)} (locale from the route or ?locale=); the document stays in its other locales`,
      reads: ["params.id"],
      writes: ["result"],
      query: writeQuery(),
      requiredQuery: requiredQuery("removeTranslation", arg),
      output: docSchema(typeOf(arg)),
      errors: {
        400: `unknown or missing locale${missing("removeTranslation", arg)}`,
        404: "document or translation not found",
        409: `last translation – remove the document; or ${STALE}`,
      },
      atomicSafe: true,
    }),
    planComplete: (arg: string) => ({
      effect: "read" as const,
      summary: `Judge a ${typeOf(arg)} to import as content.complete with origin=import will, over the document importCheck names, and write the empty required fields of what would stand live to importGaps, with what becomes of the entry: it is written in the initial state, or not at all`,
      reads: ["params.locale?", "payload", "importCheck", "importedDocument?"],
      writes: ["importGaps?"],
      query: localeQuery(),
      errors: { 400: "unknown locale" },
      atomicSafe: true,
    }),
    translationRefusals: (arg: string) => ({
      effect: "read" as const,
      summary: `With ?locale=, start result.translation: what ${parseStepArgument(arg).raw.deletedBy ?? "the pipeline ?deletedBy names"} refuses the removal of that ${typeOf(arg)} translation for`,
      reads: ["params.id?", "payload.locale?", "result?"],
      writes: [STARTS_TRANSLATION],
      query: { locale: { type: "string" } },
      extendsOutput: { type: "object", properties: { translation: TRANSLATION_REFUSALS_SCHEMA }, required: [] },
      errors: { 400: "unknown locale" },
      atomicSafe: true,
    }),
    translationState: (arg: string) => ({
      effect: "read" as const,
      summary: `Where each locale of a ${typeOf(arg)} stands against the default locale: whether the document has it, whether anything was stored in it, when its content last changed, the default-locale state it was saved on, and whether it is stale`,
      reads: model.types[typeOf(arg)]?.kind === "single" ? [] : ["params.id"],
      writes: ["result"],
      output: STATE_SCHEMA,
      errors: { 404: "not found" },
      atomicSafe: true,
    }),
    translationStates: (arg: string) => ({
      effect: "read" as const,
      summary: `The translation state of each of up to ${MAX_STATE_IDS} ${typeOf(arg)} ids; an id that does not exist is left out`,
      reads: [],
      writes: ["result"],
      query: { ids: { type: "string", description: "comma-separated document ids" } },
      output: { type: "array", items: STATE_SCHEMA },
      errors: { 400: `missing ids or more than ${MAX_STATE_IDS} ids` },
      atomicSafe: true,
    }),
    markTranslationCurrent: (arg: string) => ({
      effect: "write" as const,
      summary: `State that one translation of a ${typeOf(arg)} (locale from the route or ?locale=) is up to date with the default locale; the content and the document's updatedAt stay as they are. Answers the new state. A stored updatedAt other than expectedUpdatedAt answers 409`,
      storesDocument: false as const,
      reads: model.types[typeOf(arg)]?.kind === "single" ? [] : ["params.id"],
      writes: ["result"],
      output: STATE_SCHEMA,
      query: {
        locale: { type: "string", enum: model.locales ?? [] },
        expectedUpdatedAt: {
          type: "integer",
          minimum: 0,
          description: `updatedAt of the document as last read; a different stored value answers 409`,
        },
      },
      requiredQuery: requiredQuery("markTranslationCurrent", arg),
      errors: {
        400: `unknown locale, the default locale, or missing id${missing("markTranslationCurrent", arg)}`,
        404: "document or translation not found",
        409: "the stored updatedAt differs from expectedUpdatedAt",
      },
      atomicSafe: true,
    }),
    expect: (arg: string) => ({
      effect: "read" as const,
      summary: `Refuse the run unless the stored ${typeOf(arg)} still has the updatedAt the caller read${expectArgument(arg).optional ? `; a run without ${EXPECTED} passes` : ""}; writes nothing`,
      reads: ["params.id"],
      writes: [],
      query: {
        expectedUpdatedAt: {
          type: "integer",
          minimum: 0,
          description: "updatedAt of the document as last read; a different stored value answers 409",
        },
      },
      requiredQuery: expectArgument(arg).optional ? undefined : [EXPECTED],
      errors: {
        400: expectArgument(arg).optional ? `missing id for a given ${EXPECTED}` : `missing id, or missing ${EXPECTED}`,
        404: "not found",
        409: STALE,
      },
      atomicSafe: true,
    }),
    dropUndeclared: (type: string) => ({
      effect: "none" as const,
      summary: dropUndeclaredTexts(type).summary,
      reads: ["result"],
      writes: ["result"],
      extendsItems: { type: "object", properties: {}, required: [] },
      errors: { 404: dropUndeclaredTexts(type).refusal },
      atomicSafe: true,
    }),
    complete: (arg: string) =>
      completeTexts(arg).origin === "import"
        ? {
            effect: "read" as const,
            summary: completeTexts(arg).summary,
            reads: ["params.id?", "params.locale?", "payload", "transferJob?", "importedDocument?"],
            writes: ["payload?"],
            query: localeQuery(),
            errors: { 400: completeTexts(arg).refusal },
            atomicSafe: true,
          }
        : {
            effect: "read" as const,
            summary: completeTexts(arg).summary,
            reads:
              completeTexts(arg).origin === "revision"
                ? ["params.id?", "params.locale?", "payload", "revisionParent?"]
                : ["params.id?", "params.locale?", "payload"],
            writes: ["payload?", "incompleteRestore?"],
            query: localeQuery(),
            errors: { 400: completeTexts(arg).refusal },
            atomicSafe: true,
          },
    describeModel: {
      effect: "none" as const,
      summary: "The content model: locales, default locale and every type with its fields",
      reads: [],
      writes: ["result"],
      output: MODEL_SCHEMA,
      atomicSafe: true,
    },
    trash: (arg: string) => ({
      effect: "write" as const,
      summary: `Keep the stored ${typeOf(arg)} document of params.id, every locale of it, in the trash; the document stays until a step removes it`,
      reads: ["params.id", "identity?"],
      writes: [],
      errors: { 400: "missing id", 404: "not found" },
      atomicSafe: true,
    }),
    trashTranslation: (arg: string) => ({
      effect: "write" as const,
      summary: `Keep one locale of the stored ${typeOf(arg)} document of params.id in the trash; a locale that holds nothing keeps nothing`,
      reads: ["params.id", "params.locale?", "identity?"],
      writes: [],
      query: localeQuery(),
      errors: { 400: "missing id or locale, or an unknown locale", 404: "not found" },
      atomicSafe: true,
    }),
    listTrash: (arg: string) => ({
      effect: "read" as const,
      summary: `One page of the ${typeOf(arg)} trash, newest first: a deleted document, with the entries of its other locales, or a translation removed from a document`,
      reads: [],
      writes: ["result"],
      query: {
        limit: { type: "integer", minimum: 1, maximum: content.maxLimit },
        offset: { type: "integer", minimum: 0 },
      },
      output: {
        type: "object",
        properties: {
          items: { type: "array", items: ITEM_SCHEMA },
          total: { type: "number" },
          recordsActor: {
            type: "boolean",
            description:
              "whether the entries record who deleted them (trashRecordsActor); without it every deletedBy is empty",
          },
          notice: WITHHELD_NOTICE,
        },
        required: ["items", "total", "recordsActor"],
      },
      errors: { 400: "invalid limit or offset" },
      atomicSafe: true,
    }),
    loadTrash: (arg: string) => ({
      effect: "read" as const,
      summary: `Put the ${parseStepArgument(arg).raw.kind ?? "trash"} entry of params.entry into the body and set params.id to its document, so the steps behind it write it back like a save; the entry stays until content.dropTrash. params.entry names it by its id, or a deleted document as <document id>@<updatedAt>, the version it was deleted in, and holds the id of the entry from here on. A value that cannot come back, because the site has no place for it, another entry holds it where only one may or its field takes another kind, stays out and goes to restoreOmissions`,
      reads: ["params.entry"],
      writes: [
        "params.entry",
        "params.id",
        "body",
        "payload",
        `${KEPT}?`,
        "unofferedRestore?",
        "undeclaredRestore?",
        "restoreOmissions?",
      ],
      errors: {
        400: "missing entry",
        404: "no such entry of this type and kind",
        409: "the entry is a translation into a language the site no longer has (`details.reason` `language-removed`)",
      },
      atomicSafe: true,
    }),
    requireRestorable: (arg: string) => ({
      effect: "read" as const,
      summary: `Refuse to write back the entry of params.entry when importCheck names a conflict (a taken or reserved public path, a value that must be unique), for a deleted document when it exists again, or when restoreOmissions names a value that cannot come back, unless the request names exactly these in omitFields, which takes them out of the body; with the argument liveField and live, also a document, or a translation of a document, whose liveField holds live, and with always every document and translation, unless the request carries confirmed; with initial it says which entry comes back in that state, because a required field is empty, and with address, the slug field, also because a language would stand live under it without its texts`,
      reads: ["params.entry", "importCheck?", "restoreOmissions?"],
      writes: ["body?", "payload?"],
      query: {
        confirmed: {
          type: "boolean",
          description: "admits an entry the argument liveField and live, or always, mark as live",
        },
        ...OMIT_FIELDS_QUERY,
      },
      errors: {
        400: `missing entry${OMITS_KEPT}`,
        404: `no such ${typeOf(arg)} entry`,
        409: `details.reason names why: path, unique, exists, confirm, or ${CANNOT_RETURN}; with confirm, \`details.gaps\` lists the empty required fields and \`details.written\` the state the entry comes back in instead of the live one`,
      },
      atomicSafe: true,
    }),
    dropTrash: (arg: string) => ({
      effect: "write" as const,
      summary: `Remove the ${typeOf(arg)} entry of params.entry once it is written back, and put back the translation state the locale had when it was trashed and what the entry held in fields the site does not declare; the entries of a restored document's other locales stay as translations to restore, and detachedTranslations names them, result.${LEFT_ANSWER} with when they expire`,
      reads: [
        "params.entry",
        "incompleteRestore?",
        "unofferedRestore?",
        "undeclaredRestore?",
        "restoreOmissions?",
        "result?",
      ],
      writes: [
        "detachedTranslations",
        "result._incomplete?",
        "result._unoffered?",
        "result._replaced?",
        "result._undeclared?",
        `result.${LEFT_ANSWER}?`,
      ],
      query: OMIT_FIELDS_QUERY,
      extendsOutput: INCOMPLETE_OUTPUT,
      errors: {
        400: `missing entry${OMITS_KEPT}`,
        404: "no such entry",
        409: `the entry holds a value that cannot come back: ${CANNOT_RETURN}`,
      },
      atomicSafe: true,
    }),
    anonymizeTrashActor: {
      effect: "write" as const,
      summary:
        "Clear the recorded deleter of every trash entry that names the user in `params.id` or the event payload's `id`; the entries stay",
      reads: ["params.id", "payload"],
      writes: ["result"],
      output: { type: "object", properties: { entries: { type: "number" } }, required: ["entries"] },
      errors: { 400: "no user id, or the module has no trash" },
      atomicSafe: true,
    },
    selectTrash: (arg: string) => ({
      effect: "read" as const,
      summary: `Select the ${typeOf(arg)} trash entries of body.ids, and those of the other locales of each deleted document among them, into result.entries for content.purgeTrash, reporting the unknown ids in result.skipped`,
      reads: [],
      writes: ["result"],
      input: PURGE_INPUT,
      output: SELECTION_SCHEMA,
      errors: { 400: IDS_REFUSAL },
      atomicSafe: true,
    }),
    selectAllTrash: (arg: string) => ({
      effect: "read" as const,
      summary: `Select every ${typeOf(arg)} trash entry into result.entries for content.purgeTrash`,
      reads: [],
      writes: ["result"],
      output: SELECTION_SCHEMA,
      atomicSafe: true,
    }),
    selectExpiredTrash: (arg: string) => ({
      effect: "read" as const,
      summary: `Select the ${typeOf(arg)} trash entries whose trashRetentionDays have run out into result.entries for content.purgeTrash`,
      reads: [],
      writes: ["result"],
      output: SELECTION_SCHEMA,
      atomicSafe: true,
    }),
    purgeTrash: (arg: string) => ({
      effect: "write" as const,
      summary: `Delete the ${typeOf(arg)} entries a select step put in result.entries for good, and answer their ids in result.ids`,
      reads: ["result"],
      writes: ["result"],
      output: PURGED_SCHEMA,
      errors: { 400: "no selection before it" },
      atomicSafe: true,
    }),
  };
}

const MAX_DATE_LENGTH = 64;

function writtenSchema(raw: FieldType | FieldDefinition, nullable: boolean): JsonSchema {
  if (contentFieldDefinition(raw).type !== "date") return fieldSchema(raw, nullable);
  const date: JsonSchema = { ...fieldSchema(raw, false), type: ["number", "string"], maxLength: MAX_DATE_LENGTH };
  return nullable ? { anyOf: [date, { type: "null" }] } : date;
}

export default defineModule({
  name: "content/default",
  provides: [CONTENT, CONTENT_LOCALES],
  requires: [PERSISTENCE],
  optional: [COMPLETENESS],
  instanceState: CONTENT_INSTANCE_STATE,
  configSchema,

  async setup(config, deps): Promise<ContentInstance> {
    const model: ContentModel = { types: boundaryCast<ContentModel["types"]>(config.types, "host") };
    if (config.locales !== undefined) model.locales = config.locales;
    if (config.defaultLocale !== undefined) model.defaultLocale = config.defaultLocale;
    const db = deps.get(PERSISTENCE);
    const completeness = deps.find(COMPLETENESS);
    const emptyTexts = emptyTextsOf(model, completeness, true);
    const created = await createContentDefault(model, db, Date.now, {
      ...(completeness === undefined ? {} : { completeness }),
      emptyTexts,
      rejectNullRequired: config.rejectNullRequired,
      indexes: config.indexes,
      acknowledged: { renames: config.renames, dropped: config.dropped, droppedLocales: config.droppedLocales },
      ...(config.trashRetentionDays === undefined
        ? {}
        : { trashRetentionDays: config.trashRetentionDays, trashRecordsActor: config.trashRecordsActor }),
    });
    const settling = await createSettling({ model, db, completeness, emptyTexts, logger: deps.logger });
    return {
      ...created,
      logger: deps.logger,
      settling,
      ...(completeness === undefined ? {} : { completeness }),
      maxLimit: config.maxLimit,
      defaultLimit: config.defaultLimit ?? config.maxLimit,
      rejectNullRequired: config.rejectNullRequired,
      liveWhen: { liveWhen: config.liveWhen, unfilteredPipelines: config.unfilteredPipelines },
    };
  },

  attach: (content, kestrel) => {
    checkLiveWhenWiring(kestrel, content.liveWhen);
    const manifest = kestrel.describe();
    checkCompleteWiring(manifest, content.model(), content.liveWhen);
    checkRestoreWiring(manifest);
    content.deletePipelineRuns = deletePipelineSteps(manifest, "content/default", [TRANSLATION_REFUSALS_STEP]);
    for (const warning of [
      ...unstartedTranslationAnswers(manifest, TRANSLATION_REFUSALS_STEP, "translation-refusals-without-content"),
      ...unmergedCorrections(manifest, "content/default"),
    ])
      kestrel.warn?.(warning);
    for (const finding of content.modelFindings)
      kestrel.warn?.({ check: finding.check, message: finding.message, hint: finding.hint, stopsDeploy: true });
    const conditions = emptyTextConditions(content.model(), conditionsOfManifest(manifest));
    for (const finding of [...content.settling.findings, ...conditionFindings(content.model(), conditions)])
      kestrel.warn?.(finding);
    content.settling.begin(conditions);
    return () => void content.settling.end();
  },

  settled: (content) => content.settling.settled(),

  teardown: (content) => content.settling.end(),

  steps: (content) => ({
    validate: stepFactory(checked(content, "validate", validateStep(content))),
    create: stepFactory(checked(content, "create", createStep(content))),
    createWithId: stepFactory(checked(content, "createWithId", createWithIdStep(content))),
    planImport: stepFactory(checked(content, "planImport", planImportStep(content))),
    set: stepFactory(checked(content, "set", setStep(content))),
    get: stepFactory(
      checked(content, "get", (arg: string) => {
        const { target: type, fixed } = parseStepArgument(arg);
        const { fallback: fallbackFlag, ...filter } = fixed;
        assertNoFallbackWithFilter(fallbackFlag, filter);
        return async (ctx: Context) => {
          const notFound = () => ctx.fail("NOT_FOUND", `${type}${ctx.params.id ? `/${ctx.params.id}` : ""} not found`);
          const options = localeOf(ctx, fixed);
          const model = content.model();
          const viewResult = await publishedLocale(content, type, ctx.params.id, options.locale, filter, {
            fallback: options.fallback ?? false,
          });
          if (isErr(viewResult)) return ctx.fail(viewResult.error);
          const doc =
            viewResult.value ??
            (model.types[type]?.kind === "single" && Object.keys(filter).length === 0
              ? emptyDocument(model, type, options.fallback)
              : null);
          if (!doc) return notFound();
          return ok({ ...ctx, result: doc });
        };
      }),
    ),
    list: stepFactory(
      checked(content, "list", (arg: string) => {
        const { type, fixed, sortable } = listArgument(arg);
        if (sortable !== undefined) assertSortableFields(content.model(), `content.list:${arg}`, type, sortable);
        const requestFilter = listFilterSpec(content.model(), arg);
        const { fallback: fallbackFlag, ...fixedFilter } = fixed;
        assertNoFallbackWithFilter(fallbackFlag, fixedFilter, requestFilter);
        return async (ctx: Context) => {
          const parsed = listOptions(ctx, content.maxLimit, content.defaultLimit, sortable);
          if (isErr(parsed)) return parsed;
          const requested = requestFilter === undefined ? undefined : readFilter(ctx.payload, requestFilter);
          if (requested !== undefined && isErr(requested)) {
            const { reason, field, operator, message } = requested.error;
            return ctx.fail("VALIDATION", message, { reason, field, operator });
          }
          const filter = { ...requested?.value.filter, ...fixedFilter };
          const locale = localeOf(ctx, fixed);
          const page = await content.list(type, filter, { ...parsed.value, ...locale });
          if (isErr(page)) return ctx.fail(page.error);
          const narrowed = await narrowListTranslations(content, type, page.value.items, filter, locale.locale);
          if (isErr(narrowed)) return ctx.fail(narrowed.error);
          const filtered = requested?.value.fields ?? [];
          const searchedFields =
            filtered.length === 0 ? undefined : [...new Set([...(ctx.searchedFields ?? []), ...filtered])];
          return ok({
            ...ctx,
            ...(searchedFields === undefined ? {} : { searchedFields }),
            result: { items: narrowed.value, total: page.value.total },
          });
        };
      }),
    ),
    update: stepFactory(checked(content, "update", updateStep(content))),
    remove: stepFactory(
      checked(content, "remove", (type: string) => async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const removed = await content.remove(type, ctx.params.id);
        if (isErr(removed)) return ctx.fail(removed.error);
        return ok({ ...ctx, result: { ok: true } });
      }),
    ),
    describeModel: async (ctx: Context) => ok({ ...ctx, result: content.model() }),
    translationState: stepFactory(
      checked(content, "translationState", (type: string) => {
        assertTranslatable(content, `content.translationState:${type}`, type);
        return async (ctx: Context) => {
          const multi = content.model().types[type]?.kind === "multi";
          if (multi && !ctx.params.id) return ctx.fail("VALIDATION", "missing id");
          const state = await content.translations.state(type, ctx.params.id);
          if (isErr(state)) return ctx.fail(state.error);
          if (state.value === null)
            return ctx.fail("NOT_FOUND", `${type}${ctx.params.id ? `/${ctx.params.id}` : ""} not found`);
          return ok({ ...ctx, result: state.value });
        };
      }),
    ),
    translationStates: stepFactory(
      checked(content, "translationStates", (type: string) => {
        assertTranslatable(content, `content.translationStates:${type}`, type);
        if (content.model().types[type]?.kind !== "multi")
          throw new KestrelBootError(
            "content/default",
            `content.translationStates:${type}: only a multi type is read by ids`,
            "step-argument",
          );
        return async (ctx: Context) => {
          const ids = idsOf(ctx);
          if (ids.length === 0) return ctx.fail("VALIDATION", "content/default: missing ids");
          if (ids.length > MAX_STATE_IDS)
            return ctx.fail("VALIDATION", `content/default: at most ${MAX_STATE_IDS} ids`);
          const states = await content.translations.states(type, ids);
          if (isErr(states)) return ctx.fail(states.error);
          return ok({ ...ctx, result: states.value });
        };
      }),
    ),
    markTranslationCurrent: stepFactory(
      checked(content, "markTranslationCurrent", (arg: string) => {
        const { type } = writeArgument("markTranslationCurrent", arg);
        assertTranslatable(content, `content.markTranslationCurrent:${arg}`, type);
        return async (ctx: Context) => {
          const multi = content.model().types[type]?.kind === "multi";
          if (multi && !ctx.params.id) return ctx.fail("VALIDATION", "missing id");
          const locale = localeOf(ctx).locale;
          if (locale === undefined) return ctx.fail("VALIDATION", "missing locale");
          const expected = expectedOf(ctx);
          if (isErr(expected)) return expected;
          const marked = await content.translations.markCurrent(type, ctx.params.id, locale, expected.value);
          if (isErr(marked)) return ctx.fail(marked.error);
          return ok({ ...ctx, result: marked.value });
        };
      }),
    ),
    trash: trashStep(content),
    trashTranslation: trashTranslationStep(content),
    listTrash: listTrashStep(content),
    loadTrash: loadTrashStep(content),
    requireRestorable: requireRestorableStep(content),
    dropTrash: dropTrashStep(content),
    anonymizeTrashActor: anonymizeTrashActorStep(content),
    selectTrash: selectTrashStep(content),
    selectAllTrash: selectAllTrashStep(content),
    selectExpiredTrash: selectExpiredTrashStep(content),
    purgeTrash: purgeTrashStep(content),
    dropUndeclared: dropUndeclaredStep(content),
    expect: expectStep(content),
    complete: completeStep(content),
    planComplete: planCompleteStep(content),
    translationRefusals: stepFactory((arg: string) => {
      const { type, deletedBy } = translationRefusalsArgument(arg);
      assertTranslatable(content, `${TRANSLATION_REFUSALS_STEP}:${arg}`, type);
      return translationRefusalsStep(content, type, deletedBy);
    }),
    removeTranslation: stepFactory(
      checked(content, "removeTranslation", (arg: string) => async (ctx: Context) => {
        const { type } = writeArgument("removeTranslation", arg);
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const locale = localeOf(ctx).locale;
        if (locale === undefined) return ctx.fail("VALIDATION", "missing locale");
        const expected = expectedOf(ctx);
        if (isErr(expected)) return expected;
        const removed = await content.guarded.removeTranslation(type, ctx.params.id, locale, expected.value);
        if (isErr(removed)) return ctx.fail(removed.error);
        return ok({ ...ctx, result: removed.value });
      }),
    ),
  }),

  describe: describeContent,
});
