import {
  CORRECTION_CHANGES,
  pointerTo,
  type CorrectedAt,
  type CorrectionChange,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import {
  HTML_ALLOWED_ATTRIBUTES,
  HTML_ALLOWED_SCHEMES,
  HTML_ALLOWED_TAGS,
  HTML_ID_PATTERN,
  HTML_IMG_SCHEMES,
  normalizeHtmlAttributes,
} from "@michaelthielemann/kestrel-contracts/helpers/html-allowlist";
import { correctLinkAddress } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { REMOVED_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/text-characters";
import {
  cleaningGuard,
  countFormatting,
  cutOffElement,
  MarkupRefused,
  tallyMarkup,
  type CleaningCount,
  type MarkupPart,
  type MarkupReason,
} from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { HTML_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk, type Judge, type ValuePath } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import sanitizeHtml from "sanitize-html";
import { matchesPattern } from "./patterns.ts";
import type { StoredOrigin } from "./restored.ts";
import { undeclaredPaths } from "./undeclared.ts";

export { HTML_ID_PATTERN };

export const HTML_ALLOWLIST = {
  allowedTags: [...HTML_ALLOWED_TAGS],
  allowedAttributes: Object.fromEntries(
    Object.entries(HTML_ALLOWED_ATTRIBUTES).map(([tag, names]) => [tag, [...names]]),
  ),
  allowedSchemes: [...HTML_ALLOWED_SCHEMES],
  allowedSchemesByTag: { img: [...HTML_IMG_SCHEMES] },
  allowedSchemesAppliedToAttributes: ["href", "src"],
  allowProtocolRelative: false,
  disallowedTagsMode: "discard" as const,
  transformTags: {
    "*": (tagName: string, attribs: Record<string, string>) => ({
      tagName,
      attribs: normalizeHtmlAttributes(tagName, attribs),
    }),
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
const ALLOWED_ON = new Map(
  HTML_ALLOWED_TAGS.map((tag) => [tag, new Set([...ALLOWED_ON_EVERY, ...(HTML_ALLOWED_ATTRIBUTES[tag] ?? [])])]),
);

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

interface Seen {
  opened(tagName: string): void;
  kept(tagName: string, sent: Record<string, string>, stored: Record<string, string>): void;
}

function cleaned(html: string, read: CleaningCount | undefined, addresses: Corrections | null, seen?: Seen): string {
  const guard = cleaningGuard(read);
  return sanitizeHtml(html, {
    ...HTML_ALLOWLIST,
    onOpenTag: (tagName, attribs) => {
      guard.onOpenTag(tagName, attribs);
      seen?.opened(tagName);
    },
    onCloseTag: guard.onCloseTag,
    textFilter: guard.textFilter,
    transformTags: {
      "*": (tagName, sent) => {
        const attribs = tagName === "a" && addresses !== null ? withAddress(sent, addresses) : sent;
        const stored = HTML_ALLOWLIST.transformTags["*"](tagName, attribs);
        seen?.kept(tagName, attribs, stored.attribs);
        return stored;
      },
    },
  });
}

/** `html` cleaned by {@link HTML_ALLOWLIST}, with the addresses of its links corrected unless `keepsAddresses`. Throws `MarkupRefused` of `kestrel-contracts/helpers/markup` for a text over one of the limits there, with `read` one for all texts it was given to. */
export function cleanHtml(html: string, keepsAddresses = false, read?: CleaningCount): CleanedHtml {
  const tally = tallyMarkup();
  const addresses: Corrections = { changes: new Set(), removed: new Set() };
  let opened = 0;
  const stored = cleaned(html, read, keepsAddresses ? null : addresses, {
    opened(tagName) {
      opened += 1;
      tally.opened(tagName);
    },
    kept(tagName, sent, attribs) {
      const allowed = ALLOWED_ON.get(tagName);
      if (allowed !== undefined)
        tally.kept(
          tagName,
          Object.keys(sent).filter((name) => sent[name] !== "" || !allowed.has(name)),
          attribs,
        );
    },
  });
  const cutOff = cutOffElement(html, opened, (text, onOpenTag) => sanitizeHtml(text, { allowedTags: [], onOpenTag }));
  const { changes, removed } = addresses;
  const corrected =
    changes.size === 0
      ? undefined
      : {
          changes: CORRECTION_CHANGES.filter((change) => changes.has(change)),
          removed: [...removed].slice(0, REMOVED_LIMIT),
        };
  return {
    html: stored,
    removed: tally.parts(),
    ...(corrected === undefined ? {} : { addresses: corrected }),
    ...(cutOff === undefined ? {} : { cutOff }),
  };
}

/** The text of {@link cleanHtml} alone, in less than half its time. */
export function sanitize(html: string, read?: CleaningCount): string {
  return cleaned(html, read, { changes: new Set(), removed: new Set() });
}

/**
 * The HTML that one check of a value reads. A text that several rules or branches judge is cleaned once, and the limits of
 * `kestrel-contracts/helpers/markup` on `<iframe>` elements and on formatting hold for all texts together.
 */
export class HtmlReading {
  private read: CleaningCount = { frames: 0, formatting: 0 };
  private readonly cleaned = new Map<string, string>();

  /** Runs `check` as one check of its own. */
  during<T>(check: () => T): T {
    this.read = { frames: 0, formatting: 0 };
    try {
      return check();
    } finally {
      this.cleaned.clear();
    }
  }

  sanitized(text: string): string {
    const known = this.cleaned.get(text);
    if (known !== undefined) return known;
    const html = sanitize(text, this.read);
    this.cleaned.set(text, html);
    return html;
  }
}

const isHtml = (judges: readonly Judge[]): boolean => judges.some((judge) => judge.some(HTML_MARK.marks));

/**
 * `value` with every string cleaned that a schema judging it marks with `format: "html"`, one of the branches it can
 * match included. Cleaning a member that tells branches apart can make the value match another one, so it is walked
 * until nothing changes; a cleaned string is not cleaned again, which ends it. `onChange` gets each string it changes, as it was, with what became of it.
 * `isStored` reads the value as `mapStrings` of `kestrel-contracts/helpers/schema-walk` reads one that breaks its schema.
 * `origin` is for a value that is written back as it was stored: every part the schema does not declare stays, which is
 * cleaned otherwise by whatever the schemas for its place say, and with `trash` so do the addresses of links.
 * The limits of {@link cleanHtml} hold for all texts of `value` together, those that stay aside. For a text
 * it refuses this throws `MarkupRefused` with the path, or leaves the text as it is, counts nothing of it towards the limits
 * of the whole value and calls `onRefused`.
 */
export function sanitizeBySchema(
  schema: SchemaNode,
  value: unknown,
  onChange?: (path: ValuePath, cleaned: CleanedHtml, text: string) => void,
  isStored = false,
  origin?: StoredOrigin,
  onRefused?: (path: ValuePath, reason: MarkupReason) => void,
): unknown {
  const walk = schemaWalk(schema, matchesPattern);
  const done = new Map<string, number>();
  const counted = new Set<string>();
  const refused = new Set<string>();
  const read: CleaningCount = { frames: 0, formatting: 0 };
  let isChanged = true;
  let current = value;
  let isUndeclared = undeclaredPaths(schema, value);
  const unlessRefused = <T>(path: ValuePath, readText: () => T): T | null => {
    if (refused.size > 0 && refused.has(pointerTo(...path))) return null;
    const before = { ...read };
    try {
      return readText();
    } catch (thrown) {
      if (!(thrown instanceof MarkupRefused)) throw thrown;
      const pointer = pointerTo(...path);
      if (onRefused === undefined) throw new MarkupRefused(thrown.reason, pointer);
      onRefused(path, thrown.reason);
      refused.add(pointer);
      Object.assign(read, before);
      return null;
    }
  };
  const clean = (text: string, judges: readonly Judge[], path: ValuePath): string => {
    const known = done.get(text);
    if (known === 0 || !isHtml(judges) || (origin !== undefined && isUndeclared(path))) return text;
    const pointer = pointerTo(...path);
    if (known !== undefined) {
      if (!counted.has(pointer))
        unlessRefused(path, () => {
          countFormatting(read, known);
        });
      counted.add(pointer);
      return text;
    }
    const before = read.formatting;
    const cleaned = unlessRefused(path, () => cleanHtml(text, origin === "trash", read));
    if (cleaned === null) return text;
    done.set(cleaned.html, read.formatting - before);
    counted.add(pointer);
    if (cleaned.html === text) return text;
    isChanged = true;
    onChange?.(path, cleaned, text);
    return cleaned.html;
  };
  while (isChanged) {
    isChanged = false;
    isUndeclared = undeclaredPaths(schema, current);
    current = walk.mapStrings(current, clean, isStored);
  }
  return current;
}

/** A text inside a value that loses something when it is cleaned, or is refused: where it stands, and each part it loses, such as `<script>` or `onclick on <p>`. */
export interface UncleanText {
  path: ValuePath;
  removed: string[];
  /** Why cleaning refuses the text; `removed` is empty then. */
  refused?: MarkupReason;
}

/** What the answer of the write says about the text at `path` that was `cleaned`: nothing while it only has another spelling. */
export function correctedHtml(path: string, { html, removed, addresses, cutOff }: CleanedHtml): CorrectedAt[] {
  const markup = cutOff === undefined ? removed : [...removed, { element: cutOff, count: 1 }];
  const found = new Set<CorrectionChange>(addresses?.changes);
  if (markup.length > 0) found.add("disallowed-markup");
  if (found.size === 0) return [];
  const characters = addresses?.removed ?? [];
  return [
    {
      path,
      value: html,
      changes: CORRECTION_CHANGES.filter((change) => found.has(change)),
      ...(characters.length === 0 ? {} : { removed: characters }),
      ...(markup.length === 0 ? {} : { markup }),
    },
  ];
}

const EVERYTHING = { allowedTags: false, allowedAttributes: false, allowVulnerableTags: true } as const;
const END = "\uE000";

function endsInMarkup(html: string): boolean {
  return html.includes("<") && !sanitizeHtml(html + END, EVERYTHING).includes(END);
}

/** The texts of `value` that lose something when {@link sanitizeBySchema} cleans it, or that it refuses, with the same meaning of `isStored`. */
export function textsWithLoss(schema: SchemaNode, value: unknown, isStored: boolean): UncleanText[] {
  const found: UncleanText[] = [];
  sanitizeBySchema(
    schema,
    value,
    (path, { removed }, text) => {
      if (removed.length > 0)
        found.push({
          path,
          removed: removed.map(({ element, attribute }) =>
            attribute === undefined ? `<${element}>` : `${attribute} on <${element}>`,
          ),
        });
      else if (endsInMarkup(text)) found.push({ path, removed: ['the text from a "<" on'] });
    },
    isStored,
    undefined,
    (path, refused) => void found.push({ path, removed: [], refused }),
  );
  return found;
}
