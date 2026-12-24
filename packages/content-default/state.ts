import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { ContentError, FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/content";
import type { Result } from "@michaelthielemann/kestrel-contracts/errors";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";

/** The system column that holds when the localized content of a locale last changed. */
export const CHANGED = "_changed";
/** The system column that holds the change time of the default locale a translation was last saved on. */
export const BASED_ON = "_basedOn";

/** The localized fields that make a translation: the required ones, or all of them where none is required. */
export function decisiveFields(fields: Readonly<Record<string, FieldType | FieldDefinition>>): string[] {
  const localized = Object.entries(fields).map(([name, declared]) => ({ ...contentFieldDefinition(declared), name })).filter((field) => field.localized === true);
  const required = localized.filter((field) => field.required === true);
  return (required.length > 0 ? required : localized).map(({ name }) => name);
}

/**
 * Which of `locales` a stored row of a collection really has, the rule behind `_translations`: every required localized
 * field, or every localized field where none is required, holds something other than `null`. An empty text counts. A
 * collection without localized fields has no locale. `row` is the row as persistence holds it, one column per locale.
 */
export function translatedLocales(type: { fields: Readonly<Record<string, FieldType | FieldDefinition>> }, row: Readonly<Record<string, unknown>>, locales: readonly string[]): Record<string, boolean> {
  const decisive = decisiveFields(type.fields);
  return Object.fromEntries(locales.map((locale) => [locale, decisive.length > 0 && decisive.every((name) => (row[localizedColumn(name, locale)] ?? null) !== null)]));
}

/** The column of `kind` (`CHANGED` or `BASED_ON`) for `locale`. */
export function stampColumn(kind: string, locale: string): string {
  return localizedColumn(kind, locale);
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

/** What one locale of a document says about being up to date with the default locale. */
export interface LocaleTranslationState {
  /** The locale has its required localized fields; the same answer as `_translations`. */
  translated: boolean;
  /** When the localized content of this locale last changed, or `null` if it was never recorded. */
  changedAt: number | null;
  /** The `changedAt` the default locale had when this locale was last saved or confirmed up to date, or `null` if none was recorded. */
  basedOn: number | null;
  /** The locale is translated and the default locale's localized content is newer than the one it is based on. Always `false` for the default locale. */
  stale: boolean;
}

/** Where each locale of one document stands against the default locale. Not part of `content@1`: the document that `content@1` reads carries none of it. */
export interface TranslationState {
  /** The document id; the one id of a single type. */
  id: string;
  /** The default locale. */
  source: string;
  /** When the localized content of the default locale last changed, or `null` if it was never recorded. */
  sourceChangedAt: number | null;
  locales: Record<string, LocaleTranslationState>;
}

/**
 * The read and the confirmation of the translation state of `content/default`. A write counts as a change of a locale's content
 * only when it alters a localized field in it; the same values, the status and non-localized fields do not. A translation is stale when the default locale's content is newer than the one it is based on. A document
 * without recorded stamps is current until the default locale changes.
 */
export interface TranslationStates {
  /** The state of one document, or `null` when it does not exist. A single type takes no id. */
  state(type: string, id?: string): Promise<Result<TranslationState | null, ContentError>>;
  /** The state of every existing document among `ids`, in the order of `ids`. */
  states(type: string, ids: readonly string[]): Promise<Result<TranslationState[], ContentError>>;
  /**
   * States that `locale` is up to date with the default locale as it is now, without touching its content or the
   * document's `updatedAt`. With `expectedUpdatedAt`, a document whose stored `updatedAt` differs answers the stale
   * `CONFLICT` of the guarded writes.
   */
  markCurrent(type: string, id: string | undefined, locale: string, options?: { expectedUpdatedAt?: number }): Promise<Result<TranslationState, ContentError>>;
}

/** The stamps a write sets when it changed the localized content of `locale`: the change time, and for a translation the default locale's change time it is based on. */
export function stampsOf(existing: Document | null, locale: string, defaultLocale: string, at: number): Record<string, unknown> {
  const patch: Record<string, unknown> = { [stampColumn(CHANGED, locale)]: at };
  if (locale !== defaultLocale) patch[stampColumn(BASED_ON, locale)] = numberOrNull(existing?.[stampColumn(CHANGED, defaultLocale)]);
  return patch;
}

/** The state of one stored row; `translated` says per locale whether it has its required localized fields. */
export function stateOf(row: Document, locales: readonly string[], source: string, translated: Readonly<Record<string, boolean>>): TranslationState {
  const sourceChangedAt = numberOrNull(row[stampColumn(CHANGED, source)]);
  const out: Record<string, LocaleTranslationState> = {};
  for (const locale of locales) {
    const basedOn = numberOrNull(row[stampColumn(BASED_ON, locale)]);
    out[locale] = {
      translated: translated[locale] === true,
      changedAt: numberOrNull(row[stampColumn(CHANGED, locale)]),
      basedOn,
      stale: locale !== source && translated[locale] === true && (basedOn ?? 0) < (sourceChangedAt ?? 0),
    };
  }
  return { id: row.id, source, sourceChangedAt, locales: out };
}
