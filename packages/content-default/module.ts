import { z } from "zod";
import { CONTENT, type ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { narrowListTranslations, publishedLocale } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { contentFieldDefinition, documentSchema, fieldSchema } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { KestrelBootError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import "@michaelthielemann/kestrel-contracts/transferContext";
import "@michaelthielemann/kestrel-contracts/authn";
import "@michaelthielemann/kestrel-contracts/searchedFields";
import { createContentDefault, LOCALE_CODE, SYSTEM_FIELDS, type ContentDefault } from "./impl.ts";
import { indexConfigProblems } from "./indexes.ts";
import { filterNames, filterQuery, filterSpec, readFilter, type FilterSpec } from "./list-filter.ts";
import { checkLiveWhenWiring, liveWhenConfigProblems, type LiveWhenConfig } from "./live-when.ts";
import { IDS_INPUT, IDS_REFUSAL, ITEM_SCHEMA, PURGED_SCHEMA, SELECTION_SCHEMA, trashStep, trashTranslationStep, listTrashStep, loadTrashStep, requireRestorableStep, dropTrashStep, anonymizeTrashActorStep, selectTrashStep, selectAllTrashStep, selectExpiredTrashStep, purgeTrashStep } from "./trash.steps.ts";

const LOCALE_ISSUE = { error: (issue: { input?: unknown }) => `locale "${String(issue.input)}" is no valid code: a code may only contain letters, digits, "_" and "-"` };

const fieldType = z.enum(["text", "richtext", "number", "boolean", "date", "slug", "json", "enum", "ref"]);
const field = z.union([
  fieldType,
  z.object({ type: fieldType, required: z.boolean().optional(), unique: z.boolean().optional(), localized: z.boolean().optional(), options: z.array(z.string().min(1)).optional(), to: z.string().min(1).optional() }).strict(),
]);

export const configSchema = z
  .object({
    types: z.record(z.string(), z.object({ kind: z.enum(["single", "multi"]), fields: z.record(z.string(), field).meta({ keys: "names" }), completeWhen: z.object({ field: z.string().min(1), equals: z.string().min(1) }).strict().optional() }).strict()).meta({ keys: "names" }),
    locales: z.array(z.string().regex(LOCALE_CODE, LOCALE_ISSUE)).optional(),
    defaultLocale: z.string().regex(LOCALE_CODE, LOCALE_ISSUE).optional(),
    maxLimit: z.number().int().min(1).default(200),
    defaultLimit: z.number().int().min(1).optional(),
    rejectNullRequired: z.boolean().default(true),
    indexes: z.record(z.string(), z.array(z.array(z.string().min(1)).min(1))).default({}),
    liveWhen: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
    trashRetentionDays: z.number().int().min(1).optional().describe("How many days content.trash and content.trashTranslation keep what they take out of a document before content.selectExpiredTrash selects it for content.purgeTrash; without it the module has no trash and those steps refuse to boot"),
    trashRecordsActor: z.boolean().default(false).describe("Whether the trash records who deleted an entry, as its id and username; off by default, so a trash entry names no one. Needs trashRetentionDays"),
    unfilteredPipelines: z.record(z.string(), z.array(z.string().min(1))).default({}),
  })
  .strict()
  .refine((config) => config.defaultLimit === undefined || config.defaultLimit <= config.maxLimit, { message: "defaultLimit must not exceed maxLimit", path: ["defaultLimit"] })
  .refine((config) => !config.trashRecordsActor || config.trashRetentionDays !== undefined, { message: "trashRecordsActor needs trashRetentionDays", path: ["trashRecordsActor"] })
  .superRefine((config, ctx) => {
    const model: ContentModel = { types: boundaryCast<ContentModel["types"]>(config.types, "host") };
    for (const problem of liveWhenConfigProblems(model, config)) ctx.addIssue({ code: "custom", path: problem.path, message: problem.message });
    for (const problem of indexConfigProblems(model, config.indexes)) ctx.addIssue({ code: "custom", path: problem.path, message: problem.message });
  });

type ContentInstance = ContentDefault & { maxLimit: number; defaultLimit: number; rejectNullRequired: boolean; liveWhen: LiveWhenConfig };

function argumentProblems(model: ContentModel, type: string, raw: Record<string, string>, verb: string): string[] {
  const definition = Object.hasOwn(model.types, type) ? model.types[type] : undefined;
  if (definition === undefined) return [`the content model has no type "${type}"`];
  const problems: string[] = [];
  for (const [field, value] of Object.entries(raw)) {
    if (field === "fallback" || SYSTEM_FIELDS.has(field) || (verb === "list" && (field === SORTABLE || field === FILTER))) continue;
    const declared = Object.hasOwn(definition.fields, field) ? definition.fields[field] : undefined;
    if (declared === undefined) problems.push(`"${type}" has no field "${field}"`);
    else if (typeof declared !== "string" && declared.type === "enum" && !(declared.options ?? []).includes(value)) problems.push(`"${type}.${field}" has no option "${value}" (${(declared.options ?? []).join(", ")})`);
  }
  return problems;
}

const FILTERED = new Set(["get", "list"]);
const GUARDED = new Set(["set", "update", "removeTranslation", "markTranslationCurrent"]);
const EXPECTED = "expectedUpdatedAt";

interface WriteArgument {
  type: string;
  required: boolean;
}

function writeArgument(verb: string, arg: string): WriteArgument {
  const { target, raw } = parseStepArgument(arg);
  if (!arg.includes("?")) return { type: arg, required: false };
  const keys = Object.keys(raw);
  if (keys.length !== 1 || raw[EXPECTED] !== "required") throw new KestrelBootError("content/default", `content.${verb}:${arg}: the one argument after the type is ${EXPECTED}=required, which makes the precondition required`, "step-argument");
  return { type: target, required: true };
}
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
  if (Object.hasOwn(raw, SORTABLE)) list.sortable = [...new Set((raw[SORTABLE] ?? "").split(",").map((f) => f.trim()).filter((f) => f !== ""))];
  if (Object.hasOwn(raw, FILTER)) list.filterable = filterNames(raw[FILTER] ?? "");
  return list;
}

function listFilterSpec(model: ContentModel, arg: string): FilterSpec | undefined {
  const { type, fixed, filterable } = listArgument(arg);
  return filterable === undefined ? undefined : filterSpec(model, `content.list:${arg}`, type, filterable, Object.keys(fixed));
}

function assertSortableFields(model: ContentModel, step: string, type: string, fields: readonly string[]): void {
  if (fields.length === 0) throw new KestrelBootError("content/default", `${step}: sortable names no field`, "step-argument");
  const declared = Object.hasOwn(model.types, type) ? model.types[type]?.fields : undefined;
  if (declared === undefined) return;
  const unknown = fields.filter((f) => !SYSTEM_FIELDS.has(f) && !Object.hasOwn(declared, f));
  if (unknown.length > 0) throw new KestrelBootError("content/default", `${step}: sortable names ${unknown.map((f) => `"${f}"`).join(", ")}, which "${type}" does not have`, "step-argument");
}

function sortValues(fields: readonly string[]): string[] {
  return fields.flatMap((f) => [f, `-${f}`]);
}

function checked<S>(content: ContentInstance, verb: string, build: (arg: string) => S): (arg: string) => S {
  return (arg: string) => {
    const { target, raw } = FILTERED.has(verb) ? parseStepArgument(arg) : GUARDED.has(verb) ? { target: writeArgument(verb, arg).type, raw: {} } : { target: arg, raw: {} };
    const problems = argumentProblems(content.model(), target, raw, verb);
    if (problems.length > 0) throw new KestrelBootError("content/default", `content.${verb}:${arg}: ${problems.join("; ")}`, "step-argument");
    return build(arg);
  };
}

const MAX_STATE_IDS = 200;

function assertTranslatable(content: ContentInstance, step: string, type: string): void {
  const model = content.model();
  const fields = Object.hasOwn(model.types, type) ? Object.values(model.types[type]?.fields ?? {}) : [];
  if ((model.locales ?? []).length === 0 || !fields.some((raw) => contentFieldDefinition(raw).localized === true)) throw new KestrelBootError("content/default", `${step}: "${type}" has no localized field, so it has no translation state`, "step-argument");
}

function idsOf(ctx: Context): string[] {
  const raw: unknown = ctx.payload.ids;
  const parts = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : typeof raw === "string" ? [raw] : [];
  return [...new Set(parts.flatMap((id) => id.split(",")).map((id) => id.trim()).filter((id) => id !== ""))];
}

function payloadOf(ctx: Context): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ctx.payload)) {
    if (key === "locale") continue;
    const queryOnly = Object.hasOwn(ctx.query, key) && !Object.hasOwn(ctx.body, key) && ctx.query[key] === value;
    if (!queryOnly) data[key] = value;
  }
  return data;
}

function localeOf(ctx: Context, fixed: Record<string, unknown> = {}): { locale?: string; fallback?: boolean } {
  const locale = ctx.params.locale ?? first(ctx.payload.locale);
  const options: { locale?: string; fallback?: boolean } = {};
  if (locale !== undefined) options.locale = locale;
  if (fixed.fallback === true) options.fallback = true;
  return options;
}

interface ListOptions {
  limit?: number;
  offset?: number;
  sort?: Record<string, "asc" | "desc">;
}

function integerParam(ctx: Context, key: string): Result<number | undefined, KestrelError> {
  const raw = ctx.payload[key];
  if (raw === undefined || raw === "") return ok(undefined);
  const value = typeof raw === "number" ? raw : Number(first(raw) ?? NaN);
  if (!Number.isInteger(value)) return ctx.fail("VALIDATION", `content/default: ${key} must be an integer`);
  return ok(value);
}

function expectedOf(ctx: Context): Result<{ expectedUpdatedAt?: number }, KestrelError> {
  const raw = ctx.query.expectedUpdatedAt;
  if (raw === undefined) return ok({});
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return ok({ expectedUpdatedAt: raw });
  const text = first(raw);
  if (text === undefined || !/^\d+$/.test(text)) return ctx.fail("VALIDATION", "content/default: expectedUpdatedAt must be the updatedAt of the document as read, a non-negative integer");
  return ok({ expectedUpdatedAt: Number(text) });
}

function listOptions(ctx: Context, maxLimit: number, defaultLimit: number, sortable?: readonly string[]): Result<ListOptions, KestrelError> {
  const options: ListOptions = { limit: defaultLimit };
  const limit = integerParam(ctx, "limit");
  if (isErr(limit)) return limit;
  if (limit.value !== undefined) {
    if (limit.value < 1) return ctx.fail("VALIDATION", "content/default: limit must be at least 1");
    if (limit.value > maxLimit) return ctx.fail("VALIDATION", `content/default: limit must not exceed ${maxLimit}`);
    options.limit = limit.value;
  }
  const offset = integerParam(ctx, "offset");
  if (isErr(offset)) return offset;
  if (offset.value !== undefined) {
    if (offset.value < 0) return ctx.fail("VALIDATION", "content/default: offset must not be negative");
    options.offset = offset.value;
  }
  const sort = first(ctx.payload.sort);
  if (sort !== undefined && sort !== "") {
    if (sortable !== undefined && !sortValues(sortable).includes(sort)) return ctx.fail("VALIDATION", `content/default: sort must be one of ${sortValues(sortable).join(", ")}`);
    const desc = sort.startsWith("-");
    options.sort = { [desc ? sort.slice(1) : sort]: desc ? "desc" : "asc" };
  }
  return ok(options);
}

function assertNoFallbackWithFilter(fallbackFlag: unknown, filter: Record<string, unknown>, requestFilter?: FilterSpec): void {
  if (fallbackFlag === true && (Object.keys(filter).length > 0 || requestFilter !== undefined)) {
    throw new KestrelBootError("content/default", "a fixed filter together with fallback=true is refused; fallback fills a field from any default locale, whatever its status, so a filtered read must not use it — resolve the page through site.resolve instead", "step-argument");
  }
}

function emptyDocument(model: ContentModel, type: string, fallback?: boolean): Record<string, unknown> {
  const doc: Record<string, unknown> = Object.fromEntries(Object.keys(model.types[type]?.fields ?? {}).map((f) => [f, null]));
  if (fallback) doc._locales = {};
  if (model.locales && model.locales.length > 0) doc._translations = Object.fromEntries(model.locales.map((l) => [l, false]));
  return doc;
}

function describeContent(content: ContentInstance) {
  const model = content.model();
  const docSchema = (type: string): JsonSchema => documentSchema(model, type);
  const writeSchema = (type: string, mode: "create" | "update"): JsonSchema => {
    const fields = model.types[type]?.fields ?? {};
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [name, raw] of Object.entries(fields)) {
      const def = contentFieldDefinition(raw);
      const nullable = mode === "update" ? !(content.rejectNullRequired && def.required && !def.localized) : !def.required;
      properties[name] = fieldSchema(raw, nullable);
      if (mode === "create" && def.required) required.push(name);
    }
    if (model.locales) properties.locale = { type: "string", enum: model.locales };
    const schema: JsonSchema = { type: "object", properties, additionalProperties: false };
    if (required.length > 0) schema.required = required;
    return schema;
  };
  const localeQuery = (): Record<string, JsonSchema> => (model.locales ? { locale: { type: "string", enum: model.locales } } : {});
  const writeQuery = (never = ""): Record<string, JsonSchema> => ({ ...localeQuery(), expectedUpdatedAt: { type: "integer", minimum: 0, description: `updatedAt of the document as last read${never}; a different stored value answers 409` } });
  const requiredQuery = (verb: string, arg: string): string[] | undefined => (writeArgument(verb, arg).required ? [EXPECTED] : undefined);
  const missing = (verb: string, arg: string): string => (writeArgument(verb, arg).required ? `, missing ${EXPECTED}` : "");
  const STALE = "expectedUpdatedAt is stale (details.reason \"stale\", details.updatedAt)";
  const pageSchema = (type: string): JsonSchema => ({ type: "object", properties: { items: { type: "array", items: docSchema(type) }, total: { type: "number" } }, required: ["items", "total"] });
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
    validate: (arg: string) => ({ effect: "none" as const, summary: `Validate a ${typeOf(arg)} payload`, reads: [], writes: [], input: writeSchema(typeOf(arg), "create"), query: localeQuery(), errors: { 400: "validation failed" }, atomicSafe: true }),
    create: (arg: string) => ({ effect: "write" as const, summary: `Create a ${typeOf(arg)}`, reads: [], writes: ["result"], input: writeSchema(typeOf(arg), "create"), query: localeQuery(), output: docSchema(typeOf(arg)), errors: { 400: "validation failed", 409: "a document with that id already exists" }, atomicSafe: true }),
    createWithId: (arg: string) => ({
      effect: "write" as const,
      summary: `Create a ${typeOf(arg)} under params.id, which must be a lower-case UUID; otherwise exactly content.create`,
      reads: ["params.id"],
      writes: ["result"],
      input: writeSchema(typeOf(arg), "create"),
      query: localeQuery(),
      output: docSchema(typeOf(arg)),
      errors: { 400: "validation failed, or params.id is not a lower-case UUID", 409: "the id is taken (`details.reason` `exists`)" },
      atomicSafe: true,
    }),
    planImport: (arg: string) => ({
      effect: "read" as const,
      summary: `Compare a ${typeOf(arg)} to import with the stored document of params.id, else with the one holding the same value in a unique field, and write the verdict to importCheck; writes nothing else`,
      reads: model.types[typeOf(arg)]?.kind === "single" ? [] : ["params.id"],
      writes: ["importCheck"],
      input: writeSchema(typeOf(arg), "update"),
      query: localeQuery(),
      errors: { 400: "validation failed, an unknown locale, or params.id is not a lower-case UUID" },
      atomicSafe: true,
    }),
    set: (arg: string) => ({ effect: "write" as const, summary: `Replace the ${typeOf(arg)} document`, reads: [], writes: ["result"], input: writeSchema(typeOf(arg), "create"), query: writeQuery(", or 0 for a single that was never stored"), requiredQuery: requiredQuery("set", arg), output: docSchema(typeOf(arg)), errors: { 400: `validation failed${missing("set", arg)}`, 409: STALE }, atomicSafe: true }),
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
      query: { ...localeQuery(), limit: { type: "integer", minimum: 1, maximum: content.maxLimit }, offset: { type: "integer", minimum: 0 }, sort: sortQuery(arg), ...filterQueryOf(arg) },
      output: pageSchema(typeOf(arg)),
      errors: { 400: listFilterSpec(model, arg) === undefined ? "invalid limit, offset, sort or locale" : "invalid limit, offset, sort, locale or filter value (details.reason invalid-filter-value, unsupported-filter-operator or conflicting-filter-operators)" },
      atomicSafe: true,
    }),
    update: (arg: string) => ({ effect: "write" as const, summary: `Update a ${typeOf(arg)}`, reads: ["params.id"], writes: ["result"], input: writeSchema(typeOf(arg), "update"), query: writeQuery(), requiredQuery: requiredQuery("update", arg), output: docSchema(typeOf(arg)), errors: { 400: `validation failed${missing("update", arg)}`, 404: "not found", 409: STALE }, atomicSafe: true }),
    remove: (arg: string) => ({ effect: "write" as const, summary: `Delete a ${typeOf(arg)}`, reads: ["params.id"], writes: ["result"], output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }, errors: { 400: "missing id" }, atomicSafe: true }),
    removeTranslation: (arg: string) => ({
      effect: "write" as const,
      summary: `Remove one translation of a ${typeOf(arg)} (locale from the route or ?locale=); the document stays in its other locales`,
      reads: ["params.id"],
      writes: ["result"],
      query: writeQuery(),
      requiredQuery: requiredQuery("removeTranslation", arg),
      output: docSchema(typeOf(arg)),
      errors: { 400: `unknown or missing locale${missing("removeTranslation", arg)}`, 404: "document or translation not found", 409: `last translation – remove the document; or ${STALE}` },
      atomicSafe: true,
    }),
    translationState: (arg: string) => ({
      effect: "read" as const,
      summary: `Where each locale of a ${typeOf(arg)} stands against the default locale: translated, when its content last changed, the default-locale state it was saved on, and whether it is stale`,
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
      query: { locale: { type: "string", enum: model.locales ?? [] }, expectedUpdatedAt: { type: "integer", minimum: 0, description: `updatedAt of the document as last read; a different stored value answers 409` } },
      requiredQuery: requiredQuery("markTranslationCurrent", arg),
      errors: { 400: `unknown locale, the default locale, or missing id${missing("markTranslationCurrent", arg)}`, 404: "document or translation not found", 409: "the stored updatedAt differs from expectedUpdatedAt" },
      atomicSafe: true,
    }),
    expect: (arg: string) => ({
      effect: "read" as const,
      summary: `Refuse the run unless the stored ${typeOf(arg)} still has the updatedAt the caller read; writes nothing`,
      reads: ["params.id"],
      writes: [],
      query: { expectedUpdatedAt: { type: "integer", minimum: 0, description: "updatedAt of the document as last read; a different stored value answers 409" } },
      requiredQuery: [EXPECTED],
      errors: { 400: `missing id, or missing ${EXPECTED}`, 404: "not found", 409: STALE },
      atomicSafe: true,
    }),
    describeModel: { effect: "none" as const, summary: "The content model: locales, default locale and every type with its fields", reads: [], writes: ["result"], output: MODEL_SCHEMA, atomicSafe: true },
    trash: (arg: string) => ({ effect: "write" as const, summary: `Keep the stored ${typeOf(arg)} document of params.id, every locale of it, in the trash; the document stays until a step removes it`, reads: ["params.id", "identity?"], writes: [], errors: { 400: "missing id", 404: "not found" }, atomicSafe: true }),
    trashTranslation: (arg: string) => ({ effect: "write" as const, summary: `Keep one locale of the stored ${typeOf(arg)} document of params.id in the trash; a locale that holds nothing keeps nothing`, reads: ["params.id", "params.locale?", "identity?"], writes: [], query: localeQuery(), errors: { 400: "missing id or locale, or an unknown locale", 404: "not found" }, atomicSafe: true }),
    listTrash: (arg: string) => ({ effect: "read" as const, summary: `One page of the ${typeOf(arg)} trash, newest first: a deleted document, with the entries of its other locales, or a translation removed from a document`, reads: [], writes: ["result"], query: { limit: { type: "integer", minimum: 1, maximum: content.maxLimit }, offset: { type: "integer", minimum: 0 } }, output: { type: "object", properties: { items: { type: "array", items: ITEM_SCHEMA }, total: { type: "number" }, recordsActor: { type: "boolean", description: "whether the entries record who deleted them (trashRecordsActor); without it every deletedBy is empty" } }, required: ["items", "total", "recordsActor"] }, errors: { 400: "invalid limit or offset" }, atomicSafe: true }),
    loadTrash: (arg: string) => ({ effect: "read" as const, summary: `Put the ${parseStepArgument(arg).raw.kind ?? "trash"} entry of params.entry into the body and set params.id to its document, so the steps behind it write it back like a save; the entry stays until content.dropTrash`, reads: ["params.entry"], writes: ["params.id", "body", "payload"], errors: { 400: "missing entry", 404: "no such entry of this type and kind" }, atomicSafe: true }),
    requireRestorable: (arg: string) => ({ effect: "read" as const, summary: `Refuse to write back the entry of params.entry when importCheck names a conflict (a taken or reserved public path, a value that must be unique), or, for a deleted document, when it exists again; with the argument liveField and live, also a document, or a translation of a document, whose liveField holds live, and with always every document and translation, unless the request carries confirmed`, reads: ["params.entry", "importCheck?"], writes: [], query: { confirmed: { type: "boolean", description: "admits an entry the argument liveField and live, or always, mark as live" } }, errors: { 400: "missing entry", 404: `no such ${typeOf(arg)} entry`, 409: "details.reason names why: path, unique, exists, confirm" }, atomicSafe: true }),
    dropTrash: (arg: string) => ({ effect: "write" as const, summary: `Remove the ${typeOf(arg)} entry of params.entry once it is written back, and put back the translation state the locale had when it was trashed; the entries of a restored document's other locales stay as translations to restore`, reads: ["params.entry"], writes: [], errors: { 400: "missing entry", 404: "no such entry" }, atomicSafe: true }),
    anonymizeTrashActor: { effect: "write" as const, summary: "Clear the recorded deleter of every trash entry that names the user in `params.id` or the event payload's `id`; the entries stay", reads: ["params.id", "payload"], writes: ["result"], output: { type: "object", properties: { entries: { type: "number" } }, required: ["entries"] }, errors: { 400: "no user id, or the module has no trash" }, atomicSafe: true },
    selectTrash: (arg: string) => ({ effect: "read" as const, summary: `Select the ${typeOf(arg)} trash entries of body.ids, and those of the other locales of each deleted document among them, into result.entries for content.purgeTrash, reporting the unknown ids in result.skipped`, reads: [], writes: ["result"], input: IDS_INPUT, output: SELECTION_SCHEMA, errors: { 400: IDS_REFUSAL }, atomicSafe: true }),
    selectAllTrash: (arg: string) => ({ effect: "read" as const, summary: `Select every ${typeOf(arg)} trash entry into result.entries for content.purgeTrash`, reads: [], writes: ["result"], output: SELECTION_SCHEMA, atomicSafe: true }),
    selectExpiredTrash: (arg: string) => ({ effect: "read" as const, summary: `Select the ${typeOf(arg)} trash entries whose trashRetentionDays have run out into result.entries for content.purgeTrash`, reads: [], writes: ["result"], output: SELECTION_SCHEMA, atomicSafe: true }),
    purgeTrash: (arg: string) => ({ effect: "write" as const, summary: `Delete the ${typeOf(arg)} entries a select step put in result.entries for good, and answer their ids in result.ids`, reads: ["result"], writes: ["result"], output: PURGED_SCHEMA, errors: { 400: "no selection before it" }, atomicSafe: true }),
  };
}

const STATE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    source: { type: "string", description: "the default locale" },
    sourceChangedAt: { type: ["number", "null"], description: "when the localized content of the default locale last changed; null if never recorded" },
    locales: {
      type: "object",
      additionalProperties: {
        type: "object",
        properties: {
          translated: { type: "boolean" },
          changedAt: { type: ["number", "null"] },
          basedOn: { type: ["number", "null"], description: "the sourceChangedAt this locale was saved or confirmed on" },
          stale: { type: "boolean", description: "translated, and the default locale changed after it" },
        },
        required: ["translated", "changedAt", "basedOn", "stale"],
      },
    },
  },
  required: ["id", "source", "sourceChangedAt", "locales"],
};

const FIELD_SCHEMA = {
  oneOf: [
    { type: "string" },
    { type: "object", properties: { type: { type: "string" }, required: { type: "boolean" }, unique: { type: "boolean" }, localized: { type: "boolean" }, options: { type: "array", items: { type: "string" } }, to: { type: "string" } }, required: ["type"], additionalProperties: false },
  ],
};
const MODEL_SCHEMA = {
  type: "object",
  properties: {
    locales: { type: "array", items: { type: "string" } },
    defaultLocale: { type: "string" },
    types: {
      type: "object",
      additionalProperties: {
        type: "object",
        properties: { kind: { type: "string", enum: ["single", "multi"] }, fields: { type: "object", additionalProperties: FIELD_SCHEMA }, completeWhen: { type: "object", properties: { field: { type: "string" }, equals: { type: "string" } }, required: ["field", "equals"] } },
        required: ["kind", "fields"],
      },
    },
  },
  required: ["types"],
};

export default defineModule({
  name: "content/default",
  provides: [CONTENT],
  requires: [PERSISTENCE],
  configSchema,

  async setup(config, deps): Promise<ContentInstance> {
    const model: ContentModel = { types: boundaryCast<ContentModel["types"]>(config.types, "host") };
    if (config.locales !== undefined) model.locales = config.locales;
    if (config.defaultLocale !== undefined) model.defaultLocale = config.defaultLocale;
    const created = await createContentDefault(model, deps.get(PERSISTENCE), Date.now, { rejectNullRequired: config.rejectNullRequired, indexes: config.indexes, ...(config.trashRetentionDays === undefined ? {} : { trashRetentionDays: config.trashRetentionDays, trashRecordsActor: config.trashRecordsActor }) });
    return { ...created, maxLimit: config.maxLimit, defaultLimit: config.defaultLimit ?? config.maxLimit, rejectNullRequired: config.rejectNullRequired, liveWhen: { liveWhen: config.liveWhen, unfilteredPipelines: config.unfilteredPipelines } };
  },

  attach: (content, kestrel) => {
    checkLiveWhenWiring(kestrel, content.liveWhen);
  },

  steps: (content) => ({
    validate: stepFactory(checked(content, "validate", (type: string) => async (ctx: Context) => {
      const result = content.validate(type, payloadOf(ctx), "create", localeOf(ctx));
      if (!result.ok) return ctx.fail("VALIDATION", `${type}: ${result.errors.map((e) => `${e.field} ${e.message}`).join("; ")}`, { fields: result.errors });
      return ok(ctx);
    })),
    create: stepFactory(checked(content, "create", (type: string) => async (ctx: Context) => {
      const created = await content.create(type, payloadOf(ctx), localeOf(ctx));
      if (isErr(created)) return ctx.fail(created.error);
      return ok({ ...ctx, result: created.value });
    })),
    createWithId: stepFactory(checked(content, "createWithId", (type: string) => async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const created = await content.imports.createWithId(type, ctx.params.id, payloadOf(ctx), localeOf(ctx));
      if (isErr(created)) return ctx.fail(created.error);
      return ok({ ...ctx, result: created.value });
    })),
    planImport: stepFactory(checked(content, "planImport", (type: string) => async (ctx: Context) => {
      const single = content.model().types[type]?.kind === "single";
      if (!single && !ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const planned = await content.imports.planImport(type, single ? undefined : ctx.params.id, payloadOf(ctx), localeOf(ctx));
      if (isErr(planned)) return ctx.fail(planned.error);
      return ok({ ...ctx, importCheck: planned.value });
    })),
    set: stepFactory(checked(content, "set", (arg: string) => async (ctx: Context) => {
      const { type } = writeArgument("set", arg);
      const expected = expectedOf(ctx);
      if (isErr(expected)) return expected;
      const stored = await content.guarded.set(type, payloadOf(ctx), { ...localeOf(ctx), ...expected.value });
      if (isErr(stored)) return ctx.fail(stored.error);
      return ok({ ...ctx, result: stored.value });
    })),
    get: stepFactory(checked(content, "get", (arg: string) => {
      const { target: type, fixed } = parseStepArgument(arg);
      const { fallback: fallbackFlag, ...filter } = fixed;
      assertNoFallbackWithFilter(fallbackFlag, filter);
      return async (ctx: Context) => {
        const notFound = () => ctx.fail("NOT_FOUND", `${type}${ctx.params.id ? `/${ctx.params.id}` : ""} not found`);
        const options = localeOf(ctx, fixed);
        const model = content.model();
        const viewResult = await publishedLocale(content, type, ctx.params.id, options.locale, filter, { fallback: options.fallback ?? false });
        if (isErr(viewResult)) return ctx.fail(viewResult.error);
        const doc = viewResult.value ?? (model.types[type]?.kind === "single" && Object.keys(filter).length === 0 ? emptyDocument(model, type, options.fallback) : null);
        if (!doc) return notFound();
        return ok({ ...ctx, result: doc });
      };
    })),
    list: stepFactory(checked(content, "list", (arg: string) => {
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
        const searchedFields = filtered.length === 0 ? undefined : [...new Set([...(ctx.searchedFields ?? []), ...filtered])];
        return ok({ ...ctx, ...(searchedFields === undefined ? {} : { searchedFields }), result: { items: narrowed.value, total: page.value.total } });
      };
    })),
    update: stepFactory(checked(content, "update", (arg: string) => async (ctx: Context) => {
      const { type } = writeArgument("update", arg);
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const expected = expectedOf(ctx);
      if (isErr(expected)) return expected;
      const updated = await content.guarded.update(type, ctx.params.id, payloadOf(ctx), { ...localeOf(ctx), ...expected.value });
      if (isErr(updated)) return ctx.fail(updated.error);
      return ok({ ...ctx, result: updated.value });
    })),
    remove: stepFactory(checked(content, "remove", (type: string) => async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const removed = await content.remove(type, ctx.params.id);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: { ok: true } });
    })),
    describeModel: async (ctx: Context) => ok({ ...ctx, result: content.model() }),
    translationState: stepFactory(checked(content, "translationState", (type: string) => {
      assertTranslatable(content, `content.translationState:${type}`, type);
      return async (ctx: Context) => {
        const multi = content.model().types[type]?.kind === "multi";
        if (multi && !ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const state = await content.translations.state(type, ctx.params.id);
        if (isErr(state)) return ctx.fail(state.error);
        if (state.value === null) return ctx.fail("NOT_FOUND", `${type}${ctx.params.id ? `/${ctx.params.id}` : ""} not found`);
        return ok({ ...ctx, result: state.value });
      };
    })),
    translationStates: stepFactory(checked(content, "translationStates", (type: string) => {
      assertTranslatable(content, `content.translationStates:${type}`, type);
      if (content.model().types[type]?.kind !== "multi") throw new KestrelBootError("content/default", `content.translationStates:${type}: only a multi type is read by ids`, "step-argument");
      return async (ctx: Context) => {
        const ids = idsOf(ctx);
        if (ids.length === 0) return ctx.fail("VALIDATION", "content/default: missing ids");
        if (ids.length > MAX_STATE_IDS) return ctx.fail("VALIDATION", `content/default: at most ${MAX_STATE_IDS} ids`);
        const states = await content.translations.states(type, ids);
        if (isErr(states)) return ctx.fail(states.error);
        return ok({ ...ctx, result: states.value });
      };
    })),
    markTranslationCurrent: stepFactory(checked(content, "markTranslationCurrent", (arg: string) => {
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
    })),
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
    expect: stepFactory(
      checked(content, "expect", (type: string) => {
        if (content.model().types[type]?.kind === "single") throw new KestrelBootError("content/default", `content.expect:${type}: "${type}" is a single type, which has no id to compare; expect is for multi types`, "step-argument");
        return async (ctx: Context) => {
          if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
          const expected = expectedOf(ctx);
          if (isErr(expected)) return expected;
          if (expected.value.expectedUpdatedAt === undefined) return ctx.fail("VALIDATION", `content/default: expect:${type} needs expectedUpdatedAt`);
          const stored = await content.guarded.expect(type, ctx.params.id, expected.value.expectedUpdatedAt);
          if (isErr(stored)) return ctx.fail(stored.error);
          return ok(ctx);
        };
      }),
    ),
    removeTranslation: stepFactory(checked(content, "removeTranslation", (arg: string) => async (ctx: Context) => {
      const { type } = writeArgument("removeTranslation", arg);
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const locale = localeOf(ctx).locale;
      if (locale === undefined) return ctx.fail("VALIDATION", "missing locale");
      const expected = expectedOf(ctx);
      if (isErr(expected)) return expected;
      const removed = await content.guarded.removeTranslation(type, ctx.params.id, locale, expected.value);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok({ ...ctx, result: removed.value });
    })),
  }),

  describe: describeContent,
});
