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
 * everything from there on. `opens` lists the elements a parser opens in a text, `opened` is how many it opened in `text`.
 */
export function cutOffElement(text: string, opened: number, opens: (text: string) => readonly string[]): string | undefined {
  if ((text.match(TAG_START)?.length ?? 0) <= opened) return undefined;
  return opens(text + ENDS_ANY_TAG)[opened];
}
