import { failure, type KestrelError } from "../errors.ts";

/**
 * How many elements of a text or an SVG file may stand inside each other. A parser keeps the open elements in a list and
 * moves or searches all of it for each tag, so its time grows with the length times the depth: 1 MiB of `<b>` took about
 * 20 seconds. At this depth the worst text costs less than twice what a flat one of its length does.
 */
export const MARKUP_DEPTH_LIMIT = 512;

/** The value `details.reason` takes for a text or a file over {@link MARKUP_DEPTH_LIMIT}, with the situation it stands for. */
export const MARKUP_REASONS = {
  "markup-too-deep": "a text or a file has more elements inside each other than are read",
} as const;

export type MarkupReason = keyof typeof MARKUP_REASONS;

/** Thrown while a text or a file is read whose elements stand deeper inside each other than {@link MARKUP_DEPTH_LIMIT}. */
export class MarkupTooDeep extends Error {
  /** The JSON Pointer to the text inside the value that was read, empty for the value itself. */
  readonly path: string;

  constructor(path = "") {
    super(`has more than ${MARKUP_DEPTH_LIMIT} elements inside each other`);
    this.name = "MarkupTooDeep";
    this.path = path;
  }
}

/** Counts the elements a parser has open. */
export interface NestingGuard {
  /** It opened one. Throws {@link MarkupTooDeep} for the first one below {@link MARKUP_DEPTH_LIMIT}. */
  onOpenTag: (name: string) => void;
  /**
   * It closed one. Counts only for the element that was opened last: `sanitize-html` also reports the end of a tag that is
   * cut off at the end of an `<iframe>`, although it never reported its start.
   */
  onCloseTag: (name: string) => void;
}

/** A {@link NestingGuard} for reading one text once, with the names `sanitize-html` gives these options. */
export function nestingGuard(): NestingGuard {
  const open: string[] = [];
  return {
    onOpenTag(name) {
      if (open.push(name) > MARKUP_DEPTH_LIMIT) throw new MarkupTooDeep();
    },
    onCloseTag(name) {
      if (open.at(-1) === name) open.pop();
    },
  };
}

/**
 * The refusal of {@link MarkupTooDeep} markup, with `effect` as the start of its message, such as "the HTML at /body was
 * not stored": `details` has `reason` `markup-too-deep`, the `field` of the body or the form, the `path` to the text or the
 * file, the `limit`, and as `depth` the first level that was not read any more.
 */
export function tooDeepFailure(effect: string, place: { field: string; path: string }, hint?: string): KestrelError<"VALIDATION"> {
  return failure("VALIDATION", `${effect}, because more than ${MARKUP_DEPTH_LIMIT} of its elements stand inside each other, and reading it could keep the server busy`, {
    details: { reason: "markup-too-deep" satisfies MarkupReason, ...place, depth: MARKUP_DEPTH_LIMIT + 1, limit: MARKUP_DEPTH_LIMIT },
    ...(hint === undefined ? {} : { hint }),
  });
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
    const part: MarkupPart = { element: nameOf(element), ...(attribute === undefined ? {} : { attribute: nameOf(attribute) }), count };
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
  let last: { attributes: Map<string, number>; names: readonly string[]; stored: Readonly<Record<string, unknown>> } | undefined;
  const settle = (): void => {
    for (const name of last?.names ?? []) if (!Object.hasOwn(last?.stored ?? {}, name)) last?.attributes.set(name, (last.attributes.get(name) ?? 0) + 1);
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
      return [...elements].flatMap(([element, { lost, attributes }]) => [...(lost > 0 ? [{ element, count: lost }] : []), ...[...attributes].map(([attribute, count]) => ({ element, attribute, count }))]);
    },
  };
}

const TAG_START = /<[a-z]/gi;
const ENDS_ANY_TAG = `>">'>`;

/**
 * The element whose start tag is cut off at the end of `text`, such as `a` in `<a href="/x>link</a>`: a parser drops
 * everything from there on. `opened` is how many elements it opened in `text`. `read` reads a text as `text` was read, with
 * every option that decides which elements open, and is stopped with a thrown error at the one that is cut off, so it never
 * has more open than it had in `text`, and that one.
 */
export function cutOffElement(text: string, opened: number, read: (text: string, onOpenTag: (name: string) => void) => unknown): string | undefined {
  if ((text.match(TAG_START)?.length ?? 0) <= opened) return undefined;
  const found = new Error("the element that is cut off");
  let left = opened;
  let element: string | undefined;
  try {
    read(text + ENDS_ANY_TAG, (name) => {
      if (left === 0) {
        element = name;
        throw found;
      }
      left -= 1;
    });
  } catch (thrown) {
    if (thrown !== found) throw thrown;
  }
  return element;
}
