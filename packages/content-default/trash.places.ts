import type { ContentModel, FieldType } from "@michaelthielemann/kestrel-contracts/content";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { OmissionReason, RestoreOmission } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { StoredValue } from "@michaelthielemann/kestrel-contracts/persistence2";
import { FIELD_STORAGE } from "./check.ts";
import type { StoredField } from "./model.ts";
import { BASED_ON, CHANGED } from "./state.ts";
import type { TrashEntry } from "./trash.ts";

/** The fields a type has or had, as the stored content model knows them; empty for a type it does not know. */
export type Ledger = (type: string) => Readonly<Record<string, StoredField>>;

/** Where the values of a trash entry go when it is written back. */
export interface PlacedEntry {
  /** The fields a write takes, in the language of the entry. */
  fields: Record<string, unknown>;
  /** The values of fields that have a place in the collection although the site does not declare them, in the form `writeUndeclared` takes. */
  undeclared: Record<string, StoredValue>;
  /** Values of other languages the site has again, by language. */
  translations: Map<string, Record<string, unknown>>;
  /** The values that have no place. */
  omissions: RestoreOmission[];
}

interface Column {
  field: string;
  locale: string | null;
  type: FieldType;
}

const endOf = (locale: string): string => localizedColumn("", locale);

/** The language among `locales` whose content the column `name` holds, or `undefined`. */
export function languageOf(name: string, locales: readonly string[]): string | undefined {
  return locales.find((locale) => name.endsWith(endOf(locale)));
}

const isStamp = (column: string): boolean => [CHANGED, BASED_ON].some((stamp) => column.startsWith(localizedColumn(stamp, "")));

function columnsOf(model: ContentModel, type: string): Map<string, Column> {
  const columns = new Map<string, Column>();
  for (const [field, raw] of Object.entries(model.types[type]?.fields ?? {})) {
    const { type: kind, localized } = contentFieldDefinition(raw);
    if (localized !== true) columns.set(field, { field, locale: null, type: kind });
    else for (const locale of model.locales ?? []) columns.set(localizedColumn(field, locale), { field, locale, type: kind });
  }
  return columns;
}

function fits(type: FieldType, value: unknown): boolean {
  const storage = FIELD_STORAGE[type];
  return storage === "json" || typeof value === storage;
}

function encoded(type: FieldType, value: unknown): StoredValue | undefined {
  if (!fits(type, value)) return undefined;
  if (FIELD_STORAGE[type] === "json") return JSON.stringify(value);
  return typeof value === "string" || typeof value === "number" ? value : value === true ? 1 : 0;
}

function parsed(value: StoredValue): unknown {
  try {
    return JSON.parse(String(value)) as unknown;
  } catch {
    return undefined;
  }
}

function decoded(type: FieldType, value: StoredValue): unknown {
  const storage = FIELD_STORAGE[type];
  const read = storage === "json" ? parsed(value) : storage === "boolean" && typeof value === "number" ? value !== 0 : value;
  return fits(type, read) ? read : undefined;
}

/**
 * Where the values of `entry` go: `undeclared` holds the names of the fields the collection of its type stores outside the
 * schema, `ledger` tells what a removed field was. A field that was declared when the entry went to the trash and is
 * removed by now goes back beside the schema, and one that was removed then and is declared again into the write.
 */
export function placed(model: ContentModel, ledger: Ledger, undeclared: ReadonlySet<string>, entry: Pick<TrashEntry, "type" | "locale" | "fields" | "stored">): PlacedEntry {
  const { type, locale: own } = entry;
  const declared = model.types[type]?.fields ?? {};
  const known = ledger(type);
  const out: PlacedEntry = { fields: {}, undeclared: {}, translations: new Map(), omissions: [] };
  const omit = (field: string, reason: OmissionReason): void => {
    if (!out.omissions.some((omission) => omission.field === field)) out.omissions.push({ field, reason });
  };

  for (const [field, value] of Object.entries(entry.fields)) {
    if (value === undefined || value === null) continue;
    const raw = Object.hasOwn(declared, field) ? declared[field] : undefined;
    if (raw !== undefined) {
      if (fits(contentFieldDefinition(raw).type, value)) out.fields[field] = value;
      else omit(field, "value-mismatch");
      continue;
    }
    const was = Object.hasOwn(known, field) ? known[field] : undefined;
    const column = was === undefined ? undefined : !was.localized ? field : own === null ? undefined : localizedColumn(field, own);
    const stored = was === undefined || column === undefined || !undeclared.has(column) ? undefined : encoded(was.type, value);
    if (column === undefined || stored === undefined) omit(field, "no-field");
    else out.undeclared[column] = stored;
  }

  const columns = columnsOf(model, type);
  for (const [name, value] of Object.entries(entry.stored)) {
    if (undeclared.has(name)) {
      out.undeclared[name] = value;
      continue;
    }
    const column = columns.get(name);
    if (column === undefined) {
      const field = own !== null && name.endsWith(endOf(own)) ? name.slice(0, -endOf(own).length) : name;
      if (!isStamp(name)) omit(Object.hasOwn(declared, field) ? name : field, "no-field");
      continue;
    }
    const read = decoded(column.type, value);
    if (read === undefined) omit(column.locale === null || column.locale === own ? column.field : name, "value-mismatch");
    else if (column.locale !== null && column.locale !== own) out.translations.set(column.locale, { ...out.translations.get(column.locale), [column.field]: read });
    else if (Object.hasOwn(out.fields, column.field)) omit(name, "no-field");
    else out.fields[column.field] = read;
  }
  return out;
}
