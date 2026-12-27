import type { HtmlElement } from "./html.ts";
import { MarkdownWriter, type Region } from "./markdownwriter.ts";
import { edgesOf, shownPage, textOf, type ShownElement } from "./shown.ts";

const HEADING = /^h([1-6])$/;
const DELIMITERS = new Map([
  ["em", "*"],
  ["i", "*"],
  ["strong", "**"],
  ["b", "**"],
]);

function escaped(text: string): string {
  return text
    .replace(/[\\*`[\]_]/g, "\\$&")
    .replace(/^(?:-|\+ |=+|#{1,6} |~~~|>)/, "\\$&")
    .replace(/^(\d+)\. /, "$1\\. ");
}

function codeSpan(text: string): string {
  const code = text.replace(/\r?\n|\r/g, " ");
  const runs = new Set(code.match(/`+/g));
  let delimiter = "`";
  while (runs.has(delimiter)) delimiter += "`";
  const isSpaced = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
  const space = isSpaced || code.startsWith("`") || code.endsWith("`") ? " " : "";
  return delimiter + space + code + space + delimiter;
}

function codeBlock(code: string, className: string | undefined): string {
  const longest = (code.match(/^`{3,}/gm) ?? []).reduce((most, run) => Math.max(most, run.length), 2);
  const fence = "`".repeat(longest + 1);
  const language = /language-(\S+)/.exec(className ?? "")?.[1] ?? "";
  return `${fence}${language}\n${code.replace(/\n$/, "")}\n${fence}`;
}

/** The address `url` with the origin of the site before a path; `null` for none, an anchor of the page and a script. */
export function absolutize(url: string | null | undefined, siteUrl: string | undefined): string | null {
  const value = url?.trim() ?? "";
  if (value === "" || value.startsWith("#") || /^javascript:/i.test(value)) return null;
  if (siteUrl && value.startsWith("/") && !value.startsWith("//")) return `${siteUrl}${value}`;
  return value;
}

export interface MarkdownOptions {
  siteUrl?: string;
  headingOffset?: number;
}

function markerOf(around: ShownElement, element: ShownElement): string {
  if (around.name !== "ol") return "-";
  const start = Number(around.attributes.get("start") || "1");
  return `${(Number.isInteger(start) ? start : 1) + element.position}.`;
}

/**
 * What stands inside `page` as Markdown, in the time that its length and the length of the Markdown take, however deep its
 * elements stand inside each other. `null` for a page over `MARKDOWN_GROWTH_LIMIT`.
 */
export function markdownOf(page: HtmlElement, { siteUrl, headingOffset = 0 }: MarkdownOptions = {}): string | null {
  const shown = shownPage(page);
  const writer = new MarkdownWriter();
  const none = (): void => undefined;

  const block = (breaks: number): (() => void) => {
    const mark = writer.block(breaks);
    return () => writer.endBlock(mark, breaks);
  };

  const indented = (marker: string, space: string, indent: string): Region => {
    writer.write(marker);
    writer.space(space);
    return writer.region("breaks", indent);
  };

  const formatted = (around: ShownElement, at: number, start: () => () => void): (() => void) => {
    const { before, after, read } = edgesOf(shown, around, at);
    writer.grow(read);
    writer.child(before);
    const end = start();
    const region = before === "" && after === "" ? null : writer.region("all");
    return () => {
      if (region !== null) writer.endRegion(region);
      end();
      writer.space(after);
    };
  };

  const startOf = (element: ShownElement, around: ShownElement, at: number): (() => void) | null => {
    const { name, attributes } = element;
    const level = Number(HEADING.exec(name)?.[1] ?? 0);
    if (level > 0) {
      const end = block(2);
      writer.write("#".repeat(Math.min(6, level + headingOffset)));
      writer.space(" ");
      const region = writer.region("all");
      return () => {
        writer.endRegion(region);
        end();
      };
    }
    const delimiter = DELIMITERS.get(name);
    if (delimiter !== undefined) {
      return formatted(around, at, () => {
        const mark = writer.open(delimiter);
        return () => writer.close(mark, delimiter);
      });
    }
    switch (name) {
      case "a": {
        const href = absolutize(attributes.get("href"), siteUrl);
        return formatted(around, at, () => {
          if (href === null) return none;
          writer.write("[");
          return () => writer.write(`](${href})`);
        });
      }
      case "code": {
        const { before, after } = edgesOf(shown, around, at);
        const text = textOf(element, " ");
        const code = before === "" && after === "" ? text : text.trim();
        writer.child(before);
        if (code !== "") writer.write(codeSpan(code));
        writer.space(after);
        return null;
      }
      case "img": {
        const src = absolutize(attributes.get("src"), siteUrl);
        writer.child("");
        if (src !== null) writer.write(`![${attributes.get("alt") ?? ""}](${src})`);
        return null;
      }
      case "br":
        writer.child("");
        writer.space("  \n");
        return null;
      case "hr":
      case "pre": {
        const [code] = element.children;
        const end = block(2);
        if (name === "pre" && (code === undefined || typeof code === "string" || code.name !== "code")) return end;
        writer.write(typeof code === "object" ? codeBlock(textOf(code, "\n"), code.attributes.get("class")) : "---");
        end();
        return null;
      }
      case "blockquote": {
        const end = block(2);
        const region = indented(">", " ", "> ");
        return () => {
          writer.endRegion(region);
          end();
        };
      }
      case "ul":
      case "ol":
        if (around.name !== "li" || !element.isLastElement) return block(2);
        writer.block(1);
        return none;
      case "li": {
        writer.child("");
        const marker = markerOf(around, element);
        const space = around.name === "ol" ? "  " : "   ";
        const region = indented(marker, space, " ".repeat(marker.length + space.length));
        return () => {
          writer.endRegion(region, true);
          if (at < around.children.length - 1) writer.space("\n");
        };
      }
      default:
        return element.isBlock ? block(2) : formatted(around, at, () => none);
    }
  };

  const open: Array<{ element: ShownElement; at: number; end: () => void }> = [
    { element: shown.root, at: 0, end: none },
  ];
  for (let next = open.at(-1); next !== undefined && !writer.isTooLong; next = open.at(-1)) {
    const { element: around, at } = next;
    const child = around.children[at];
    next.at += 1;
    if (child === undefined) {
      next.end();
      open.pop();
    } else if (typeof child === "string") writer.text(escaped(child));
    else if (!child.isBlank) {
      const end = startOf(child, around, at);
      if (end !== null) open.push({ element: child, at: 0, end });
    } else if (child.isBlock) writer.block(2);
    else writer.child(edgesOf(shown, around, at).before);
  }
  return writer.isTooLong
    ? null
    : writer
        .content()
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
