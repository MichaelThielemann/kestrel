import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import type {
  ContentDocument,
  ContentError,
  FieldDefinition,
  FieldType,
} from "@michaelthielemann/kestrel-contracts/content";
import type { Result } from "@michaelthielemann/kestrel-contracts/errors";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import {
  contentFieldDefinition,
  decisiveFields,
  isTextField,
} from "@michaelthielemann/kestrel-contracts/helpers/content-schema";

/** The system column that holds when the localized content of a locale last changed. */
export const CHANGED = "_changed";
/** The system column that holds the change time of the default locale a translation was last saved on. */
export const BASED_ON = "_basedOn";
/** The time of change of a locale that was stored at a time nobody recorded. No answer tells it as a time. */
export const TIME_UNKNOWN = 0;

type Fields = Readonly<Record<string, FieldType | FieldDefinition>>;
type Typed = { fields: Fields };

const isContent = (raw: FieldType | FieldDefinition | undefined): boolean => {
  if (raw === undefined) return false;
  const { type, localized } = contentFieldDefinition(raw);
  return localized === true && type !== "enum";
};

/** Whether a type has a localized field that is no choice; only then a time of change is recorded for its locales. */
export function hasContent(fields: Fields): boolean {
  return Object.values(fields).some(isContent);
}

/** Whether `given` names a localized field that is no choice, whatever its value: a write of it records its locale as stored. */
export function namesContent(fields: Fields, given: Readonly<Record<string, unknown>>): boolean {
  return Object.keys(given).some((name) => Object.hasOwn(fields, name) && isContent(fields[name]));
}

/**
 * Whether a document has a locale, the rule behind `_translations`: every required localized field holds something other
 * than `null`, or every localized field where none is required. Once the locale was `stored`, a required text may be
 * empty, and where nothing is required every field; an address, a state or another required field still needs its value.
 * A collection without localized fields has no locale, and one with nothing but choices is never `stored`.
 */
export function isTranslated(fields: Fields, valueOf: (field: string) => unknown, stored: boolean): boolean {
  const decisive = decisiveFields(fields);
  const mayBeEmpty = (name: string): boolean => {
    const { type, required } = contentFieldDefinition(fields[name] ?? "json");
    return required !== true || isTextField(type);
  };
  const isStored = stored && hasContent(fields);
  return (
    decisive.length > 0 && decisive.every((name) => (valueOf(name) ?? null) !== null || (isStored && mayBeEmpty(name)))
  );
}

/** Whether `row` has a recorded time of change for `locale`, one that is not known ({@link TIME_UNKNOWN}) included. */
export function hasStamp(row: Readonly<Record<string, unknown>>, locale: string): boolean {
  return (row[stampColumn(CHANGED, locale)] ?? null) !== null;
}

/**
 * Which of `locales` a stored row of a collection really has, see {@link isTranslated}. `row` is the row as persistence
 * holds it: one column per locale, and the number column `stampColumn(CHANGED, locale)` for each of them, without which
 * a locale whose required text was emptied counts as missing.
 */
export function translatedLocales(
  type: Typed,
  row: Readonly<Record<string, unknown>>,
  locales: readonly string[],
): Record<string, boolean> {
  return Object.fromEntries(
    locales.map((locale) => [
      locale,
      isTranslated(type.fields, (name) => row[localizedColumn(name, locale)], hasStamp(row, locale)),
    ]),
  );
}

/**
 * Whether something was stored in `locale` of `row`: it has a time of change for it, or holds each of the required texts,
 * be it as `""`, and lacks at most an address, a state or another required field. Without a required text it has the locale.
 */
export function isStored(type: Typed, row: Readonly<Record<string, unknown>>, locale: string): boolean {
  if (hasStamp(row, locale)) return true;
  const texts = decisiveFields(type.fields).filter((name) => {
    const field = contentFieldDefinition(type.fields[name] ?? "json");
    return field.required === true && isTextField(field.type);
  });
  return texts.length === 0
    ? translatedLocales(type, row, [locale])[locale] === true
    : texts.every((name) => (row[localizedColumn(name, locale)] ?? null) !== null);
}

/**
 * The stamps that a write of `patch` over `row` has to set beside its values, so that no locale of the row that
 * {@link isStored} is lost with a value that becomes `null`: {@link TIME_UNKNOWN} for each such locale.
 */
export function keptStamps(
  type: Typed,
  row: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
  locales: readonly string[],
): Record<string, number> {
  if (!hasContent(type.fields)) return {};
  const after = { ...row, ...patch };
  return Object.fromEntries(
    locales.flatMap((locale) =>
      isStored(type, row, locale) && !isStored(type, after, locale)
        ? [[stampColumn(CHANGED, locale), TIME_UNKNOWN]]
        : [],
    ),
  );
}

/** Whether `row` holds a value of `locale` in any localized field, one of a locale that {@link translatedLocales} does not count included. */
export function holdsLocale(type: Typed, row: Readonly<Record<string, unknown>>, locale: string): boolean {
  return Object.entries(type.fields).some(
    ([name, raw]) =>
      contentFieldDefinition(raw).localized === true && (row[localizedColumn(name, locale)] ?? null) !== null,
  );
}

/** The column of `kind` (`CHANGED` or `BASED_ON`) for `locale`. */
export function stampColumn(kind: string, locale: string): string {
  return localizedColumn(kind, locale);
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

const knownTime = (value: unknown): number | null => (value === TIME_UNKNOWN ? null : numberOrNull(value));

/** What one locale of a document says about being up to date with the default locale. */
export interface LocaleTranslationState {
  /** The document has the locale; the same answer as `_translations`. */
  translated: boolean;
  /** Something was stored in this locale: it is `translated`, or it was begun and still lacks a required field that is no text, such as its address. */
  stored: boolean;
  /** When the localized content of this locale last changed, or `null` if that is not known. */
  changedAt: number | null;
  /** The `changedAt` the default locale had when this locale was last saved or confirmed up to date, or `null` if that is not known. */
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
  /** When the localized content of the default locale last changed, or `null` if that is not known. */
  sourceChangedAt: number | null;
  locales: Record<string, LocaleTranslationState>;
}

/**
 * The read and the confirmation of the translation state of `content/default`. A write counts as a change of a locale's content
 * only when it alters a localized field in it or is the first to store the locale; the same values, the status and non-localized fields do not. A translation is stale when the default locale's content is newer than the one it is based on. A document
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
  markCurrent(
    type: string,
    id: string | undefined,
    locale: string,
    options?: { expectedUpdatedAt?: number },
  ): Promise<Result<TranslationState, ContentError>>;
}

/** What `removeTranslation` finds before it writes: a locale nothing was stored in, the last one the document has (where it has none, the last one that was begun), or one it removes. */
export type TranslationRemoval = "absent" | "last" | "removable";

/** A stored document as one read found it, in the given locale or, without one, in the default locale. */
export interface StoredDocument {
  (locale?: string): ContentDocument;
  /** Whether something was stored in `locale`, see `stored` of {@link LocaleTranslationState}. */
  isStored(locale: string): boolean;
}

/** The stamps a write sets when it changed the localized content of `locale`: the change time, and for a translation the default locale's change time it is based on. */
export function stampsOf(
  existing: Document | null,
  locale: string,
  defaultLocale: string,
  at: number,
): Record<string, unknown> {
  const patch: Record<string, unknown> = { [stampColumn(CHANGED, locale)]: at };
  if (locale !== defaultLocale)
    patch[stampColumn(BASED_ON, locale)] = numberOrNull(existing?.[stampColumn(CHANGED, defaultLocale)]);
  return patch;
}

/** The state of one stored row of `type`. */
export function stateOf(type: Typed, row: Document, locales: readonly string[], source: string): TranslationState {
  const translated = translatedLocales(type, row, locales);
  const sourceChangedAt = knownTime(row[stampColumn(CHANGED, source)]);
  const out: Record<string, LocaleTranslationState> = {};
  for (const locale of locales) {
    const basedOn = knownTime(row[stampColumn(BASED_ON, locale)]);
    out[locale] = {
      translated: translated[locale] === true,
      stored: isStored(type, row, locale),
      changedAt: knownTime(row[stampColumn(CHANGED, locale)]),
      basedOn,
      stale: locale !== source && translated[locale] === true && (basedOn ?? 0) < (sourceChangedAt ?? 0),
    };
  }
  return { id: row.id, source, sourceChangedAt, locales: out };
}
