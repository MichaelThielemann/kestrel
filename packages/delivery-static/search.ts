import TurndownService from "turndown";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { bodyOf, REMOVED } from "./llms.ts";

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
  nodeName: string;
  parentNode: SearchNode | null;
  isBlock?: boolean;
  getAttribute?(name: string): string | null;
}

const DROPPED = new Set([...REMOVED, "NAV", "TITLE"]);
const SEPARATING = new Set(["BR", "CAPTION", "DETAILS", "DIALOG", "LEGEND", "OPTION", "SUMMARY"]);
const HEADING = /^H[1-6]$/i;
const MAIN = /<main\b[^>]*>[\s\S]*<\/main>/i;

function plain(value: string): string {
  return value.replace(/\u00AD/g, "").replace(/\s+/g, " ").trim();
}

function isDropped(node: SearchNode): boolean {
  if (DROPPED.has(node.nodeName.toUpperCase())) return true;
  if (node.getAttribute === undefined) return false;
  return (node.getAttribute("hidden") ?? null) !== null || node.getAttribute("data-kestrel-search")?.trim().toLowerCase() === "off";
}

function liesInDropped(node: SearchNode): boolean {
  for (let parent = node.parentNode; parent !== null; parent = parent.parentNode) if (isDropped(parent)) return true;
  return false;
}

/** The headings and the text of the `<main>` of a delivered page, or of its `<body>` without one; elements that are hidden, navigation, forms, scripts or marked `data-kestrel-search="off"` are left out. */
export function searchTextOf(html: string): SearchText {
  const headings: string[] = [];
  const service = new TurndownService();
  service.escape = (value) => value;
  service.addRule("search", {
    filter: () => true,
    replacement: (content, node) => {
      const element = boundaryCast<SearchNode>(node, "dom");
      const separates = element.isBlock === true || SEPARATING.has(element.nodeName.toUpperCase());
      if (isDropped(element)) return separates ? " " : "";
      if (HEADING.test(element.nodeName)) {
        const heading = plain(content);
        if (heading !== "" && !liesInDropped(element)) headings.push(heading);
        return " ";
      }
      return separates ? ` ${content} ` : content;
    },
  });
  const text = plain(service.turndown(MAIN.exec(html)?.[0] ?? bodyOf(html)));
  return { headings, text };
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

const HEAD_TOKEN = /<!--[\s\S]*?-->|<(script|style|template|title)\b[\s\S]*?<\/\1\s*>|<\/head\s*>|<body\b|<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const ATTRIBUTE = /([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

/** Whether the delivered `<head>` has a robots meta with `noindex` or `none`. */
export function keepsOutOfSearch(html: string): boolean {
  for (const [token] of html.matchAll(HEAD_TOKEN)) {
    if (/^<(?:\/head|body)/i.test(token)) return false;
    if (!/^<meta/i.test(token)) continue;
    const attributes = new Map([...token.matchAll(ATTRIBUTE)].map((match) => [(match[1] ?? "").toLowerCase(), match[2] ?? match[3] ?? match[4] ?? ""]));
    if (attributes.get("name")?.trim().toLowerCase() !== "robots") continue;
    const directives = (attributes.get("content") ?? "").toLowerCase().split(/[\s,]+/);
    if (directives.includes("noindex") || directives.includes("none")) return true;
  }
  return false;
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
