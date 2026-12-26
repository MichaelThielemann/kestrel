import { HTML_ALLOWED_ATTRIBUTES, HTML_ALLOWED_SCHEMES, HTML_ALLOWED_TAGS, HTML_ID_PATTERN, HTML_IMG_SCHEMES, normalizeHtmlAttributes } from "@michaelthielemann/kestrel-contracts/helpers/html-allowlist";
import type { SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { HTML_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk, type Judge, type ValuePath } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import sanitizeHtml from "sanitize-html";
import { matchesPattern } from "./patterns.ts";

export { HTML_ID_PATTERN };

export const HTML_ALLOWLIST = {
  allowedTags: [...HTML_ALLOWED_TAGS],
  allowedAttributes: Object.fromEntries(Object.entries(HTML_ALLOWED_ATTRIBUTES).map(([tag, names]) => [tag, [...names]])),
  allowedSchemes: [...HTML_ALLOWED_SCHEMES],
  allowedSchemesByTag: { img: [...HTML_IMG_SCHEMES] },
  allowedSchemesAppliedToAttributes: ["href", "src"],
  allowProtocolRelative: false,
  disallowedTagsMode: "discard" as const,
  transformTags: {
    "*": (tagName: string, attribs: Record<string, string>) => ({ tagName, attribs: normalizeHtmlAttributes(tagName, attribs) }),
  },
};

export function sanitize(html: string): string {
  return sanitizeHtml(html, HTML_ALLOWLIST);
}

const isHtml = (judges: readonly Judge[]): boolean => judges.some((judge) => judge.some(HTML_MARK.marks));

/** `value` with every string cleaned that a schema judging it marks with `format: "html"`, one of the branches it can match included. */
export function sanitizeBySchema(schema: SchemaNode, value: unknown): unknown {
  return schemaWalk(schema, matchesPattern).mapStrings(value, (text, judges) => (isHtml(judges) ? sanitize(text) : text));
}

/** A text inside a value that loses something when it is cleaned: where it stands, and each part it loses, such as `<script>` or `onclick on <p>`. */
export interface UncleanText {
  path: ValuePath;
  removed: string[];
}

function markupIn(html: string): string[] {
  const found: string[] = [];
  sanitizeHtml(html, {
    allowedTags: false,
    allowedAttributes: false,
    allowVulnerableTags: true,
    transformTags: {
      "*": (tagName: string, attribs: Record<string, string>) => {
        found.push(`<${tagName}>`, ...Object.keys(attribs).map((name) => `${name} on <${tagName}>`));
        return { tagName, attribs };
      },
    },
  });
  return found;
}

function lostIn(text: string, cleaned: string): string[] {
  const kept = markupIn(cleaned);
  const lost = markupIn(text).filter((part) => {
    const at = kept.indexOf(part);
    if (at >= 0) kept.splice(at, 1);
    return at < 0;
  });
  const elements = new Set(lost.filter((part) => part.startsWith("<")));
  const named = lost.filter((part) => elements.has(part) || !elements.has(part.slice(part.indexOf("<"))));
  if (named.length > 0) return [...new Set(named)];
  const shown = cleaned.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
  return text.includes("<") && markupIn(text).length === 0 && shown !== text ? ['the text from a "<" on'] : [];
}

/** The texts of `value` that lose something when {@link sanitizeBySchema} cleans it. */
export function uncleanTexts(schema: SchemaNode, value: unknown): UncleanText[] {
  const found: UncleanText[] = [];
  schemaWalk(schema, matchesPattern).mapStrings(value, (text, judges, path) => {
    const removed = isHtml(judges) ? lostIn(text, sanitize(text)) : [];
    if (removed.length > 0) found.push({ path, removed });
    return text;
  });
  return found;
}
