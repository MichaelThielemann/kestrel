import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";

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

/** What stands in llms-full.txt in place of the text of a page that nests too deep for `markdownOf`. */
export const TEXT_LEFT_OUT =
  "_The text of this page is left out of this file, because its elements nest too deep to be converted to Markdown. The page itself has all of it._";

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
    for (const e of section.entries)
      lines.push(`- [${linkText(e.title)}](${e.url})${e.description ? `: ${oneLine(e.description)}` : ""}`);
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

export function validateLlmsConfig(config: LlmsConfig, model: ContentModel, formats: string[]): void {
  const settings = model.types[config.settings.type];
  if (!settings) return;
  if (settings.kind !== "single")
    throw new Error(`delivery/static: llms.settings.type "${config.settings.type}" must be a single type`);
  if (!(config.settings.titleField in settings.fields))
    throw new Error(
      `delivery/static: field "${config.settings.titleField}" does not exist on "${config.settings.type}"`,
    );
  if (config.full && !formats.includes("html")) throw new Error('delivery/static: llms.full needs "html" in formats');
}
