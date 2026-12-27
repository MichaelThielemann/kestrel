import {
  incompleteHint,
  incompleteIn,
  isEmptyMember,
  type JudgedDocument,
} from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { isKept, partedGaps } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import type { SiteReason } from "./reasons.ts";

/** The words of a refusal for locales that would go live without translated fields they need, and what goes beside its field errors. */
export interface UntitledRefusal {
  message: string;
  /** What to say about each locale concerned, for a field error of its own. */
  locales: { locale: string; message: string }[];
  details: Record<string, unknown>;
  hint: string;
  /** The empty fields among them that a run with `keptFields` must not name; the refusal then says so in other words. */
  hidden: string[];
}

type Untitled = JudgedDocument & { locale: string; only: string[] };

/**
 * The refusal for those of `locales` the document does not have, or in which a required translated field is empty; `null`
 * when there is none. A type that requires no translated field needs none filled in a locale the document has. A locale
 * that `wasLive` and has no translated field left counts as a removed translation, whichever write emptied it. With
 * `unstated` the words do not say that the document is or would be live.
 */
export async function untitledRefusal(
  judged: Parameters<typeof incompleteIn>[0],
  locales: readonly string[],
  read: (locale: string) => Promise<ContentDocument | null>,
  defaultLocale: string,
  wasLive: (locale: string) => boolean,
  slugField: string,
  kept?: KeptFields,
  unstated = false,
): Promise<UntitledRefusal | null> {
  const localized = Object.entries(judged.fields).flatMap(([name, field]) =>
    isRecord(field) && field.localized === true ? [{ name, required: field.required === true }] : [],
  );
  const untitled: Untitled[] = [];
  for (const locale of locales) {
    const document = await read(locale);
    if (document === null) continue;
    const empty = localized.filter(({ name }) => isEmptyMember(document, name));
    if (document._translations?.[locale] !== false && !empty.some(({ required }) => required)) continue;
    untitled.push({ locale, document, only: empty.map(({ name }) => name) });
  }
  if (untitled.length === 0) return null;
  const hiddenAmong = (names: readonly string[]): string[] => [...new Set(names)].filter((name) => isKept(kept, name));
  const hiddenEmpty = hiddenAmong(untitled.flatMap(({ only }) => only));
  const thoseOf = (entries: Untitled[]): string => (entries.length === 1 ? "that locale" : "those locales");
  const slug = judged.fields[slugField];
  const ownSlug = isRecord(slug) && slug.localized === true;
  const localesOf = (entries: Untitled[]): string => entries.map((entry) => `"${entry.locale}"`).join(" and ");
  const publishing = (entries: Untitled[]): string =>
    `${unstated ? "a translation" : "publishing"} in ${localesOf(entries)}${ownSlug ? " with its own slug" : ""} needs`;
  const emptyOf = (entries: Untitled[]): string =>
    entries.map((entry) => `${entry.only.join(", ")} (${entry.locale})`).join("; ");
  const worded = (words: (entries: Untitled[]) => string): Pick<UntitledRefusal, "message" | "locales"> => ({
    message: words(untitled),
    locales: untitled.map((entry) => ({ locale: entry.locale, message: words([entry]) })),
  });

  if (untitled.every((entry) => entry.only.length === localized.length && wasLive(entry.locale))) {
    const reason: SiteReason = "translationIncomplete";
    const under = (one: boolean): string =>
      unstated
        ? one
          ? "shares the address"
          : "share the address"
        : `${one ? "is" : "are"} live under the shared address`;
    const gone = worded(
      (entries) =>
        `${localesOf(entries)} ${under(entries.length === 1)} and ${entries.length === 1 ? "needs its" : "need their"} translated texts; empty: ${emptyOf(entries)}`,
    );
    return {
      ...gone,
      hidden: hiddenEmpty,
      details: { reason },
      hint: "keep or fill in the texts; with address and state shared the document cannot be live without them, unless the route sets requireTranslatedFields: false",
    };
  }
  const incomplete = incompleteIn(judged, untitled);
  if (incomplete === null) {
    const reason: SiteReason = "translationFieldsEmpty";
    const empty = worded(
      (entries) =>
        `${publishing(entries)} every translated field of ${thoseOf(entries)} filled; empty: ${emptyOf(entries)}`,
    );
    return {
      ...empty,
      hidden: hiddenEmpty,
      details: { reason },
      hint: `fill those fields${ownSlug ? `, or remove the slug in ${thoseOf(untitled)}` : ""}`,
    };
  }
  const reason: SiteReason = "incomplete";
  const gapsOf = (entries: Untitled[]): string =>
    (incompleteIn(judged, entries)?.gaps ?? [])
      .map((gap) => `${gap.paths.map((path) => path.slice(1)).join(", ")} (${gap.locale})`)
      .join("; ");
  const missing = worded(
    (entries) =>
      `${publishing(entries)} the required translated fields of ${thoseOf(entries)}; empty: ${gapsOf(entries)}; add them${ownSlug ? " or remove the slug there" : ""}`,
  );
  return {
    ...missing,
    hidden: partedGaps(kept, judged, untitled).hidden,
    details: { reason, ...incomplete },
    hint: `${incompleteHint(incomplete, [defaultLocale])}${ownSlug ? `; or remove the slug in ${thoseOf(untitled)}` : ""}`,
  };
}
