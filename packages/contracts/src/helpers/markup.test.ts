import { describe, expect, it } from "vitest";
import {
  cleaningGuard,
  cutOffElement,
  MARKUP_DEPTH_LIMIT,
  MARKUP_FORMATTING_LIMIT,
  MARKUP_FRAME_LIMIT,
  MARKUP_LIMIT,
  markupLoss,
  MarkupRefused,
  mergedMarkupLoss,
  tallyMarkup,
} from "./markup.ts";

describe("helpers/markup", () => {
  it("adds up what has the same name and keeps the order of the first of each", () => {
    expect(
      markupLoss([
        { element: "p", attribute: "onclick", count: 2 },
        { element: "script", count: 1 },
        { element: "p", count: 1 },
        { element: "p", attribute: "onclick", count: 1 },
      ]),
    ).toEqual({
      removed: [
        { element: "p", attribute: "onclick", count: 3 },
        { element: "script", count: 1 },
        { element: "p", count: 1 },
      ],
      total: 5,
    });
  });

  it("names a limited number and counts all", () => {
    const parts = Array.from({ length: MARKUP_LIMIT + 4 }, (_, i) => ({ element: `x${i}`, count: 2 }));
    const loss = markupLoss([...parts, { element: "x0", count: 1 }, { element: `x${MARKUP_LIMIT}`, count: 1 }]);
    expect(loss.removed.map(({ element }) => element)).toEqual(
      parts.slice(0, MARKUP_LIMIT).map(({ element }) => element),
    );
    expect(loss.removed[0]).toEqual({ element: "x0", count: 3 });
    expect(loss.total).toBe(2 * parts.length + 2);
  });

  it("names nothing but letters, digits and a few signs, in at most 64 characters, whatever the name was", () => {
    const names = [
      'a"><script>alert(1)</script>',
      "x\u001b[2J\u0007",
      "x\r\nset-cookie:a",
      "=cmd()",
      "x\u202eabc",
      "\ud83d",
      "[a](b)",
      "$&",
      "constructor",
      "__proto__",
      "x".repeat(100_000),
    ];
    const { removed, total } = markupLoss(
      names.flatMap((name) => [
        { element: name, count: 1 },
        { element: "p", attribute: name, count: 1 },
      ]),
    );
    expect(total).toBe(2 * names.length);
    for (const { element, attribute = "" } of removed)
      for (const name of [element, attribute]) expect(name).toMatch(/^[A-Za-z0-9:._?-]{0,64}$/);
    expect(markupLoss([{ element: "svg:rect", attribute: "xlink:href", count: 1 }]).removed).toEqual([
      { element: "svg:rect", attribute: "xlink:href", count: 1 },
    ]);
  });

  it("merges two losses and keeps the number of all", () => {
    const many = markupLoss(Array.from({ length: MARKUP_LIMIT + 1 }, (_, i) => ({ element: `x${i}`, count: 1 })));
    expect(
      mergedMarkupLoss(
        many,
        markupLoss([
          { element: "x1", count: 2 },
          { element: "y", count: 1 },
        ]),
      ),
    ).toEqual({
      removed: many.removed.map((part) => (part.element === "x1" ? { ...part, count: 3 } : part)),
      total: MARKUP_LIMIT + 4,
    });
  });

  it("adds up the elements that are not kept, and the attributes a kept one has lost by the time the next is opened", () => {
    const tally = tallyMarkup();
    const stored: Record<string, string> = { class: "a", href: "x" };
    tally.opened("a");
    tally.kept("a", ["class", "href", "onclick", "constructor"], stored);
    delete stored.href;
    tally.opened("b");
    delete stored.class;
    tally.opened("a");
    tally.opened("a");
    tally.kept("a", ["onclick"], {});
    expect(tally.parts()).toEqual([
      { element: "a", count: 1 },
      { element: "a", attribute: "href", count: 1 },
      { element: "a", attribute: "onclick", count: 2 },
      { element: "a", attribute: "constructor", count: 1 },
      { element: "b", count: 1 },
    ]);
    expect(tallyMarkup().parts()).toEqual([]);
  });

  it("counts the elements that are open, and with a cleaning the iframe elements and the texts directly in one", () => {
    const { onOpenTag, onCloseTag, textFilter } = cleaningGuard();
    for (let n = 1; n < MARKUP_DEPTH_LIMIT; n += 1) onOpenTag("b", {});
    onOpenTag("iframe", {});
    expect(() => onOpenTag("b", {})).toThrow(new MarkupRefused("markup-too-deep"));
    onCloseTag("b", false);
    onCloseTag("p", false);
    for (let n = 1; n < MARKUP_FRAME_LIMIT; n += 1) expect(textFilter("&lt;")).toBe("&lt;");
    expect(() => textFilter("a")).toThrow(new MarkupRefused("frames-too-complex"));
    onCloseTag("iframe", false);
    expect(textFilter("a")).toBe("a");
    expect(() => onOpenTag("iframe", {})).toThrow(new MarkupRefused("frames-too-complex"));
  });

  it("adds up the formatting open at the start of each block, for all texts it is given one count for", () => {
    const read = { frames: 0, formatting: 0 };
    const reading = (tags: string): number => {
      const { onOpenTag, onCloseTag } = cleaningGuard(read);
      const before = read.formatting;
      for (const tag of tags.split(" ")) {
        const [, end, name = "", id] = /^([/~]?)([a-z-]+)(?:#(.*))?$/.exec(tag) ?? [];
        if (end === "") onOpenTag(name, id === undefined ? {} : { id });
        else onCloseTag(name, end === "~");
      }
      return read.formatting - before;
    };
    expect(reading("p b i a /a /i /b /p p b /b /p")).toBe(0);
    expect(reading("b p span /span br ~br mark /mark /p p /p /b p /p")).toBe(2);
    expect(reading("b i a p a /a /p x-y /x-y")).toBe(5);
    expect(reading("p b ~b /p p /p div /div")).toBe(2);
    expect(reading("b b b b b p /p /b /b p /p /b p /p")).toBe(8);
    expect(reading("b#1 b#2 b#3 b#4 p /p")).toBe(4);
    expect(reading("b table td ~td ~table /b p /p")).toBe(3);
    expect(reading("b#1 b#2 a td ~td /a /b /b p /p")).toBe(6);
    expect(reading("b div ~div /b b div ~div /b b div ~div /b b div ~div /b p /p")).toBe(12);
    expect(reading("p ~p b /b div /div")).toBe(0);
    read.formatting = MARKUP_FORMATTING_LIMIT - 1;
    expect(reading("b p /p /b p /p")).toBe(1);
    expect(reading("p /p")).toBe(0);
    expect(() => reading("b p")).toThrow(new MarkupRefused("formatting-too-complex"));
    expect(reading("p b /b /p")).toBe(0);
  });

  it("asks the parser for a tag that is cut off only when the text has more tags than it opened", () => {
    const asked: string[] = [];
    const opens = (names: string[]) => (text: string, onOpenTag: (name: string) => void) => {
      asked.push(text);
      for (const name of names) onOpenTag(name);
    };
    expect(cutOffElement("a <b>c</b> < 3", 1, opens([]))).toBeUndefined();
    expect(asked).toEqual([]);
    expect(cutOffElement("<b>a</b><I title='", 1, opens(["b", "I"]))).toBe("I");
    expect(
      cutOffElement("<b>a</b><i><u", 1, (_text, onOpenTag) => {
        onOpenTag("b");
        onOpenTag("i");
        throw new Error("it read on");
      }),
    ).toBe("i");
    expect(() =>
      cutOffElement("<b", 0, () => {
        throw new Error("it cannot be read");
      }),
    ).toThrow("it cannot be read");
    expect(cutOffElement("<!-- <b> -->", 0, opens([]))).toBeUndefined();
    expect(asked).toHaveLength(2);
  });
});
