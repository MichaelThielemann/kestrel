import { CORRECTION_CHANGES, pointerTo, type CorrectedAt, type CorrectionChange } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { HTML_ALLOWED_ATTRIBUTES, HTML_ALLOWED_SCHEMES, HTML_ALLOWED_TAGS, HTML_ID_PATTERN, HTML_IMG_SCHEMES, normalizeHtmlAttributes } from "@michaelthielemann/kestrel-contracts/helpers/html-allowlist";
import { correctLinkAddress } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { REMOVED_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/text-characters";
import { cutOffElement, MarkupTooDeep, nestingGuard, tallyMarkup, type MarkupPart } from "@michaelthielemann/kestrel-contracts/helpers/markup";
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
  /** What was corrected in the addresses of its links, over all of them; there when something was. */
  addresses?: { changes: CorrectionChange[]; removed: string[] };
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

interface Corrections {
  changes: Set<CorrectionChange>;
  removed: Set<string>;
}

function withAddress(attribs: Record<string, string>, { changes, removed }: Corrections): Record<string, string> {
  const { href } = attribs;
  if (href === undefined) return attribs;
  const found = correctLinkAddress(href, "url");
  if (found.changes.length === 0) return attribs;
  for (const change of found.changes) changes.add(change);
  for (const character of found.removed ?? []) removed.add(character);
  if (found.value !== "") return { ...attribs, href: found.value };
  const others = { ...attribs };
  delete others.href;
  return others;
}

/** `html` cleaned by {@link HTML_ALLOWLIST}, with the addresses of its links corrected unless `keepsAddresses`. Throws `MarkupTooDeep` when its elements nest deeper than `MARKUP_DEPTH_LIMIT` of `kestrel-contracts/helpers/markup`. */
export function cleanHtml(html: string, keepsAddresses = false): CleanedHtml {
  const tally = tallyMarkup();
  const nesting = nestingGuard();
  const addresses: Corrections = { changes: new Set(), removed: new Set() };
  let opened = 0;
  const cleaned = sanitizeHtml(html, {
    ...HTML_ALLOWLIST,
    onOpenTag: (tagName) => {
      nesting.onOpenTag();
      opened += 1;
      tally.opened(tagName);
    },
    onCloseTag: nesting.onCloseTag,
    transformTags: {
      "*": (tagName, sent) => {
        const attribs = tagName === "a" && !keepsAddresses ? withAddress(sent, addresses) : sent;
        const stored = HTML_ALLOWLIST.transformTags["*"](tagName, attribs);
        const allowed = ALLOWED_ON.get(tagName);
        if (allowed !== undefined) tally.kept(tagName, Object.keys(attribs).filter((name) => attribs[name] !== "" || !allowed.has(name)), stored.attribs);
        return stored;
      },
    },
  });
  const cutOff = cutOffElement(html, opened, opensIn);
  const { changes, removed } = addresses;
  const corrected = changes.size === 0 ? undefined : { changes: CORRECTION_CHANGES.filter((change) => changes.has(change)), removed: [...removed].slice(0, REMOVED_LIMIT) };
  return { html: cleaned, removed: tally.parts(), ...(corrected === undefined ? {} : { addresses: corrected }), ...(cutOff === undefined ? {} : { cutOff }) };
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
 * `keepsAddresses` is for {@link cleanHtml}.
 * For a text that nests too deep it throws `MarkupTooDeep` with the path, or leaves the text as it is and calls `onTooDeep`.
 */
export function sanitizeBySchema(schema: SchemaNode, value: unknown, onChange?: (path: ValuePath, cleaned: CleanedHtml, text: string) => void, isStored = false, keepsAddresses = false, onTooDeep?: (path: ValuePath) => void): unknown {
  const walk = schemaWalk(schema, matchesPattern);
  const done = new Set<string>();
  const tooDeep = new Set<string>();
  let isChanged = true;
  const cleanedAt = (path: ValuePath, text: string): CleanedHtml | null => {
    try {
      return cleanHtml(text, keepsAddresses);
    } catch (thrown) {
      if (!(thrown instanceof MarkupTooDeep)) throw thrown;
      const pointer = pointerTo(...path);
      if (onTooDeep === undefined) throw new MarkupTooDeep(pointer);
      if (!tooDeep.has(pointer)) onTooDeep(path);
      tooDeep.add(pointer);
      return null;
    }
  };
  const clean = (text: string, judges: readonly Judge[], path: ValuePath): string => {
    if (done.has(text) || !isHtml(judges)) return text;
    const cleaned = cleanedAt(path, text);
    if (cleaned === null) return text;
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

/** A text inside a value that loses something when it is cleaned, or is refused: where it stands, and each part it loses, such as `<script>` or `onclick on <p>`. */
export interface UncleanText {
  path: ValuePath;
  removed: string[];
  /** Set for a text whose elements nest too deep to be read; `removed` is empty then. */
  isTooDeep?: true;
}

/** What the answer of the write says about the text at `path` that was `cleaned`: nothing while it only has another spelling. */
export function correctedHtml(path: string, { html, removed, addresses, cutOff }: CleanedHtml): CorrectedAt[] {
  const markup = cutOff === undefined ? removed : [...removed, { element: cutOff, count: 1 }];
  const found = new Set<CorrectionChange>(addresses?.changes);
  if (markup.length > 0) found.add("disallowed-markup");
  if (found.size === 0) return [];
  const characters = addresses?.removed ?? [];
  return [{ path, value: html, changes: CORRECTION_CHANGES.filter((change) => found.has(change)), ...(characters.length === 0 ? {} : { removed: characters }), ...(markup.length === 0 ? {} : { markup }) }];
}

const EVERYTHING = { allowedTags: false, allowedAttributes: false, allowVulnerableTags: true } as const;
const END = "\uE000";

function endsInMarkup(html: string): boolean {
  return html.includes("<") && !sanitizeHtml(html + END, EVERYTHING).includes(END);
}

/** The texts of `value` that lose something when {@link sanitizeBySchema} cleans it, or that it refuses, with the same meaning of `isStored`. */
export function textsWithLoss(schema: SchemaNode, value: unknown, isStored: boolean): UncleanText[] {
  const found: UncleanText[] = [];
  sanitizeBySchema(schema, value, (path, { removed }, text) => {
    if (removed.length > 0) found.push({ path, removed: removed.map(({ element, attribute }) => (attribute === undefined ? `<${element}>` : `${attribute} on <${element}>`)) });
    else if (endsInMarkup(text)) found.push({ path, removed: ['the text from a "<" on'] });
  }, isStored, false, (path) => void found.push({ path, removed: [], isTooDeep: true }));
  return found;
}
