import TurndownService from "turndown";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { REMOVED } from "./llms.ts";

/** One page of a search index file, as `<prefix>_search/<locale>.json` lists it. */
export interface SearchIndexEntry {
  /** The path of the page from the root of the site, without `siteUrl`. */
  url: string;
  title: string;
  description?: string;
  headings: string[];
  text: string;
}

/** What a search reads of one delivered page: its headings in order and the rest of its text, each on one line. */
export interface SearchText {
  headings: string[];
  text: string;
}

/** Rises only when an existing field changes its meaning or goes; a reader ignores fields it does not know. */
export const SEARCH_INDEX_VERSION = 1;
export const SEARCH_DIRECTORY = "_search/";
export const SEARCH_CONTENT_TYPE = "application/json; charset=utf-8";

/** The file of a locale under `_search/`; `""` is a site without locales. */
export function searchFileName(locale: string): string {
  return `${locale === "" ? "und" : locale}.json`;
}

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

/**
 * The headings and the text of the `<main>` of a delivered page, or of its `<body>` without one. Elements that are
 * hidden, navigation, forms, scripts or marked `data-kestrel-search="off"`, and everything inside one, are left out.
 * `null` for a page whose `<head>` has a robots meta with `noindex` or `none`.
 */
export function searchTextOf(html: string): SearchText | null {
  const root = parsed(html, "html");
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
export function searchEntryOf(page: { url: string; title: string; description?: string | undefined }, content: SearchText): SearchIndexEntry {
  const title = plain(page.title);
  const description = plain(page.description ?? "");
  return { url: page.url, title, ...(description === "" ? {} : { description }), headings: content.headings.filter((heading) => heading !== title), text: content.text };
}

const headOf = (locale: string): string => `{"version":${SEARCH_INDEX_VERSION},"locale":${JSON.stringify(locale === "" ? "und" : locale)},"entries":[`;
const FILE_END = "]}";
const LINE_URL = /^\{"url":("(?:[^"\\]|\\.)*")/;

/** A search index file in consecutive pieces, one line per entry in the order given; their concatenation is the file. */
export function* searchIndexPieces(locale: string, entries: readonly SearchIndexEntry[]): Generator<string> {
  yield* searchLinePieces(locale, entries.map((entry) => JSON.stringify(entry)));
}

/** The same file from the lines of its entries, as `searchLinesOf` reads them back. */
export function* searchLinePieces(locale: string, lines: readonly string[]): Generator<string> {
  yield headOf(locale);
  for (const [index, line] of lines.entries()) yield `${index === 0 ? "\n" : ",\n"}${line}`;
  yield `${lines.length === 0 ? "" : "\n"}${FILE_END}\n`;
}

/** The entry lines of a search index file `searchIndexPieces` wrote for this locale, each with its `url`; `null` for any other content. */
export function searchLinesOf(file: string, locale: string): Array<{ url: string; line: string }> | null {
  const [head, ...rest] = file.split("\n");
  if (head === `${headOf(locale)}${FILE_END}` && rest.length === 1 && rest[0] === "") return [];
  if (head !== headOf(locale) || rest.pop() !== "" || rest.pop() !== FILE_END) return null;
  const lines: Array<{ url: string; line: string }> = [];
  for (const [index, raw] of rest.entries()) {
    const line = index < rest.length - 1 && raw.endsWith(",") ? raw.slice(0, -1) : raw;
    const quoted = LINE_URL.exec(line)?.[1];
    if (quoted === undefined || !line.endsWith("}")) return null;
    const url: unknown = JSON.parse(quoted);
    if (typeof url !== "string") return null;
    lines.push({ url, line });
  }
  return lines;
}
