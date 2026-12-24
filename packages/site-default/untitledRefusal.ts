import { incompleteHint, incompleteIn, type JudgedDocument } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { SiteReason } from "./reasons.ts";

/** The words of a refusal for locales that would go live without translated fields they need, and what goes beside its field errors. */
export interface UntitledRefusal {
  message: string;
  /** What to say about each locale concerned, for a field error of its own. */
  locales: { locale: string; message: string }[];
  details: Record<string, unknown>;
  hint: string;
}

type Untitled = JudgedDocument & { locale: string; only: string[] };

/**
 * The refusal for those of `locales` whose translation misses a field it needs; `null` when none does. A locale that
 * `wasLive` and has no translated field left counts as a removed translation, whichever write emptied it.
 */
export async function untitledRefusal(judged: Parameters<typeof incompleteIn>[0], locales: readonly string[], read: (locale: string) => Promise<ContentDocument | null>, defaultLocale: string, wasLive: (locale: string) => boolean, slugField: string): Promise<UntitledRefusal | null> {
  const untitled: Untitled[] = [];
  for (const locale of locales) {
    const document = await read(locale);
    if (document?._translations?.[locale] !== false) continue;
    const only = Object.entries(judged.fields).flatMap(([name, field]) => (isRecord(field) && field.localized === true && (document[name] ?? null) === null ? [name] : []));
    untitled.push({ locale, document, only });
  }
  if (untitled.length === 0) return null;
  const thoseOf = (entries: Untitled[]): string => (entries.length === 1 ? "that locale" : "those locales");
  const slug = judged.fields[slugField];
  const ownSlug = isRecord(slug) && slug.localized === true;
  const publishing = (entries: Untitled[]): string => `publishing in ${entries.map((entry) => `"${entry.locale}"`).join(" and ")}${ownSlug ? " with its own slug" : ""} needs`;
  const emptyOf = (entries: Untitled[]): string => entries.map((entry) => `${entry.only.join(", ")} (${entry.locale})`).join("; ");
  const worded = (words: (entries: Untitled[]) => string): Pick<UntitledRefusal, "message" | "locales"> => ({ message: words(untitled), locales: untitled.map((entry) => ({ locale: entry.locale, message: words([entry]) })) });

  const localized = Object.values(judged.fields).filter((field) => isRecord(field) && field.localized === true).length;
  if (untitled.every((entry) => entry.only.length === localized && wasLive(entry.locale))) {
    const reason: SiteReason = "translationIncomplete";
    const gone = worded((entries) => `${entries.map((entry) => `"${entry.locale}"`).join(" and ")} ${entries.length === 1 ? "is live under the shared address and needs its" : "are live under the shared address and need their"} translated texts; empty: ${emptyOf(entries)}`);
    return { ...gone, details: { reason }, hint: "keep or fill in the texts; with address and state shared the document cannot be live without them, unless the route sets requireTranslatedFields: false" };
  }
  const incomplete = incompleteIn(judged, untitled);
  if (incomplete === null) {
    const reason: SiteReason = "translationFieldsEmpty";
    const empty = worded((entries) => `${publishing(entries)} every translated field of ${thoseOf(entries)} filled; empty: ${emptyOf(entries)}`);
    return { ...empty, details: { reason }, hint: `fill those fields${ownSlug ? `, or remove the slug in ${thoseOf(untitled)}` : ""}` };
  }
  const reason: SiteReason = "incomplete";
  const gapsOf = (entries: Untitled[]): string => (incompleteIn(judged, entries)?.gaps ?? []).map((gap) => `${gap.paths.map((path) => path.slice(1)).join(", ")} (${gap.locale})`).join("; ");
  const missing = worded((entries) => `${publishing(entries)} the required translated fields of ${thoseOf(entries)}; empty: ${gapsOf(entries)}; add them${ownSlug ? " or remove the slug there" : ""}`);
  return { ...missing, details: { reason, ...incomplete }, hint: `${incompleteHint(incomplete, [defaultLocale])}${ownSlug ? `; or remove the slug in ${thoseOf(untitled)}` : ""}` };
}
