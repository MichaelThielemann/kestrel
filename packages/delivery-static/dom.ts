import TurndownService from "turndown";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";

/** The part of a DOM node the exports read. */
export interface HtmlNode {
  nodeType: number;
  nodeName: string;
  nodeValue: string | null;
  parentNode: HtmlNode | null;
  firstChild: HtmlNode | null;
  lastChild: HtmlNode | null;
  previousSibling: HtmlNode | null;
  nextSibling: HtmlNode | null;
}

export interface HtmlElement extends HtmlNode {
  innerHTML: string;
  getAttribute(name: string): string | null;
  getElementsByTagName(name: string): ArrayLike<HtmlElement>;
}

interface HtmlDocument {
  createElement(name: string): HtmlElement;
  implementation: { createHTMLDocument(title: string): HtmlDocument };
}

export const ELEMENT = 1;
export const TEXT = 3;

let factory: HtmlDocument | undefined;

function newDocument(): HtmlDocument {
  if (factory === undefined) {
    const service = new TurndownService();
    service.addRule("document", {
      filter: "p",
      replacement: (content, node) => {
        factory = boundaryCast<{ ownerDocument: HtmlDocument }>(node, "dom").ownerDocument;
        return content;
      },
    });
    service.turndown("<p>x</p>");
  }
  if (factory === undefined) throw new Error("delivery/static: turndown gives no document to parse a page with");
  return factory.implementation.createHTMLDocument("");
}

/** `html` parsed as the content of an element named `context`, with the parser turndown brings along. */
export function parsed(html: string, context: string): HtmlElement {
  const root = newDocument().createElement(context);
  root.innerHTML = html;
  return root;
}

/** What turndown takes in place of `root` to read the tree itself, which is used up then, and not a copy of it. */
export function handedOver(root: HtmlElement): TurndownService.Node {
  return boundaryCast<TurndownService.Node>({ nodeType: ELEMENT, cloneNode: () => root }, "dom");
}
