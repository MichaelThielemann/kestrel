import { incompleteHint, incompleteIn, type JudgedDocument } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { SiteReason } from "./reasons.ts";

/** The words of a refusal for locales that would go live without translated fields they need, and what goes beside its field error. */
export interface UntitledRefusal {
  /** The first locale concerned. */
  locale: string;
  message: string;
  details: Record<string, unknown>;
  hint: string;
}

/**
 * The refusal for those of `locales` whose translation misses a field it needs; `null` when none does. A locale that
 * `wasLive` and has no translated field left counts as a removed translation, whichever write emptied it.
 */
export async function untitledRefusal(judged: Parameters<typeof incompleteIn>[0], locales: readonly string[], read: (locale: string) => Promise<ContentDocument | null>, defaultLocale: string, wasLive: (locale: string) => boolean, slugField: string): Promise<UntitledRefusal | null> {
  const untitled: (JudgedDocument & { locale: string; only: string[] })[] = [];
  for (const locale of locales) {
    const document = await read(locale);
    if (document?._translations?.[locale] !== false) continue;
    const only = Object.entries(judged.fields).flatMap(([name, field]) => (isRecord(field) && field.localized === true && (document[name] ?? null) === null ? [name] : []));
    untitled.push({ locale, document, only });
  }
  const [first] = untitled;
  if (first === undefined) return null;
  const { locale } = first;
  const named = untitled.map((entry) => `"${entry.locale}"`).join(" and ");
  const those = untitled.length === 1 ? "that locale" : "those locales";
  const slug = judged.fields[slugField];
  const ownSlug = isRecord(slug) && slug.localized === true;
  const withSlug = ownSlug ? " with its own slug" : "";
  const localized = Object.values(judged.fields).filter((field) => isRecord(field) && field.localized === true).length;
  if (untitled.every((entry) => entry.only.length === localized && wasLive(entry.locale))) {
    const reason: SiteReason = "translationIncomplete";
    return { locale, message: `"${locale}" is live under the shared address and needs its translated texts; empty: ${first.only.join(", ")} (${locale})`, details: { reason }, hint: "keep or fill in the texts; with address and state shared the document cannot be live without them, unless the route sets requireTranslatedFields: false" };
  }
  const incomplete = incompleteIn(judged, untitled);
  if (incomplete === null) {
    const reason: SiteReason = "translationFieldsEmpty";
    const empty = untitled.map((entry) => `${entry.only.join(", ")} (${entry.locale})`).join("; ");
    return { locale, message: `publishing in ${named}${withSlug} needs every translated field of ${those} filled; empty: ${empty}`, details: { reason }, hint: `fill those fields${ownSlug ? `, or remove the slug in ${those}` : ""}` };
  }
  const reason: SiteReason = "incomplete";
  const empty = incomplete.gaps.map((gap) => `${gap.paths.map((path) => path.slice(1)).join(", ")} (${gap.locale})`).join("; ");
  return { locale, message: `publishing in ${named}${withSlug} needs the required translated fields of ${those}; empty: ${empty}; add them${ownSlug ? " or remove the slug there" : ""}`, details: { reason, ...incomplete }, hint: `${incompleteHint(incomplete, [defaultLocale])}${ownSlug ? `; or remove the slug in ${those}` : ""}` };
}
