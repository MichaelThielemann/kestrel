import type { HtmlElement } from "./html.ts";

/** The elements neither llms-full.txt nor the search index reads. */
export const REMOVED: ReadonlySet<string> = new Set(
  "script style noscript template iframe canvas svg button form input select textarea".split(" "),
);

const BLOCKS = new Set(
  "address article aside audio blockquote body center dd dir div dl dt fieldset figcaption figure footer frameset h1 h2 h3 h4 h5 h6 header hgroup hr html li main menu nav noframes ol output p pre section table tbody td tfoot th thead tr ul".split(
    " ",
  ),
);
const VOID = new Set("area base br col embed hr img link meta param source track wbr".split(" "));
const NEVER_BLANK = new Set([...VOID, ..."a audio table tbody td tfoot th thead video".split(" ")]);

export type ShownNode = string | ShownElement;

/** An element of a page without what is {@link REMOVED}, with its white space as a browser shows it. */
export interface ShownElement {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: ShownNode[];
  readonly isBlock: boolean;
  /** Its place among the elements beside it, from 0. */
  readonly position: number;
  isLastElement: boolean;
  /** Whether nothing in it shows anything: no text, no image, no link and no table. */
  isBlank: boolean;
  /** Its text in the text of the page. */
  start: number;
  end: number;
}

export interface ShownPage {
  root: ShownElement;
  text: string;
}

function shownElement({ name, attributes }: HtmlElement, position: number): ShownElement {
  return {
    name,
    attributes,
    children: [],
    isBlock: BLOCKS.has(name),
    position,
    isLastElement: true,
    isBlank: !NEVER_BLANK.has(name),
    start: 0,
    end: 0,
  };
}

interface Line {
  last: { children: ShownNode[]; at: number; text: string } | null;
  keepsSpace: boolean;
}

function endLine(line: Line): void {
  const { last } = line;
  if (last?.text.endsWith(" ") === true) last.children[last.at] = last.text.slice(0, -1);
  line.last = null;
  line.keepsSpace = false;
}

function passElement(line: Line, { name, isBlock }: ShownElement): void {
  if (isBlock || name === "br") endLine(line);
  else if (VOID.has(name)) {
    line.last = null;
    line.keepsSpace = true;
  } else if (line.last !== null) line.keepsSpace = false;
}

function collapsed(page: HtmlElement): ShownElement {
  const root = shownElement(page, 0);
  const line: Line = { last: null, keepsSpace: false };
  const open: Array<{
    from: HtmlElement;
    shown: ShownElement;
    at: number;
    lastElement: ShownElement | null;
    isKept: boolean;
  }> = [{ from: page, shown: root, at: 0, lastElement: null, isKept: page.name === "pre" }];
  for (let next = open.at(-1); next !== undefined; next = open.at(-1)) {
    const { shown, isKept } = next;
    const child = next.from.children[next.at];
    next.at += 1;
    if (child === undefined) {
      open.pop();
      if (open.length > 0 && !isKept) passElement(line, shown);
    } else if (typeof child === "string") {
      const single = isKept ? child : child.replace(/[ \t\r\n]+/g, " ");
      const isDoubled =
        !isKept && !line.keepsSpace && single.startsWith(" ") && line.last?.text.endsWith(" ") !== false;
      const text = isDoubled ? single.slice(1) : single;
      if (text === "") continue;
      if (!isKept) line.last = { children: shown.children, at: shown.children.length, text };
      shown.children.push(text);
    } else if (!REMOVED.has(child.name)) {
      const element = shownElement(child, next.lastElement === null ? 0 : next.lastElement.position + 1);
      if (next.lastElement !== null) next.lastElement.isLastElement = false;
      next.lastElement = element;
      shown.children.push(element);
      if (!isKept) passElement(line, element);
      open.push({ from: child, shown: element, at: 0, lastElement: null, isKept: isKept || child.name === "pre" });
    }
  }
  const { last } = line;
  endLine(line);
  if (last?.text === " ") last.children.splice(last.at, 1);
  return root;
}

/** `page` as a browser shows it. */
export function shownPage(page: HtmlElement): ShownPage {
  const root = collapsed(page);
  const parts: string[] = [];
  let length = 0;
  const open = [{ element: root, at: 0 }];
  for (let next = open.at(-1); next !== undefined; next = open.at(-1)) {
    const { element } = next;
    const child = element.children[next.at];
    next.at += 1;
    if (child === undefined) {
      element.end = length;
      open.pop();
      const around = open.at(-1)?.element;
      if (around !== undefined) around.isBlank &&= element.isBlank;
    } else if (typeof child === "string") {
      parts.push(child);
      length += child.length;
      element.isBlank &&= child.trim() === "";
    } else {
      child.start = length;
      open.push({ element: child, at: 0 });
    }
  }
  return { root, text: parts.join("") };
}

/** The text of `root` alone, with `lineBreak` for each `<br>` and between two blocks. */
export function textOf(root: ShownElement, lineBreak: string): string {
  const parts: string[] = [];
  const pending: ShownNode[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (typeof node === "string") {
      parts.push(node);
      continue;
    }
    if (node.name === "br" || (node.isBlock && node !== root && parts.length > 0)) parts.push(lineBreak);
    for (let at = node.children.length - 1; at >= 0; at -= 1) pending.push(node.children[at] ?? "");
  }
  return parts.join("");
}

const ASCII_SPACE = /[ \t\r\n]/;

function asciiAtEnd(space: string): number {
  let from = space.length;
  while (from > 0 && ASCII_SPACE.test(space.charAt(from - 1))) from -= 1;
  return space.length - from;
}

/** The white space at both ends of the text of an element, which stands outside of the delimiters in Markdown. */
export interface Edges {
  readonly before: string;
  readonly after: string;
  /** How many characters of white space were read for it. */
  readonly read: number;
}

/**
 * The {@link Edges} of the child `at` of `around`. What a browser does not show, because a space stands beside the element
 * already, is left out.
 */
export function edgesOf({ text }: ShownPage, around: ShownElement, at: number): Edges {
  const node = around.children[at];
  if (node === undefined || typeof node === "string") return { before: "", after: "", read: 0 };
  const own = text.slice(node.start, node.end);
  const isSpace = own.trim() === "";
  const before = own.slice(0, isSpace ? own.length : own.length - own.trimStart().length);
  const after = isSpace ? "" : own.slice(own.trimEnd().length);
  const hasSpace = (beside: ShownNode | undefined, isBefore: boolean): boolean => {
    if (beside === undefined) return false;
    if (typeof beside === "string") return isBefore ? beside.endsWith(" ") : beside.startsWith(" ");
    return (
      !beside.isBlock && beside.end > beside.start && text.charAt(isBefore ? beside.end - 1 : beside.start) === " "
    );
  };
  return {
    before: hasSpace(around.children[at - 1], true) ? before.replace(/^[ \t\r\n]+/, "") : before,
    after: hasSpace(around.children[at + 1], false) ? after.slice(0, after.length - asciiAtEnd(after)) : after,
    read: before.length + after.length,
  };
}
