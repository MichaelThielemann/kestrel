import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { localeColumnKey } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition, isTextField } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { FIELD_STORAGE } from "./check.ts";
import { MODEL_COLLECTION } from "./model.ts";
import { TRASH_COLLECTION } from "./trash.ts";

/** The members every document carries and the system sets: `id`, `createdAt`, `updatedAt`. A filter or sort may name them on any type. */
export const SYSTEM_FIELDS: ReadonlySet<string> = new Set(["id", "createdAt", "updatedAt"]);
/** The characters a locale code may contain: letters, digits, `_` and `-`. */
export const LOCALE_CODE = /^[A-Za-z0-9_-]+$/;
/** The field names a content type may not declare: `sortable` and `filter` are step arguments of `content.list`. */
export const RESERVED_FIELDS: ReadonlySet<string> = new Set(["sortable", "filter"]);

/**
 * What a write does with a required field that holds nothing. `create` refuses it, `null` or left out. `update` leaves a
 * field alone that the data does not name and refuses a `null` only in a field without languages, and only under
 * `rejectNullRequired`. `draft` creates a document with the `null` values such an update can leave behind; a field left
 * out is refused as by `create`, since nothing says that it is empty. `restore` refuses neither, since it brings back
 * what was stored before. A `null` in a text is no missing value but the empty text, so no write refuses it.
 */
export type Presence = "create" | "update" | "draft" | "restore";

/** Whether a write under `presence` refuses the required field for being `null` or, as `undefined`, left out. */
export function refusesEmpty(
  { type, required, localized }: Pick<FieldDefinition, "type" | "required" | "localized">,
  value: null | undefined,
  presence: Presence,
  rejectNullRequired: boolean,
): boolean {
  if (required !== true || presence === "restore" || (value === null && isTextField(type))) return false;
  if (presence === "create" || (presence === "draft" && value === undefined)) return true;
  return rejectNullRequired && localized !== true && value === null;
}

function hasLocalizedField(model: ContentModel): boolean {
  return Object.values(model.types).some((type) =>
    Object.values(type.fields).some((raw) => contentFieldDefinition(raw).localized === true),
  );
}

function assertLocaleCodes(model: ContentModel): void {
  const unusable = [...(model.locales ?? []), ...(model.defaultLocale === undefined ? [] : [model.defaultLocale])].find(
    (code) => !LOCALE_CODE.test(code),
  );
  if (unusable !== undefined)
    throw new Error(
      `content/default: locale "${unusable}" is no valid code: a code may only contain letters, digits, "_" and "-"`,
    );
}

function assertLocaleColumns(model: ContentModel): void {
  const seen = new Map<string, string>();
  for (const code of new Set(model.locales ?? [])) {
    const key = localeColumnKey(code).toLowerCase();
    const other = seen.get(key);
    if (other !== undefined)
      throw new Error(
        `content/default: locales "${other}" and "${code}" would share one column per localized field; a column name ignores case and maps "-" to "_"`,
      );
    seen.set(key, code);
  }
}

/** Fails on a content model the module cannot store: a reserved or unusable name, or a field, locale or `completeWhen` it cannot serve. */
export function validateModel(model: ContentModel): void {
  const locales = model.locales ?? [];
  for (const [name, type] of Object.entries(model.types)) {
    if (!type.completeWhen) continue;
    const raw = type.fields[type.completeWhen.field];
    if (!raw)
      throw new Error(`content/default: completeWhen of "${name}" names unknown field "${type.completeWhen.field}"`);
    if (!contentFieldDefinition(raw).localized)
      throw new Error(`content/default: completeWhen of "${name}" needs a localized field`);
  }
  assertLocaleCodes(model);
  if (model.locales !== undefined) {
    if (locales.length === 0) throw new Error("content/default: locales must not be empty");
    if (model.defaultLocale === undefined || !locales.includes(model.defaultLocale))
      throw new Error("content/default: defaultLocale must be one of locales");
  }
  for (const [name, type] of Object.entries(model.types)) {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`content/default: invalid type name "${name}"`);
    if (name === TRASH_COLLECTION) throw new Error(`content/default: type name "${name}" is reserved for the trash`);
    if (name === MODEL_COLLECTION)
      throw new Error(`content/default: type name "${name}" is reserved for the stored content model`);
    for (const [field, raw] of Object.entries(type.fields)) {
      const def = contentFieldDefinition(raw);
      if (SYSTEM_FIELDS.has(field) || field.startsWith("_") || field.includes("__"))
        throw new Error(
          `content/default: field name "${field}" of "${name}" is reserved – names starting with "_" belong to the system`,
        );
      if (RESERVED_FIELDS.has(field))
        throw new Error(
          `content/default: field name "${field}" of "${name}" is reserved – "${field}" is reserved for a step argument of content.list`,
        );
      if (!(def.type in FIELD_STORAGE))
        throw new Error(`content/default: unknown field type "${String(def.type)}" in "${name}.${field}"`);
      if (def.type === "enum" && (def.options === undefined || def.options.length === 0))
        throw new Error(`content/default: enum "${name}.${field}" needs options`);
      if (def.type === "ref" && (def.to === undefined || def.to === ""))
        throw new Error(`content/default: ref "${name}.${field}" needs a target (to)`);
      if (def.localized && locales.length === 0)
        throw new Error(`content/default: "${name}.${field}" is localized but the model declares no locales`);
    }
  }
  if (hasLocalizedField(model)) assertLocaleColumns(model);
}
