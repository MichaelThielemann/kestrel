import { createHash } from "node:crypto";
import type { Content, ContentDocument, ContentError, ContentModel, FieldDefinition, FieldError, FieldType, LocaleOptions, TypeDefinition, Validation } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { localeColumnKey, localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { BASED_ON, CHANGED, numberOrNull, stampColumn, stampsOf, stateOf, type TranslationStates } from "./state.ts";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { noteRead } from "@michaelthielemann/kestrel/reads";
import type { Err } from "@michaelthielemann/kestrel/result";
import type { Document, FieldType as StorageType, Filter, FindOptions, Persistence, PersistenceError, Schema } from "@michaelthielemann/kestrel-contracts/persistence2";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { collectionIndexes, type TypeIndexes } from "./indexes.ts";
import { createContentTrash, TRASH_COLLECTION, type ContentTrash, type TrashOptions } from "./trash.ts";

/** The members every document carries and the system sets: `id`, `createdAt`, `updatedAt`. A filter or sort may name them on any type. */
export const SYSTEM_FIELDS: ReadonlySet<string> = new Set(["id", "createdAt", "updatedAt"]);
const RESERVED = SYSTEM_FIELDS;
/** The characters a locale code may contain: letters, digits, `_` and `-`. */
export const LOCALE_CODE = /^[A-Za-z0-9_-]+$/;
/** The field names a content type may not declare: `sortable` and `filter` are step arguments of `content.list`. */
export const RESERVED_FIELDS: ReadonlySet<string> = new Set(["sortable", "filter"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The `persistence@2` type each content field type is stored as. */
export const FIELD_STORAGE: Readonly<Record<FieldType, StorageType>> = { text: "string", richtext: "string", slug: "string", enum: "string", ref: "string", number: "number", date: "number", boolean: "boolean", json: "json" };

function isCalendarDay(day: string): boolean {
  const ms = Date.parse(day);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

function check(def: FieldDefinition, value: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  switch (def.type) {
    case "text":
    case "richtext":
      return typeof value === "string" ? { ok: true, value } : { ok: false, message: "expected a string" };
    case "slug":
      if (typeof value !== "string") return { ok: false, message: "expected a string" };
      return SLUG.test(value) ? { ok: true, value } : { ok: false, message: 'expected a slug like "my-page"' };
    case "ref":
      return typeof value === "string" && value !== "" ? { ok: true, value } : { ok: false, message: "expected a reference id" };
    case "enum":
      return typeof value === "string" && (def.options ?? []).includes(value) ? { ok: true, value } : { ok: false, message: `expected one of ${(def.options ?? []).join(", ")}` };
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? { ok: true, value } : { ok: false, message: "expected a number" };
    case "boolean":
      return typeof value === "boolean" ? { ok: true, value } : { ok: false, message: "expected a boolean" };
    case "date": {
      const ms = typeof value === "number" ? value : typeof value === "string" && (ISO_DATE.test(value) || ISO_DATE_TIME.test(value)) && isCalendarDay(value.slice(0, 10)) ? Date.parse(value) : Number.NaN;
      return Number.isFinite(ms) ? { ok: true, value: ms } : { ok: false, message: "expected an ISO date with offset or milliseconds" };
    }
    case "json":
      return value !== undefined ? { ok: true, value } : { ok: false, message: "expected a value" };
  }
}

function hasLocalizedField(model: ContentModel): boolean {
  return Object.values(model.types).some((type) => Object.values(type.fields).some((raw) => contentFieldDefinition(raw).localized === true));
}

function assertLocaleCodes(model: ContentModel): void {
  const unusable = [...(model.locales ?? []), ...(model.defaultLocale === undefined ? [] : [model.defaultLocale])].find((code) => !LOCALE_CODE.test(code));
  if (unusable !== undefined) throw new Error(`content/default: locale "${unusable}" is no valid code: a code may only contain letters, digits, "_" and "-"`);
}

function assertLocaleColumns(model: ContentModel): void {
  const seen = new Map<string, string>();
  for (const code of new Set(model.locales ?? [])) {
    const key = localeColumnKey(code).toLowerCase();
    const other = seen.get(key);
    if (other !== undefined) throw new Error(`content/default: locales "${other}" and "${code}" would share one column per localized field; a column name ignores case and maps "-" to "_"`);
    seen.set(key, code);
  }
}

export function validateModel(model: ContentModel): void {
  const locales = model.locales ?? [];
  for (const [name, type] of Object.entries(model.types)) {
    if (!type.completeWhen) continue;
    const raw = type.fields[type.completeWhen.field];
    if (!raw) throw new Error(`content/default: completeWhen of "${name}" names unknown field "${type.completeWhen.field}"`);
    if (!contentFieldDefinition(raw).localized) throw new Error(`content/default: completeWhen of "${name}" needs a localized field`);
  }
  assertLocaleCodes(model);
  if (model.locales !== undefined) {
    if (locales.length === 0) throw new Error("content/default: locales must not be empty");
    if (model.defaultLocale === undefined || !locales.includes(model.defaultLocale)) throw new Error("content/default: defaultLocale must be one of locales");
  }
  for (const [name, type] of Object.entries(model.types)) {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`content/default: invalid type name "${name}"`);
    if (name === TRASH_COLLECTION) throw new Error(`content/default: type name "${name}" is reserved for the trash`);
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      if (RESERVED.has(field) || field.startsWith("_") || field.includes("__")) throw new Error(`content/default: field name "${field}" of "${name}" is reserved – names starting with "_" belong to the system`);
      if (RESERVED_FIELDS.has(field)) throw new Error(`content/default: field name "${field}" of "${name}" is reserved – "${field}" is reserved for a step argument of content.list`);
      if (!(def.type in FIELD_STORAGE)) throw new Error(`content/default: unknown field type "${String(def.type)}" in "${name}.${field}"`);
      if (def.type === "enum" && (def.options === undefined || def.options.length === 0)) throw new Error(`content/default: enum "${name}.${field}" needs options`);
      if (def.type === "ref" && (def.to === undefined || def.to === "")) throw new Error(`content/default: ref "${name}.${field}" needs a target (to)`);
      if (def.localized && locales.length === 0) throw new Error(`content/default: "${name}.${field}" is localized but the model declares no locales`);
    }
  }
  if (hasLocalizedField(model)) assertLocaleColumns(model);
}

function fieldFailure(type: string, errors: FieldError[]): Err<KestrelError<"VALIDATION">> {
  return err(failure("VALIDATION", `${type}: ${errors.map((e) => `${e.field} ${e.message}`).join("; ")}`, { details: { fields: errors } }));
}

/** Options of a {@link GuardedWrites} write: `expectedUpdatedAt` is the `updatedAt` of the document as the caller last read it. */
export interface WriteOptions extends LocaleOptions {
  expectedUpdatedAt?: number;
}

/** The `expectedUpdatedAt` of a `set` that expects its single type never to have been stored. */
export const NEVER_STORED = 0;

/** The id `set` gives a single type it stores first: the same for every write of that type, so two first writes cannot both create it. */
export function singleId(type: string): string {
  const hex = createHash("sha1").update(`content/default single ${type}`).digest("hex");
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The writes of `content/default` with a precondition. With `expectedUpdatedAt`, a document whose stored `updatedAt`
 * differs is not written: the write answers `CONFLICT` with `details: { reason: "stale", updatedAt }`, the stored value,
 * or `null` for a single type that was never stored. `set` with {@link NEVER_STORED} expects the single never to have
 * been stored: it creates it, or answers the stale conflict with the stored `updatedAt`. Comparison and write are one
 * persistence statement. Without `expectedUpdatedAt` they behave like the `content@1` methods of the same name.
 */
export interface GuardedWrites {
  set(type: string, data: Record<string, unknown>, options?: WriteOptions): Promise<Result<ContentDocument, ContentError>>;
  update(type: string, id: string, patch: Record<string, unknown>, options?: WriteOptions): Promise<Result<ContentDocument, ContentError>>;
  removeTranslation(type: string, id: string, locale: string, options?: { expectedUpdatedAt?: number }): Promise<Result<ContentDocument, ContentError>>;
  /** Writes nothing: `NOT_FOUND` for a document that is gone, the stale `CONFLICT` for one whose stored `updatedAt` is not `expectedUpdatedAt`. */
  expect(type: string, id: string, expectedUpdatedAt: number): Promise<Result<void, ContentError>>;
}

/** The write and the check of `content/default` for documents taken from a file; neither is part of `content@1`. */
export interface ImportWrites {
  /** `create` under the given `id`, which must be a lower-case UUID (else `VALIDATION`); a taken id is `CONFLICT` with `details.reason: "exists"`. */
  createWithId(type: string, id: string, data: Record<string, unknown>, options?: LocaleOptions): Promise<Result<ContentDocument, ContentError>>;
  /**
   * Compares `data` with the stored document of `id` (the one document of a single type), else with the document
   * holding the same value in a unique field, and answers the verdict. Only the fields `data` names are compared, in
   * the given locale; a field `data` leaves out is not compared and not required, so a translation of a stored
   * document can be checked too. Writes nothing.
   */
  planImport(type: string, id: string | undefined, data: Record<string, unknown>, options?: LocaleOptions): Promise<Result<ImportCheck, ContentError>>;
}

export type { LocaleTranslationState, TranslationState, TranslationStates } from "./state.ts";

/** `content@1` plus the {@link GuardedWrites}, {@link ImportWrites} and {@link TranslationStates} the steps of `content/default` use, and the {@link ContentTrash} when `trashRetentionDays` is configured. */
export type ContentDefault = Content & { guarded: GuardedWrites; imports: ImportWrites; translations: TranslationStates; trash?: ContentTrash };

/** Behaviour switches of `createContentDefault` that are not part of the `content@1` model. */
export interface ContentDefaultOptions extends TrashOptions {
  /** An update that sets a required field to an explicit `null` is refused for fields that are not localized. Default `false`. */
  rejectNullRequired?: boolean;
  /** Secondary indexes per type, as lists of field names of the model (or `createdAt`, `updatedAt`). An index on a localized field is built for every locale. */
  indexes?: TypeIndexes;
}

export async function createContentDefault(model: ContentModel, db: Persistence, now: () => number = Date.now, options: ContentDefaultOptions = {}): Promise<ContentDefault> {
  validateModel(model);
  const locales = model.locales ?? [];
  const defaultLocale = model.defaultLocale;
  const rejectNullRequired = options.rejectNullRequired === true;

  const typeOf = (name: string): TypeDefinition => {
    const type = Object.hasOwn(model.types, name) ? model.types[name] : undefined;
    if (!type) throw new Error(`content/default: unknown type "${name}"`);
    return type;
  };
  const localeOf = (options?: LocaleOptions): Result<string | undefined, KestrelError<"VALIDATION">> => {
    if (options?.locale === undefined) return ok(defaultLocale);
    if (!locales.includes(options.locale)) return err(failure("VALIDATION", `content/default: unknown locale "${options.locale}"`));
    return ok(options.locale);
  };
  const column = (field: string, def: FieldDefinition, locale: string | undefined): string => (def.localized ? localizedColumn(field, locale ?? "") : field);

  const localizedFieldsOf = (typeName: string): Array<[string, FieldDefinition]> =>
    Object.entries(typeOf(typeName).fields).map(([f, raw]) => [f, contentFieldDefinition(raw)] as [string, FieldDefinition]).filter(([, def]) => def.localized);
  const isTracked = (typeName: string): boolean => defaultLocale !== undefined && locales.length > 0 && localizedFieldsOf(typeName).length > 0;

  for (const [name, type] of Object.entries(model.types)) {
    const schema: Schema = { createdAt: "number", updatedAt: "number" };
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      const stored = def.unique ? { type: FIELD_STORAGE[def.type], unique: true } : FIELD_STORAGE[def.type];
      if (def.localized) for (const locale of locales) schema[column(field, def, locale)] = stored;
      else schema[field] = stored;
    }
    if (isTracked(name)) {
      for (const locale of locales) {
        schema[stampColumn(CHANGED, locale)] = "number";
        schema[stampColumn(BASED_ON, locale)] = "number";
      }
    }
    const prepared = await db.ensureCollection(name, schema, { indexes: collectionIndexes(model, name, options.indexes ?? {}) });
    if (isErr(prepared)) throw new Error(`content/default: cannot prepare collection "${name}": ${prepared.error.message}`);
  }

  const validate = (typeName: string, data: Record<string, unknown>, mode: "create" | "update", localeOptions?: LocaleOptions): Validation => {
    const type = typeOf(typeName);
    const errors: FieldError[] = [];
    if (localeOptions?.locale !== undefined && !locales.includes(localeOptions.locale)) errors.push({ field: "locale", message: `unknown locale "${localeOptions.locale}"` });
    const out: Record<string, unknown> = {};
    for (const field of Object.keys(data)) {
      if (RESERVED.has(field)) errors.push({ field, message: "is set by the system" });
      else if (!Object.hasOwn(type.fields, field)) errors.push({ field, message: "unknown field" });
    }
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      const value = data[field];
      if (value === undefined || value === null) {
        if (def.required && (mode === "create" || (rejectNullRequired && value === null && !def.localized))) errors.push({ field, message: "required" });
        else if (value === null) out[field] = null;
        continue;
      }
      const result = check(def, value);
      if (result.ok) out[field] = result.value;
      else errors.push({ field, message: result.message });
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, data: out };
  };

  const toRow = (typeName: string, fields: Record<string, unknown>, locale: string | undefined): Record<string, unknown> => {
    const type = typeOf(typeName);
    const row: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(fields)) row[column(field, contentFieldDefinition(boundaryCast<FieldType | FieldDefinition>(type.fields[field], "host")), locale)] = value;
    return row;
  };

  const translatedLocales = (typeName: string, row: Document): Record<string, boolean> => {
    const localized = localizedFieldsOf(typeName);
    const decisive = localized.some(([, def]) => def.required) ? localized.filter(([, def]) => def.required) : localized;
    const translations: Record<string, boolean> = {};
    for (const l of locales) translations[l] = decisive.length > 0 && decisive.every(([f, def]) => row[column(f, def, l)] !== null && row[column(f, def, l)] !== undefined);
    return translations;
  };

  const stampPatch = (typeName: string, existing: Document | null, fields: Record<string, unknown>, locale: string | undefined, at: number, replace: boolean): Record<string, unknown> => {
    if (locale === undefined || defaultLocale === undefined || !isTracked(typeName)) return {};
    const changed = localizedFieldsOf(typeName).some(([field, def]) => def.type !== "enum" && (replace || Object.hasOwn(fields, field)) && !deepEqual(fields[field] ?? null, existing?.[column(field, def, locale)] ?? null));
    if (!changed) return {};
    return stampsOf(existing, locale, defaultLocale, at);
  };

  const fromRow = (typeName: string, row: Document, locale: string | undefined, fallback = false): ContentDocument => {
    const type = typeOf(typeName);
    const doc: Record<string, unknown> = { id: row.id, createdAt: row.createdAt, updatedAt: row.updatedAt };
    const origins: Record<string, string> = {};
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      if (!def.localized) {
        doc[field] = row[field] ?? null;
        continue;
      }
      const own = row[column(field, def, locale)];
      if (own !== undefined && own !== null) {
        doc[field] = own;
        if (fallback && locale !== undefined) origins[field] = locale;
        continue;
      }
      const inherited = fallback ? row[column(field, def, defaultLocale)] : undefined;
      doc[field] = inherited ?? null;
      if (fallback && inherited !== undefined && inherited !== null && defaultLocale !== undefined) origins[field] = defaultLocale;
    }
    if (fallback) doc._locales = origins;
    if (locales.length > 0) doc._translations = translatedLocales(typeName, row);
    return boundaryCast<ContentDocument>(doc, "host");
  };

  const toFilter = (typeName: string, filter: Filter, locale: string | undefined): Filter => {
    const type = typeOf(typeName);
    const out: Filter = {};
    for (const [field, value] of Object.entries(filter)) {
      if (RESERVED.has(field)) {
        out[field] = value;
        continue;
      }
      const raw = Object.hasOwn(type.fields, field) ? type.fields[field] : undefined;
      if (!raw) throw new Error(`content/default: unknown field "${field}" in filter for "${typeName}"`);
      out[column(field, contentFieldDefinition(raw), locale)] = value;
    }
    return out;
  };

  const assertComplete = (typeName: string, merged: Record<string, unknown>, locale: string | undefined): Result<void, ContentError> => {
    const type = typeOf(typeName);
    const rule = type.completeWhen;
    if (!rule || locale === undefined) return ok();
    const stateField = contentFieldDefinition(boundaryCast<FieldType | FieldDefinition>(type.fields[rule.field], "host"));
    if (merged[column(rule.field, stateField, locale)] !== rule.equals) return ok();
    const missing = Object.entries(type.fields)
      .map(([f, raw]) => [f, contentFieldDefinition(raw)] as [string, FieldDefinition])
      .filter(([f, def]) => def.localized && def.required && f !== rule.field && (merged[column(f, def, locale)] === null || merged[column(f, def, locale)] === undefined))
      .map(([f]) => f);
    if (missing.length > 0) return fieldFailure(typeName, [{ field: rule.field, message: `cannot be "${rule.equals}" for ${locale}: ${missing.join(", ")} missing` }]);
    return ok();
  };

  const uniqueConflict = (typeName: string, error: PersistenceError, fields: Record<string, unknown>): Err<ContentError> => {
    const column = error.details?.field;
    if (error.code !== "CONFLICT" || typeof column !== "string") return err(error);
    const field = column.split("__")[0] ?? column;
    if (!Object.hasOwn(typeOf(typeName).fields, field)) return err(error);
    return fieldFailure(typeName, [{ field, message: `must be unique, ${JSON.stringify(fields[field])} exists` }]);
  };

  const assertUnique = async (typeName: string, fields: Record<string, unknown>, locale: string | undefined, exceptId?: string): Promise<Result<void, ContentError>> => {
    const type = typeOf(typeName);
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      if (!def.unique || fields[field] === undefined || fields[field] === null) continue;
      const existing = await db.findOne<Document>(typeName, { [column(field, def, locale)]: fields[field] });
      if (isErr(existing)) return existing;
      if (existing.value && existing.value.id !== exceptId) return fieldFailure(typeName, [{ field, message: `must be unique, ${JSON.stringify(fields[field])} exists` }]);
    }
    return ok();
  };

  const single = (typeName: string) => db.findOne<Document>(typeName, {});

  const idTaken = (typeName: string, id: string): Err<KestrelError<"CONFLICT">> => err(failure("CONFLICT", `${typeName}/${id} already exists`, { details: { reason: "exists" } }));
  const stale = (typeName: string, id: string, updatedAt: unknown): Err<KestrelError<"CONFLICT">> =>
    err(failure("CONFLICT", `${typeName}/${id} was changed since it was read`, { details: { reason: "stale", updatedAt: typeof updatedAt === "number" ? updatedAt : null } }));

  const touched = (row: Document): number => Math.max(now(), (typeof row.updatedAt === "number" ? row.updatedAt : 0) + 1);

  const write = async (typeName: string, existing: Document, patch: Record<string, unknown>, expected: number | undefined): Promise<Result<Document, PersistenceError>> => {
    if (expected === undefined) return db.updateOne<Document>(typeName, existing.id, patch);
    const hits = await db.updateMany(typeName, { id: existing.id, updatedAt: expected }, patch);
    if (isErr(hits)) return hits;
    if (hits.value > 0) return ok({ ...existing, ...patch });
    const row = await db.findOne<Document>(typeName, { id: existing.id });
    if (isErr(row)) return row;
    if (row.value === null) return err(failure("NOT_FOUND", `${typeName}/${existing.id} not found`));
    return stale(typeName, existing.id, row.value.updatedAt);
  };

  const setDocument = async (typeName: string, data: Record<string, unknown>, options: LocaleOptions | undefined, expected: number | undefined): Promise<Result<ContentDocument, ContentError>> => {
    const type = typeOf(typeName);
    if (type.kind !== "single") throw new Error(`content/default: set() is only for single types, "${typeName}" is multi (use create)`);
    const locale = localeOf(options);
    if (isErr(locale)) return locale;
    const validation = validate(typeName, data, "create", options);
    if (!validation.ok) return fieldFailure(typeName, validation.errors);
    const fields = validation.data;
    const complete = assertComplete(typeName, toRow(typeName, fields, locale.value), locale.value);
    if (isErr(complete)) return complete;
    let existing = await single(typeName);
    if (isErr(existing)) return existing;
    if (existing.value === null) {
      if (expected !== undefined && expected !== NEVER_STORED) return err(failure("CONFLICT", `${typeName} was never stored`, { details: { reason: "stale", updatedAt: null } }));
      const at = now();
      const id = singleId(typeName);
      const created = await db.createOne<Document>(typeName, { id, ...toRow(typeName, fields, locale.value), ...stampPatch(typeName, null, fields, locale.value, at, true), createdAt: at, updatedAt: at });
      if (!isErr(created)) return ok(fromRow(typeName, created.value, locale.value));
      if (created.error.code !== "CONFLICT" || typeof created.error.details?.field === "string") return created;
      existing = await single(typeName);
      if (isErr(existing)) return existing;
      if (existing.value === null) return created;
      if (expected !== undefined) return stale(typeName, existing.value.id, existing.value.updatedAt);
    }
    const stored = existing.value;
    if (expected !== undefined && stored.updatedAt !== expected) return stale(typeName, stored.id, stored.updatedAt);
    const cleared: Record<string, unknown> = {};
    for (const [field, raw] of Object.entries(type.fields)) cleared[column(field, contentFieldDefinition(raw), locale.value)] = null;
    const at = touched(stored);
    const row = await write(typeName, stored, { ...cleared, ...toRow(typeName, fields, locale.value), ...stampPatch(typeName, stored, fields, locale.value, at, true), updatedAt: at }, expected);
    if (isErr(row)) return row.error.code === "NOT_FOUND" && expected !== undefined ? stale(typeName, stored.id, null) : row;
    return ok(fromRow(typeName, row.value, locale.value));
  };

  const createDocument = async (typeName: string, data: Record<string, unknown>, options: LocaleOptions | undefined, id: string | undefined): Promise<Result<ContentDocument, ContentError>> => {
    if (typeOf(typeName).kind !== "multi") throw new Error(`content/default: create() is only for multi types, "${typeName}" is single (use set)`);
    const locale = localeOf(options);
    if (isErr(locale)) return locale;
    const validation = validate(typeName, data, "create", options);
    if (!validation.ok) return fieldFailure(typeName, validation.errors);
    const fields = validation.data;
    const unique = await assertUnique(typeName, fields, locale.value);
    if (isErr(unique)) return unique;
    const complete = assertComplete(typeName, toRow(typeName, fields, locale.value), locale.value);
    if (isErr(complete)) return complete;
    if (id !== undefined) {
      const taken = await db.findOne<Document>(typeName, { id });
      if (isErr(taken)) return taken;
      if (taken.value) return idTaken(typeName, id);
    }
    const at = now();
    const row = await db.createOne<Document>(typeName, { ...(id === undefined ? {} : { id }), ...toRow(typeName, fields, locale.value), ...stampPatch(typeName, null, fields, locale.value, at, true), createdAt: at, updatedAt: at });
    if (isErr(row)) return id !== undefined && row.error.code === "CONFLICT" && typeof row.error.details?.field !== "string" ? idTaken(typeName, id) : uniqueConflict(typeName, row.error, fields);
    return ok(fromRow(typeName, row.value, locale.value));
  };

  const matchingDocument = async (typeName: string, id: string | undefined, fields: Record<string, unknown>, locale: string | undefined): Promise<Result<{ stored: Document | null; clash: boolean }, ContentError>> => {
    const type = typeOf(typeName);
    if (type.kind === "single") {
      const stored = await single(typeName);
      return isErr(stored) ? stored : ok({ stored: stored.value, clash: false });
    }
    const byId = id === undefined ? ok(null) : await db.findOne<Document>(typeName, { id });
    if (isErr(byId)) return byId;
    const byUnique = new Map<string, Document>();
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      if (!def.unique || fields[field] === undefined || fields[field] === null) continue;
      const found = await db.findOne<Document>(typeName, { [column(field, def, locale)]: fields[field] });
      if (isErr(found)) return found;
      if (found.value) byUnique.set(found.value.id, found.value);
    }
    const others = [...byUnique.values()].filter((doc) => doc.id !== byId.value?.id);
    if (byId.value) return ok({ stored: byId.value, clash: others.length > 0 });
    return ok({ stored: others[0] ?? null, clash: others.length > 1 });
  };

  const planImport: ImportWrites["planImport"] = async (typeName, id, data, options) => {
    if (id !== undefined && !isGeneratedId(id)) return err(failure("VALIDATION", `content/default: the id of a ${typeName} taken from outside must be a lower-case UUID`));
    const locale = localeOf(options);
    if (isErr(locale)) return locale;
    const validation = validate(typeName, data, "update", options);
    if (!validation.ok) return fieldFailure(typeName, validation.errors);
    const fields = validation.data;
    const match = await matchingDocument(typeName, id, fields, locale.value);
    if (isErr(match)) return match;
    const { stored, clash } = match.value;
    if (stored === null) return ok({ status: "new" });
    if (clash) return ok({ status: "conflict", existingId: stored.id, reason: "unique" });
    const current: Record<string, unknown> = fromRow(typeName, stored, locale.value);
    const same = Object.keys(fields).every((field) => deepEqual(fields[field] ?? null, current[field] ?? null));
    return ok(same ? { status: "unchanged", existingId: stored.id } : { status: "changed", existingId: stored.id, reason: "differs" });
  };

  const updateDocument = async (typeName: string, id: string, patch: Record<string, unknown>, options: LocaleOptions | undefined, expected: number | undefined): Promise<Result<ContentDocument, ContentError>> => {
    typeOf(typeName);
    const locale = localeOf(options);
    if (isErr(locale)) return locale;
    const validation = validate(typeName, patch, "update", options);
    if (!validation.ok) return fieldFailure(typeName, validation.errors);
    const fields = validation.data;
    const unique = await assertUnique(typeName, fields, locale.value, id);
    if (isErr(unique)) return unique;
    const existing = await db.findOne<Document>(typeName, { id });
    if (isErr(existing)) return existing;
    if (existing.value === null) return err(failure("NOT_FOUND", `${typeName}/${id} not found`));
    if (expected !== undefined && existing.value.updatedAt !== expected) return stale(typeName, id, existing.value.updatedAt);
    const complete = assertComplete(typeName, { ...existing.value, ...toRow(typeName, fields, locale.value) }, locale.value);
    if (isErr(complete)) return complete;
    const at = touched(existing.value);
    const row = await write(typeName, existing.value, { ...toRow(typeName, fields, locale.value), ...stampPatch(typeName, existing.value, fields, locale.value, at, false), updatedAt: at }, expected);
    if (isErr(row)) return uniqueConflict(typeName, row.error, fields);
    return ok(fromRow(typeName, row.value, locale.value));
  };

  const expectStored = async (typeName: string, id: string, expected: number): Promise<Result<void, ContentError>> => {
    const type = typeOf(typeName);
    const existing = type.kind === "single" ? await single(typeName) : await db.findOne<Document>(typeName, { id });
    if (isErr(existing)) return existing;
    if (existing.value === null) return err(failure("NOT_FOUND", `${typeName}/${id} not found`));
    if (existing.value.updatedAt !== expected) return stale(typeName, existing.value.id, existing.value.updatedAt);
    return ok();
  };

  const removeTranslationOf = async (typeName: string, id: string, locale: string, expected: number | undefined): Promise<Result<ContentDocument, ContentError>> => {
    const type = typeOf(typeName);
    if (!locales.includes(locale)) return fieldFailure(typeName, [{ field: "locale", message: `unknown locale "${locale}"` }]);
    const existing = type.kind === "single" ? await single(typeName) : await db.findOne<Document>(typeName, { id });
    if (isErr(existing)) return existing;
    if (existing.value === null) return err(failure("NOT_FOUND", `${typeName}/${id} not found`));
    if (expected !== undefined && existing.value.updatedAt !== expected) return stale(typeName, existing.value.id, existing.value.updatedAt);
    const translations = fromRow(typeName, existing.value, defaultLocale)._translations ?? {};
    if (!translations[locale]) return err(failure("NOT_FOUND", `${typeName}/${id} has no ${locale} translation`));
    if (Object.values(translations).filter(Boolean).length === 1) return err(failure("CONFLICT", `${typeName}/${id}: ${locale} is the last translation – remove the document`));
    const cleared: Record<string, unknown> = {};
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      if (def.localized) cleared[column(field, def, locale)] = null;
    }
    if (isTracked(typeName)) {
      cleared[stampColumn(CHANGED, locale)] = null;
      cleared[stampColumn(BASED_ON, locale)] = null;
    }
    const row = await write(typeName, existing.value, { ...cleared, updatedAt: touched(existing.value) }, expected);
    if (isErr(row)) return row;
    return ok(fromRow(typeName, row.value, defaultLocale));
  };

  const locate = async (typeName: string, id: string | undefined): Promise<Result<Document | null, ContentError>> => {
    if (typeOf(typeName).kind === "single") return single(typeName);
    if (id === undefined) return err(failure("VALIDATION", "content/default: a multi type needs an id"));
    return db.findOne<Document>(typeName, { id });
  };

  const untracked = (typeName: string): Err<KestrelError<"VALIDATION">> | null => (isTracked(typeName) ? null : err(failure("VALIDATION", `content/default: "${typeName}" has no localized field, so it has no translation state`)));

  const translations: TranslationStates = {
    async state(typeName, id) {
      const refused = untracked(typeName);
      if (refused) return refused;
      const row = await locate(typeName, id);
      if (isErr(row)) return row;
      return ok(row.value ? stateOf(row.value, locales, defaultLocale ?? "", translatedLocales(typeName, row.value)) : null);
    },
    async states(typeName, ids) {
      const refused = untracked(typeName);
      if (refused) return refused;
      if (ids.length === 0) return ok([]);
      const page = await db.findMany<Document>(typeName, { id: { in: [...ids] } }, { limit: ids.length, withTotal: false });
      if (isErr(page)) return page;
      const byId = new Map(page.value.items.map((row) => [row.id, row]));
      return ok(ids.flatMap((id) => {
        const row = byId.get(id);
        return row === undefined ? [] : [stateOf(row, locales, defaultLocale ?? "", translatedLocales(typeName, row))];
      }));
    },
    async markCurrent(typeName, id, locale, options) {
      const refused = untracked(typeName);
      if (refused) return refused;
      if (!locales.includes(locale)) return fieldFailure(typeName, [{ field: "locale", message: `unknown locale "${locale}"` }]);
      if (locale === defaultLocale) return fieldFailure(typeName, [{ field: "locale", message: "the default locale has no source to be current with" }]);
      const existing = await locate(typeName, id);
      if (isErr(existing)) return existing;
      if (existing.value === null) return err(failure("NOT_FOUND", `${typeName}${id === undefined ? "" : `/${id}`} not found`));
      const expected = options?.expectedUpdatedAt;
      if (expected !== undefined && existing.value.updatedAt !== expected) return stale(typeName, existing.value.id, existing.value.updatedAt);
      if (translatedLocales(typeName, existing.value)[locale] !== true) return err(failure("NOT_FOUND", `${typeName}${id === undefined ? "" : `/${id}`} has no ${locale} translation`));
      const patch = { [stampColumn(BASED_ON, locale)]: numberOrNull(existing.value[stampColumn(CHANGED, defaultLocale ?? "")]) };
      const row = await write(typeName, existing.value, patch, expected);
      if (isErr(row)) return row;
      return ok(stateOf({ ...existing.value, ...patch }, locales, defaultLocale ?? "", translatedLocales(typeName, existing.value)));
    },
  };

  const trash = options.trashRetentionDays === undefined ? undefined : await createContentTrash(model, db, now, options.trashRetentionDays, options.trashRecordsActor === true);
  const api: ContentDefault = {
    model: () => model,
    validate,

    async get(typeName, id, options) {
      const type = typeOf(typeName);
      const locale = localeOf(options);
      if (isErr(locale)) return locale;
      const fallback = options?.fallback ?? false;
      if (type.kind === "single") {
        noteRead({ kind: "type", type: typeName });
        const row = await single(typeName);
        if (isErr(row)) return row;
        return ok(row.value ? fromRow(typeName, row.value, locale.value, fallback) : null);
      }
      if (id === undefined) throw new Error(`content/default: get("${typeName}") needs an id for multi types`);
      noteRead({ kind: "document", type: typeName, id, ...(locale.value === undefined ? {} : { locale: locale.value }) });
      const row = await db.findOne<Document>(typeName, { id });
      if (isErr(row)) return row;
      return ok(row.value ? fromRow(typeName, row.value, locale.value, fallback) : null);
    },

    async list(typeName, filter = {}, options = {}) {
      const { locale: requested, fallback = false, ...find } = options;
      const locale = localeOf({ ...(requested === undefined ? {} : { locale: requested }) });
      if (isErr(locale)) return locale;
      const query: FindOptions = { ...find };
      if (find.sort) {
        const fields = typeOf(typeName).fields;
        for (const field of Object.keys(find.sort)) {
          if (!RESERVED.has(field) && !Object.hasOwn(fields, field)) return err(failure("VALIDATION", `content/default: unknown sort field "${field}" for "${typeName}"`));
        }
        query.sort = Object.fromEntries(boundaryCast<Array<[string, "asc" | "desc"]>>(Object.entries(toFilter(typeName, find.sort, locale.value)), "host"));
      }
      const at = locale.value === undefined ? {} : { locale: locale.value };
      const singleType = typeOf(typeName).kind === "single";
      noteRead(singleType ? { kind: "type", type: typeName } : { kind: "query", type: typeName, filter, ...at });
      const page = await db.findMany<Document>(typeName, toFilter(typeName, filter, locale.value), { ...query, withTotal: true });
      if (isErr(page)) return page;
      if (!singleType) for (const row of page.value.items) noteRead({ kind: "document", type: typeName, id: row.id, ...at });
      return ok({ items: page.value.items.map((row) => fromRow(typeName, row, locale.value, fallback)), total: page.value.total });
    },

    create: (typeName, data, options) => createDocument(typeName, data, options, undefined),

    set: (typeName, data, options) => setDocument(typeName, data, options, undefined),
    update: (typeName, id, patch, options) => updateDocument(typeName, id, patch, options, undefined),

    async remove(typeName, id) {
      typeOf(typeName);
      const removed = await db.deleteOne(typeName, id);
      if (isErr(removed)) return removed;
      return ok();
    },

    removeTranslation: (typeName, id, locale) => removeTranslationOf(typeName, id, locale, undefined),
    imports: {
      createWithId: (typeName, id, data, options) => (isGeneratedId(id) ? createDocument(typeName, data, options, id) : Promise.resolve(err(failure("VALIDATION", `content/default: the id of a ${typeName} taken from outside must be a lower-case UUID`)))),
      planImport,
    },
    translations,
    guarded: {
      set: (typeName, data, options) => setDocument(typeName, data, options, options?.expectedUpdatedAt),
      update: (typeName, id, patch, options) => updateDocument(typeName, id, patch, options, options?.expectedUpdatedAt),
      removeTranslation: (typeName, id, locale, options) => removeTranslationOf(typeName, id, locale, options?.expectedUpdatedAt),
      expect: (typeName, id, expectedUpdatedAt) => expectStored(typeName, id, expectedUpdatedAt),
    },
    ...(trash === undefined ? {} : { trash }),
  };
  return api;
}
