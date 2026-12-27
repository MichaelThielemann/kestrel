import { describe, expect, it } from "vitest";
import { cleanHtml, correctedHtml } from "./sanitize.ts";

const written = (html: string) => cleanHtml(html).html;

describe("the address of a link in a text with HTML", () => {
  it.each([
    ['<a href=" https://example.org/a ">x</a>', '<a href="https://example.org/a">x</a>', ["edge-white-space"]],
    ['<a href="https://example.org/a\u0007b">x</a>', '<a href="https://example.org/ab">x</a>', ["control-characters"]],
    ['<a href="&#9;/page&nbsp;">x</a>', '<a href="/page">x</a>', ["edge-white-space", "control-characters"]],
    ['<a href="mailto:a@example.org ">x</a>', '<a href="mailto:a@example.org">x</a>', ["edge-white-space"]],
    ['<a href=" # top ">x</a>', '<a href="# top">x</a>', ["edge-white-space"]],
  ])("is corrected as that of a link field: %s", (sent, stored, changes) => {
    expect(written(sent)).toBe(stored);
    expect(correctedHtml("/body", cleanHtml(sent))).toMatchObject([{ path: "/body", value: stored, changes }]);
    expect(correctedHtml("/body", cleanHtml(stored))).toEqual([]);
  });

  it.each(['<a href="not an address">x</a>', '<a href="/a b#C">x</a>', '<a href="">x</a>', '<img src="/a.png " />'])(
    "stays as it was typed: %s",
    (sent) => {
      expect(correctedHtml("/body", cleanHtml(sent))).toEqual([]);
    },
  );

  it("keeps its place among the attributes", () => {
    expect(written('<a class="c" href=" /a " title="t">x</a>')).toBe('<a class="c" href="/a" title="t">x</a>');
  });

  it("is left out when nothing of it stays, and the text stays", () => {
    const cleaned = cleanHtml('<a href="  " title="t">x</a>');
    expect(cleaned.html).toBe('<a title="t">x</a>');
    expect(correctedHtml("/body", cleaned)).toEqual([
      { path: "/body", value: cleaned.html, changes: ["edge-white-space"] },
    ]);
  });

  it("is named once for a text, beside what cleaning took out of it, with each control character once", () => {
    const cleaned = cleanHtml('<p onclick="x()"><a href=" /a\u0007">a</a><a href="\u0007/b ">b</a></p>');
    expect(correctedHtml("/body", cleaned)).toEqual([
      {
        path: "/body",
        value: '<p><a href="/a">a</a><a href="/b">b</a></p>',
        changes: ["edge-white-space", "control-characters", "disallowed-markup"],
        removed: ["U+0007"],
        markup: [{ element: "p", attribute: "onclick", count: 1 }],
      },
    ]);
  });

  it("takes time that grows with the number of links", () => {
    const took = (links: number): number => {
      const html = '<a href=" https://example.org/a\u0007 ">x</a>'.repeat(links);
      const start = performance.now();
      expect(cleanHtml(html).html).toBe('<a href="https://example.org/a">x</a>'.repeat(links));
      return performance.now() - start;
    };
    took(1_000);
    const few = took(2_000);
    expect(took(20_000)).toBeLessThan(few * 40 + 500);
  });
});
