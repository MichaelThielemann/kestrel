import { Tokenizer } from "htmlparser2";

/** A text, or an element of an {@link HtmlElement}. */
export type HtmlNode = string | HtmlElement;

/** An element of a page that {@link parseHtml} read. */
export interface HtmlElement {
  /** In lower case; empty for the page itself. */
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  /** An empty text stands in place of a comment. */
  readonly children: HtmlNode[];
}

interface OpenElement extends HtmlElement {
  readonly isForeign: boolean;
}

const VOID = new Set("area base basefont br col embed frame hr img input link meta param source track wbr".split(" "));
const FOREIGN = new Set(["svg", "math"]);
const HTML_IN_FOREIGN = new Set(["foreignobject", "desc", "title", "annotation-xml"]);
const KEEPS_LINES = new Set(["pre", "textarea", "listing"]);
const NO_ATTRIBUTES: ReadonlyMap<string, string> = new Map();

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
const ENDS_BEFORE: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [
    {
      opened:
        "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form header hgroup hr listing main menu nav ol p pre search section summary table ul",
      ends: ["p"],
    },
    { opened: HEADINGS.join(" "), ends: ["p", ...HEADINGS] },
    { opened: "li", ends: ["li", "p"] },
    { opened: "dt dd", ends: ["dt", "dd", "p"] },
    { opened: "td th", ends: ["td", "th"] },
    { opened: "tr", ends: ["td", "th", "tr"] },
    { opened: "thead tbody tfoot", ends: ["td", "th", "tr", "thead", "tbody", "tfoot"] },
    { opened: "option", ends: ["option"] },
    { opened: "optgroup", ends: ["option", "optgroup"] },
    { opened: "body", ends: ["head"] },
    { opened: "a", ends: ["a"] },
  ].flatMap(({ opened, ends }) => opened.split(" ").map((name) => [name, new Set(ends)] as const)),
);
const MAY_STAY_OPEN = new Set("dd dt li optgroup option p tbody td tfoot th thead tr".split(" "));

/**
 * The elements of `sent`, a page or a part of one, in the time its length takes, however deep they stand inside each other
 * and wherever a formatting element is left open. An element is open until its end tag, the end of an element around it or
 * the start of one that cannot stand in it, such as the next `<li>`; a tag that is cut off at the end is dropped.
 */
export function parseHtml(sent: string): HtmlElement {
  const html = sent.includes("\r") ? sent.replace(/\r\n?/g, "\n") : sent;
  const root: OpenElement = { name: "", attributes: NO_ATTRIBUTES, children: [], isForeign: false };
  const open = [root];
  const openOf = new Map<string, number>();
  let around = root;
  let name = "";
  let attributes = new Map<string, string>();
  let attribute = "";
  let value = "";

  const text = (part: string): void => {
    const { children } = around;
    const last = children.at(-1);
    if (last === undefined && part.startsWith("\n") && KEEPS_LINES.has(around.name)) children.push(part.slice(1));
    else if (typeof last === "string") children[children.length - 1] = last + part;
    else children.push(part);
  };
  const close = (): void => {
    const closed = open.pop();
    around = open.at(-1) ?? root;
    if (closed !== undefined) openOf.set(closed.name, (openOf.get(closed.name) ?? 1) - 1);
  };
  const endBefore = (ends: ReadonlySet<string> | undefined): void => {
    if (ends === undefined) return;
    let left = open.length;
    for (let at = left - 1; at > 0; at -= 1) {
      const above = open[at]?.name ?? "";
      if (ends.has(above)) left = at;
      else if (!MAY_STAY_OPEN.has(above)) break;
    }
    while (open.length > left) close();
  };
  const add = (isClosed: boolean): void => {
    if (!around.isForeign) endBefore(ENDS_BEFORE.get(name));
    const isForeign = FOREIGN.has(name) || (around.isForeign && !HTML_IN_FOREIGN.has(name));
    const element: OpenElement = {
      name,
      attributes: attributes.size === 0 ? NO_ATTRIBUTES : attributes,
      children: [],
      isForeign,
    };
    around.children.push(element);
    if (isClosed || (!isForeign && VOID.has(name))) return;
    open.push(element);
    openOf.set(name, (openOf.get(name) ?? 0) + 1);
    around = element;
  };
  const start = (tag: string): void => {
    name = tag === "image" && !around.isForeign ? "img" : tag;
    attributes = new Map();
  };

  const tokenizer = new Tokenizer(
    {},
    {
      onopentagname: (from, to) => start(html.slice(from, to).toLowerCase()),
      onattribname(from, to) {
        attribute = html.slice(from, to).toLowerCase();
        value = "";
      },
      onattribdata: (from, to) => void (value += html.slice(from, to)),
      onattribentity: (codepoint) => void (value += String.fromCodePoint(codepoint)),
      onattribend() {
        if (!attributes.has(attribute)) attributes.set(attribute, value);
      },
      onopentagend: () => add(false),
      onselfclosingtag: () => add(around.isForeign || FOREIGN.has(name)),
      onclosetag(from, to) {
        const tag = html.slice(from, to).toLowerCase();
        if ((openOf.get(tag) ?? 0) > 0) {
          while (around.name !== tag) close();
          close();
        } else if (tag === "br" || tag === "p") {
          start(tag);
          add(true);
        }
      },
      ontext: (from, to) => text(html.slice(from, to)),
      ontextentity: (codepoint) => text(String.fromCodePoint(codepoint)),
      oncdata(from, to, offset) {
        if (around.isForeign) text(html.slice(from, to - offset));
      },
      isInForeignContext: () => around.isForeign,
      oncomment: () => void around.children.push(""),
      ondeclaration: () => undefined,
      onprocessinginstruction: () => undefined,
      onend: () => undefined,
    },
  );
  tokenizer.write(html);
  tokenizer.end();
  return root;
}

/** Puts the children of an element on a stack, so that the first one is taken first. */
export function pushChildren(pending: HtmlNode[], { children }: HtmlElement): void {
  for (let at = children.length - 1; at >= 0; at -= 1) pending.push(children[at] ?? "");
}

/** The elements of `page` in its order, without what stands in a `<template>`. */
export function* elementsIn(page: HtmlElement): Generator<HtmlElement> {
  const pending: HtmlNode[] = [page];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (typeof node === "string") continue;
    if (node !== page) yield node;
    if (node.name !== "template") pushChildren(pending, node);
  }
}

/**
 * What a page is about: its `<main>`, or without one its `<body>`, or all of a part of a page. Further `<main>` elements
 * beside the first one belong to it.
 */
export function contentOf(page: HtmlElement): { content: HtmlElement; hasMain: boolean } {
  const mains: HtmlElement[] = [];
  let body: HtmlElement | undefined;
  const pending: HtmlNode[] = [page];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (typeof node === "string" || node.name === "template") continue;
    if (node.name === "main") mains.push(node);
    else {
      if (node.name === "body") body ??= node;
      pushChildren(pending, node);
    }
  }
  const [main] = mains;
  if (main === undefined) return { content: body ?? page, hasMain: false };
  return {
    content: mains.length === 1 ? main : { name: "", attributes: NO_ATTRIBUTES, children: mains },
    hasMain: true,
  };
}
