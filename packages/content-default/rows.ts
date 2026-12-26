import type { ContentDocument, ContentModel, FieldDefinition, FieldType, TypeDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Document, Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { EmptyTexts } from "./emptyTexts.ts";
import { SYSTEM_FIELDS } from "./modelRules.ts";
import { stampsOf, translatedLocales } from "./state.ts";

/** How the documents of a model stand in the rows of the store: a column per field, and one per locale of a localized field. */
export interface Rows {
  /** The definition of a type; an unknown name is a mistake of the caller and throws. */
  typeOf: (name: string) => TypeDefinition;
  column: (field: string, def: FieldDefinition, locale: string | undefined) => string;
  /** Whether the store records for this type when a locale changed and what it was based on. */
  isTracked: (typeName: string) => boolean;
  toRow: (typeName: string, fields: Record<string, unknown>, locale: string | undefined) => Record<string, unknown>;
  translationsOf: (typeName: string, row: Document) => Record<string, boolean>;
  /** The columns that record a change of `fields` in `locale`; none when nothing translated differs from `existing`. */
  stampPatch: (typeName: string, existing: Document | null, fields: Record<string, unknown>, locale: string | undefined, at: number, replace: boolean) => Record<string, unknown>;
  fromRow: (typeName: string, row: Document, locale: string | undefined, fallback?: boolean) => ContentDocument;
  toFilter: (typeName: string, filter: Filter, locale: string | undefined) => Filter;
}

/** The {@link Rows} of `model`; `emptyTexts` says what becomes of an empty text in them. */
export function createRows(model: ContentModel, emptyTexts: EmptyTexts): Rows {
  const locales = model.locales ?? [];
  const defaultLocale = model.defaultLocale;

  const typeOf = (name: string): TypeDefinition => {
    const type = Object.hasOwn(model.types, name) ? model.types[name] : undefined;
    if (!type) throw new Error(`content/default: unknown type "${name}"`);
    return type;
  };
  const column = (field: string, def: FieldDefinition, locale: string | undefined): string => (def.localized ? localizedColumn(field, locale ?? "") : field);

  const localizedFieldsOf = (typeName: string): Array<[string, FieldDefinition]> =>
    Object.entries(typeOf(typeName).fields).map(([f, raw]) => [f, contentFieldDefinition(raw)] as [string, FieldDefinition]).filter(([, def]) => def.localized);
  const isTracked = (typeName: string): boolean => defaultLocale !== undefined && locales.length > 0 && localizedFieldsOf(typeName).length > 0;

  const toRow = (typeName: string, fields: Record<string, unknown>, locale: string | undefined): Record<string, unknown> => {
    const type = typeOf(typeName);
    const row: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(fields)) row[column(field, contentFieldDefinition(boundaryCast<FieldType | FieldDefinition>(type.fields[field], "host")), locale)] = value;
    return row;
  };

  const translationsOf = (typeName: string, row: Document): Record<string, boolean> => translatedLocales(typeOf(typeName), row, locales);

  const stampPatch = (typeName: string, existing: Document | null, fields: Record<string, unknown>, locale: string | undefined, at: number, replace: boolean): Record<string, unknown> => {
    if (locale === undefined || defaultLocale === undefined || !isTracked(typeName)) return {};
    const changed = localizedFieldsOf(typeName).some(([field, def]) => def.type !== "enum" && (replace || Object.hasOwn(fields, field)) && !deepEqual(fields[field] ?? null, emptyTexts.stored(typeName, field, existing?.[column(field, def, locale)], locale) ?? null));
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
        doc[field] = emptyTexts.shown(typeName, field, row[field], undefined) ?? null;
        continue;
      }
      const own = emptyTexts.shown(typeName, field, row[column(field, def, locale)], locale);
      if (own !== undefined && own !== null) {
        doc[field] = own;
        if (fallback && locale !== undefined) origins[field] = locale;
        continue;
      }
      const inherited = fallback ? emptyTexts.shown(typeName, field, row[column(field, def, defaultLocale)], defaultLocale) : undefined;
      doc[field] = inherited ?? null;
      if (fallback && inherited !== undefined && inherited !== null && defaultLocale !== undefined) origins[field] = defaultLocale;
    }
    if (fallback) doc._locales = origins;
    if (locales.length > 0) doc._translations = translationsOf(typeName, row);
    return boundaryCast<ContentDocument>(doc, "host");
  };

  const toFilter = (typeName: string, filter: Filter, locale: string | undefined): Filter => {
    const type = typeOf(typeName);
    const out: Filter = {};
    for (const [field, value] of Object.entries(filter)) {
      if (SYSTEM_FIELDS.has(field)) {
        out[field] = value;
        continue;
      }
      const raw = Object.hasOwn(type.fields, field) ? type.fields[field] : undefined;
      if (!raw) throw new Error(`content/default: unknown field "${field}" in filter for "${typeName}"`);
      out[column(field, contentFieldDefinition(raw), locale)] = value;
    }
    return out;
  };

  return { typeOf, column, isTracked, toRow, translationsOf, stampPatch, fromRow, toFilter };
}
