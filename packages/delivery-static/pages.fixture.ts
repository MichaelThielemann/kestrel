/** Pages as different renderers deliver them. */
export const PAGES: readonly string[] = [
  `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><title>Preise &amp; Zeiten – Beispiel</title><link rel="stylesheet" href="/a.css"><style>main > p { margin: 0 }</style></head>
<body><main><h1>Preise &amp; Zeiten</h1><pre>{
  "title": "Preise &amp; Zeiten",
  "body": "&lt;p&gt;Ab 1. März&lt;/p&gt;"
}</pre></main></body>
</html>
`,
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Team</title><script type="module" src="/_app/entry.js"></script></head><body><div id="app"><!--[--><header class="top"><a href="/" aria-label="Home"><svg viewBox="0 0 8 8"><title>Logo</title><path d="M0 0h8v8z"/></svg></a><nav><ul><!--[--><li><a href="/team">Team</a></li><li><a href="/news">News</a></li><!--]--></ul></nav></header><main id="content"><!--[--><!----><section class="hero"><h1>Our <em>small</em> team</h1><p>We are 3 people.<br>Say hello: <a href="mailto:hello@example.org">hello@example.org</a></p><!----></section><section><h2>People</h2><ul class="cards"><!--[--><li id="team-a"><img src="/media/a.webp" alt="Portrait of A" width="320" height="320" loading="lazy"><h3>A. Example</h3><p>Design</p></li><li id="team-b"><img src="/media/b.webp" alt="" width="320"><h3>B. Example</h3><p>Code &amp; <strong>operations</strong></p></li><!--]--></ul></section><!--]--></main><footer><p>© Example</p></footer><!--]--></div><script>window.__STATE__={"a":"<main>no</main>"}</script></body></html>`,
  `<html><head><title>Notes</title></head><body><main><article>
  <h1>Release notes</h1>
  <p>Install it with <code>npm install example</code>, then call <code>run(\`a\`)</code>:</p>
  <pre><code class="language-ts">const list = [1, 2];

for (const one of list) {
  run(one &lt; 2);
}
</code></pre>
  <h2 id="changes">Changes</h2>
  <ol>
    <li>First
      <ul>
        <li>Inner <a href="/docs#inner">one</a></li>
        <li>Inner two</li>
      </ul>
    </li>
    <li><p>Second</p><p>with a paragraph</p></li>
  </ol>
  <blockquote><p>A quote<br>of two lines</p><footer>— Somebody</footer></blockquote>
  <hr>
  <table>
    <caption>Limits</caption>
    <thead><tr><th>Name</th><th>Value</th></tr></thead>
    <tbody><tr><td>size</td><td>1&nbsp;MiB</td></tr><tr><td>depth</td><td>512</td></tr></tbody>
  </table>
</article></main></body></html>`,
  "<!doctype html><meta charset=utf-8><title>Short</title><h1>Short</h1><p>No main<p>and no end tags<ul><li>one<li>two</ul><dl><dt>Word<dd>Meaning<dt>Other<dd>Sense</dl><table><tr><td>1<td>2<tr><td>3<td>4</table>",
  `<html lang="de"><body><div class="page"><aside><p>Kontakt</p></aside><main><h1>Fragen</h1><details open><summary>Wie lange?</summary><p>Etwa <time datetime="PT2H">2&nbsp;Stunden</time>.</p></details><figure><picture><source srcset="/m/b.avif"><img src="/m/b.jpg" alt="Halle [Nord]"></picture><figcaption>Die Halle, <cite>2026</cite></figcaption></figure><p>1. Tag: * ab 9_00 Uhr * &gt; <a href="https://example.com/karte?x=1&amp;y=(2)" title="Karte" target="_blank">Karte</a> # 3</p><video controls><source src="/m/c.mp4"></video><p hidden>Entwurf</p></main></div></body></html>`,
];

const TEXTS = [
  "Wort",
  "a b",
  "- Strich",
  "+ plus",
  "1. Punkt",
  "12. x",
  "# Raute",
  "#kein",
  "&gt; Zitat",
  "== x",
  "~~~",
  "_u_ *s*",
  "[x](y)",
  "`code`",
  "\\",
  "a_b",
  "&amp;",
  "&lt;b&gt;",
  "ä ö",
  "x&nbsp;y",
  "1.",
  "-",
  "a``b",
];
const SPACES = ["", " ", "\n", "\n  ", "&nbsp;", " &nbsp; ", ""];
const COMMENTS = ["", "", "", "", "<!---->", "<!--[-->"];
const FORMATS = ["em", "strong", "b", "i", "u", "s", "sub", "sup", "small", "mark", "span"];
const CODES = ["a\nb\n", "\n\nx\n\n\n\ny", "```\nx\n````\n", "  a\n\tb &lt;b&gt;", "x", "", " "];

/** `count` parts of pages from elements that stand where they may, the same ones for the same `seed`. */
export function* htmlGenerator({ seed, count }: { seed: number; count: number }): Generator<string> {
  let state = seed;
  const below = (end: number): number => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % end;
  };
  const pick = <T>(from: readonly [T, ...T[]] | readonly T[]): T => {
    const picked = from[below(from.length)];
    if (picked === undefined) throw new Error("nothing to pick from");
    return picked;
  };
  const many = (one: () => string, most: number): string => Array.from({ length: below(most + 1) }, one).join("");
  const attribute = (): string => pick(["", "", ' class="c"', ' id="x"', ' lang="de"']);
  const text = (): string => pick(SPACES) + pick(TEXTS) + pick(SPACES);

  const inline = (depth: number, inLink: boolean): string => {
    const inner = (): string => pick(COMMENTS) + many(() => inline(depth - 1, inLink), 3);
    switch (below(depth <= 0 ? 3 : 14)) {
      case 0:
      case 1:
      case 2:
        return text() + pick(COMMENTS);
      case 3:
        return pick(["<br>", "<br/>", "<br>\n"]);
      case 4:
        return `<img src="${pick(["/a.jpg", "", "https://x.example/b (1).png", "data:image/png;base64,AA"])}"${pick(["", ' alt="Bild [1]"', ' alt=""', ' title="T"'])}>`;
      case 5:
        return inLink
          ? text()
          : `<a${pick([' href="/ziel"', ' href="#a"', ' href="https://x.example/?a=1&amp;b=2" title="t"', "", ' href="mailto:a@b.example"'])}>${many(() => inline(depth - 1, true), 3)}</a>`;
      case 6:
        return `<code>${text()}</code>`;
      case 7:
        return pick(SPACES);
      default: {
        const name = pick(FORMATS);
        return `<${name}${attribute()}>${inner()}</${name}>`;
      }
    }
  };

  const block = (depth: number, inLink = false): string => {
    const line = (): string => many(() => inline(3, inLink), 4);
    const flow = (): string =>
      below(3) > 0 ? line() : many(() => pick(SPACES) + block(depth - 1, inLink), 3) + pick(["", line()]);
    const row = (): string =>
      `<tr>${many(() => {
        const name = pick(["td", "th"]);
        return `<${name}>${flow()}</${name}>${pick(["", "\n"])}`;
      }, 3)}</tr>${pick(["", "\n"])}`;
    if (depth <= 0) return `<p>${line()}</p>`;
    switch (below(17)) {
      case 0:
      case 1:
      case 2:
        return `<p${attribute()}>${line()}</p>`;
      case 3: {
        const level = 1 + below(6);
        return `<h${level}>${line()}</h${level}>`;
      }
      case 4:
      case 5:
      case 6: {
        const list = pick(["ul", "ol"]);
        const start = list === "ol" ? pick(["", ' start="3"', ' start="0"', ' type="a"', ' start="98"']) : "";
        return `<${list}${start}>${many(() => `${pick(["", " ", "\n", "\n  "])}<li>${pick([line, () => line() + block(depth - 1, inLink), flow])()}</li>`, 4)}${pick(["", "\n"])}</${list}>`;
      }
      case 7:
        return `<blockquote>${flow()}</blockquote>`;
      case 8:
        return `<pre><code${pick(["", ' class="language-js"', ' class="hljs language-c++ x"'])}>${pick(CODES)}</code></pre>`;
      case 9:
        return `<pre>${pick(["a\n b", "\na\n\n\nb\n", "x <b> y</b>\n", "  "])}</pre>`;
      case 10:
        return "<hr>";
      case 11:
        return `<div${attribute()}>${flow()}</div>`;
      case 12:
        return `<dl>${many(() => `<dt>${line()}</dt>${pick(["", "\n"])}<dd>${flow()}</dd>`, 2)}</dl>`;
      case 13:
        return `<figure>${pick(['<img src="/f.png" alt="F">', block(depth - 1, inLink)])}<figcaption>${line()}</figcaption></figure>`;
      case 14:
        return `<table>${pick(["", `<caption>${line()}</caption>`])}${pick(["", `<thead>${row()}</thead>`])}<tbody>${many(row, 3)}</tbody></table>`;
      case 15:
        return inLink ? `<p>${line()}</p>` : `<a href="/karte">${many(() => block(depth - 1, true), 3)}</a>`;
      default:
        return `<section>${flow()}</section>`;
    }
  };

  for (let made = 0; made < count; made += 1) yield many(() => pick(SPACES) + block(3), 4);
}
