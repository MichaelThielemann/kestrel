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

/**
 * `value` with every string cleaned that a schema judging it marks with `format: "html"`, one of the branches it can
 * match included. Cleaning a member that tells branches apart can make the value match another one, so it is walked
 * until nothing changes; a cleaned string is not cleaned again, which ends it. `onChange` gets each string it changes.
 * `isStored` reads the value as `mapStrings` of `kestrel-contracts/helpers/schema-walk` reads one that breaks its schema.
 */
export function sanitizeBySchema(schema: SchemaNode, value: unknown, onChange?: (text: string, cleaned: string, path: ValuePath) => void, isStored = false): unknown {
  const walk = schemaWalk(schema, matchesPattern);
  const done = new Set<string>();
  let isChanged = true;
  const clean = (text: string, judges: readonly Judge[], path: ValuePath): string => {
    if (done.has(text) || !isHtml(judges)) return text;
    const cleaned = sanitize(text);
    done.add(cleaned);
    if (cleaned === text) return text;
    isChanged = true;
    onChange?.(text, cleaned, path);
    return cleaned;
  };
  let current = value;
  while (isChanged) {
    isChanged = false;
    current = walk.mapStrings(current, clean, isStored);
  }
  return current;
}

/** A text inside a value that loses something when it is cleaned: where it stands, and each part it loses, such as `<script>` or `onclick on <p>`. */
export interface UncleanText {
  path: ValuePath;
  removed: string[];
}

const EVERYTHING = { allowedTags: false, allowedAttributes: false, allowVulnerableTags: true } as const;
const END = "\uE000";

function endsInMarkup(html: string): boolean {
  return !sanitizeHtml(html + END, EVERYTHING).includes(END);
}

function markupIn(html: string): string[] {
  const found: string[] = [];
  sanitizeHtml(html, {
    ...EVERYTHING,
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
  return endsInMarkup(text) ? ['the text from a "<" on'] : [];
}

/** The texts of `value` that lose something when {@link sanitizeBySchema} cleans it, with the same meaning of `isStored`. */
export function textsWithLoss(schema: SchemaNode, value: unknown, isStored: boolean): UncleanText[] {
  const found: UncleanText[] = [];
  sanitizeBySchema(schema, value, (text, cleaned, path) => {
    const removed = text.includes("<") ? lostIn(text, cleaned) : [];
    if (removed.length > 0) found.push({ path, removed });
  }, isStored);
  return found;
}
