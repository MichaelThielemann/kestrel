import { describe, expect, it } from "vitest";
import { isAllowedHtmlUrl } from "@michaelthielemann/kestrel-contracts/helpers/html-allowlist";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { uncleanTexts } from "./impl.ts";
import { cleanHtml, sanitize, sanitizeBySchema } from "./sanitize.ts";

describe("sanitize", () => {
  it("gives the text cleanHtml stores", () => {
    for (const text of [
      '<a href=" HTTPS://ok.example/a b ">x</a>',
      '<a href="javascript:x">y</a><script>z</script>',
      "<p onclick=x>a<iframe>b<i>c</i></iframe>",
      '<b>a<a href="x',
      "<x>&lt;b&gt;</x>",
      '<img src="data:image/png;base64,AA" alt="">',
      '<a href="www.example.org\u0007" target="_blank">x</a>',
    ]) {
      expect(sanitize(text), text).toBe(cleanHtml(text).html);
    }
  });
});

describe("sanitize links", () => {
  it("forces rel noopener noreferrer for target _BLANK, a named target and _parent, and removes opener", () => {
    expect(sanitize('<a href="https://ok.example" target="_BLANK" rel="opener">x</a>')).toBe(
      '<a href="https://ok.example" target="_BLANK" rel="noopener noreferrer">x</a>',
    );
    expect(sanitize('<a href="https://ok.example" target="win1">x</a>')).toBe(
      '<a href="https://ok.example" target="win1" rel="noopener noreferrer">x</a>',
    );
    expect(sanitize('<a href="https://ok.example" target="_parent" rel="opener nofollow">x</a>')).toBe(
      '<a href="https://ok.example" target="_parent" rel="noopener noreferrer nofollow">x</a>',
    );
  });

  it("leaves a link to _self, in any case, without a forced rel", () => {
    expect(sanitize('<a href="https://ok.example" target="_SELF">x</a>')).toBe(
      '<a href="https://ok.example" target="_SELF">x</a>',
    );
  });

  it("removes a data: href and a protocol-relative href", () => {
    expect(sanitize('<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>')).toBe("<a>x</a>");
    expect(sanitize('<a href="//evil.example/x">x</a>')).toBe("<a>x</a>");
    expect(sanitize('<a href="\\\\evil.example/x">x</a>')).toBe("<a>x</a>");
    expect(sanitize('<a href="java&#9;script:alert(1)">x</a>')).toBe("<a>x</a>");
  });

  it("keeps a data: img src and a relative link", () => {
    expect(sanitize('<img src="data:image/png;base64,AAAA" alt="a">')).toBe(
      '<img src="data:image/png;base64,AAAA" alt="a" />',
    );
    expect(sanitize('<a href="/pages/a">x</a>')).toBe('<a href="/pages/a">x</a>');
  });

  it("removes an img src that is protocol-relative", () => {
    expect(sanitize('<img src="//evil.example/a.png">')).toBe("<img />");
  });
});

describe("sanitize addresses with white space", () => {
  it("keeps a file name with a colon as the address of a link and of a picture", () => {
    expect(sanitize('<a href="Prices 2024: List.pdf">x</a><img src="Picture A: Quay.png">')).toBe(
      '<a href="Prices%202024: List.pdf">x</a><img src="Picture%20A: Quay.png" />',
    );
    expect(sanitize('<a href="java script:alert(1)">x</a>')).toBe('<a href="java%20script:alert(1)">x</a>');
    expect(sanitize('<img src="\u007fPicture A: Quay.png">')).toBe('<img src="%7FPicture A: Quay.png" />');
    expect(sanitize('<a href="java\u0001script:alert(1)">x</a><a href="\u00a0ftp://files.example/a">y</a>')).toBe(
      "<a>x</a><a>y</a>",
    );
  });

  it("keeps every address isAllowedHtmlUrl allows, leading where it led, and changes it only once", () => {
    const parts = [
      "a",
      "Quay",
      "javascript",
      "ftp",
      "https",
      ":",
      ":",
      "//",
      "/",
      "\\",
      " ",
      " ",
      "\t",
      "\u00a0",
      "\u0001",
      "\u007f",
      "\u0085",
      "\u009f",
      "\u00ad",
      "\u200b",
      "\u2003",
      "<!--",
      "-->",
      "%20",
      "?",
      "#",
      ".",
      "7",
    ];
    const site = "https://site.example/de/page";
    const escaped = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    let state = 7;
    const next = (n: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return (state >>> 8) % n;
    };
    let kept = 0;
    for (let round = 0; round < 20_000; round++) {
      const address = Array.from({ length: 1 + next(7) }, () => parts[next(parts.length)]).join("");
      const text = `<img src="${escaped(address)}">`;
      const stored = sanitize(text);
      const [, src] = /src="([^"]*)"/.exec(stored) ?? [];
      expect(src !== undefined, JSON.stringify(address)).toBe(isAllowedHtmlUrl("img", "src", address));
      if (src === undefined) continue;
      kept += 1;
      const read = src.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
      if (URL.canParse(address, site))
        expect(new URL(read, site).href, JSON.stringify(address)).toBe(new URL(address, site).href);
      expect(sanitize(stored), JSON.stringify(address)).toBe(stored);
    }
    expect(kept).toBeGreaterThan(5_000);
  });
});

describe("sanitizeBySchema", () => {
  const html = { type: "string", format: "html" };
  const branch = (type: Record<string, unknown>, body: Record<string, unknown>) => ({
    type: "object",
    properties: { type, body, child: { $ref: "#" } },
  });
  const schema = {
    anyOf: [
      branch({ const: "text" }, html),
      branch({ const: "code" }, { type: "string" }),
      branch({ ...html, minLength: 9 }, { type: "string" }),
    ],
  };
  const EVIL = "<b onclick='a()'>a</b><script>b()</script>";

  it("cleans by the member that tells the branches apart as it is after cleaning, at every depth", () => {
    const type = "te<script></script>xt";
    const cleaned = { type: "text", body: "<b>a</b>" };
    expect(sanitizeBySchema(schema, { type, body: EVIL })).toEqual(cleaned);
    expect(
      sanitizeBySchema(schema, { type, body: EVIL, child: { type, body: EVIL, child: { type, body: EVIL } } }),
    ).toEqual({ ...cleaned, child: { ...cleaned, child: cleaned } });
    expect(uncleanTexts(schema, { type, body: EVIL })).toEqual([
      { path: ["type"], removed: ["<script>"] },
      { path: ["body"], removed: ["onclick on <b>", "<script>"] },
    ]);
  });

  it("leaves the plain text of a branch told apart by any member with const or enum", () => {
    const told = (left: unknown, right: unknown) => ({
      oneOf: [{ properties: { kind: left, body: html } }, { properties: { kind: right, body: { type: "string" } } }],
    });
    const values = [
      { kind: "a", body: EVIL },
      { kind: "b", body: "a <b c" },
    ];
    for (const kinds of [told({ const: "a" }, { const: "b" }), told({ enum: ["a", 1] }, { enum: ["b"] })])
      expect(sanitizeBySchema({ items: kinds }, values)).toEqual([
        { kind: "a", body: "<b>a</b>" },
        { kind: "b", body: "a <b c" },
      ]);
    expect(sanitizeBySchema(told({ const: "a" }, { const: "b" }), { body: "a <b c" })).toEqual({ body: "a " });
  });
});

describe("sanitizeBySchema for what the schema does not declare", () => {
  const part = (type: string, props: object) => ({
    type: "object",
    properties: { type: { const: type }, props: { type: "object", properties: props, additionalProperties: false } },
    additionalProperties: false,
  });
  const schema = {
    type: "array",
    items: {
      oneOf: [part("hero", { text: { type: "string", format: "html" } }), part("image", { alt: { type: "string" } })],
    },
  };
  const gone = { type: "quote", props: { text: "a <b and c" } };

  const value = [
    gone,
    { type: "hero", props: { text: "a <b and c", old: "a <b and c" } },
    { type: "image", props: { text: "a <b and c" } },
  ];

  it("leaves the texts of a restored block whose type or field is gone, whatever a block of another type says about a field of that name", () => {
    expect(sanitizeBySchema(schema, value, undefined, false, "trash")).toEqual([
      gone,
      { type: "hero", props: { text: "a ", old: "a <b and c" } },
      value[2],
    ]);
  });

  it("refuses a restored text that nests too deep only where the schema declares its place", () => {
    const deep = `${"<b>".repeat(600)}x`;
    const restored = [{ type: "quote", props: { text: deep } }];
    expect(sanitizeBySchema(schema, restored, undefined, false, "trash")).toEqual(restored);
    expect(() => sanitizeBySchema(schema, restored)).toThrow(MarkupRefused);
    expect(() =>
      sanitizeBySchema(schema, [{ type: "hero", props: { text: deep } }], undefined, false, "trash"),
    ).toThrow(MarkupRefused);
  });

  it("cleans the texts of an unknown block by its neighbours otherwise, and reports them", () => {
    expect(sanitizeBySchema(schema, value)).toEqual([
      { type: "quote", props: { text: "a " } },
      { type: "hero", props: { text: "a ", old: "a <b and c" } },
      value[2],
    ]);
    expect(uncleanTexts(schema, [gone]).map(({ path }) => path)).toEqual([[0, "props", "text"]]);
  });
});

describe("uncleanTexts", () => {
  const schema = {
    type: "array",
    items: { type: "object", properties: { text: { type: "string", format: "html" }, note: { type: "string" } } },
  };
  const removedFrom = (text: string): string[] => uncleanTexts(schema, [{ text }]).flatMap(({ removed }) => removed);

  it("names the place of each text and what cleaning takes out of it, each part once", () => {
    const text =
      '<p onclick="a()" class="lead">Hi <script src="x.js">b()</script><em onclick="c()">there</em></p><script>d()</script>';
    expect(uncleanTexts(schema, [{ text: "<p>clean</p>", note: text }, { text }])).toEqual([
      { path: [1, "text"], removed: ["onclick on <p>", "<script>", "onclick on <em>"] },
    ]);
  });

  it("names an attribute whose value is not allowed, also beside one that stays", () => {
    expect(removedFrom('<a href="/a">a</a><a href="javascript:alert(1)">b</a>')).toEqual(["href on <a>"]);
  });

  it("names text a cleaned text no longer shows", () => {
    expect(removedFrom("a <b c")).toEqual(['the text from a "<" on']);
  });

  it("names text behind a tag or a comment that does not end", () => {
    for (const text of ['<p>a</p> <b title="x', "a &amp; b <!-- c", "&nbsp;<b c"])
      expect(removedFrom(text), text).toEqual(['the text from a "<" on']);
  });

  it("finds nothing where cleaning only writes the same markup in another way", () => {
    for (const text of [
      "",
      "&nbsp;<3",
      "&copy; 1 < 2",
      "</b>x",
      "a</p>b &euro;",
      "a & b",
      "1 < 2",
      "a<br>b",
      "<P>a&nbsp;b</P>",
      "<img src='/a.png' alt=''>",
    ])
      expect(removedFrom(text), text).toEqual([]);
  });

  it("finds nothing in a text that was cleaned", () => {
    for (const text of [
      '<p onclick="a()">a</p>',
      "a <b c",
      '<a target="_blank" href="//x.org">x</a>',
      "<!-- a --><custom-tag>b</custom-tag>",
    ])
      expect(removedFrom(sanitize(text)), text).toEqual([]);
  });
});
