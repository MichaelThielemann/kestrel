import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import type { FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/persistence2";
import { COLUMN_TYPE, incompatibleColumns } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { existingColumnTypes } from "./dataColumns.ts";
import { isRecord } from "./guards.ts";
import type { DataContentField, DataContentModel, DataContentType } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

/** The `persistence@2` type each content field type of `content-default` is stored as. */
export const CONTENT_FIELD_STORAGE: Readonly<Record<string, FieldType>> = {
  text: "string",
  richtext: "string",
  slug: "string",
  enum: "string",
  ref: "string",
  number: "number",
  date: "number",
  boolean: "boolean",
  json: "json",
};

/** The storage type of a `content-default` field given as its type name, or `undefined` for a name the module does not know. */
export function storageTypeOf(contentType: unknown): FieldType | undefined {
  return typeof contentType === "string" ? CONTENT_FIELD_STORAGE[contentType] : undefined;
}

/** The `DataContentField` of a `content-default` field, given as its type name or as an object: whether it is localized and required, the storage type, and the marks of a `slug`, a `ref`, a `richtext` and any text field. */
export function declaredFieldOf(declared: unknown): DataContentField {
  const { type, localized, required } = isRecord(declared) ? declared : { type: declared };
  const stored = storageTypeOf(type);
  return {
    localized: localized === true,
    ...(required === true && { required }),
    ...(stored === undefined ? {} : { type: stored }),
    ...(type === "slug" && { slug: true }),
    ...(type === "ref" && { reference: true }),
    ...(type === "richtext" && { richtext: true }),
    ...((type === "text" || type === "richtext") && { text: true }),
  };
}

/** The fields and languages of a `content-default` config, or `undefined` for a config without `types`. */
export function contentDefaultModel(config: unknown): DataContentModel | undefined {
  if (!isRecord(config) || !isRecord(config.types)) return undefined;
  const types: Record<string, DataContentType> = {};
  for (const [typeName, type] of Object.entries(config.types)) {
    if (!isRecord(type) || !isRecord(type.fields)) continue;
    const fields: Record<string, DataContentField> = {};
    for (const [field, def] of Object.entries(type.fields)) fields[field] = declaredFieldOf(def);
    types[typeName] = { fields };
  }
  const locales = config.locales;
  return {
    types,
    ...(Array.isArray(locales) ? { locales: locales.filter((l): l is string => typeof l === "string") } : {}),
    ...(typeof config.defaultLocale === "string" ? { defaultLocale: config.defaultLocale } : {}),
  };
}

interface Declared {
  field: string;
  locale?: string;
}

function declaredColumns(
  model: DataContentModel,
  typeName: string,
): { definitions: Record<string, FieldDefinition>; origin: Map<string, Declared> } {
  const definitions: Record<string, FieldDefinition> = {};
  const origin = new Map<string, Declared>();
  const locales = model.locales ?? [];
  for (const [field, { type, localized }] of Object.entries(model.types[typeName]?.fields ?? {})) {
    if (type === undefined) continue;
    const columns: Array<{ column: string; locale?: string }> =
      localized === true
        ? locales.map((locale) => ({ column: localizedColumn(field, locale), locale }))
        : [{ column: field }];
    for (const { column, locale } of columns) {
      definitions[column] = { type };
      origin.set(column, locale === undefined ? { field } : { field, locale });
    }
  }
  return { definitions, origin };
}

/**
 * `data/column-type`: a field of the content model whose column in the database is stored as the other kind of type,
 * text against number, which `persistence-sqlite` from 7.0 refuses to open. The comparison is the module's own
 * `incompatibleColumns`, so a column it would accept, such as `INTEGER` for a declared `REAL`, is not listed. One
 * finding per column names the collection, the field, the declared type and the stored one.
 */
export function columnTypeFindings(file: string, model: DataContentModel | undefined): Finding[] {
  if (model === undefined) return [];
  const findings: Finding[] = [];
  for (const typeName of Object.keys(model.types)) {
    const existing = existingColumnTypes(file, typeName);
    if (existing === undefined) continue;
    const { definitions, origin } = declaredColumns(model, typeName);
    for (const { field: column, stored, declared } of incompatibleColumns(definitions, existing, COLUMN_TYPE)) {
      const { field, locale } = origin.get(column) ?? { field: column };
      const kind = definitions[column]?.type ?? "";
      const named =
        locale === undefined
          ? `"${typeName}.${field}"`
          : `"${typeName}.${field}" in locale "${locale}" (column ${column})`;
      findings.push({
        id: `data/column-type:${typeName}.${column}`,
        rule: "data/column-type",
        severity: "error",
        tier: "data",
        where: { path: `${typeName}.${column}` },
        message: `${named} is declared as ${kind} (${declared}) but its column is stored as ${stored}; persistence-sqlite from 7.0 refuses to open the collection, so the module that declares it fails to boot`,
        suggestion:
          "declare the field with its stored type again, or add a new field with the new type, copy the values over with a migration (defineMigration) and only then remove the old one",
        fix: { kind: "none" },
        docs: upgradingDocs("a-field-whose-column-has-a-type-of-the-other-kind-stops-the-start"),
      });
    }
  }
  return findings;
}
