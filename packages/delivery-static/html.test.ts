import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { contentOf, parseHtml, type HtmlElement } from "./html.ts";
import { htmlGenerator, PAGES } from "./pages.fixture.ts";

type Shape = string | Shape[];

const parser = new new JSDOM().window.DOMParser();
const IMPLIED = new Set(["", "html", "head", "body", "tbody"]);
const DROPS_SPACE = new Set([...IMPLIED, "table", "thead", "tfoot", "tr"]);
const isElement = (node: Node): node is Element => node.nodeType === 1;

function shape(
  name: string,
  attributes: ReadonlyArray<readonly [string, string]>,
  children: readonly Shape[],
): Shape[] {
  const inner: Shape[] = [];
  for (const child of children) {
    const last = inner.at(-1);
    if (typeof child === "string" && typeof last === "string") inner[inner.length - 1] = last + child;
    else if (child !== "") inner.push(child);
  }
  const kept = DROPS_SPACE.has(name)
    ? inner.filter((child) => typeof child !== "string" || child.trim() !== "")
    : inner;
  if (IMPLIED.has(name)) return kept;
  return [
    [[name, ...attributes.map(([key, value]) => `${key}=${value}`)].join(" "), ...(name === "template" ? [] : kept)],
  ];
}

function shapeOf({ name, attributes, children }: HtmlElement): Shape[] {
  return shape(
    name,
    [...attributes],
    children.flatMap((child) => (typeof child === "string" ? [child] : shapeOf(child))),
  );
}

function shapeInBrowser(node: Node): Shape[] {
  if (node.nodeType === 3) return [node.nodeValue ?? ""];
  const attributes = isElement(node)
    ? Array.from(node.attributes, ({ name, value }) => [name.toLowerCase(), value] as const)
    : [];
  return shape(
    isElement(node) ? node.nodeName.toLowerCase() : "",
    attributes,
    node.nodeType === 8 ? [] : Array.from(node.childNodes).flatMap(shapeInBrowser),
  );
}

const own = (html: string): Shape[] => shapeOf(parseHtml(html));
const browser = (html: string): Shape[] => shapeInBrowser(parser.parseFromString(html, "text/html"));

describe("the elements of a page are those a browser reads", () => {
  it("in delivered pages", () => {
    for (const page of PAGES) expect(own(page), page.slice(0, 200)).toEqual(browser(page));
  });

  it("in generated pages", { timeout: 120_000 }, () => {
    for (const html of htmlGenerator({ seed: 11, count: 1500 })) {
      const page = `<!doctype html><html><body><main>${html}</main></body></html>`;
      expect(own(page), page).toEqual(browser(page));
    }
  });

  it.each([
    ["a list without its list", "<p>a<li>b<p>c<li>d</p>e<p>f<dt>g<dd>h<p>i<summary>j</summary>"],
    [
      "end tags left out",
      "<ul><li>a<ul><li>b</ul><li>c</ul><p>a<p>b<div>c</div><dl><dt>a<dd>b<dt>c</dl><select><option>a<option>b<optgroup><option>c</select>",
    ],
    [
      "a table without its end tags",
      "<table><thead><tr><th>a<th>b<tbody><tr><td>c<td><table><tr><td>d</table><tr><td>e</table>f",
    ],
    [
      "attributes",
      `<p CLASS=a class="b" data-x='"' hidden title="a&amp;b &lt;c&gt; &copy;2 &copy=3" id=x/y>a</p><a href=/a?b=1&c=2&lt=3>x</a>`,
    ],
    ["character references", "&lt;p&gt; &amp;amp; &nbsp;| &#8211; &#x2014; &copy; &notit; &unknown; & a&b &#0; &#128;"],
    [
      "elements whose text has no markup",
      "<title>a<b>c</b></title><textarea>\n<p>a</p></textarea><script>if (a<b) '<main>'</script><style>a>b{}</style><iframe><p>a</p></iframe>",
    ],
    ["comments and what is none", "a<!-- <p>b</p> -->c<!-->d<!--->e<!doctype html>f<?php g ?>h</ i>j<!x>k"],
    [
      "drawings",
      "<svg><title>a</title><g/><path d='M0'/><foreignObject><p>b</p><div>c</div></foreignObject><![CDATA[<d>]]></svg><math><mi>x</mi></math><p>e",
    ],
    ["elements without an end", "a<br>b<br/>c</br>d<img src=x>e<image src=y>f<hr>g<wbr>h<input>i</p>j<div/>k"],
    ["line breaks", "<pre>\n\na\r\nb\rc</pre><pre>\r\nd</pre><p>\ne</p>"],
    ["a tag that is cut off", "<p>a<b class='x"],
    ["nested links and headings", "<a href=a>x<a href=b>y</a><h1>a<h2>b</h2>"],
  ])("with %s", (_what, html) => {
    expect(own(html)).toEqual(browser(html));
  });
});

describe("the elements of a malformed page differ from those a browser reads", () => {
  it.each([
    [
      "ends no paragraph around a formatting element that was left open",
      "<div><p><b>a<p>b</div>c",
      [["div", ["p", ["b", "a", ["p", "b"]]]], "c"],
      [
        ["div", ["p", ["b", "a"]], ["p", ["b", "b"]]],
        ["b", "c"],
      ],
    ],
    [
      "ends the blocks inside of a formatting element with it",
      "<b><p>a</b>b</p>",
      [["b", ["p", "a"]], "b", ["p"]],
      [["b"], ["p", ["b", "a"], "b"]],
    ],
    [
      "leaves what cannot stand in a table where it was sent",
      "<table>a<tr><td>b</td></tr></table>",
      [["table", "a", ["tr", ["td", "b"]]]],
      ["a", ["table", ["tr", ["td", "b"]]]],
    ],
    [
      "keeps what stands in a <noscript> before the body in it",
      "<title>a</title><noscript><p>b</p></noscript>c",
      [["title", "a"], ["noscript", ["p", "b"]], "c"],
      [["title", "a"], ["noscript"], ["p", "b"], "c"],
    ],
    [
      "ends a form at its own end tag when another one stands in it",
      "<form><table><tr><td><form>a</form></td></tr></table></form><p>b</p>",
      [
        ["form", ["table", ["tr", ["td", ["form", "a"]]]]],
        ["p", "b"],
      ],
      [["form", ["table", ["tr", ["td", "a"]]], ["p", "b"]]],
    ],
    ["reads a row and a cell without a table", "<tr><td>a</td></tr>", [["tr", ["td", "a"]]], ["a"]],
  ])("it %s", (_what, html, ownShapes, browserShapes) => {
    expect(own(html)).toEqual(ownShapes);
    expect(browser(html)).toEqual(browserShapes);
  });

  it("a <main> ends with a formatting element around it", () => {
    const page = parseHtml("<b><main>a</b>b</main>");
    expect(contentOf(page).content.children).toEqual(["a"]);
    expect(parser.parseFromString("<b><main>a</b>b</main>", "text/html").querySelector("main")?.textContent).toBe("ab");
  });
});

describe("what a page is about", () => {
  const about = (html: string) => {
    const { content, hasMain } = contentOf(parseHtml(html));
    return [content.name, shapeOf(content).flat(9).join("|"), hasMain];
  };

  it("is its <main>, with one inside it and one beside it", () => {
    expect(about('<body><nav>x</nav><main class="a"><p>1</p><main>2</main></main><footer/></body>')).toEqual([
      "main",
      "main class=a|p|1|main|2",
      true,
    ]);
    expect(about("<main>1</main><p>x</p><main>2</main>")).toEqual(["", "main|1|main|2", true]);
  });

  it("is its <body> without one, and all of a part of a page", () => {
    expect(about("<html><head><title>x</title></head><body><p>a</p></body></html>")).toEqual(["body", "p|a", false]);
    expect(about("<p>a</p><template><main>x</main></template>")).toEqual(["", "p|a|template", false]);
  });
});
