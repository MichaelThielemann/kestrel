import { failure, type KestrelError } from "../errors.ts";

/**
 * How many elements of a text or an SVG file may stand inside each other. A parser keeps the open elements in a list and
 * moves or searches all of it for each tag, so its time grows with the length times the depth: 1 MiB of `<b>` took about
 * 20 seconds. At this depth the worst text costs less than twice what a flat one of its length does.
 */
export const MARKUP_DEPTH_LIMIT = 512;

/**
 * How many `<iframe>` elements the texts of one field may have, together with the pieces of text directly in them.
 * `sanitize-html` cleans each piece in one it takes out on its own and looks through the open elements for it, and inside
 * `<svg>` each `<` is a piece: 1 MiB of them below 500 elements took a minute.
 */
export const MARKUP_FRAME_LIMIT = 1000;

/**
 * How many elements of formatting, such as `<b>` or a link, may be open at the starts of the blocks in the texts of one
 * field, added up over all these blocks. A browser builds formatting that a paragraph ends inside of again in each block
 * after it: 72 KiB became 4 million elements, which stopped the tab for half a minute. Below this number it builds at most
 * 40,000 of them.
 */
export const MARKUP_FORMATTING_LIMIT = 20_000;

/** The values `details.reason` takes for a text or a file that is not read to its end, with the situation each one stands for. */
export const MARKUP_REASONS = {
  "markup-too-deep": "a text or a file has more elements inside each other than are read",
  "frames-too-complex": "the texts of a field have more iframe elements, and pieces of text in them, than are read",
  "formatting-too-complex":
    "the texts of a field have formatting, such as bold or a link, around more paragraphs and other blocks than are read",
} as const;

export type MarkupReason = keyof typeof MARKUP_REASONS;

const FOUND: Record<MarkupReason, string> = {
  "markup-too-deep": `has more than ${MARKUP_DEPTH_LIMIT} elements inside each other`,
  "frames-too-complex": `brings the field over ${MARKUP_FRAME_LIMIT} iframe elements and pieces of text in them`,
  "formatting-too-complex": `brings the formatting open at the starts of the blocks of the field, added up, over ${MARKUP_FORMATTING_LIMIT} elements`,
};

const LIMITS: Record<MarkupReason, number> = {
  "markup-too-deep": MARKUP_DEPTH_LIMIT,
  "frames-too-complex": MARKUP_FRAME_LIMIT,
  "formatting-too-complex": MARKUP_FORMATTING_LIMIT,
};

const EFFECTS: Record<MarkupReason, string> = {
  "markup-too-deep": "reading it could keep the server busy",
  "frames-too-complex": "reading them could keep the server busy",
  "formatting-too-complex": "a browser builds it again for each block, which could stop the page",
};

/** Thrown while a text or a file is read that is over {@link MARKUP_DEPTH_LIMIT}, {@link MARKUP_FRAME_LIMIT} or {@link MARKUP_FORMATTING_LIMIT}. */
export class MarkupRefused extends Error {
  readonly reason: MarkupReason;
  /** The JSON Pointer to the text inside the value that was read, empty for the value itself. */
  readonly path: string;
  /** The language the value was read in, where it is known. */
  readonly locale: string | undefined;

  constructor(reason: MarkupReason, path = "", locale?: string) {
    super(FOUND[reason]);
    this.name = "MarkupRefused";
    this.reason = reason;
    this.path = path;
    this.locale = locale;
  }

  /** The same for a value that holds the one that was read at `pointer`, read in the language `locale`. */
  within(pointer: string, locale = this.locale): MarkupRefused {
    return new MarkupRefused(this.reason, pointer + this.path, locale);
  }
}

/** Counts the elements a parser has open. */
export interface NestingGuard {
  /** It opened one. Throws {@link MarkupRefused} for the first one below {@link MARKUP_DEPTH_LIMIT}. */
  onOpenTag: (name: string) => void;
  /**
   * It closed one. Counts only for the element that was opened last: `sanitize-html` also reports the end of a tag that is
   * cut off at the end of an `<iframe>`, although it never reported its start.
   */
  onCloseTag: (name: string) => void;
}

function openElements(): NestingGuard & { last: () => string | undefined } {
  const open: string[] = [];
  return {
    last: () => open.at(-1),
    onOpenTag(name) {
      if (open.push(name) > MARKUP_DEPTH_LIMIT) throw new MarkupRefused("markup-too-deep");
    },
    onCloseTag(name) {
      if (open.at(-1) === name) open.pop();
    },
  };
}

/** A {@link NestingGuard} for reading one text once, with the names `sanitize-html` gives these options. */
export function nestingGuard(): NestingGuard {
  const { onOpenTag, onCloseTag } = openElements();
  return { onOpenTag, onCloseTag };
}

/** What the texts of one field were found to have so far. */
export interface CleaningCount {
  /** The `<iframe>` elements and the pieces of text directly in them. */
  frames: number;
  /**
   * The elements of formatting open at the starts of blocks, added up as a browser goes on with them: one that ends with its
   * block goes on after it, and so does one whose end tag stands inside an element that began after it, such as a table cell.
   * There is one link at a time, and of elements that are alike three count.
   */
  formatting: number;
}

/** Adds `elements` of formatting open at the start of a block to `read`. Throws {@link MarkupRefused} for the first one above {@link MARKUP_FORMATTING_LIMIT}. */
export function countFormatting(read: CleaningCount, elements: number): void {
  read.formatting += elements;
  if (elements > 0 && read.formatting > MARKUP_FORMATTING_LIMIT) throw new MarkupRefused("formatting-too-complex");
}

const FORMATTING: ReadonlySet<string> = new Set([
  "b",
  "big",
  "code",
  "em",
  "font",
  "i",
  "nobr",
  "s",
  "small",
  "strike",
  "strong",
  "tt",
  "u",
]);
const WITHIN_A_LINE: ReadonlySet<string> = new Set(["br", "img", "mark", "span", "sub", "sup", "wbr"]);
const MOST_ALIKE = 3;

interface Formatting {
  opened: (name: string, attributes: Readonly<Record<string, string>>) => void;
  closed: (name: string, isImplied: boolean) => void;
  keepAll: () => void;
  open: () => number;
}

function goingOn(): Formatting {
  const alike = new Map<string, number>();
  const keys: (string | undefined)[] = [];
  let count = 0;
  let isLinked = false;
  let staysLinked = false;
  return {
    open: () => count + (isLinked || staysLinked ? 1 : 0),
    keepAll() {
      keys.fill(undefined);
      staysLinked ||= isLinked;
    },
    opened(name, attributes) {
      if (name === "a") isLinked = true;
      if (!FORMATTING.has(name)) return;
      const key = `${name} ${JSON.stringify(attributes)}`;
      const known = alike.get(key) ?? 0;
      keys.push(key);
      alike.set(key, known + 1);
      if (known < MOST_ALIKE) count += 1;
    },
    closed(name, isImplied) {
      if (name === "a" && !isImplied) isLinked = false;
      const key = FORMATTING.has(name) ? keys.pop() : undefined;
      if (key === undefined || isImplied) return;
      const known = alike.get(key) ?? 1;
      alike.set(key, known - 1);
      if (known <= MOST_ALIKE) count -= 1;
    },
  };
}

/** A {@link NestingGuard} for cleaning one text once with `sanitize-html`, where `<iframe>` is taken out. Its options get what the parser of `sanitize-html`, `htmlparser2`, gives its own. */
export interface CleaningGuard {
  /** It opened one. Throws {@link MarkupRefused} for the first one below {@link MARKUP_DEPTH_LIMIT}, and at the start of a block for formatting above {@link MARKUP_FORMATTING_LIMIT}. */
  onOpenTag: (name: string, attributes: Readonly<Record<string, string>>) => void;
  /** It closed one, as {@link NestingGuard} says; `isImplied` where the text has no end tag for it. */
  onCloseTag: (name: string, isImplied: boolean) => void;
  /** Leaves `text` as it is. Throws {@link MarkupRefused} for the first one above {@link MARKUP_FRAME_LIMIT}, as `onOpenTag` does. */
  textFilter: (text: string) => string;
}

/** An unused {@link CleaningGuard}, which adds to `read`: with the same one for all texts of a field the limits on their number hold for them together. */
export function cleaningGuard(read: CleaningCount = { frames: 0, formatting: 0 }): CleaningGuard {
  const elements = openElements();
  const formatting = goingOn();
  let endedInside = false;
  const count = (): void => {
    read.frames += 1;
    if (read.frames > MARKUP_FRAME_LIMIT) throw new MarkupRefused("frames-too-complex");
  };
  return {
    onOpenTag(name, attributes) {
      elements.onOpenTag(name);
      endedInside = false;
      if (name === "iframe") count();
      if (name !== "a" && !FORMATTING.has(name) && !WITHIN_A_LINE.has(name)) countFormatting(read, formatting.open());
      formatting.opened(name, attributes);
    },
    onCloseTag(name, isImplied) {
      if (elements.last() === name) {
        const isFormatting = name === "a" || FORMATTING.has(name);
        if (isImplied && !isFormatting && !WITHIN_A_LINE.has(name)) endedInside = true;
        else if (!isImplied) {
          if (isFormatting && endedInside) formatting.keepAll();
          endedInside = false;
        }
        formatting.closed(name, isImplied);
      }
      elements.onCloseTag(name);
    },
    textFilter(text) {
      if (elements.last() === "iframe") count();
      return text;
    },
  };
}

/** What an editor can do about a text in HTML that is refused, for the `hint` of the failure. */
export const MARKUP_FIXES: Readonly<Record<MarkupReason, string>> = {
  "markup-too-deep": "paste the text without its formatting, or take out elements that only wrap others",
  "frames-too-complex": "take out the iframe elements, which cleaning takes out as well",
  "formatting-too-complex": "take out the formatting around the paragraphs and set it inside each one",
};

/**
 * The refusal of {@link MarkupRefused} markup, with `effect` as the start of its message, such as "the HTML at /body was
 * not stored": `details` has the `reason`, the `field` of the body or the form, the `path` to the text or the file, the `locale` where one is given, the
 * `limit`, and with `markup-too-deep` as `depth` the first level that was not read any more.
 */
export function markupFailure(
  effect: string,
  reason: MarkupReason,
  place: { field: string; path: string; locale?: string },
  hint?: string,
): KestrelError<"VALIDATION"> {
  return failure("VALIDATION", `${effect}, because it ${FOUND[reason]}, and ${EFFECTS[reason]}`, {
    details: {
      reason,
      ...place,
      ...(reason === "markup-too-deep" ? { depth: MARKUP_DEPTH_LIMIT + 1 } : {}),
      limit: LIMITS[reason],
    },
    ...(hint === undefined ? {} : { hint }),
  });
}

/**
 * The refusal by `source` of a document with a text in HTML that the rule of a field cannot read, as `documentGaps` and
 * `incompleteIn` of `./completeness.ts` throw it. `effect` says what the text does, such as "keeps pages/a from standing live".
 */
export function unjudgedFailure(
  source: string,
  { reason, path, locale }: MarkupRefused,
  effect: string,
  hint?: string,
): KestrelError<"VALIDATION"> {
  const field = (path.split("/")[1] ?? "").replaceAll("~1", "/").replaceAll("~0", "~");
  return markupFailure(
    `${source}: the HTML at ${path}${locale === undefined ? "" : ` (${locale})`} ${effect}`,
    reason,
    { field, path, ...(locale === undefined ? {} : { locale }) },
    hint,
  );
}

/** How many elements and attributes {@link MarkupLoss} names. */
export const MARKUP_LIMIT = 16;

/** The length of a name in {@link MarkupLoss}; a longer one is cut. */
export const MARKUP_NAME_LENGTH = 64;

/** Elements of one name or, with `attribute`, attributes of one name on elements of one name. */
export interface MarkupPart {
  element: string;
  attribute?: string;
  /** How many there are. */
  count: number;
}

/** What cleaning took out of a text or a file: names and numbers, never what they held. */
export interface MarkupLoss {
  /** The first {@link MARKUP_LIMIT} in the order they stand. A name holds ASCII letters, digits, `:`, `.`, `_` and `-`, and `?` in place of any other character. */
  removed: MarkupPart[];
  /** How many elements and attributes were taken out, also those `removed` leaves out. */
  total: number;
}

const OTHER_CHARACTERS = /[^A-Za-z0-9:._-]/g;

const nameOf = (sent: string): string => sent.slice(0, MARKUP_NAME_LENGTH).replace(OTHER_CHARACTERS, "?");

/** `parts` as a {@link MarkupLoss}: a name comes from what was sent, so it is bounded here, and parts of the same name count as one. */
export function markupLoss(parts: Iterable<MarkupPart>): MarkupLoss {
  const named = new Map<string, MarkupPart>();
  let total = 0;
  for (const { element, attribute, count } of parts) {
    total += count;
    const part: MarkupPart = {
      element: nameOf(element),
      ...(attribute === undefined ? {} : { attribute: nameOf(attribute) }),
      count,
    };
    const key = `${part.element} ${part.attribute ?? ""}`;
    const known = named.get(key);
    if (known !== undefined) named.set(key, { ...known, count: known.count + count });
    else if (named.size < MARKUP_LIMIT) named.set(key, part);
  }
  return { removed: [...named.values()], total };
}

/** Both losses of one text as one. */
export function mergedMarkupLoss(first: MarkupLoss, second: MarkupLoss): MarkupLoss {
  return { removed: markupLoss([...first.removed, ...second.removed]).removed, total: first.total + second.total };
}

/** Adds up what a sanitizer takes out while it reads a text once. */
export interface MarkupTally {
  /** The sanitizer has read the start tag of an element. */
  opened: (element: string) => void;
  /**
   * It keeps the element it opened last, which came with the attributes `names`. The ones `stored` lacks are lost; it is
   * looked at when the next element is opened, since a sanitizer goes on dropping attributes from it until then.
   */
  kept: (element: string, names: readonly string[], stored: Readonly<Record<string, unknown>>) => void;
  /** The elements that were opened and not kept, and the lost attributes of those that were, in the order the elements were first opened. */
  parts: () => MarkupPart[];
}

/** An empty {@link MarkupTally}. */
export function tallyMarkup(): MarkupTally {
  const elements = new Map<string, { lost: number; attributes: Map<string, number> }>();
  let last:
    | { attributes: Map<string, number>; names: readonly string[]; stored: Readonly<Record<string, unknown>> }
    | undefined;
  const settle = (): void => {
    for (const name of last?.names ?? [])
      if (!Object.hasOwn(last?.stored ?? {}, name)) last?.attributes.set(name, (last.attributes.get(name) ?? 0) + 1);
    last = undefined;
  };
  return {
    opened(name) {
      settle();
      const element = elements.get(name);
      if (element === undefined) elements.set(name, { lost: 1, attributes: new Map() });
      else element.lost += 1;
    },
    kept(name, names, stored) {
      const element = elements.get(name);
      if (element === undefined) return;
      element.lost -= 1;
      last = { attributes: element.attributes, names, stored };
    },
    parts() {
      settle();
      return [...elements].flatMap(([element, { lost, attributes }]) => [
        ...(lost > 0 ? [{ element, count: lost }] : []),
        ...[...attributes].map(([attribute, count]) => ({ element, attribute, count })),
      ]);
    },
  };
}

const TAG_START = /<[a-z]/gi;
const ENDS_ANY_TAG = `>">'>`;
const FOUND_CUT_OFF = new Error("the element that is cut off");

/**
 * The element whose start tag is cut off at the end of `text`, such as `a` in `<a href="/x>link</a>`: a parser drops
 * everything from there on. `opened` is how many elements it opened in `text`. `read` reads a text as `text` was read, with
 * every option that decides which elements open, and is stopped with a thrown error at the one that is cut off, so it never
 * has more open than it had in `text`, and that one.
 */
export function cutOffElement(
  text: string,
  opened: number,
  read: (text: string, onOpenTag: (name: string) => void) => unknown,
): string | undefined {
  if ((text.match(TAG_START)?.length ?? 0) <= opened) return undefined;
  let left = opened;
  let element: string | undefined;
  try {
    read(text + ENDS_ANY_TAG, (name) => {
      if (left === 0) {
        element = name;
        throw FOUND_CUT_OFF;
      }
      left -= 1;
    });
  } catch (thrown) {
    if (thrown !== FOUND_CUT_OFF) throw thrown;
  }
  return element;
}
