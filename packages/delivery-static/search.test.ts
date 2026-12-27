import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cutAtWord,
  searchContentOf,
  searchEntryOf,
  searchFileName,
  searchIndexPieces,
  searchLinePieces,
  searchPageOf,
  type SearchText,
} from "./search.ts";
import type { SearchCollection } from "./search-format.ts";

const fixture = readFileSync(new URL("./__fixtures__/search/de.json", import.meta.url), "utf8");

const readPage = (html: string): SearchText | null => searchPageOf(html, []).content;

function searchTextOf(html: string): SearchText {
  const read = readPage(html);
  if (read === null) throw new Error("the page keeps itself out of a search");
  return read;
}

const page = (main: string): string =>
  `<!doctype html><html lang="de"><head><title>Titel im Kopf</title></head><body><header><nav><a href="/">Menü</a></nav></header><main id="inhalt">${main}</main><footer>Impressum</footer></body></html>`;

const PAGES: Array<{ url: string; title: string; description?: string; html: string }> = [
  {
    url: "/",
    title: "Startseite",
    description: "Alles über die\n Gemeinde Musterbach",
    html: page(
      `<h1>Startseite</h1><p>Willkommen in <strong>Muster</strong>bach.</p><section><h2>Aktuelles</h2><p>Das Bürger&shy;büro ist am 3.&nbsp;Oktober geschlossen.</p></section><section data-kestrel-search="off"><h2>Neueste Meldungen</h2><p>Teaser einer anderen Seite</p></section><h2>Häufig gesucht</h2><p>Anträge, Termine und<br>Öffnungszeiten auf einen Blick.</p>`,
    ),
  },
  {
    url: "/bauen/baugenehmigung",
    title: "Baugenehmigung beantragen",
    description: "So stellen Sie einen Bauantrag",
    html: page(
      `<nav aria-label="Brotkrumen"><h2>Sie sind hier</h2><a href="/bauen">Bauen</a></nav><h1>Bau&shy;genehmigung</h1><p>Für einen Neubau brauchen Sie eine Baugenehmigung. Der Antrag geht an das <a href="/amt">Bauordnungsamt</a>.</p><h2>Unterlagen</h2><ul><li>Lageplan im Maßstab 1:500</li><li>Bauzeichnungen</li></ul><h2>Gebühren</h2><table><thead><tr><th>Vorhaben</th><th>Gebühr</th><th>Dauer</th></tr></thead><tbody><tr><td>Carport</td><td>120 €</td><td>4 Wochen</td></tr><tr><td>Einfamilienhaus</td><td>1.450 €</td><td>12 Wochen</td></tr></tbody></table>`,
    ),
  },
  {
    url: "/buergerbuero",
    title: "Bürgerbüro",
    html: page(
      `<h1>Bürgerbüro</h1><p>Ausweise, Meldebescheinigungen und Führungszeugnisse.</p><h2>&Ouml;ffnungszeiten</h2><table><tr><th>Tag</th><td></td><th>Zeit</th></tr><tr><td>Montag</td><td>8–12&nbsp;Uhr</td></tr><tr><td>Donnerstag</td><td>14–18&nbsp;Uhr</td></tr></table><h2>Anfahrt</h2><p>Große Straße 5, Haltestelle Rathaus.</p><form><label>Ihre Nachricht</label><textarea>x</textarea><button>Senden</button></form>`,
    ),
  },
  {
    url: "/formulare/e-mail",
    title: "E-Mail an die Verwaltung",
    html: page(
      `<h1>E-Mail an die Verwaltung</h1><h2>Schreibweise der Adresse</h2><p>Schreiben Sie die Adresse in spitzen Klammern: <code>&lt;rathaus@example.org&gt;</code>. Anhänge mit &lt;script&gt; oder &quot;Makros&quot; &amp; Co. werden abgewiesen, wenn 5 &lt; 10 MB nicht gilt.</p><script>window.tracking = true</script><style>p { color: red }</style>`,
    ),
  },
  {
    url: "/umwelt/muellabfuhr",
    title: "Müllabfuhr",
    description: "Termine der Müllabfuhr und Sperrmüll",
    html: page(
      `<h1>Müllabfuhr</h1><h2>Abfuhrkalender</h2><p>Die Restmülltonne wird alle 14 Tage geleert.</p><div hidden><h2>Entwurf</h2><p>Noch nicht sichtbar</p></div><h2>Sperrmüll</h2><div>Sperrmüll holen wir nach Anmeldung ab.</div><div>Im Bürgerbüro gibt es Gelbe Säcke.</div>`,
    ),
  },
];

describe("the search index file format", () => {
  it("is what the delivered pages of the German fixture give, byte for byte", () => {
    const entries = PAGES.map(({ html, ...rest }) => searchEntryOf(rest, searchTextOf(html)));
    expect([...searchIndexPieces("de", entries)].join("")).toBe(fixture);
  });

  it("is valid JSON with version, locale and entries, also without an entry", () => {
    expect(JSON.parse([...searchIndexPieces("en", [])].join(""))).toEqual({ version: 1, locale: "en", entries: [] });
    expect(JSON.parse(fixture)).toMatchObject({ version: 1, locale: "de", entries: [{ url: "/" }, {}, {}, {}, {}] });
  });

  it("names the file after the locale, and und for a site without locales", () => {
    expect(searchFileName("de")).toBe("de.json");
    expect(searchFileName("")).toBe("und.json");
  });

  it("leaves an empty description out and a heading that repeats the title", () => {
    const text = searchTextOf(page("<h1>Kontakt</h1><h2>Anfahrt</h2>"));
    expect(
      searchEntryOf({ url: "/kontakt", title: " Kon&shy;takt ".replace("&shy;", "\u00AD"), description: " \n " }, text),
    ).toEqual({ url: "/kontakt", title: "Kontakt", headings: ["Anfahrt"], text: "" });
  });
});

describe("a stored search index file", () => {
  const collections: SearchCollection[] = [
    { name: "blog", label: 'Neues "],"entries":[ aus dem Amt' },
    {
      name: "team",
      label: "Team",
      source: {
        data: "/_data/team/de.json",
        title: { path: "name", kind: "text" },
        text: [],
        page: "/team",
        anchor: "team-{id}",
        anchored: ["a"],
      },
    },
  ];
  const lines = ["/", '/a"b'].map((url) => ({
    url,
    line: JSON.stringify({ url, title: "x", headings: [], text: "]}" }),
  }));
  const fileOf = (kept: typeof lines, named: SearchCollection[], locale = "de"): string =>
    [
      ...searchLinePieces(
        locale,
        kept.map(({ line }) => line),
        named,
      ),
    ].join("");

  it("is read back as it was written, with and without collections and entries", () => {
    for (const named of [[], collections])
      for (const kept of [[], lines.slice(1), lines])
        expect(searchContentOf(fileOf(kept, named), "de")).toEqual({ collections: named, lines: kept });
    expect(searchContentOf(fileOf(lines, collections, ""), "")).toEqual({ collections, lines });
  });

  it("is not taken for one in another language or form", () => {
    const file = fileOf(lines, collections);
    expect(searchContentOf(file, "en")).toBeNull();
    const others = [
      "",
      "{}",
      file.trimEnd(),
      file.replace('"version":1', '"version":2'),
      file.replace('"collections":[', '"collections":['.concat("{")),
      file.replace('"name":"blog",', ""),
      file.replace('"collections":[', '"groups":['),
      file.replace(',"entries":[', ',"records":['),
      JSON.stringify(JSON.parse(file)),
      `${JSON.stringify(JSON.parse(file), null, 2)}\n`,
    ];
    for (const other of others) expect(searchContentOf(other, "de"), other.slice(0, 80)).toBeNull();
  });
});

describe("the entries a delivered page has an element for", () => {
  const anchoredIn = (html: string, ...anchors: string[]): Array<readonly string[] | undefined> => {
    const { anchored } = searchPageOf(html, anchors);
    return anchors.map((anchor) => anchored.get(anchor));
  };

  it("are found by the ids of its elements, each once and sorted, for every anchor", () => {
    const html = page(
      '<p id="team-b">x</p><div><span id="team-a"></span><i id="team-a"></i></div><p id="other-c"></p><p id="team-"></p><p data-id="team-d">id="team-e"</p><!-- <p id="team-f"></p> --><script>const x = \'<p id="team-g">\'</script>',
    );
    expect(anchoredIn(html, "team-{id}", "other-{id}", "none-{id}")).toEqual([["a", "b"], ["c"], []]);
    expect(anchoredIn(page('<p id="x-1-y"></p><p id="x-y"></p><p id="x-2"></p>'), "x-{id}-y")).toEqual([["1"]]);
    expect(anchoredIn(page('<p id="x-y"></p>'), "x-{id}-y")).toEqual([[]]);
  });

  it("come with the text of the page, and leave it as it is", () => {
    expect(searchPageOf(page('<h1>Team</h1><p id="team-a">Anna</p>'), ["team-{id}"]).content).toEqual({
      headings: ["Team"],
      text: "Anna",
    });
    expect(
      searchPageOf(
        '<html><head><meta name="robots" content="noindex"></head><body><p id="team-a">Anna</p></body></html>',
        ["team-{id}"],
      ).content,
    ).toBeNull();
  });
});

describe("the text of a delivered page", () => {
  const textOf = (main: string): string => searchTextOf(page(main)).text;

  it("puts a space between blocks, table cells and lines, and none inside a word with inline markup", () => {
    expect(textOf("<div>eins</div><div>zwei</div>drei<br>vier<br/>fünf<hr>sechs")).toBe(
      "eins zwei drei vier fünf sechs",
    );
    expect(textOf("<table><caption>Liste</caption><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>d")).toBe(
      "Liste a b c d",
    );
    expect(
      textOf("<details><summary>Frage</summary>Antwort</details><dl><dt>Begriff</dt><dd>Erklärung</dd></dl>"),
    ).toBe("Frage Antwort Begriff Erklärung");
    expect(textOf("<b>Müll</b><i>ab</i>fuhr und Donau<wbr>dampf")).toBe("Müllabfuhr und Donaudampf");
    expect(textOf("a<span> </span>b <em> c </em> d")).toBe("a b c d");
  });

  it("holds plain text only: no Markdown escapes, no link targets, no image sources, entities resolved", () => {
    expect(
      textOf(
        '<p>* 1. Punkt_eins [x] <a href="/ziel">Ziel</a> <img src="/bild.png" alt="Bild"> &#8222;Zitat&#8220; &amp;lt;</p>',
      ),
    ).toBe("* 1. Punkt_eins [x] Ziel „Zitat“ &lt;");
    expect(textOf("<pre><code>a\n\n  b</code></pre>")).toBe("a b");
  });

  it("drops scripts, styles, navigation, forms, hidden elements and elements turned off for the search, with their headings", () => {
    const off = [
      "<nav><h2>N</h2>x</nav>",
      "<script>x</script>",
      "<style>x</style>",
      "<noscript>x</noscript>",
      "<template>x</template>",
      "<svg><title>x</title></svg>",
      "<form><h3>F</h3>x</form>",
      "<button>x</button>",
      '<div hidden=""><h2>H</h2>x</div>',
      '<h2 hidden="until-found">x</h2>',
      '<section data-kestrel-search="off"><div><h2>A</h2>x</div></section>',
      "<!-- x -->",
    ];
    for (const markup of off)
      expect(searchTextOf(page(`<p>davor</p>${markup}<p>danach</p>`)), markup).toEqual({
        headings: [],
        text: "davor danach",
      });
    expect(textOf('<p data-kestrel-search="on">bleibt</p>')).toBe("bleibt");
  });

  it("honours the attributes of <main> itself", () => {
    expect(searchTextOf('<body><main data-kestrel-search="off"><h1>A</h1><p>x</p></main></body>')).toEqual({
      headings: [],
      text: "",
    });
    expect(searchTextOf("<body><main hidden><p>alt</p></main><main><p>neu</p></main></body>").text).toBe("neu");
  });

  it("leaves out a <main> below a hidden or turned off element, and a page whose body is hidden", () => {
    for (const markup of [
      "<body><div hidden><main><h1>A</h1>x</main></div></body>",
      '<body data-kestrel-search="off"><div><main><h1>A</h1>x</main></div></body>',
      "<body hidden><main><h1>A</h1>x</main></body>",
      "<body hidden>nur Text</body>",
      "<html hidden><body><h1>A</h1><p>x</p></body></html>",
      "<body><nav><main><h1>A</h1>x</main></nav></body>",
    ])
      expect(searchTextOf(markup), markup).toEqual({ headings: [], text: "" });
  });

  it("takes no <main> from a comment, a template or a script, and does not mistake an empty one for none", () => {
    for (const markup of [
      "<!-- <main><h1>alt</h1></main> -->",
      "<template><main><h1>alt</h1></main></template>",
      `<script>const x = "<main><h1>alt</h1></main>"</script>`,
    ])
      expect(
        searchTextOf(`<body>${markup}<p>Rand</p><main><h1>Neu</h1><p>neu</p></main>${markup}</body>`),
        markup,
      ).toEqual({ headings: ["Neu"], text: "neu" });
    for (const markup of ["<main></main>", "<main>  <p></p></main>", "<main hidden></main>"])
      expect(searchTextOf(`<body><h2>Rand</h2><p>Rand</p>${markup}</body>`), markup).toEqual({
        headings: [],
        text: "",
      });
    expect(searchTextOf("<body><main>a<main>b</main></main><p>Rand</p><main>c</main></body>").text).toBe("a b c");
  });

  it("reads a page with thousands of unclosed tags without blocking for seconds", () => {
    const started = performance.now();
    for (const tag of ["<main>", "<div>", "<h2><div>", "<!--", "<script>", '<meta "', "<title>"]) {
      const html = tag.repeat(20_000);
      readPage(html);
    }
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("takes the body when a page has no <main>, and never the title of the head", () => {
    expect(
      searchTextOf(
        "<html><head><title>Kopf</title></head><body><nav>Menü</nav><h1>Titel</h1><p>Text</p></body></html>",
      ),
    ).toEqual({ headings: ["Titel"], text: "Text" });
    expect(searchTextOf("<title>Kopf</title><p>Text</p>").text).toBe("Text");
  });

  it("collects the headings in order, each as one line", () => {
    expect(
      searchTextOf(
        page("<h1>Eins</h1><div><h3>Zwei <small>und\n mehr</small></h3></div><h6>Drei<br>vier</h6><h2> </h2>"),
      ).headings,
    ).toEqual(["Eins", "Zwei und mehr", "Drei vier"]);
  });

  it("cuts at a word end and never inside a character", () => {
    expect(cutAtWord("eins zwei drei", null)).toBe("eins zwei drei");
    expect(cutAtWord("eins zwei drei", 14)).toBe("eins zwei drei");
    expect(cutAtWord("eins zwei drei", 9)).toBe("eins zwei");
    expect(cutAtWord("eins zwei drei", 8)).toBe("eins");
    expect(cutAtWord("eins zwei", 0)).toBe("");
    expect(cutAtWord("Donaudampfschiff", 5)).toBe("Donau");
    expect(cutAtWord("😀😀😀", 3)).toBe("😀");
  });
});

describe("a page whose delivered head keeps it out of a search", () => {
  const head = (markup: string): string =>
    `<!doctype html><html><head><meta charset="utf-8">${markup}</head><body><main>x</main></body></html>`;

  it("is recognised by noindex or none in a robots meta, in any spelling", () => {
    for (const meta of [
      '<meta name="robots" content="noindex">',
      "<META CONTENT='NOFOLLOW, NoIndex' NAME='Robots'/>",
      "<meta name=robots content=none>",
      '<meta data-n="1" name="robots" content="max-snippet:20,noindex">',
      '<meta name="robots" content="index"><meta name="robots" content="noindex">',
      '<script>"<!--"</script><meta name="robots" content="noindex"><!-- x -->',
    ])
      expect(readPage(head(meta)), meta).toBeNull();
    expect(readPage('<!doctype html><meta name="robots" content="noindex"><p>x</p>')).toBeNull();
  });

  it("is not any other page", () => {
    for (const meta of [
      "",
      '<meta name="robots" content="index, follow">',
      '<meta name="description" content="noindex">',
      '<!-- <meta name="robots" content="noindex"> -->',
      `<script>const x = '<meta name="robots" content="noindex">'</script>`,
    ])
      expect(searchTextOf(head(meta)).text, meta).toBe("x");
    expect(searchTextOf('<html><head></head><body><meta name="robots" content="noindex">x</body></html>').text).toBe(
      "x",
    );
  });
});
