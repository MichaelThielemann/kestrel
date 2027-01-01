import { createHash } from "node:crypto";
import type {
  Content,
  ContentDocument,
  ContentError,
  ContentModel,
  FieldError,
  LocaleOptions,
  Validation,
} from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import {
  BASED_ON,
  CHANGED,
  holdsLocale,
  numberOrNull,
  stampColumn,
  stateOf,
  translatedLocales,
  type StoredDocument,
  type TranslationRemoval,
  type TranslationStates,
} from "./state.ts";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { noteRead } from "@michaelthielemann/kestrel/reads";
import type { Err } from "@michaelthielemann/kestrel/result";
import type {
  Document,
  FindOptions,
  Persistence,
  PersistenceError,
  Schema,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Completeness, UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import { contentFieldDefinition, isTextField } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { storableTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { nestsTooDeep, TOO_DEEP_SENTENCE } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { heldFields, isKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import { undeclaredLoss } from "@michaelthielemann/kestrel-contracts/helpers/undeclared-loss";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { collectionIndexes, type TypeIndexes } from "./indexes.ts";
import { check, FIELD_STORAGE } from "./check.ts";
import { emptyTextsOf, type EmptyTexts } from "./emptyTexts.ts";
import {
  fieldFailure,
  NOTHING_HELD,
  refusedFields,
  tooDeepRefusal,
  type Held,
  type KeepingOptions,
} from "./keeping.ts";
import { unmetCompleteWhen } from "./completeWhen.ts";
import { createRows, type Written } from "./rows.ts";
import { deletedParts, DROPPED_UNDECLARED, type DropConsent } from "./undeclared.guard.ts";
import {
  loadModelPlan,
  refuseStoredValues,
  settleRenames,
  writeModel,
  type Acknowledgements,
  type ModelFinding,
} from "./model.ts";
import { SYSTEM_FIELDS, validateModel, refusesEmpty, type Presence } from "./modelRules.ts";
import { languageOf, type Accepts } from "./trash.places.ts";
import { createContentTrash, type ContentTrash, type TrashEntry, type TrashOptions } from "./trash.ts";
import type { ContentReason } from "./reasons.ts";
export { CONTENT_REASONS, type ContentReason } from "./reasons.ts";

export { LOCALE_CODE, RESERVED_FIELDS, SYSTEM_FIELDS, validateModel } from "./modelRules.ts";
export { CHANGED, FIELD_STORAGE, stampColumn, translatedLocales };

/** Options of a {@link GuardedWrites} write: `expectedUpdatedAt` is the `updatedAt` of the document as the caller last read it. */
export interface WriteOptions extends LocaleOptions, KeepingOptions {
  expectedUpdatedAt?: number;
  /** How many parts of the stored document that the site no longer declares the write may delete. */
  dropUndeclared?: DropConsent;
}

type Guard = Pick<WriteOptions, "dropUndeclared" | "keptFields">;

/** What a {@link GuardedWrites} write answers: the stored document, with the number of undeclared parts it deleted when there were any. */
export type WrittenDocument = ContentDocument & { [DROPPED_UNDECLARED]?: number };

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
 * persistence statement. `set` and `update` answer `CONFLICT` with `details.reason: "undeclared"` when they would delete
 * parts of the stored document that the site no longer declares, unless `dropUndeclared` names their number or `"all"`.
 * In everything else they behave like the `content@1` methods of the same name.
 */
export interface GuardedWrites {
  create(
    type: string,
    data: Record<string, unknown>,
    options?: LocaleOptions & KeepingOptions,
  ): Promise<Result<ContentDocument, ContentError>>;
  set(
    type: string,
    data: Record<string, unknown>,
    options?: WriteOptions,
  ): Promise<Result<WrittenDocument, ContentError>>;
  update(
    type: string,
    id: string,
    patch: Record<string, unknown>,
    options?: WriteOptions,
  ): Promise<Result<WrittenDocument, ContentError>>;
  removeTranslation(
    type: string,
    id: string,
    locale: string,
    options?: { expectedUpdatedAt?: number },
  ): Promise<Result<ContentDocument, ContentError>>;
}

/** The verdict on an entry to import, and what writing it deletes of the stored one although the site no longer declares it. */
export type PlannedImport = ImportCheck & { undeclared?: UndeclaredLoss };

/** The write and the check of `content/default` for documents taken from a file; neither is part of `content@1`. */
export interface ImportWrites {
  /**
   * `create` under the given `id`, which must be a lower-case UUID (else `VALIDATION`); a taken id is `CONFLICT` with
   * `details.reason: "exists"`. With `draft` it takes a `null` in a required field where an update takes it: not in a
   * field without languages under `rejectNullRequired`.
   */
  createWithId(
    type: string,
    id: string,
    data: Record<string, unknown>,
    options?: LocaleOptions & KeepingOptions & { draft?: boolean },
  ): Promise<Result<ContentDocument, ContentError>>;
  /**
   * Compares `data` with the stored document of `id` (the one document of a single type), else with the document
   * holding the same value in a unique field, and answers the verdict. Only the fields `data` names are compared, in
   * the given locale; a field `data` leaves out is not compared and not required, so a translation of a stored
   * document can be checked too; only a single type, which `set` replaces as a whole, needs every required one. With
   * `creates`, an entry that nothing is stored for is refused as `createWithId` with `draft` refuses it; with
   * `completes`, one that would change the stored document is refused as `completeWhen` refuses the write. An entry
   * that is `stored` already, as one of the trash, is not held to the options of a choice. Writes nothing.
   */
  planImport(
    type: string,
    id: string | undefined,
    data: Record<string, unknown>,
    options?: LocaleOptions &
      KeepingOptions & { creates?: boolean; completes?: boolean; stored?: boolean; translates?: boolean },
  ): Promise<Result<PlannedImport, ContentError>>;
}

/** The write that brings an entry of the trash back; not part of `content@1`. */
export interface TrashRestores {
  /**
   * Stores `data` as the entry was stored: a `document` entry under its id, a `translation` entry in its language of the
   * stored document. Neither a required field without a value nor `completeWhen` refuses it, since an entry that cannot
   * come back ends in the purge; unknown fields, types, unique values and a taken id are checked as in every write.
   */
  restoreEntry(
    entry: Pick<TrashEntry, "type" | "documentId" | "kind" | "locale">,
    data: Record<string, unknown>,
    options?: Guard & { expectedUpdatedAt?: number },
  ): Promise<Result<WrittenDocument, ContentError>>;
}

export type {
  LocaleTranslationState,
  StoredDocument,
  TranslationRemoval,
  TranslationState,
  TranslationStates,
} from "./state.ts";

/** `content@1` and `content-locales@1` plus the {@link GuardedWrites}, {@link ImportWrites}, {@link TrashRestores} and {@link TranslationStates} the steps of `content/default` use, and the {@link ContentTrash} when `trashRetentionDays` is configured. */
export type ContentDefault = Content &
  ContentLocales &
  TrashRestores & {
    guarded: GuardedWrites;
    imports: ImportWrites;
    translations: TranslationStates;
    stored(type: string, id?: string): Promise<Result<StoredDocument | null, ContentError>>;
    translationRemoval(type: string, id: string, locale: string): Promise<Result<TranslationRemoval, ContentError>>;
    trash?: ContentTrash;
    modelFindings: readonly ModelFinding[];
  };

/** Behaviour switches of `createContentDefault` that are not part of the `content@1` model. */
export interface ContentDefaultOptions extends TrashOptions {
  /** An update that sets a required field to an explicit `null` is refused for fields that are neither localized nor a text. Default `false`. */
  rejectNullRequired?: boolean;
  /** Secondary indexes per type, as lists of field names of the model (or `createdAt`, `updatedAt`). An index on a localized field is built for every locale. Every type has an index on `updatedAt` besides. */
  indexes?: TypeIndexes;
  /** What the project gave up on purpose: renamed and dropped fields, dropped types and locales. Keeps the comparison with the stored content model quiet about them. */
  acknowledged?: Partial<Acknowledgements>;
  /** Knows the texts inside JSON fields, of which an empty one is stored as `null`, and the parts the site no longer declares, which a {@link GuardedWrites} write deletes only when it is told to. Without it texts are stored as they were sent and everything is declared. */
  completeness?: Completeness;
  /** Decides over the empty texts instead of `completeness` alone, for a caller that converts stored ones as well. */
  emptyTexts?: EmptyTexts;
}

export async function createContentDefault(
  model: ContentModel,
  db: Persistence,
  now: () => number = Date.now,
  options: ContentDefaultOptions = {},
): Promise<ContentDefault> {
  validateModel(model);
  const locales = model.locales ?? [];
  const defaultLocale = model.defaultLocale;
  const rejectNullRequired = options.rejectNullRequired === true;
  const { completeness } = options;
  const emptyTexts = options.emptyTexts ?? emptyTextsOf(model, completeness);
  const { typeOf, column, isTracked, toRow, translationsOf, isStored, isFirst, stampPatch, fromRow, toFilter } =
    createRows(model, emptyTexts);

  const localeOf = (options?: LocaleOptions): Result<string | undefined, KestrelError<"VALIDATION">> => {
    if (options?.locale === undefined) return ok(defaultLocale);
    if (!locales.includes(options.locale))
      return err(failure("VALIDATION", `content/default: unknown locale "${options.locale}"`));
    return ok(options.locale);
  };
  const refused = (
    typeName: string,
    errors: FieldError[],
    kept: KeptFields | undefined,
  ): Err<KestrelError<"VALIDATION">> => refusedFields(typeName, typeOf(typeName).fields, errors, kept);
  const { plan, rows } = await loadModelPlan(db, model, options.acknowledged);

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
    const retiredFields = (plan.retired.get(name) ?? []).filter((column) => !Object.hasOwn(schema, column));
    const prepared = await db.ensureCollection(name, schema, {
      indexes: [["updatedAt"], ...collectionIndexes(model, name, options.indexes ?? {})],
      retiredFields,
    });
    if (isErr(prepared))
      throw new Error(`content/default: cannot prepare collection "${name}": ${prepared.error.message}`);
  }
  await refuseStoredValues(db, plan);
  await settleRenames(db, plan, rows);
  await writeModel(db, plan, rows);

  const judge = (
    typeName: string,
    data: Record<string, unknown>,
    presence: Presence,
    localeOptions: LocaleOptions | undefined,
    held: Held,
    row: Document | null,
    stored = presence === "restore",
  ): Validation => {
    const type = typeOf(typeName);
    const errors: FieldError[] = [];
    if (localeOptions?.locale !== undefined && !locales.includes(localeOptions.locale))
      errors.push({ field: "locale", message: `unknown locale "${localeOptions.locale}"` });
    const out: Record<string, unknown> = {};
    for (const field of Object.keys(data)) {
      if (SYSTEM_FIELDS.has(field)) errors.push({ field, message: "is set by the system" });
      else if (!Object.hasOwn(type.fields, field)) errors.push({ field, message: "unknown field" });
    }
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      if (Object.hasOwn(held, field)) {
        const emptied =
          row !== null &&
          isTextField(def.type) &&
          (def.localized !== true || isStored(typeName, row, localeOptions?.locale ?? defaultLocale));
        if ((held[field] ?? null) === null && !emptied && refusesEmpty(def, undefined, presence, rejectNullRequired))
          errors.push({ field, message: "required" });
        continue;
      }
      const value = emptyTexts.stored(typeName, field, storableTexts(data[field]), localeOptions?.locale);
      if (value === undefined || value === null) {
        if (refusesEmpty(def, value, presence, rejectNullRequired)) errors.push({ field, message: "required" });
        else if (value === null) out[field] = null;
        continue;
      }
      const result = nestsTooDeep(value)
        ? { ok: false as const, message: TOO_DEEP_SENTENCE }
        : check(def, value, stored);
      if (result.ok) out[field] = result.value;
      else errors.push({ field, message: result.message });
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, data: out };
  };
  const accepts: Accepts = (typeName, field, value, locale) => {
    const stored = emptyTexts.stored(typeName, field, storableTexts(value), locale) ?? null;
    return stored === null || check(contentFieldDefinition(typeOf(typeName).fields[field] ?? "json"), stored, true).ok;
  };
  const validate = (
    typeName: string,
    data: Record<string, unknown>,
    presence: Presence,
    localeOptions?: LocaleOptions,
  ): Validation => judge(typeName, data, presence, localeOptions, NOTHING_HELD, null);

  const heldOf = (
    typeName: string,
    kept: KeptFields | undefined,
    row: Document | null,
    given: Record<string, unknown>,
    locale: string | undefined,
  ): Held =>
    kept === undefined
      ? NOTHING_HELD
      : heldFields(
          kept,
          Object.keys(typeOf(typeName).fields),
          row === null ? null : fromRow(typeName, row, locale),
          given,
        );

  const judgedFields = (
    typeName: string,
    data: Record<string, unknown>,
    presence: Presence,
    options: (LocaleOptions & KeepingOptions) | undefined,
    {
      held = NOTHING_HELD,
      row = null,
      stored,
    }: { held?: Held; row?: Document | null; stored?: boolean | undefined } = {},
  ): Result<Record<string, unknown>, ContentError> => {
    const tooDeep = tooDeepRefusal(typeName, data, options?.keptFields, presence === "restore");
    if (tooDeep !== undefined) return err(tooDeep);
    const validation = judge(typeName, data, presence, options, held, row, stored);
    return validation.ok ? ok(validation.data) : refused(typeName, validation.errors, options?.keptFields);
  };

  const assertComplete = (
    typeName: string,
    before: Document | null,
    after: Record<string, unknown>,
    locale: string | undefined,
    kept: KeptFields | undefined,
  ): Result<void, ContentError> => {
    const unmet = unmetCompleteWhen(model.types, typeName, before, after, locale, emptyTexts);
    if (unmet === null) return ok();
    const { field, equals, missing } = unmet;
    if ([field, ...missing].some((name) => isKept(kept, name)))
      return refused(
        typeName,
        missing.map((name) => ({ field: name, message: "required" })),
        kept,
      );
    return refused(
      typeName,
      [{ field, message: `cannot be "${equals}" for ${locale}: ${missing.join(", ")} missing` }],
      kept,
    );
  };

  const uniqueConflict = (
    typeName: string,
    error: PersistenceError,
    fields: Record<string, unknown>,
    kept: KeptFields | undefined,
  ): Err<ContentError> => {
    const column = error.details?.field;
    if (error.code !== "CONFLICT" || typeof column !== "string") return err(error);
    const field = column.split("__")[0] ?? column;
    if (!Object.hasOwn(typeOf(typeName).fields, field)) return err(error);
    return refused(typeName, [{ field, message: `must be unique, ${JSON.stringify(fields[field])} exists` }], kept);
  };

  const assertUnique = async (
    typeName: string,
    fields: Record<string, unknown>,
    locale: string | undefined,
    kept: KeptFields | undefined,
    exceptId?: string,
  ): Promise<Result<void, ContentError>> => {
    const type = typeOf(typeName);
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      if (!def.unique || fields[field] === undefined || fields[field] === null) continue;
      const existing = await db.findOne<Document>(typeName, { [column(field, def, locale)]: fields[field] });
      if (isErr(existing)) return existing;
      if (existing.value && existing.value.id !== exceptId)
        return refused(typeName, [{ field, message: `must be unique, ${JSON.stringify(fields[field])} exists` }], kept);
    }
    return ok();
  };

  const single = (typeName: string) => db.findOne<Document>(typeName, {});

  const idTaken = (typeName: string, id: string): Err<KestrelError<"CONFLICT">> =>
    err(
      failure("CONFLICT", `${typeName}/${id} already exists`, {
        details: { reason: "exists" satisfies ContentReason },
      }),
    );
  const stale = (typeName: string, id: string, updatedAt: unknown): Err<KestrelError<"CONFLICT">> =>
    err(
      failure("CONFLICT", `${typeName}/${id} was changed since it was read`, {
        details: {
          reason: "stale" satisfies ContentReason,
          updatedAt: typeof updatedAt === "number" ? updatedAt : null,
        },
      }),
    );

  const touched = (row: Document): number =>
    Math.max(now(), (typeof row.updatedAt === "number" ? row.updatedAt : 0) + 1);

  const write = async (
    typeName: string,
    existing: Document,
    patch: Record<string, unknown>,
    expected: number | undefined,
  ): Promise<Result<Document, PersistenceError>> => {
    if (expected === undefined) return db.updateOne<Document>(typeName, existing.id, patch);
    const hits = await db.updateMany(typeName, { id: existing.id, updatedAt: expected }, patch);
    if (isErr(hits)) return hits;
    if (hits.value > 0) return ok({ ...existing, ...patch });
    const row = await db.findOne<Document>(typeName, { id: existing.id });
    if (isErr(row)) return row;
    if (row.value === null) return err(failure("NOT_FOUND", `${typeName}/${existing.id} not found`));
    return stale(typeName, existing.id, row.value.updatedAt);
  };

  const deletes = (
    typeName: string,
    row: Document,
    written: Record<string, unknown>,
    locale: string | undefined,
    guard: Guard | undefined,
  ): Result<Pick<WrittenDocument, typeof DROPPED_UNDECLARED>, ContentError> => {
    if (guard === undefined) return ok({});
    const entry = typeOf(typeName).kind === "single" ? typeName : `${typeName}/${row.id}`;
    const deleted = deletedParts(
      completeness,
      { type: typeName, entry, stored: fromRow(typeName, row, locale), written },
      guard,
    );
    if (isErr(deleted)) return deleted;
    return ok(deleted.value === 0 ? {} : { [DROPPED_UNDECLARED]: deleted.value });
  };
  const replacedBy = (typeName: string, held: Held, fields: Record<string, unknown>): Record<string, unknown> => ({
    ...Object.fromEntries(
      Object.keys(typeOf(typeName).fields).flatMap((field) => (Object.hasOwn(held, field) ? [] : [[field, null]])),
    ),
    ...fields,
  });

  const setDocument = async (
    typeName: string,
    data: Record<string, unknown>,
    options: (LocaleOptions & KeepingOptions) | undefined,
    expected: number | undefined,
    guard?: Guard,
  ): Promise<Result<WrittenDocument, ContentError>> => {
    const type = typeOf(typeName);
    if (type.kind !== "single")
      throw new Error(`content/default: set() is only for single types, "${typeName}" is multi (use create)`);
    const locale = localeOf(options);
    if (isErr(locale)) return locale;
    let existing = await single(typeName);
    if (isErr(existing)) return existing;
    const held = heldOf(typeName, options?.keptFields, existing.value, data, locale.value);
    const validation = judgedFields(typeName, data, "create", options, { held, row: existing.value });
    if (isErr(validation)) return validation;
    const fields = validation.value;
    const whole = { ...held, ...fields };
    const complete = assertComplete(
      typeName,
      existing.value,
      toRow(typeName, whole, locale.value),
      locale.value,
      options?.keptFields,
    );
    if (isErr(complete)) return complete;
    if (existing.value === null) {
      if (expected !== undefined && expected !== NEVER_STORED)
        return err(
          failure("CONFLICT", `${typeName} was never stored`, {
            details: { reason: "stale" satisfies ContentReason, updatedAt: null },
          }),
        );
      const at = now();
      const id = singleId(typeName);
      const columns = toRow(typeName, fields, locale.value);
      const created = await db.createOne<Document>(typeName, {
        id,
        ...columns,
        ...stampPatch(typeName, null, { fields, columns }, locale.value, at),
        createdAt: at,
        updatedAt: at,
      });
      if (!isErr(created)) return ok(fromRow(typeName, created.value, locale.value));
      if (created.error.code !== "CONFLICT" || typeof created.error.details?.field === "string") return created;
      existing = await single(typeName);
      if (isErr(existing)) return existing;
      if (existing.value === null) return created;
      if (expected !== undefined) return stale(typeName, existing.value.id, existing.value.updatedAt);
    }
    const stored = existing.value;
    if (expected !== undefined && stored.updatedAt !== expected) return stale(typeName, stored.id, stored.updatedAt);
    const deleted = deletes(typeName, stored, replacedBy(typeName, held, fields), locale.value, guard);
    if (isErr(deleted)) return deleted;
    const cleared: Record<string, unknown> = {};
    for (const [field, raw] of Object.entries(type.fields))
      if (!Object.hasOwn(held, field)) cleared[column(field, contentFieldDefinition(raw), locale.value)] = null;
    const at = touched(stored);
    const columns = { ...cleared, ...toRow(typeName, fields, locale.value) };
    const row = await write(
      typeName,
      stored,
      { ...columns, ...stampPatch(typeName, stored, { fields, columns, whole }, locale.value, at), updatedAt: at },
      expected,
    );
    if (isErr(row))
      return row.error.code === "NOT_FOUND" && expected !== undefined ? stale(typeName, stored.id, null) : row;
    return ok({ ...fromRow(typeName, row.value, locale.value), ...deleted.value });
  };

  const createDocument = async (
    typeName: string,
    data: Record<string, unknown>,
    options: (LocaleOptions & KeepingOptions) | undefined,
    id: string | undefined,
    presence: Presence = "create",
  ): Promise<Result<ContentDocument, ContentError>> => {
    if (typeOf(typeName).kind !== "multi")
      throw new Error(`content/default: create() is only for multi types, "${typeName}" is single (use set)`);
    const locale = localeOf(options);
    if (isErr(locale)) return locale;
    const held = heldOf(typeName, options?.keptFields, null, data, locale.value);
    const validation = judgedFields(typeName, data, presence, options, { held });
    if (isErr(validation)) return validation;
    const fields = validation.value;
    const unique = await assertUnique(typeName, fields, locale.value, options?.keptFields);
    if (isErr(unique)) return unique;
    const complete =
      presence === "restore"
        ? ok()
        : assertComplete(typeName, null, toRow(typeName, fields, locale.value), locale.value, options?.keptFields);
    if (isErr(complete)) return complete;
    if (id !== undefined) {
      const taken = await db.findOne<Document>(typeName, { id });
      if (isErr(taken)) return taken;
      if (taken.value) return idTaken(typeName, id);
    }
    const at = now();
    const columns = toRow(typeName, fields, locale.value);
    const row = await db.createOne<Document>(typeName, {
      ...(id === undefined ? {} : { id }),
      ...columns,
      ...stampPatch(typeName, null, { fields, columns }, locale.value, at),
      createdAt: at,
      updatedAt: at,
    });
    if (isErr(row))
      return id !== undefined && row.error.code === "CONFLICT" && typeof row.error.details?.field !== "string"
        ? idTaken(typeName, id)
        : uniqueConflict(typeName, row.error, fields, options?.keptFields);
    return ok(fromRow(typeName, row.value, locale.value));
  };

  const createUnder = async (
    typeName: string,
    id: string,
    data: Record<string, unknown>,
    options: (LocaleOptions & KeepingOptions) | undefined,
    presence: Presence,
  ): Promise<Result<ContentDocument, ContentError>> =>
    isGeneratedId(id)
      ? createDocument(typeName, data, options, id, presence)
      : err(
          failure(
            "VALIDATION",
            `content/default: the id of a ${typeName} taken from outside must be a lower-case UUID`,
          ),
        );

  const matchingDocument = async (
    typeName: string,
    id: string | undefined,
    fields: Record<string, unknown>,
    locale: string | undefined,
  ): Promise<Result<{ stored: Document | null; clash: boolean }, ContentError>> => {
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
    return ok(others.length > 1 ? { stored: null, clash: true } : { stored: others[0] ?? null, clash: false });
  };

  const planImport: ImportWrites["planImport"] = async (typeName, id, data, options) => {
    if (id !== undefined && !isGeneratedId(id))
      return err(
        failure("VALIDATION", `content/default: the id of a ${typeName} taken from outside must be a lower-case UUID`),
      );
    const locale = localeOf(options);
    if (isErr(locale)) return locale;
    const isSingle = typeOf(typeName).kind === "single";
    const before = isSingle ? await single(typeName) : ok(null);
    if (isErr(before)) return before;
    const presence = isSingle && before.value === null && options?.translates !== true ? "create" : "update";
    const validation = judgedFields(typeName, data, presence, options, {
      held: heldOf(typeName, options?.keptFields, before.value, data, locale.value),
      row: before.value,
      stored: options?.stored,
    });
    if (isErr(validation)) return validation;
    const fields = validation.value;
    const match = await matchingDocument(typeName, id, fields, locale.value);
    if (isErr(match)) return match;
    const { stored, clash } = match.value;
    if (clash)
      return ok({ status: "conflict", ...(stored === null ? {} : { existingId: stored.id }), reason: "unique" });
    const held = heldOf(typeName, options?.keptFields, stored, data, locale.value);
    const completes = (row: Document | null) =>
      options?.completes === true
        ? assertComplete(
            typeName,
            row,
            { ...row, ...toRow(typeName, { ...held, ...fields }, locale.value) },
            locale.value,
            options.keptFields,
          )
        : ok();
    if (stored === null) {
      const first = options?.creates === true ? judgedFields(typeName, data, "draft", options, { held }) : validation;
      const complete = completes(null);
      return isErr(first) ? first : isErr(complete) ? complete : ok({ status: "new" });
    }
    const current: Record<string, unknown> = fromRow(typeName, stored, locale.value);
    const same = Object.keys(fields).every((field) =>
      deepEqual(fields[field] ?? null, emptyTexts.stored(typeName, field, current[field], locale.value) ?? null),
    );
    if (same && !isFirst(typeName, stored, fields, locale.value))
      return ok({ status: "unchanged", existingId: stored.id });
    const complete = completes(stored);
    if (isErr(complete)) return complete;
    const loss = undeclaredLoss(completeness, typeName, current, fields);
    return ok({
      status: "changed",
      existingId: stored.id,
      reason: "differs",
      ...(loss === null ? {} : { undeclared: loss }),
    });
  };

  const updateDocument = async (
    typeName: string,
    id: string,
    patch: Record<string, unknown>,
    options: (LocaleOptions & KeepingOptions & Pick<Written, "amends">) | undefined,
    expected: number | undefined,
    presence: Presence = "update",
    guard?: Guard,
  ): Promise<Result<WrittenDocument, ContentError>> => {
    typeOf(typeName);
    const locale = localeOf(options);
    if (isErr(locale)) return locale;
    const validation = judgedFields(typeName, patch, presence, options);
    if (isErr(validation)) return validation;
    const fields = validation.value;
    const unique = await assertUnique(typeName, fields, locale.value, options?.keptFields, id);
    if (isErr(unique)) return unique;
    const existing = await db.findOne<Document>(typeName, { id });
    if (isErr(existing)) return existing;
    if (existing.value === null) return err(failure("NOT_FOUND", `${typeName}/${id} not found`));
    if (expected !== undefined && existing.value.updatedAt !== expected)
      return stale(typeName, id, existing.value.updatedAt);
    const complete =
      presence === "restore"
        ? ok()
        : assertComplete(
            typeName,
            existing.value,
            { ...existing.value, ...toRow(typeName, fields, locale.value) },
            locale.value,
            options?.keptFields,
          );
    if (isErr(complete)) return complete;
    const deleted = deletes(typeName, existing.value, fields, locale.value, guard);
    if (isErr(deleted)) return deleted;
    const at = touched(existing.value);
    const columns = toRow(typeName, fields, locale.value);
    const row = await write(
      typeName,
      existing.value,
      {
        ...columns,
        ...stampPatch(typeName, existing.value, { fields, columns, amends: options?.amends }, locale.value, at),
        updatedAt: at,
      },
      expected,
    );
    if (isErr(row)) return uniqueConflict(typeName, row.error, fields, options?.keptFields);
    return ok({ ...fromRow(typeName, row.value, locale.value), ...deleted.value });
  };

  const storedIn = (typeName: string, row: Document): string[] =>
    locales.filter((locale) => isTracked(typeName) && isStored(typeName, row, locale));

  const removalOf = (typeName: string, row: Document | null, locale: string): TranslationRemoval => {
    const stored = row === null ? [] : storedIn(typeName, row);
    if (row === null || !stored.includes(locale)) return "absent";
    const present = translationsOf(typeName, row);
    return stored.some((other) => other !== locale && (present[other] === true || present[locale] !== true))
      ? "removable"
      : "last";
  };

  const clearUndeclared = async (
    typeName: string,
    id: string,
    locale: string,
  ): Promise<Result<boolean, ContentError>> => {
    const held = await db.readUndeclared(typeName, id);
    if (isErr(held)) return held;
    const names = Object.keys(held.value).filter((name) => languageOf(name, [locale]) !== undefined);
    if (names.length === 0) return ok(false);
    const written = await db.writeUndeclared(typeName, id, Object.fromEntries(names.map((name) => [name, null])));
    return isErr(written) ? written : ok(true);
  };

  const removeTranslationOf = async (
    typeName: string,
    id: string,
    locale: string,
    expected: number | undefined,
  ): Promise<Result<ContentDocument, ContentError>> => {
    const type = typeOf(typeName);
    if (!locales.includes(locale))
      return fieldFailure(typeName, [{ field: "locale", message: `unknown locale "${locale}"` }]);
    const existing = type.kind === "single" ? await single(typeName) : await db.findOne<Document>(typeName, { id });
    if (isErr(existing)) return existing;
    if (existing.value === null) return err(failure("NOT_FOUND", `${typeName}/${id} not found`));
    if (expected !== undefined && existing.value.updatedAt !== expected)
      return stale(typeName, existing.value.id, existing.value.updatedAt);
    const removal = removalOf(typeName, existing.value, locale);
    if (removal === "absent") {
      const cleared = holdsLocale(type, existing.value, locale)
        ? ok(false)
        : await clearUndeclared(typeName, existing.value.id, locale);
      if (isErr(cleared)) return cleared;
      return cleared.value
        ? ok(fromRow(typeName, existing.value, defaultLocale))
        : err(failure("NOT_FOUND", `${typeName}/${id} has no ${locale} translation`));
    }
    if (removal === "last")
      return err(
        failure("CONFLICT", `${typeName}/${id}: ${locale} is the last translation – remove the document`, {
          details: { reason: "lastTranslation" satisfies ContentReason },
        }),
      );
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
    const emptied = await clearUndeclared(typeName, existing.value.id, locale);
    if (isErr(emptied)) return emptied;
    return ok(fromRow(typeName, row.value, defaultLocale));
  };

  const locate = async (typeName: string, id: string | undefined): Promise<Result<Document | null, ContentError>> => {
    if (typeOf(typeName).kind === "single") return single(typeName);
    if (id === undefined)
      return err(failure("VALIDATION", `content/default: "${typeName}" is a multi type and needs an id`));
    return db.findOne<Document>(typeName, { id });
  };

  const stored: ContentDefault["stored"] = async (typeName, id) => {
    const found = await locate(typeName, id);
    if (isErr(found)) return found;
    const row = found.value;
    return ok(
      row === null
        ? null
        : Object.assign((locale = defaultLocale) => fromRow(typeName, row, locale), {
            isStored: (locale: string) => isStored(typeName, row, locale),
          }),
    );
  };

  const untracked = (typeName: string): Err<KestrelError<"VALIDATION">> | null =>
    isTracked(typeName)
      ? null
      : err(
          failure(
            "VALIDATION",
            `content/default: "${typeName}" has no localized field, so it has no translation state`,
          ),
        );

  const translations: TranslationStates = {
    async state(typeName, id) {
      const refused = untracked(typeName);
      if (refused) return refused;
      const row = await locate(typeName, id);
      if (isErr(row)) return row;
      return ok(row.value ? stateOf(typeOf(typeName), row.value, locales, defaultLocale ?? "") : null);
    },
    async states(typeName, ids) {
      const refused = untracked(typeName);
      if (refused) return refused;
      if (ids.length === 0) return ok([]);
      const page = await db.findMany<Document>(
        typeName,
        { id: { in: [...ids] } },
        { limit: ids.length, withTotal: false },
      );
      if (isErr(page)) return page;
      const byId = new Map(page.value.items.map((row) => [row.id, row]));
      return ok(
        ids.flatMap((id) => {
          const row = byId.get(id);
          return row === undefined ? [] : [stateOf(typeOf(typeName), row, locales, defaultLocale ?? "")];
        }),
      );
    },
    async markCurrent(typeName, id, locale, options) {
      const refused = untracked(typeName);
      if (refused) return refused;
      if (!locales.includes(locale))
        return fieldFailure(typeName, [{ field: "locale", message: `unknown locale "${locale}"` }]);
      if (locale === defaultLocale)
        return fieldFailure(typeName, [
          { field: "locale", message: "the default locale has no source to be current with" },
        ]);
      const existing = await locate(typeName, id);
      if (isErr(existing)) return existing;
      if (existing.value === null)
        return err(failure("NOT_FOUND", `${typeName}${id === undefined ? "" : `/${id}`} not found`));
      const expected = options?.expectedUpdatedAt;
      if (expected !== undefined && existing.value.updatedAt !== expected)
        return stale(typeName, existing.value.id, existing.value.updatedAt);
      if (translationsOf(typeName, existing.value)[locale] !== true)
        return err(failure("NOT_FOUND", `${typeName}${id === undefined ? "" : `/${id}`} has no ${locale} translation`));
      const patch = {
        [stampColumn(BASED_ON, locale)]: numberOrNull(existing.value[stampColumn(CHANGED, defaultLocale ?? "")]),
      };
      const row = await write(typeName, existing.value, patch, expected);
      if (isErr(row)) return row;
      return ok(stateOf(typeOf(typeName), { ...existing.value, ...patch }, locales, defaultLocale ?? ""));
    },
  };

  const trash =
    options.trashRetentionDays === undefined
      ? undefined
      : await createContentTrash(model, db, now, options.trashRetentionDays, options.trashRecordsActor === true, {
          ledger: (type) => plan.desired.get(type)?.fields ?? {},
          accepts,
        });
  const api: ContentDefault = {
    async translationRemoval(typeName, id, locale) {
      typeOf(typeName);
      if (!locales.includes(locale))
        return fieldFailure(typeName, [{ field: "locale", message: `unknown locale "${locale}"` }]);
      const row = await db.findOne<Document>(typeName, { id });
      if (isErr(row)) return row;
      return ok(removalOf(typeName, row.value, locale));
    },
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
      noteRead({
        kind: "document",
        type: typeName,
        id,
        ...(locale.value === undefined ? {} : { locale: locale.value }),
      });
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
          if (!SYSTEM_FIELDS.has(field) && !Object.hasOwn(fields, field))
            return err(failure("VALIDATION", `content/default: unknown sort field "${field}" for "${typeName}"`));
        }
        query.sort = Object.fromEntries(
          boundaryCast<Array<[string, "asc" | "desc"]>>(
            Object.entries(toFilter(typeName, find.sort, locale.value)),
            "host",
          ),
        );
      }
      const at = locale.value === undefined ? {} : { locale: locale.value };
      const singleType = typeOf(typeName).kind === "single";
      noteRead(singleType ? { kind: "type", type: typeName } : { kind: "query", type: typeName, filter, ...at });
      const page = await db.findMany<Document>(typeName, toFilter(typeName, filter, locale.value), {
        ...query,
        withTotal: true,
      });
      if (isErr(page)) return page;
      if (!singleType)
        for (const row of page.value.items) noteRead({ kind: "document", type: typeName, id: row.id, ...at });
      return ok({
        items: page.value.items.map((row) => fromRow(typeName, row, locale.value, fallback)),
        total: page.value.total,
      });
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
      createWithId: (typeName, id, data, options) =>
        createUnder(typeName, id, data, options, options?.draft === true ? "draft" : "create"),
      planImport,
    },
    restoreEntry(entry, data, options) {
      const locale = {
        ...(entry.locale === null || !locales.includes(entry.locale) ? {} : { locale: entry.locale }),
        keptFields: options?.keptFields,
      };
      if (entry.kind === "document") return createUnder(entry.type, entry.documentId, data, locale, "restore");
      return updateDocument(
        entry.type,
        entry.documentId,
        data,
        locale,
        options?.expectedUpdatedAt,
        "restore",
        options ?? {},
      );
    },
    translations,
    stored,
    async storedLocales(typeName, id) {
      const row = await locate(typeName, id);
      return isErr(row) ? row : ok(row.value === null ? null : storedIn(typeName, row.value));
    },
    amend: (typeName, id, patch, options) =>
      updateDocument(typeName, id, patch, { ...options, amends: true }, options?.expectedUpdatedAt),
    guarded: {
      create: (typeName, data, options) => createDocument(typeName, data, options, undefined),
      set: (typeName, data, options) => setDocument(typeName, data, options, options?.expectedUpdatedAt, options ?? {}),
      update: (typeName, id, patch, options) =>
        updateDocument(typeName, id, patch, options, options?.expectedUpdatedAt, "update", options ?? {}),
      removeTranslation: (typeName, id, locale, options) =>
        removeTranslationOf(typeName, id, locale, options?.expectedUpdatedAt),
    },
    ...(trash === undefined ? {} : { trash }),
    modelFindings: plan.findings,
  };
  return api;
}
