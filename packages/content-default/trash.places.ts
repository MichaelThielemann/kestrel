import type { ContentModel, FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/content";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { OmissionReason, RestoreOmission } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { StoredValue } from "@michaelthielemann/kestrel-contracts/persistence2";
import { FIELD_STORAGE } from "./check.ts";
import type { StoredField } from "./model.ts";
import { BASED_ON, CHANGED, stampColumn } from "./state.ts";
import type { TrashEntry } from "./trash.ts";

/** The fields a type has or had, as the stored content model knows them; empty for a type it does not know. */
export type Ledger = (type: string) => Readonly<Record<string, StoredField>>;

/** What a field was when an entry was kept: its content type and whether it was localized. */
export type FieldForm = Pick<StoredField, "type" | "localized">;

/** Whether the site takes `value` in the declared `field` of `type` in `locale`, whatever the bounds of the field and its choices say today. */
export type Accepts = (type: string, field: string, value: unknown, locale: string | undefined) => boolean;

/** What the site and its database have for the values of an entry. */
export interface Places {
  model: ContentModel;
  ledger: Ledger;
  accepts: Accepts;
  /** The names of the fields the collection of the type stores outside its schema. */
  undeclared: ReadonlySet<string>;
  /** Those among them whose value of the entry another document holds, where only one may. */
  taken: ReadonlySet<string>;
}

/** Where the values of a trash entry go when it is written back. */
export interface PlacedEntry {
  /** The language `fields` are written in; `null` stands for the default one, and for a site without languages. */
  locale: string | null;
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

const isStamp = (column: string): boolean =>
  [CHANGED, BASED_ON].some((stamp) => column.startsWith(localizedColumn(stamp, "")));

function columnsOf(model: ContentModel, type: string): Map<string, Column> {
  const columns = new Map<string, Column>();
  for (const [field, raw] of Object.entries(model.types[type]?.fields ?? {})) {
    const { type: kind, localized } = contentFieldDefinition(raw);
    if (localized !== true) columns.set(field, { field, locale: null, type: kind });
    else
      for (const locale of model.locales ?? [])
        columns.set(localizedColumn(field, locale), { field, locale, type: kind });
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
  const read =
    storage === "json" ? parsed(value) : storage === "boolean" && (value === 0 || value === 1) ? value === 1 : value;
  return fits(type, read) ? read : undefined;
}

interface Displaced {
  field: string;
  column: string;
  reason: OmissionReason;
}

function omissionsOf(displaced: readonly Displaced[], written: Readonly<Record<string, unknown>>): RestoreOmission[] {
  return displaced.map(({ field, column, reason }) => {
    const isOnly = !Object.hasOwn(written, field) && displaced.filter((other) => other.field === field).length === 1;
    const name = isOnly ? field : column;
    return { field: name, reason: reason === "value-mismatch" && Object.hasOwn(written, name) ? "no-field" : reason };
  });
}

/**
 * Where the values of `entry` go. A value goes back to the place it was taken from: into the write where the site declares
 * a field there, beside the schema where only the collection still has it. A value the write of the entry showed, whose
 * field the site has made localized or shared since, goes into that field when nothing else of the entry belongs there; of
 * a translation, and into another language, it does not. What has no place is an omission, and nothing is dropped without one.
 */
export function placed(
  { model, ledger, accepts, undeclared, taken }: Places,
  entry: Pick<TrashEntry, "type" | "kind" | "locale" | "fields" | "forms" | "stored" | "stamps">,
): PlacedEntry {
  const { type, kind, locale: own } = entry;
  const declared = model.types[type]?.fields ?? {};
  const declaredAs = (field: string): FieldDefinition | undefined =>
    Object.hasOwn(declared, field) ? contentFieldDefinition(declared[field] ?? "json") : undefined;
  const known = ledger(type);
  const isRemovedLanguage = own !== null && !(model.locales ?? []).includes(own);
  const out: PlacedEntry = {
    locale: isRemovedLanguage ? null : own,
    fields: {},
    undeclared: {},
    translations: new Map(),
    omissions: [],
  };
  const language = out.locale ?? model.defaultLocale ?? null;
  const columns = columnsOf(model, type);
  const isOwn = ({ locale }: Column): boolean => locale === null || locale === language;
  const claimed = new Set<string>();
  const displaced: Displaced[] = [];

  const lastTypeOf = (column: string): FieldType | undefined =>
    Object.entries(known).find(([field, { localized }]) =>
      localized ? column.startsWith(localizedColumn(field, "")) : column === field,
    )?.[1].type;
  const write = (field: string, value: unknown, locale: string | null): boolean => {
    if (value === undefined || !accepts(type, field, value, locale ?? undefined)) return false;
    out.fields[field] = value;
    return true;
  };
  const besides = (column: string, value: StoredValue | undefined): OmissionReason | undefined => {
    if (!undeclared.has(column)) return "no-field";
    const last = lastTypeOf(column);
    if (value === undefined || (last !== undefined && decoded(last, value) === undefined)) return "value-mismatch";
    if (taken.has(column)) return "value-taken";
    out.undeclared[column] = value;
    return undefined;
  };

  for (const [name, value] of Object.entries(entry.stored)) {
    const column = columns.get(name);
    if (column === undefined) {
      const reason = besides(name, value);
      const field = own !== null && name.endsWith(endOf(own)) ? name.slice(0, -endOf(own).length) : name;
      if (reason !== undefined && !isStamp(name)) displaced.push({ field, column: name, reason });
      continue;
    }
    const read = decoded(column.type, value);
    if (isOwn(column)) {
      claimed.add(column.field);
      if (!write(column.field, read, column.locale))
        displaced.push({ field: column.field, column: name, reason: "value-mismatch" });
    } else if (column.locale !== null && read !== undefined && accepts(type, column.field, read, column.locale))
      out.translations.set(column.locale, { ...out.translations.get(column.locale), [column.field]: read });
    else displaced.push({ field: name, column: name, reason: "value-mismatch" });
  }

  const moved: { field: string; value: unknown; type: FieldType; from: string }[] = [];
  for (const [field, value] of Object.entries(entry.fields)) {
    if (value === undefined || value === null) continue;
    const form = Object.hasOwn(entry.forms, field)
      ? entry.forms[field]
      : (declaredAs(field) ?? (Object.hasOwn(known, field) ? known[field] : undefined));
    if (form === undefined) {
      displaced.push({ field, column: field, reason: "no-field" });
      continue;
    }
    const from = own !== null && (kind === "translation" || form.localized) ? localizedColumn(field, own) : field;
    const column = columns.get(from);
    if (column === undefined || !isOwn(column)) {
      moved.push({ field, value, type: form.type, from });
      continue;
    }
    claimed.add(field);
    if (!write(field, value, column.locale)) displaced.push({ field, column: from, reason: "value-mismatch" });
  }

  for (const { field, value, type: was, from } of moved) {
    const now = declaredAs(field);
    const isFree =
      now !== undefined && kind === "document" && !claimed.has(field) && !(now.localized === true && isRemovedLanguage);
    if (isFree && write(field, value, now.localized === true ? language : null)) continue;
    const reason = besides(from, encoded(was, value));
    if (reason !== undefined)
      displaced.push({ field, column: from, reason: isFree && reason === "no-field" ? "value-mismatch" : reason });
  }

  if (isRemovedLanguage) {
    for (const [stamp, at] of [
      [CHANGED, entry.stamps.changedAt],
      [BASED_ON, entry.stamps.basedOn],
    ] as const)
      if (at !== null) besides(stampColumn(stamp, own), at);
  }
  out.omissions = omissionsOf(displaced, out.fields);
  return out;
}
