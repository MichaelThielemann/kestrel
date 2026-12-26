import TurndownService from "turndown";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { handedOver, parsed, TEXT, type HtmlNode } from "./dom.ts";

export interface LlmsSettingsConfig {
  type: string;
  titleField: string;
  descriptionField: string;
}

export interface LlmsConfig {
  full: boolean;
  settings: LlmsSettingsConfig;
  titleField: string;
  seoField: string;
  headings: Record<string, string>;
}

/** What both files begin with. */
export interface LlmsHeader {
  siteName: string;
  siteDescription?: string;
}

export interface LlmsEntry {
  title: string;
  url: string;
  description?: string;
}

export interface LlmsSection {
  heading: string;
  entries: LlmsEntry[];
}

export interface LlmsFullPage extends LlmsEntry {
  body: string;
}

export interface LlmsFullSection {
  heading: string;
  pages: LlmsFullPage[];
}

export const LLMS_KEY = "llms.txt";
export const LLMS_FULL_KEY = "llms-full.txt";
export const LLMS_CONTENT_TYPE = "text/plain; charset=utf-8";

export const BODY_HEADING_OFFSET = 3;

/** What stands in llms-full.txt in place of the text of a page that nests too deep for {@link htmlToMarkdown}. */
export const TEXT_LEFT_OUT = "_The text of this page is left out of this file, because its elements nest too deep to be converted to Markdown. The page itself has all of it._";

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function escapeBlock(value: string): string {
  return value.replace(/^([#>\-*+]|\d+\.|```)/, "\\$1");
}

function linkText(value: string): string {
  return oneLine(value).replace(/[[\]]/g, "\\$&");
}

export function buildLlmsTxt(opts: LlmsHeader & { sections: LlmsSection[] }): string {
  const lines: string[] = [`# ${oneLine(opts.siteName)}`];
  if (opts.siteDescription) lines.push("", `> ${escapeBlock(oneLine(opts.siteDescription))}`);
  for (const section of opts.sections) {
    if (section.entries.length === 0) continue;
    lines.push("", `## ${oneLine(section.heading)}`, "");
    for (const e of section.entries) lines.push(`- [${linkText(e.title)}](${e.url})${e.description ? `: ${oneLine(e.description)}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}

export interface LlmsFullContent extends LlmsHeader {
  sections: LlmsFullSection[];
}

/** llms-full.txt in consecutive pieces, one or a few per page; their concatenation is the file. */
export function* llmsFullPieces(opts: LlmsFullContent): Generator<string> {
  yield `# ${oneLine(opts.siteName)}`;
  if (opts.siteDescription) yield `\n\n> ${escapeBlock(oneLine(opts.siteDescription))}`;
  for (const section of opts.sections) {
    if (section.pages.length === 0) continue;
    yield `\n\n## ${oneLine(section.heading)}`;
    for (const page of section.pages) {
      yield `\n\n### ${oneLine(page.title)}\n\nSource: ${page.url}`;
      if (page.description) yield `\n\n${escapeBlock(oneLine(page.description))}`;
      if (page.body) yield `\n\n${page.body}`;
    }
  }
  yield "\n";
}

export function buildLlmsFullTxt(opts: LlmsFullContent): string {
  return [...llmsFullPieces(opts)].join("");
}

export function extractMain(html: string): string | null {
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(html);
  if (main) return main[1] ?? "";
  return null;
}

export function bodyOf(html: string): string {
  return /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
}

interface Attributed {
  nodeName: string;
  getAttribute(name: string): string | null;
}

export const REMOVED = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "CANVAS", "SVG", "BUTTON", "FORM", "INPUT", "SELECT", "TEXTAREA"]);

export function absolutize(url: string | null, siteUrl: string | undefined): string | null {
  if (!url) return null;
  const value = url.trim();
  if (value === "" || value.startsWith("#") || /^javascript:/i.test(value)) return null;
  if (siteUrl && value.startsWith("/") && !value.startsWith("//")) return `${siteUrl}${value}`;
  return value;
}

const CONVERSION_BUDGET = 500_000_000;
const NODE_COST = 50;
const SEARCHES_WHEN_BLANK = 25;
const INDENT = 4;
const INDENTING_PASSES = 4;
const INDENTING = new Set(["LI", "BLOCKQUOTE"]);

interface Subtree {
  nodes: number;
  chars: number;
  lines: number;
  isBlank: boolean;
}

function isCostly(root: HtmlNode): boolean {
  let cost = 0;
  let node: HtmlNode = root;
  let open: Subtree = { nodes: 0, chars: 0, lines: 0, isBlank: true };
  const around: Subtree[] = [];
  for (;;) {
    if (node.nodeType === TEXT) {
      const text = node.nodeValue ?? "";
      open.chars += text.length;
      open.lines += text.split("\n").length - 1;
      open.isBlank &&= text.trim() === "";
    }
    open.nodes += 1;
    open.lines += 1;
    if (node.firstChild !== null) {
      around.push(open);
      open = { nodes: 0, chars: 0, lines: 0, isBlank: true };
      node = node.firstChild;
      continue;
    }
    while (node.nextSibling === null) {
      const parent = node.parentNode;
      const outer = around.pop();
      if (parent === null || outer === undefined) return false;
      const isIndenting = INDENTING.has(parent.nodeName.toUpperCase());
      if (isIndenting) open.chars += INDENT * open.lines;
      cost += open.nodes * NODE_COST * (open.isBlank ? SEARCHES_WHEN_BLANK : 1) + open.chars * (isIndenting ? INDENTING_PASSES : 1);
      if (cost > CONVERSION_BUDGET) return true;
      open = { nodes: outer.nodes + open.nodes, chars: outer.chars + open.chars, lines: outer.lines + open.lines, isBlank: outer.isBlank && open.isBlank };
      node = parent;
      if (node === root) return false;
    }
    node = node.nextSibling;
  }
}

/**
 * `html` as Markdown. Turndown reads the whole text below an element again for each element around it, and indents the
 * lines of a list or a quote once per level, so what nests deep takes the longer the deeper it stands: `null` for HTML
 * that would take more than about two seconds.
 */
export function htmlToMarkdown(html: string, options: { siteUrl?: string; headingOffset?: number } = {}): string | null {
  const root = parsed(html, "x-turndown");
  if (isCostly(root)) return null;
  const offset = options.headingOffset ?? 0;
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", hr: "---", emDelimiter: "*" });
  td.remove((node) => REMOVED.has(boundaryCast<Attributed>(node, "dom").nodeName.toUpperCase()));
  td.addRule("heading", {
    filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
    replacement: (content, node) => {
      const level = Math.min(6, Number(boundaryCast<Attributed>(node, "dom").nodeName.charAt(1)) + offset);
      return `\n\n${"#".repeat(level)} ${content.trim()}\n\n`;
    },
  });
  td.addRule("link", {
    filter: (node) => boundaryCast<Attributed>(node, "dom").nodeName === "A",
    replacement: (content, node) => {
      const href = absolutize(boundaryCast<Attributed>(node, "dom").getAttribute("href"), options.siteUrl);
      return href ? `[${content}](${href})` : content;
    },
  });
  td.addRule("image", {
    filter: "img",
    replacement: (_content, node) => {
      const el = boundaryCast<Attributed>(node, "dom");
      const src = absolutize(el.getAttribute("src"), options.siteUrl);
      return src ? `![${el.getAttribute("alt") ?? ""}](${src})` : "";
    },
  });
  return td.turndown(handedOver(root)).replace(/\n{3,}/g, "\n\n").trim();
}

export function validateLlmsConfig(config: LlmsConfig, model: ContentModel, formats: string[]): void {
  const settings = model.types[config.settings.type];
  if (!settings) return;
  if (settings.kind !== "single") throw new Error(`delivery/static: llms.settings.type "${config.settings.type}" must be a single type`);
  if (!(config.settings.titleField in settings.fields)) throw new Error(`delivery/static: field "${config.settings.titleField}" does not exist on "${config.settings.type}"`);
  if (config.full && !formats.includes("html")) throw new Error('delivery/static: llms.full needs "html" in formats');
}
