import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { contentFieldDefinition, isTextField, keptEmptyTexts } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { ConditionFields, DeclaredCondition } from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";

/**
 * Why the empty text of a field stays `""`: `language`, a localized text in another language than the default one;
 * `existence`, one that decides whether the document exists in the default language; and where neither holds, the declared
 * conditions that tell it from `null`.
 */
export type KeptFor = readonly DeclaredCondition[] | "language" | "existence";

/** Whether the stored values of a field are being converted. */
export type Converting = (type: string, field: string, locale: string | undefined) => boolean;

/** What a content type makes of the empty texts in a value. */
export interface EmptyTexts {
  /**
   * `value` as a write stores it in `field` of `type` in `locale`: an empty text is `null`, but for the
   * {@link keptEmptyTexts}, and so is each empty text inside a JSON field that the `completeness@1` provider knows. As
   * long as the conditions are not known, an empty text in a text field stays.
   */
  stored(type: string, field: string, value: unknown, locale: string | undefined): unknown;
  /** `value` as a read answers it: as {@link EmptyTexts.stored} says while the stored values of the field are still converted, else as it is. */
  shown(type: string, field: string, value: unknown, locale: string | undefined): unknown;
  /** Why an empty text of the text or JSON field stays `""`, `null` where it becomes `null`. */
  keptFor(type: string, field: string, locale: string | undefined): KeptFor | null;
  /** Makes the text fields that declared conditions read known. */
  decide(conditions: ConditionFields): void;
  /** Whether an empty text was left because the conditions were not known yet. */
  leftOpen(): boolean;
  /** Says of which fields the stored values are still being converted, `null` for none any more. */
  converting(which: Converting | null): void;
}

/**
 * The {@link EmptyTexts} of `model`; without `completeness` the texts inside JSON fields stay as they are. `undecided`
 * says that `decide` follows; without it no condition is assumed.
 */
export function emptyTextsOf(model: ContentModel, completeness: Completeness | undefined, undecided = false): EmptyTexts {
  const known = new Set(completeness?.targets());
  const kept = new Map<string, ReadonlySet<string>>();
  let conditions: ConditionFields | null = undecided ? null : new Map();
  let leftOpen = false;
  let isConverting: Converting | null = null;

  const isKept = (type: string, field: string, locale: string | undefined): boolean => {
    const key = `${type} ${locale ?? model.defaultLocale ?? ""}`;
    const names = kept.get(key) ?? new Set(keptEmptyTexts(model.types[type]?.fields ?? {}, locale, model.defaultLocale, conditions?.get(type)));
    kept.set(key, names);
    return names.has(field);
  };
  const stored: EmptyTexts["stored"] = (type, field, value, locale) => {
    const kind = contentFieldDefinition(model.types[type]?.fields[field] ?? "json").type;
    if (kind === "json") return completeness !== undefined && known.has(`${type}.${field}`) ? completeness.withoutEmptyTexts(`${type}.${field}`, value) : value;
    if (value !== "" || !isTextField(kind) || isKept(type, field, locale)) return value;
    if (conditions !== null) return null;
    leftOpen = true;
    return value;
  };
  return {
    stored,
    keptFor(type, field, locale) {
      if (!isKept(type, field, locale)) return null;
      if (!keptEmptyTexts(model.types[type]?.fields ?? {}, locale, model.defaultLocale).includes(field)) return conditions?.get(type)?.get(field) ?? null;
      return locale === undefined || locale === model.defaultLocale ? "existence" : "language";
    },
    shown: (type, field, value, locale) => (isConverting?.(type, field, locale) === true ? stored(type, field, value, locale) : value),
    decide(found) {
      conditions = found;
      kept.clear();
    },
    leftOpen: () => leftOpen,
    converting(which) {
      isConverting = which;
      if (which === null) leftOpen = false;
    },
  };
}
