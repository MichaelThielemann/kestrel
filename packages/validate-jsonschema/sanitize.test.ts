import { describe, expect, it } from "vitest";
import { sanitize, uncleanTexts } from "./sanitize.ts";

describe("sanitize links", () => {
  it("forces rel noopener noreferrer for target _BLANK, a named target and _parent, and removes opener", () => {
    expect(sanitize('<a href="https://ok.example" target="_BLANK" rel="opener">x</a>')).toBe('<a href="https://ok.example" target="_BLANK" rel="noopener noreferrer">x</a>');
    expect(sanitize('<a href="https://ok.example" target="win1">x</a>')).toBe('<a href="https://ok.example" target="win1" rel="noopener noreferrer">x</a>');
    expect(sanitize('<a href="https://ok.example" target="_parent" rel="opener nofollow">x</a>')).toBe('<a href="https://ok.example" target="_parent" rel="noopener noreferrer nofollow">x</a>');
  });

  it("leaves a link to _self, in any case, without a forced rel", () => {
    expect(sanitize('<a href="https://ok.example" target="_SELF">x</a>')).toBe('<a href="https://ok.example" target="_SELF">x</a>');
  });

  it("removes a data: href and a protocol-relative href", () => {
    expect(sanitize('<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>')).toBe("<a>x</a>");
    expect(sanitize('<a href="//evil.example/x">x</a>')).toBe("<a>x</a>");
    expect(sanitize('<a href="\\\\evil.example/x">x</a>')).toBe("<a>x</a>");
    expect(sanitize('<a href="java&#9;script:alert(1)">x</a>')).toBe("<a>x</a>");
  });

  it("keeps a data: img src and a relative link", () => {
    expect(sanitize('<img src="data:image/png;base64,AAAA" alt="a">')).toBe('<img src="data:image/png;base64,AAAA" alt="a" />');
    expect(sanitize('<a href="/pages/a">x</a>')).toBe('<a href="/pages/a">x</a>');
  });

  it("removes an img src that is protocol-relative", () => {
    expect(sanitize('<img src="//evil.example/a.png">')).toBe("<img />");
  });
});

describe("uncleanTexts", () => {
  const schema = { type: "array", items: { type: "object", properties: { text: { type: "string", format: "html" }, note: { type: "string" } } } };
  const removedFrom = (text: string): string[] => uncleanTexts(schema, [{ text }]).flatMap(({ removed }) => removed);

  it("names the place of each text and what cleaning takes out of it, each part once", () => {
    const text = '<p onclick="a()" class="lead">Hi <script src="x.js">b()</script><em onclick="c()">there</em></p><script>d()</script>';
    expect(uncleanTexts(schema, [{ text: "<p>clean</p>", note: text }, { text }])).toEqual([{ path: [1, "text"], removed: ["onclick on <p>", "<script>", "onclick on <em>"] }]);
  });

  it("names an attribute whose value is not allowed, also beside one that stays", () => {
    expect(removedFrom('<a href="/a">a</a><a href="javascript:alert(1)">b</a>')).toEqual(["href on <a>"]);
  });

  it("names text a cleaned text no longer shows", () => {
    expect(removedFrom("a <b c")).toEqual(['the text from a "<" on']);
  });

  it("finds nothing where cleaning only writes the same markup in another way", () => {
    for (const text of ["", "a & b", "1 < 2", "a<br>b", "<P>a&nbsp;b</P>", "<img src='/a.png' alt=''>"]) expect(removedFrom(text), text).toEqual([]);
  });

  it("finds nothing in a text that was cleaned", () => {
    for (const text of ['<p onclick="a()">a</p>', "a <b c", '<a target="_blank" href="//x.org">x</a>', "<!-- a --><custom-tag>b</custom-tag>"]) expect(removedFrom(sanitize(text)), text).toEqual([]);
  });
});
