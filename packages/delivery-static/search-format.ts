import type { DataItem, DataValue } from "./data-format.ts";

/** Rises only when an existing field changes its meaning or goes; a reader ignores fields it does not know, and skips a {@link SearchField} of an unknown `kind`. */
export const SEARCH_INDEX_VERSION = 1;

/** The directory of the search index files under the export prefix; it is also the first segment of their public path. */
export const SEARCH_DIRECTORY = "_search/";

/** The file of a locale under `_search/`; `""` is a site without locales. */
export function searchFileName(locale: string): string {
  return `${locale === "" ? "und" : locale}.json`;
}

/** One page of a search index file. */
export interface SearchIndexEntry {
  /** The path of the page from the root of the site, without `siteUrl`. */
  url: string;
  title: string;
  description?: string;
  /** The collection the page belongs to; absent unless `collections` lists it. */
  collection?: string;
  headings: string[];
  text: string;
}

/** A field of the entries of a data file that is searched. */
export interface SearchField {
  /** `role`, or `department.name` for a field of a referenced entry. */
  path: string;
  /** `richtext` is HTML, `text` is not, whatever characters it holds. A reader skips a field of a kind it does not know; later versions may add one without a new `version`. */
  kind: "text" | "richtext";
}

/** Where a search finds the entries of a collection without pages, and where its hits lead. */
export interface SearchSource {
  /** The path of the first data file of the collection from the root of the site. */
  data: string;
  /** An entry without a value here is no hit. Absent for a single, whose hit is titled by the label. */
  title?: SearchField;
  text: SearchField[];
  /** The path of the page that shows the entries. Absent while that page is not in this file. */
  page?: string;
  /** The field that refers to the page an entry has of its own, which comes before `page`. */
  pageField?: string;
  /** The id of an entry's element on `page`, with `{id}` in the place of the entry's id. */
  anchor?: string;
  /** The ids of the entries whose element the delivered `page` has. */
  anchored?: string[];
}

/** A collection a visitor can tell hits by. */
export interface SearchCollection {
  name: string;
  /** Its name in the language of the file. */
  label: string;
  /** Present for a collection without pages, while its entries can be hits. */
  source?: SearchSource;
}

/** One search index file. */
export interface SearchIndex {
  version: typeof SEARCH_INDEX_VERSION;
  /** `und` on a site without languages. */
  locale: string;
  /** Absent while `search.collections` lists none. */
  collections?: SearchCollection[];
  entries: SearchIndexEntry[];
}

function memberOf(value: DataValue | undefined, name: string): DataValue | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value[name] : undefined;
}

const KINDS: readonly string[] = ["text", "richtext"] satisfies Array<SearchField["kind"]>;

/** The value of a searched field; `null` for an entry without one, and for a field of a kind this version does not know. */
export function searchValueOf(item: DataItem, { path, kind }: SearchField): string | null {
  if (!KINDS.includes(kind)) return null;
  const value = path.split(".").reduce<DataValue | undefined>(memberOf, item);
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Tells the address the hit of an entry opens, from the root of the site, or `null` for an entry that is no hit.
 * `entries` are the pages of the same search index file: only a page among them is led to, so an entry whose own page is
 * `noindex` is no hit, although its data file names that page.
 */
export function searchTargetsOf(
  source: SearchSource,
  entries: ReadonlyArray<Pick<SearchIndexEntry, "url">>,
): (item: DataItem) => string | null {
  const listed = new Set(entries.map(({ url }) => url));
  const anchored = new Set(source.anchored);
  return (item) => {
    const own = source.pageField === undefined ? undefined : memberOf(item[source.pageField], "_path");
    const page = typeof own === "string" ? own : source.page;
    if (page === undefined || !listed.has(page)) return null;
    if (typeof own === "string" || source.anchor === undefined || !anchored.has(item.id)) return page;
    return `${page}#${encodeURIComponent(source.anchor.split("{id}").join(item.id))}`;
  };
}
