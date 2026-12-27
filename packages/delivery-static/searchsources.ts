import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { dataFilePath } from "./data-format.ts";
import type { IndexEntry } from "./entries.ts";
import { reservedMatch } from "./helpers.ts";
import type { IndexCollection } from "./indexes.ts";
import type { SearchPage } from "./search.ts";
import type { SearchCollection, SearchSource } from "./search-format.ts";
import type { SearchCollectionPlan, SearchSourcePlan } from "./searchplan.ts";

type Loss = "page-not-delivered" | "page-unlisted" | "page-noindex" | "page-not-rendered";

/** The pages one search index file has by their path, and why others are left out of it. */
export interface WrittenPages {
  listed: ReadonlyMap<string, Pick<SearchPage, "anchored">>;
  left: ReadonlyMap<string, Extract<Loss, "page-noindex" | "page-not-rendered">>;
}

type Pages = Pick<IndexCollection, "entries" | "delivered">;

export interface SearchSourcesDeps {
  logger: Logger;
  defaultLocale: string | undefined;
  unlistedPaths: readonly string[];
}

/** The collections of the search index files. */
export interface SearchSources {
  /** The types whose pages say which collection they belong to. */
  names: ReadonlySet<string>;
  /** The anchors to look for in the HTML of a page, by its `rowId`. */
  anchors(collected: IndexCollection): ReadonlyMap<string, readonly string[]>;
  /** The collections a file with `pages` names. Warns once about each whose page is not among them, until it is again. */
  collections(locale: string, collected: IndexCollection, pages: WrittenPages): SearchCollection[];
  /** What stays of the collections of a stored file that keeps the pages at `urls`. */
  without(
    stored: readonly SearchCollection[],
    locale: string,
    urls: ReadonlySet<string>,
    collected: Pages,
  ): SearchCollection[];
}

const WITHOUT_LANGUAGE = "";
const documentOf = ({ type, docId }: Pick<IndexEntry, "type" | "docId">): string => `${type}\u0000${docId}`;

export function createSearchSources(plans: readonly SearchCollectionPlan[], deps: SearchSourcesDeps): SearchSources {
  const defaultLocale = deps.defaultLocale ?? WITHOUT_LANGUAGE;
  const told = new Map<string, Loss>();

  const pageIn = (
    page: string,
    locale: string,
    { entries, delivered = [] }: Pages,
    left: WrittenPages["left"] = new Map(),
  ): { path: string | undefined; loss: Loss | null; entry?: IndexEntry | undefined } => {
    const isNamed = (candidate: Pick<IndexEntry, "locale" | "path">): boolean =>
      candidate.locale === defaultLocale && candidate.path === page;
    const inDefault = entries.find(isNamed) ?? delivered.find(isNamed);
    const path =
      locale === defaultLocale || inDefault === undefined
        ? inDefault?.path
        : delivered.find((candidate) => candidate.locale === locale && documentOf(candidate) === documentOf(inDefault))
            ?.path;
    if (path === undefined) return { path: inDefault?.path, loss: "page-not-delivered" };
    if (reservedMatch(path, deps.unlistedPaths) !== undefined) return { path, loss: "page-unlisted" };
    const entry = entries.find((candidate) => candidate.locale === locale && candidate.path === path);
    return { path, loss: left.get(path) ?? (entry === undefined ? "page-noindex" : null), entry };
  };

  const tell = (
    name: string,
    { page, pageField }: Pick<SearchSourcePlan, "page" | "pageField">,
    locale: string,
    { path, loss }: ReturnType<typeof pageIn>,
  ): void => {
    const file = `${name}/${locale}`;
    if (loss === null || page === null) return void told.delete(file);
    if (told.get(file) === loss) return;
    told.set(file, loss);
    const option = `search.collections.${name}.page`;
    const at = JSON.stringify(path ?? page);
    const [cause, hint] = {
      "page-not-delivered":
        path === undefined
          ? [`no published page is delivered at ${at}`, `publish a page there, or name another one in ${option}`]
          : [
              `the page at ${at} has no published version that is delivered in ${JSON.stringify(locale)}`,
              `publish the page in ${JSON.stringify(locale)}`,
            ],
      "page-unlisted": [`the page at ${at} lies below unlistedPaths`, `name another page in ${option}`],
      "page-noindex": [`the page at ${at} is noindex`, `take noindex off the page, or name another one in ${option}`],
      "page-not-rendered": [`the page at ${at} has no HTML file of its last render`, undefined],
    }[loss];
    const entries = pageField === null ? "its entries" : "its entries without a page of their own";
    logWarn(
      deps.logger,
      `delivery/static: search.collections.${name}: ${cause}, so ${entries} are no hits of the site search${locale === WITHOUT_LANGUAGE ? "" : ` in ${JSON.stringify(locale)}`}`,
      { collection: name, locale, page, reason: loss, ...(hint === undefined ? {} : { hint }) },
    );
  };

  const anchors: SearchSources["anchors"] = (collected) => {
    const wanted = new Map<string, string[]>();
    for (const { labels, source } of plans) {
      if (source === null || source.page === null || source.anchor === null) continue;
      for (const locale of Object.keys(labels)) {
        const { entry } = pageIn(source.page, locale, collected);
        if (entry !== undefined) wanted.set(entry.rowId, [...(wanted.get(entry.rowId) ?? []), source.anchor]);
      }
    }
    return wanted;
  };

  const collections: SearchSources["collections"] = (locale, collected, { listed, left }) =>
    plans.map(({ name, labels, source }) => {
      const named = { name, label: labels[locale] ?? name };
      if (source === null) return named;
      const { title, text, page, pageField, anchor } = source;
      const found = page === null ? { path: undefined, loss: null } : pageIn(page, locale, collected, left);
      tell(name, source, locale, found);
      const shown = found.loss === null && found.path !== undefined ? listed.get(found.path) : undefined;
      if (shown === undefined && pageField === null) return named;
      const planned: SearchSource = {
        data: dataFilePath(name, locale),
        ...(title === null ? {} : { title }),
        text,
        ...(shown === undefined || found.path === undefined ? {} : { page: found.path }),
        ...(pageField === null ? {} : { pageField }),
      };
      return {
        ...named,
        source:
          shown === undefined || anchor === null
            ? planned
            : { ...planned, anchor, anchored: [...(shown.anchored.get(anchor) ?? [])] },
      };
    });

  const without: SearchSources["without"] = (stored, locale, urls, collected) =>
    stored.map((collection) => {
      const { source, ...named } = collection;
      if (source?.page === undefined || urls.has(source.page)) return collection;
      const plan = plans.find(({ name }) => name === collection.name)?.source;
      if (typeof plan?.page === "string") tell(collection.name, plan, locale, pageIn(plan.page, locale, collected));
      const { data, title, text, pageField } = source;
      return pageField === undefined
        ? named
        : { ...named, source: { data, ...(title === undefined ? {} : { title }), text, pageField } };
    });

  return { names: new Set(plans.map(({ name }) => name)), anchors, collections, without };
}
