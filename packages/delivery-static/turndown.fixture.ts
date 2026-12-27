import TurndownService from "turndown";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { absolutize, type MarkdownOptions } from "./markdown.ts";
import { REMOVED } from "./shown.ts";

interface Attributed {
  nodeName: string;
  getAttribute(name: string): string | null;
}

const element = (node: unknown): Attributed => boundaryCast<Attributed>(node, "dom");

/** `html` as `turndown` converts it with the settings `markdownOf` follows. */
export function turndownOf(html: string, { siteUrl, headingOffset = 0 }: MarkdownOptions = {}): string {
  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    hr: "---",
    emDelimiter: "*",
  });
  service.remove((node) => REMOVED.has(element(node).nodeName.toLowerCase()));
  service.addRule("heading", {
    filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
    replacement: (content, node) =>
      `\n\n${"#".repeat(Math.min(6, Number(element(node).nodeName.charAt(1)) + headingOffset))} ${content.trim()}\n\n`,
  });
  service.addRule("link", {
    filter: (node) => element(node).nodeName === "A",
    replacement: (content, node) => {
      const href = absolutize(element(node).getAttribute("href"), siteUrl);
      return href === null ? content : `[${content}](${href})`;
    },
  });
  service.addRule("image", {
    filter: "img",
    replacement: (_content, node) => {
      const src = absolutize(element(node).getAttribute("src"), siteUrl);
      return src === null ? "" : `![${element(node).getAttribute("alt") ?? ""}](${src})`;
    },
  });
  return service
    .turndown(html)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
