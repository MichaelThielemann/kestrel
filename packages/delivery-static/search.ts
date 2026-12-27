import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { elementsIn, parseHtml, pushChildren, type HtmlElement, type HtmlNode } from "./html.ts";
import { REMOVED } from "./shown.ts";
import { SEARCH_INDEX_VERSION, type SearchCollection, type SearchIndexEntry } from "./search-format.ts";

export { SEARCH_DIRECTORY, searchFileName, type SearchIndexEntry } from "./search-format.ts";

/** What a search reads of the HTML of a delivered page. */
export interface SearchPage {
  /** `null` for a page whose own robots meta keeps it out. */
  content: SearchText | null;
  /** By anchor what stands for its `{id}` in the ids of the elements of the page, sorted. */
  anchored: ReadonlyMap<string, readonly string[]>;
}

/** What a search reads of one delivered page: its headings in order and the rest of its text, each on one line. */
export interface SearchText {
  headings: string[];
  text: string;
}

export const SEARCH_CONTENT_TYPE = "application/json; charset=utf-8";

const DROPPED = new Set([...REMOVED, "nav", "title", "head"]);
const SEPARATING = new Set(
  "address article aside audio blockquote br caption center dd details dialog dir div dl dt fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr legend li main menu ol option output p pre search section summary table tbody td tfoot th thead tr ul video".split(
    " ",
  ),
);
const HEADING = /^h[1-6]$/;
const HEAD_CONTENT = new Set("html head title base link meta style script noscript template".split(" "));
const AROUND_HEAD = new Set(["", "html", "head"]);

function plain(value: string): string {
  return value
    .replace(/\u00AD/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isDropped({ name, attributes }: HtmlElement): boolean {
  return (
    DROPPED.has(name) ||
    attributes.has("hidden") ||
    attributes.get("data-kestrel-search")?.trim().toLowerCase() === "off"
  );
}

function* metasOfHead(page: HtmlElement): Generator<HtmlElement> {
  const pending: HtmlNode[] = [page];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (typeof node === "string") {
      if (node.trim() !== "") return;
      continue;
    }
    if (node !== page && !HEAD_CONTENT.has(node.name)) return;
    if (node.name === "meta") yield node;
    if (AROUND_HEAD.has(node.name)) pushChildren(pending, node);
  }
}

function keepsOut({ attributes }: HtmlElement): boolean {
  if (attributes.get("name")?.trim().toLowerCase() !== "robots") return false;
  const directives = (attributes.get("content") ?? "").toLowerCase().split(/[\s,]+/);
  return directives.includes("noindex") || directives.includes("none");
}

function textIn(page: HtmlElement, elements: readonly HtmlElement[]): SearchText | null {
  for (const meta of metasOfHead(page)) if (keepsOut(meta)) return null;
  const hasMain = elements.some(({ name }) => name === "main");
  const text: string[] = [];
  const headings: string[][] = [];
  const pending: Array<{ node: HtmlNode; inMain: boolean; into: string[] }> = [
    { node: page, inMain: !hasMain, into: text },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, into } = next;
    if (typeof node === "string") {
      if (next.inMain) into.push(node);
      continue;
    }
    if (SEPARATING.has(node.name)) {
      into.push(" ");
      pending.push({ node: " ", inMain: true, into });
    }
    if (isDropped(node)) continue;
    const inMain = next.inMain || node.name === "main";
    const heading: string[] | undefined = HEADING.test(node.name) ? [] : undefined;
    if (heading !== undefined) headings.push(heading);
    for (let at = node.children.length - 1; at >= 0; at -= 1)
      pending.push({ node: node.children[at] ?? "", inMain, into: heading ?? into });
  }
  return {
    headings: headings.map((parts) => plain(parts.join(""))).filter((heading) => heading !== ""),
    text: plain(text.join("")),
  };
}

function anchoredIn(elements: readonly HtmlElement[], anchors: readonly string[]): SearchPage["anchored"] {
  if (anchors.length === 0) return new Map();
  const ids = elements.flatMap(({ attributes }) => attributes.get("id") ?? []);
  return new Map(
    [...new Set(anchors)].map((anchor) => {
      const [before = "", after = ""] = anchor.split("{id}");
      const matching = ids.filter(
        (id) => id.length > before.length + after.length && id.startsWith(before) && id.endsWith(after),
      );
      return [anchor, [...new Set(matching.map((id) => id.slice(before.length, id.length - after.length)))].sort()];
    }),
  );
}

/**
 * Reads the HTML of a delivered page once, for its text and for the entries that `anchors` find on it. The text is that
 * of its `<main>`, or of its `<body>` without one. Elements that are hidden, navigation, forms, scripts or marked
 * `data-kestrel-search="off"`, and everything inside one, are left out of it. A robots meta with `noindex` or `none` in
 * the `<head>` keeps the page out.
 */
export function searchPageOf(html: string, anchors: readonly string[]): SearchPage {
  const page = parseHtml(html);
  const elements = [...elementsIn(page)];
  return { content: textIn(page, elements), anchored: anchoredIn(elements, anchors) };
}

/** `text` with at most `max` code units, cut at the end of a word; the first word alone is cut inside when it is longer. */
export function cutAtWord(text: string, max: number | null): string {
  if (max === null || text.length <= max) return text;
  if (text[max] === " ") return text.slice(0, max);
  const cut = text.slice(0, max);
  const end = cut.lastIndexOf(" ");
  if (end > 0) return cut.slice(0, end);
  return cut.replace(/[\uD800-\uDBFF]$/, "");
}

/** The entry of a page: an empty description is left out, and so is a heading that repeats the title. */
export function searchEntryOf(
  page: { url: string; title: string; description?: string | undefined; collection?: string | undefined },
  content: SearchText,
): SearchIndexEntry {
  const title = plain(page.title);
  const description = plain(page.description ?? "");
  return {
    url: page.url,
    title,
    ...(description === "" ? {} : { description }),
    ...(page.collection === undefined ? {} : { collection: page.collection }),
    headings: content.headings.filter((heading) => heading !== title),
    text: content.text,
  };
}

const ENTRIES = '"entries":[';
const headOf = (locale: string, collections: readonly SearchCollection[] = []): string =>
  `{"version":${SEARCH_INDEX_VERSION},"locale":${JSON.stringify(locale === "" ? "und" : locale)},${collections.length === 0 ? "" : `"collections":${JSON.stringify(collections)},`}${ENTRIES}`;
const FILE_END = "]}";
const LINE_URL = /^\{"url":("(?:[^"\\]|\\.)*")/;

/** A search index file in consecutive pieces, one line per entry in the order given; their concatenation is the file. */
export function* searchIndexPieces(locale: string, entries: readonly SearchIndexEntry[]): Generator<string> {
  yield* searchLinePieces(
    locale,
    entries.map((entry) => JSON.stringify(entry)),
  );
}

/** The same file from the lines of its entries, as `searchContentOf` reads them back. */
export function* searchLinePieces(
  locale: string,
  lines: readonly string[],
  collections: readonly SearchCollection[] = [],
): Generator<string> {
  yield headOf(locale, collections);
  for (const [index, line] of lines.entries()) yield `${index === 0 ? "\n" : ",\n"}${line}`;
  yield `${lines.length === 0 ? "" : "\n"}${FILE_END}\n`;
}

/** What a stored search index file holds: its collections, and the line of each entry with its `url`. */
export interface SearchContent {
  collections: SearchCollection[];
  lines: Array<{ url: string; line: string }>;
}

function isCollection(value: unknown): value is SearchCollection {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.label === "string" &&
    (value.source === undefined || isRecord(value.source))
  );
}

function collectionsIn(head: string, locale: string): SearchCollection[] | null {
  if (head === headOf(locale)) return [];
  const before = `${headOf(locale).slice(0, -ENTRIES.length)}"collections":`;
  const after = `,${ENTRIES}`;
  if (!head.startsWith(before) || !head.endsWith(after)) return null;
  try {
    const listed: unknown = JSON.parse(head.slice(before.length, -after.length));
    return Array.isArray(listed) && listed.every(isCollection) ? listed : null;
  } catch {
    return null;
  }
}

/** The content of a file `searchLinePieces` wrote for this locale; `null` for any other. */
export function searchContentOf(file: string, locale: string): SearchContent | null {
  const [first = "", ...rest] = file.split("\n");
  const empty = rest.length === 1 && first.endsWith(FILE_END);
  const collections = collectionsIn(empty ? first.slice(0, -FILE_END.length) : first, locale);
  if (collections === null || rest.pop() !== "" || (!empty && rest.pop() !== FILE_END)) return null;
  const lines: SearchContent["lines"] = [];
  for (const [index, raw] of rest.entries()) {
    const line = index < rest.length - 1 && raw.endsWith(",") ? raw.slice(0, -1) : raw;
    const quoted = LINE_URL.exec(line)?.[1];
    if (quoted === undefined || !line.endsWith("}")) return null;
    const url: unknown = JSON.parse(quoted);
    if (typeof url !== "string") return null;
    lines.push({ url, line });
  }
  return { collections, lines };
}
