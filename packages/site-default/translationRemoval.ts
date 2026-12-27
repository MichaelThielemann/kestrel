import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { isErr } from "@michaelthielemann/kestrel-contracts/errors";
import { satisfiesFilter } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Mounts, Route } from "./routes.ts";
import { treeRefusal } from "./parentRules.ts";
import {
  baseOf,
  deriveWithin,
  descendants,
  docKey,
  missingAbove,
  rowId,
  splitKey,
  type Base,
  type DocRow,
  type Formatter,
  type PathRows,
} from "./table.ts";

/**
 * The rows among `moving` that are published, have a slug of their own and would be left without a path: those
 * that hold one in `stored`, and the row `saved` names whether it held one or not.
 */
export function lostRows(
  rows: readonly DocRow[],
  stored: PathRows,
  moving: ReadonlySet<string>,
  saved: { key: string; locale: string } | undefined,
): DocRow[] {
  return rows.filter((r) => {
    if (!moving.has(docKey(r.type, r.docId)) || !r.live || r.own === null || r.tail !== null) return false;
    const own = saved !== undefined && docKey(r.type, r.docId) === saved.key && r.locale === saved.locale;
    return own || (stored.byId(r.id)?.tail ?? null) !== null;
  });
}

/** Whether a locale of a document is published and has no slug of its own. */
export function liveWithoutSlug(base: Pick<Base, "live" | "own">): boolean {
  return base.live && base.own === null;
}

/**
 * Whether a locale of a document is published under a slug of its own beside the default locale, so that it must
 * not be left without its required translated fields.
 */
export function needsTranslation(base: Pick<Base, "live" | "own" | "locale">, defaultLocale: string): boolean {
  return base.live && base.own !== null && base.locale !== defaultLocale;
}

/** Whether an empty value passes a condition of a route's `liveWhen`. */
export function holdsWhenEmpty(condition: unknown): boolean {
  if (condition === null) return true;
  return (
    isRecord(condition) && Object.entries(condition).every(([operator, value]) => operator === "eq" && value === null)
  );
}

/** The fields of `type` that removing a translation empties. */
export function localizedFields(content: Content, type: string): Set<string> {
  return new Set(
    Object.entries(content.model().types[type]?.fields ?? {}).flatMap(([name, raw]) =>
      contentFieldDefinition(raw).localized === true ? [name] : [],
    ),
  );
}

/** The documents of one type that one reason holds in one locale, their ids in path order. */
export interface BlockedDocuments {
  type: string;
  locale: string;
  ids: string[];
}

export interface TranslationBlockers {
  /** The translation is of the default locale and would stay published without a slug. */
  ownSlugMissing: boolean;
  /** The translation is of another locale, would stay published under its slug, and the route requires translated fields. */
  translationIncomplete: boolean;
  /** Why the parent of the document is refused, `null` when it is not. */
  parent: string | null;
  /** The documents whose path cannot be used, by the `reason` of the refusal: `"taken"`, `"reserved"` or `"locale"`. */
  unusable: Array<BlockedDocuments & { reason: string }>;
  /** The published documents that would lose their path. */
  losing: BlockedDocuments[];
}

export interface TranslationRemovalState {
  content: Content;
  format: Formatter;
  route: Route;
  rows: PathRows;
  mounts: Mounts;
  mountTarget: string;
  defaultLocale: string;
  maxDepth: number;
}

async function liveAfterRemoval(
  content: Content,
  type: string,
  id: string,
  locale: string,
  liveWhen: Filter,
  emptied: ReadonlySet<string>,
): Promise<boolean> {
  const conditions = Object.entries(liveWhen);
  if (conditions.some(([field, condition]) => emptied.has(field) && !holdsWhenEmpty(condition))) return false;
  const kept = Object.fromEntries(conditions.filter(([field]) => !emptied.has(field)));
  const live = await satisfiesFilter(content, type, id, locale, kept);
  if (isErr(live))
    throw new Error(`site/default: unexpected content@1 error ${live.error.code}: ${live.error.message}`);
  return live.value;
}

/** What `site.indexPath` would refuse once the translation is gone, derived from the stored rows with that slug taken away. */
export async function translationBlockers(
  { content, format, route, rows: known, mounts, mountTarget, defaultLocale, maxDepth }: TranslationRemovalState,
  target: { type: string; id: string; locale: string },
): Promise<TranslationBlockers> {
  const { type, id, locale } = target;
  const key = docKey(type, id);
  const stored = known.row(type, id, locale);
  if (stored === undefined)
    return { ownSlugMissing: false, translationIncomplete: false, parent: null, unusable: [], losing: [] };
  const emptied = localizedFields(content, type);
  const own = emptied.has(route.slugField) ? null : stored.own;
  const live = await liveAfterRemoval(content, type, id, locale, route.liveWhen, emptied);
  const moving = descendants(format, known, mounts, [key]);
  const bases = [...moving]
    .sort()
    .flatMap((at) => known.rowsOf(splitKey(at).type, splitKey(at).id))
    .map(baseOf)
    .map((base) =>
      docKey(base.type, base.docId) === key && base.locale === locale ? { ...base, own, slug: own, live } : base,
    );
  const { rows, conflicts } = deriveWithin(format, bases, moving, known, mounts);
  const unusable = conflicts.flatMap((conflict) => {
    const reason = conflict.winner === null ? conflict.reason : "taken";
    return conflict.losers
      .filter((loser) => moving.has(docKey(loser.type, loser.id)))
      .map((loser) => ({ reason, type: loser.type, id: loser.id, locale: conflict.locale }));
  });
  const conflicted = new Set(unusable.map((u) => rowId(u.type, u.id, u.locale)));
  const inPathOrder = <T extends { type: string; id: string; locale: string }>(documents: T[]): T[] => {
    const keyOf = (d: T): string => `${known.row(d.type, d.id, d.locale)?.tail ?? ""}\u0000${d.id}`;
    return documents.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  };
  const lost = lostRows(rows, known, moving, { key, locale })
    .filter((row) => !conflicted.has(row.id) && missingAbove(format, row, known, mounts) === undefined)
    .map((row) => ({ reason: "publishedBelowLosePath", type: row.type, id: row.docId, locale: row.locale }));
  const ownDefault = locale === defaultLocale ? own : (known.row(type, id, defaultLocale)?.own ?? null);
  const refused = treeRefusal({
    type,
    id,
    parent: route.parentField === null ? null : stored.parent,
    ownDefault,
    route,
    rows: known,
    mounts,
    mountTarget,
    defaultLocale,
    maxDepth,
  });
  return {
    ownSlugMissing: locale === defaultLocale && liveWithoutSlug({ own, live }),
    translationIncomplete: route.requireTranslatedFields && needsTranslation({ live, own, locale }, defaultLocale),
    parent: refused?.reason ?? null,
    unusable: grouped(inPathOrder(unusable)),
    losing: grouped(inPathOrder(lost)).map(({ type: owner, locale: at, ids }) => ({ type: owner, locale: at, ids })),
  };
}

function grouped(
  documents: ReadonlyArray<{ reason: string; type: string; id: string; locale: string }>,
): Array<BlockedDocuments & { reason: string }> {
  const groups = new Map<string, BlockedDocuments & { reason: string }>();
  for (const { reason, type, id, locale } of documents) {
    const key = `${reason}/${type}/${locale}`;
    const group = groups.get(key) ?? { reason, type, locale, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  }
  return [...groups.values()];
}
