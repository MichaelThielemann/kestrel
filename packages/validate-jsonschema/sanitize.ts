import type { CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { HTML_ALLOWED_ATTRIBUTES, HTML_ALLOWED_SCHEMES, HTML_ALLOWED_TAGS, HTML_ID_PATTERN, HTML_IMG_SCHEMES, normalizeHtmlAttributes } from "@michaelthielemann/kestrel-contracts/helpers/html-allowlist";
import type { SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { cutOffElement, tallyMarkup, type MarkupPart } from "@michaelthielemann/kestrel-contracts/helpers/markup";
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

/** A text as {@link sanitize} stores it, and what it lost by that. */
export interface CleanedHtml {
  html: string;
  /** The elements and attributes that were taken out, in the order the elements first stand in the text. Another spelling, a comment and an allowed attribute without a value are no loss. */
  removed: MarkupPart[];
  /** The element whose tag is cut off at the end of the text, where everything from it on is dropped; not among `removed`. */
  cutOff?: string;
}

const ALLOWED_ON_EVERY = HTML_ALLOWED_ATTRIBUTES["*"] ?? [];
const ALLOWED_ON = new Map(HTML_ALLOWED_TAGS.map((tag) => [tag, new Set([...ALLOWED_ON_EVERY, ...(HTML_ALLOWED_ATTRIBUTES[tag] ?? [])])]));

function opensIn(html: string): string[] {
  const opened: string[] = [];
  sanitizeHtml(html, { allowedTags: [], onOpenTag: (tagName) => void opened.push(tagName) });
  return opened;
}

/** `html` cleaned by {@link HTML_ALLOWLIST}. */
export function cleanHtml(html: string): CleanedHtml {
  const tally = tallyMarkup();
  let opened = 0;
  const cleaned = sanitizeHtml(html, {
    ...HTML_ALLOWLIST,
    onOpenTag: (tagName) => {
      opened += 1;
      tally.opened(tagName);
    },
    transformTags: {
      "*": (tagName, attribs) => {
        const stored = HTML_ALLOWLIST.transformTags["*"](tagName, attribs);
        const allowed = ALLOWED_ON.get(tagName);
        if (allowed !== undefined) tally.kept(tagName, Object.keys(attribs).filter((name) => attribs[name] !== "" || !allowed.has(name)), stored.attribs);
        return stored;
      },
    },
  });
  const cutOff = cutOffElement(html, opened, opensIn);
  return { html: cleaned, removed: tally.parts(), ...(cutOff === undefined ? {} : { cutOff }) };
}

export function sanitize(html: string): string {
  return cleanHtml(html).html;
}

const isHtml = (judges: readonly Judge[]): boolean => judges.some((judge) => judge.some(HTML_MARK.marks));

/**
 * `value` with every string cleaned that a schema judging it marks with `format: "html"`, one of the branches it can
 * match included. Cleaning a member that tells branches apart can make the value match another one, so it is walked
 * until nothing changes; a cleaned string is not cleaned again, which ends it. `onChange` gets each string it changes, as it was, with what became of it.
 * `isStored` reads the value as `mapStrings` of `kestrel-contracts/helpers/schema-walk` reads one that breaks its schema.
 */
export function sanitizeBySchema(schema: SchemaNode, value: unknown, onChange?: (path: ValuePath, cleaned: CleanedHtml, text: string) => void, isStored = false): unknown {
  const walk = schemaWalk(schema, matchesPattern);
  const done = new Set<string>();
  let isChanged = true;
  const clean = (text: string, judges: readonly Judge[], path: ValuePath): string => {
    if (done.has(text) || !isHtml(judges)) return text;
    const cleaned = cleanHtml(text);
    done.add(cleaned.html);
    if (cleaned.html === text) return text;
    isChanged = true;
    onChange?.(path, cleaned, text);
    return cleaned.html;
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

/** What the answer of the write says about the text at `path` that was `cleaned`: nothing while it only has another spelling. */
export function correctedHtml(path: string, { html, removed, cutOff }: CleanedHtml): CorrectedAt[] {
  const markup = cutOff === undefined ? removed : [...removed, { element: cutOff, count: 1 }];
  return markup.length === 0 ? [] : [{ path, value: html, changes: ["disallowed-markup"], markup }];
}

const EVERYTHING = { allowedTags: false, allowedAttributes: false, allowVulnerableTags: true } as const;
const END = "\uE000";

function endsInMarkup(html: string): boolean {
  return html.includes("<") && !sanitizeHtml(html + END, EVERYTHING).includes(END);
}

/** The texts of `value` that lose something when {@link sanitizeBySchema} cleans it, with the same meaning of `isStored`. */
export function textsWithLoss(schema: SchemaNode, value: unknown, isStored: boolean): UncleanText[] {
  const found: UncleanText[] = [];
  sanitizeBySchema(schema, value, (path, { removed }, text) => {
    if (removed.length > 0) found.push({ path, removed: removed.map(({ element, attribute }) => (attribute === undefined ? `<${element}>` : `${attribute} on <${element}>`)) });
    else if (endsInMarkup(text)) found.push({ path, removed: ['the text from a "<" on'] });
  }, isStored);
  return found;
}
