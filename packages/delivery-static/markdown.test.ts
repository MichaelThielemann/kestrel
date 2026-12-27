import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { HTML_ALLOWED_TAGS } from "@michaelthielemann/kestrel-contracts/helpers/html-allowlist";
import { contentOf, parseHtml } from "./html.ts";
import { markdownOf, type MarkdownOptions } from "./markdown.ts";
import { MARKDOWN_GROWTH_LIMIT } from "./markdownwriter.ts";
import { htmlGenerator, PAGES } from "./pages.fixture.ts";
import { REMOVED } from "./shown.ts";
import { turndownOf } from "./turndown.fixture.ts";

const parser = new new JSDOM().window.DOMParser();
const PLACES: Record<string, [before: string, after: string]> = {
  table: ["<table><tr><td>", "</td></tr></table>"],
  thead: ["<table><thead><tr><th>", "</th></tr></thead></table>"],
  tbody: ["<table><tbody><tr><td>", "</td></tr></tbody></table>"],
  tfoot: ["<table><tfoot><tr><td>", "</td></tr></tfoot></table>"],
  tr: ["<table><tr><td>a</td></tr><tr><td>", "</td></tr></table>"],
  th: ["<table><tr><th>", "</th><th>b</th></tr></table>"],
  td: ["<table><tr><td>", "</td><td>b</td></tr></table>"],
  caption: ["<table><caption>", "</caption></table>"],
  li: ["<ul><li>", "</li><li>b</li></ul>"],
  dt: ["<dl><dt>", "</dt><dd>b</dd></dl>"],
  dd: ["<dl><dt>a</dt><dd>", "</dd></dl>"],
};
const OPTIONS: MarkdownOptions = { siteUrl: "https://example.org", headingOffset: 3 };
const markdown = (html: string, options = OPTIONS): string | null => markdownOf(parseHtml(html), options);

function cpuOf(work: () => unknown): number {
  const start = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

describe("the Markdown of a page is the one turndown writes", () => {
  it("for delivered pages", () => {
    for (const page of PAGES) {
      const main = parser.parseFromString(page, "text/html").querySelector("main");
      expect(markdownOf(contentOf(parseHtml(page)).content, OPTIONS), page.slice(0, 200)).toBe(
        turndownOf(main?.innerHTML ?? page, OPTIONS),
      );
    }
  });

  it("for every element that cleaning keeps, in a line, around blocks and empty", () => {
    for (const name of HTML_ALLOWED_TAGS.filter((name) => !REMOVED.has(name))) {
      const [start, end] = PLACES[name] ?? [`<${name}>`, `</${name}>`];
      const inner = ["b c", " b ", "", ...(name === "code" ? [] : ["<p>b</p><p>c</p>", "b<br>c"])];
      for (const html of inner.flatMap((text) => [
        `<div>a ${start}${text}${end} d</div>`,
        `a${start}${text}${end}d`,
        `<p>a</p>${start}${text}${end}<p>d</p>`,
      ])) {
        expect(markdown(html), html).toBe(turndownOf(html, OPTIONS));
      }
    }
  });

  it.each([
    [
      "lists in lists",
      '<ul><li>a<ul><li>b</li><li>c<ol start="9"><li>d</li><li>e</li></ol></li></ul></li><li>f</li></ul>',
    ],
    ["lists with paragraphs", "<ol><li><p>a</p><p>b</p><ul><li><p>c</p></li></ul></li><li>d</li></ol>"],
    [
      "a list that starts elsewhere",
      '<ol start="98"><li>a</li><li>b</li><li>c</li></ol><ol start="0"><li>a</li></ol><ol start="-3"><li>a</li></ol>',
    ],
    ["a list with letters", '<ol type="a"><li>a</li><li>b</li></ol>'],
    ["a list with text beside its items", "<ul>x<li>a</li>y<li>b</li></ul>"],
    [
      "a table",
      "<table><caption>T</caption><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td><p>2</p><p>3</p></td></tr></tbody></table>",
    ],
    ["code", "<p>a <code>b</code> <code>`c`</code> <code>``</code> <code> d </code></p>"],
    [
      "blocks of code",
      '<pre><code class="language-ts">const a = "&lt;b&gt;";\n\n  a();\n</code></pre><pre><code>```\nx\n```\n</code></pre><pre>\nno\n  code</pre>',
    ],
    [
      "links",
      '<p><a href="/a">a</a> <a href="#b">b</a> <a href="https://x.example/?a=1&amp;b=2" title="t">c</a><a>d</a> <a href="mailto:a@b.example">e</a> <a href="/f"><strong>f</strong> </a><a href="/g"></a></p>',
    ],
    ["a link around blocks", '<a href="/a"><h3>A</h3><p>b</p></a>'],
    [
      "images",
      '<p><img src="/a.jpg" alt="A [1]"> <img src="//cdn.example/b.png"><img alt="c"></p><figure><img src="/d.png" alt=""><figcaption>D</figcaption></figure>',
    ],
    ["hard line breaks", "<p>a<br>b<br/> c<br><br>d<br></p><ul><li>a<br>b</li></ul><blockquote>a<br>b</blockquote>"],
    ["quotes", "<blockquote><p>a</p><blockquote>b</blockquote><ul><li>c</li></ul></blockquote>"],
    ["white space", "<p> a  <b> b </b> <i>\n c</i>&nbsp;<u> d</u>&nbsp;</p> <p>&nbsp;</p>\n<div> e </div>"],
    ["comments between texts", "<p><!--[-->1. a<!--]--><!---->- b</p>"],
    [
      "characters with a meaning",
      "<p>1. a</p><p>- b</p><p>+ c</p><p># d</p><p>&gt; e</p><p>== f</p><p>~~~ g</p><p>_h_ *i* [j](k) `l` \\ m</p><p>12) n #o - p</p>",
    ],
    ["emphasis", "<p><b>a</b><strong>b</strong><i>c</i><em>d <strong>e</strong></em><b></b><b> </b></p>"],
  ])("for %s", (_what, html) => {
    expect(markdown(html)).toBe(turndownOf(html, OPTIONS));
    expect(markdown(html, {})).toBe(turndownOf(html));
  });

  it("for generated pages", { timeout: 120_000 }, () => {
    for (const html of htmlGenerator({ seed: 7, count: 4000 }))
      if (markdown(html) !== turndownOf(html, OPTIONS)) expect(markdown(html), html).toBe(turndownOf(html, OPTIONS));
  });
});

describe("the Markdown of a page differs from the one turndown writes", () => {
  it.each([
    [
      "leaves no trace of an element it does not read",
      "<p>a <button>x</button> b</p><ul><li><form>y</form></li><li>c</li></ul>",
      "a b\n\n-   c",
      "a  b\n\n-   \n-   c",
    ],
    [
      "writes the text of code without its markup, which would stand in it as signs",
      '<p><code>a <b>b</b> <a href="/c">c</a><br>d</code></p>',
      "`a b c d`",
      "`a **b** [c](https://example.org/c)   d`",
    ],
    ["puts blocks inside of code on one line", "<code><p>a</p><p>b</p></code>", "`a b`", "`   a  b   `"],
    ["keeps the line breaks of a block of code", "<pre><code>a<br>b</code></pre>", "```\na\nb\n```", "```\nab\n```"],
    ["counts from 1 where the start is no number", '<ol start="x"><li>a</li></ol>', "1.  a", "NaN.  a"],
    [
      "starts no line of a quote at a character that only separates lines elsewhere",
      "<blockquote>a\u2028b</blockquote>",
      "> a\u2028b",
      "> a\u2028> b",
    ],
  ])("it %s", (_what, html, own, turndown) => {
    expect(markdown(html)).toBe(own);
    expect(turndownOf(html, OPTIONS)).toBe(turndown);
  });
});

describe("the Markdown of a page", () => {
  it("is left out by the characters it would have beyond the page alone, and no clock is read", () => {
    const lines = (count: number) => `${"<ul><li>".repeat(100)}<pre>${"a\n".repeat(count)}</pre>`;
    const clocks = [
      vi.spyOn(Date, "now"),
      vi.spyOn(performance, "now"),
      vi.spyOn(process, "hrtime"),
      vi.spyOn(process.hrtime, "bigint"),
      vi.spyOn(process, "cpuUsage"),
    ];
    try {
      const fitting = Math.floor(MARKDOWN_GROWTH_LIMIT / 400);
      expect(markdown(lines(fitting - 100))).not.toBeNull();
      expect(markdown(lines(fitting + 100))).toBeNull();
      expect(markdown(`<div>${"<p>a</p>".repeat(200_000)}</div>`)).not.toBeNull();
      expect(markdown(`${"<b>".repeat(999)}${"&nbsp;".repeat(1000)}x`)).not.toBeNull();
      expect(markdown(`${"<b>".repeat(1001)}${"&nbsp;".repeat(1000)}x`)).toBeNull();
      for (const clock of clocks) expect(clock).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("is written in the time its length takes, wherever the elements stand", { timeout: 120_000 }, () => {
    const filled = (part: string, chars = 1024 * 1024) => part.repeat(Math.floor(chars / part.length));
    const flat = Math.max(
      cpuOf(() => markdown(filled("<p>a</p>"))),
      100,
    );
    const shapes = {
      paragraphs: "<div>".repeat(500) + filled("<p>a"),
      "paragraphs far down": "<div>".repeat(60_000) + filled("<p>a"),
      "formatting around blocks": `<p>${'<b class="x">'.repeat(500)}${filled("<div>a</div>")}`,
      "open formatting": filled("<b>a"),
      "spaces in formatting": `<b>${filled("&nbsp; ")}</b>`,
      "spaces after text in formatting": `<b>a${filled("&nbsp; ")}</b>`,
      "spaces before each element": `<pre>${filled(" <b>", 512 * 1024)}${filled(" ", 512 * 1024)}x`,
      "lines in each element": `<pre>${filled("<b>", 512 * 1024)}${filled("\n", 512 * 1024)}x`,
      items: `<ol>${filled("<li>a</li>")}</ol>`,
      "items in lists": "<ul><li>".repeat(240) + filled("<p>a"),
      "lists in lists": `${filled("<ol><li> ", 512 * 1024)}x`,
      quotes: filled("<blockquote>a"),
      "empty elements": "<span>".repeat(490) + filled("<i></i>"),
      "backticks in code": `<code>${Array.from({ length: 1400 }, (_, n) => "`".repeat(n)).join(" ")}</code>`,
      mains: filled("<main>"),
      "end tags": filled("</x>"),
    };
    for (const [name, html] of Object.entries(shapes))
      expect(
        cpuOf(() => markdownOf(contentOf(parseHtml(html)).content, OPTIONS)),
        name,
      ).toBeLessThan(flat * 8);
  });
});
