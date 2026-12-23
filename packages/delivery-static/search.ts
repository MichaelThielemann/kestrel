import TurndownService from "turndown";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { REMOVED } from "./llms.ts";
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

interface SearchNode {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  parentNode: SearchNode | null;
  lastChild: SearchNode | null;
  previousSibling: SearchNode | null;
}

interface SearchElement extends SearchNode {
  innerHTML: string;
  getAttribute(name: string): string | null;
  getElementsByTagName(name: string): ArrayLike<SearchElement>;
}

interface SearchDocument {
  createElement(name: string): SearchElement;
  implementation: { createHTMLDocument(title: string): SearchDocument };
}

const ELEMENT = 1;
const TEXT = 3;
const DROPPED = new Set([...REMOVED, "NAV", "TITLE", "HEAD"]);
const SEPARATING = new Set(
  "ADDRESS ARTICLE ASIDE AUDIO BLOCKQUOTE BR CAPTION CENTER DD DETAILS DIALOG DIR DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER H1 H2 H3 H4 H5 H6 HEADER HGROUP HR LEGEND LI MAIN MENU OL OPTION OUTPUT P PRE SEARCH SECTION SUMMARY TABLE TBODY TD TFOOT TH THEAD TR UL VIDEO".split(" "),
);
const HEADING = /^H[1-6]$/;
const HTML_TAG = /<html\b((?:"[^"]*"|'[^']*'|[^'">])*)>/i;
const HTML_TAG_CHARS = 4096;

let factory: SearchDocument | undefined;

function newDocument(): SearchDocument {
  if (factory === undefined) {
    const service = new TurndownService();
    service.addRule("document", {
      filter: "p",
      replacement: (content, node) => {
        factory = boundaryCast<{ ownerDocument: SearchDocument }>(node, "dom").ownerDocument;
        return content;
      },
    });
    service.turndown("<p>x</p>");
  }
  if (factory === undefined) throw new Error("delivery/static: turndown gives no document to parse a page with");
  return factory.implementation.createHTMLDocument("");
}

function parsed(html: string, context: string): SearchElement {
  const root = newDocument().createElement(context);
  root.innerHTML = html;
  return root;
}

function isElement(node: SearchNode): node is SearchElement {
  return node.nodeType === ELEMENT;
}

function plain(value: string): string {
  return value.replace(/\u00AD/g, "").replace(/\s+/g, " ").trim();
}

function isDropped(element: SearchElement): boolean {
  return DROPPED.has(element.nodeName.toUpperCase()) || (element.getAttribute("hidden") ?? null) !== null || element.getAttribute("data-kestrel-search")?.trim().toLowerCase() === "off";
}

function isRootDropped(html: string): boolean {
  const attributes = HTML_TAG.exec(html.slice(0, HTML_TAG_CHARS))?.[1];
  const element = attributes === undefined ? null : parsed(`<div${attributes}></div>`, "div").lastChild;
  return element !== null && isElement(element) && isDropped(element);
}

function keepsOut(meta: SearchElement): boolean {
  if (meta.getAttribute("name")?.trim().toLowerCase() !== "robots" || meta.parentNode?.nodeName.toUpperCase() !== "HEAD") return false;
  const directives = (meta.getAttribute("content") ?? "").toLowerCase().split(/[\s,]+/);
  return directives.includes("noindex") || directives.includes("none");
}

function textIn(root: SearchElement, html: string): SearchText | null {
  if (Array.from(root.getElementsByTagName("meta")).some(keepsOut)) return null;
  const hasMain = root.getElementsByTagName("main").length > 0;
  const text: string[] = [];
  const headings: string[][] = [];
  const pending: Array<{ node: SearchNode | null; inMain: boolean; into: string[] }> = isRootDropped(html) ? [] : [{ node: root, inMain: false, into: text }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, into } = next;
    const wanted = next.inMain || !hasMain;
    if (node === null) {
      into.push(" ");
      continue;
    }
    if (node.nodeType === TEXT) {
      if (wanted) into.push(node.nodeValue ?? "");
      continue;
    }
    if (!isElement(node)) continue;
    const name = node.nodeName.toUpperCase();
    if (SEPARATING.has(name)) {
      into.push(" ");
      pending.push({ ...next, node: null });
    }
    if (isDropped(node)) continue;
    const inMain = next.inMain || name === "MAIN";
    const heading: string[] | undefined = HEADING.test(name) ? [] : undefined;
    if (heading !== undefined) headings.push(heading);
    for (let child = node.lastChild; child !== null; child = child.previousSibling) pending.push({ node: child, inMain, into: heading ?? into });
  }
  return { headings: headings.map((parts) => plain(parts.join(""))).filter((heading) => heading !== ""), text: plain(text.join("")) };
}

function anchoredIn(root: SearchElement, anchors: readonly string[]): SearchPage["anchored"] {
  if (anchors.length === 0) return new Map();
  const ids = Array.from(root.getElementsByTagName("*")).flatMap((element) => element.getAttribute("id") ?? []);
  return new Map(
    [...new Set(anchors)].map((anchor) => {
      const [before = "", after = ""] = anchor.split("{id}");
      const matching = ids.filter((id) => id.length > before.length + after.length && id.startsWith(before) && id.endsWith(after));
      return [anchor, [...new Set(matching.map((id) => id.slice(before.length, id.length - after.length)))].sort()];
    }),
  );
}

/**
 * Parses the HTML of a delivered page once, for its text and for the entries that `anchors` find on it. The text is that
 * of its `<main>`, or of its `<body>` without one. Elements that are hidden, navigation, forms, scripts or marked
 * `data-kestrel-search="off"`, and everything inside one, are left out of it. A robots meta with `noindex` or `none` in
 * the `<head>` keeps the page out.
 */
export function searchPageOf(html: string, anchors: readonly string[]): SearchPage {
  const root = parsed(html, "html");
  return { content: textIn(root, html), anchored: anchoredIn(root, anchors) };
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
export function searchEntryOf(page: { url: string; title: string; description?: string | undefined; collection?: string | undefined }, content: SearchText): SearchIndexEntry {
  const title = plain(page.title);
  const description = plain(page.description ?? "");
  return { url: page.url, title, ...(description === "" ? {} : { description }), ...(page.collection === undefined ? {} : { collection: page.collection }), headings: content.headings.filter((heading) => heading !== title), text: content.text };
}

const ENTRIES = '"entries":[';
const headOf = (locale: string, collections: readonly SearchCollection[] = []): string => `{"version":${SEARCH_INDEX_VERSION},"locale":${JSON.stringify(locale === "" ? "und" : locale)},${collections.length === 0 ? "" : `"collections":${JSON.stringify(collections)},`}${ENTRIES}`;
const FILE_END = "]}";
const LINE_URL = /^\{"url":("(?:[^"\\]|\\.)*")/;

/** A search index file in consecutive pieces, one line per entry in the order given; their concatenation is the file. */
export function* searchIndexPieces(locale: string, entries: readonly SearchIndexEntry[]): Generator<string> {
  yield* searchLinePieces(locale, entries.map((entry) => JSON.stringify(entry)));
}

/** The same file from the lines of its entries, as `searchContentOf` reads them back. */
export function* searchLinePieces(locale: string, lines: readonly string[], collections: readonly SearchCollection[] = []): Generator<string> {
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
  return isRecord(value) && typeof value.name === "string" && typeof value.label === "string" && (value.source === undefined || isRecord(value.source));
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
