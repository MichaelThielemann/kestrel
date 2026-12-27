import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { MARKUP_DEPTH_LIMIT, MARKUP_FRAME_LIMIT, MarkupRefused } from "../packages/contracts/src/helpers/markup.ts";
import { cleanSvg } from "../packages/sanitize-svg/impl.ts";
import { cleanHtml, sanitizeBySchema } from "../packages/validate-jsonschema/sanitize.ts";

type OnOpenTag = (name: string, ...rest: unknown[]) => void;

interface MarkupParser {
  stack: string[];
  cbs: { onopentag: OnOpenTag };
  isVoidElement(name: string): boolean;
  write: (this: MarkupParser, chunk: string) => void;
  end: (this: MarkupParser, chunk?: string) => void;
}

const { resolve } = createRequire(new URL("../packages/validate-jsonschema/sanitize.ts", import.meta.url));
const { Parser } = boundaryCast<{ Parser: { prototype: MarkupParser } }>(
  createRequire(resolve("sanitize-html"))("htmlparser2"),
  "host",
);

function observed(work: () => void): { mostOpen: number; parsers: number } {
  const { write, end } = Parser.prototype;
  const reading: MarkupParser[] = [];
  const counted = new WeakSet<MarkupParser>();
  let mostOpen = 0;
  let parsers = 0;
  const reads = (parser: MarkupParser, run: () => void): void => {
    if (!counted.has(parser)) {
      counted.add(parser);
      parsers += 1;
      const { cbs } = parser;
      const { onopentag } = cbs;
      cbs.onopentag = (name, ...rest) => {
        mostOpen = Math.max(
          mostOpen,
          reading.reduce((sum, { stack }) => sum + stack.length, parser.isVoidElement(name) ? 1 : 0),
        );
        onopentag(name, ...rest);
      };
    }
    reading.push(parser);
    try {
      run();
    } finally {
      reading.pop();
    }
  };
  Object.assign(Parser.prototype, {
    write(this: MarkupParser, chunk: string) {
      reads(this, () => write.call(this, chunk));
    },
    end(this: MarkupParser, chunk?: string) {
      reads(this, () => end.call(this, chunk));
    },
  });
  try {
    work();
  } finally {
    Object.assign(Parser.prototype, { write, end });
  }
  return { mostOpen, parsers };
}

function* randomTexts(
  pieces: readonly string[],
  { count, length, seed }: { count: number; length: number; seed: number },
): Generator<string> {
  let state = seed;
  const below = (limit: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % limit;
  };
  for (let n = 0; n < count; n += 1)
    yield Array.from({ length: 1 + below(length) }, () => pieces[below(pieces.length)]).join("");
}

const pieces = (names: string[]) => [
  ...names.flatMap((name) => [`<${name}>`, `<${name}>`, `</${name}>`, `<${name} `, `<${name}/>`, `<${name} a="`]),
  "a",
  '"',
  "<",
  ">",
  "<!--",
  "-->",
  "<![CDATA[",
  "]]>",
  "&lt;",
  "<iframe><b </iframe>",
  "<b><iframe><b </iframe>",
];
const HTML = pieces([
  "b",
  "p",
  "li",
  "div",
  "iframe",
  "table",
  "tr",
  "td",
  "form",
  "option",
  "select",
  "noscript",
  "title",
  "textarea",
  "xmp",
  "script",
  "svg",
  "math",
  "foreignObject",
  "g",
  "br",
  "image",
  "x",
]);
const SVG = pieces([
  "g",
  "text",
  "iframe",
  "Iframe",
  "svg",
  "foreignObject",
  "style",
  "script",
  "defs",
  "option",
  "textarea",
  "p",
  "x",
  "br",
]);
const ENDS_ANY_TAG = `]]>">-->`;

describe("a text or a file whose elements nest", () => {
  for (const { what, clean, from, around, count } of [
    { what: "HTML", clean: cleanHtml, from: HTML, around: "<x-w>".repeat(MARKUP_DEPTH_LIMIT - 4), count: 4000 },
    { what: "SVG", clean: cleanSvg, from: SVG, around: `<svg>${"<x-w>".repeat(MARKUP_DEPTH_LIMIT - 5)}`, count: 2000 },
  ]) {
    it(
      `is refused as soon as the parser has more open than the limit, and not before: ${what}`,
      { timeout: 60_000 },
      () => {
        let refused = 0;
        for (const text of randomTexts(from, { count, length: 40, seed: 7 })) {
          let isRefused = false;
          const { mostOpen } = observed(() => {
            try {
              clean(around + text + ENDS_ANY_TAG);
            } catch (thrown) {
              if (!(thrown instanceof MarkupRefused)) throw thrown;
              isRefused = true;
            }
          });
          if (isRefused !== mostOpen > MARKUP_DEPTH_LIMIT)
            expect.fail(`${text} has ${mostOpen} open and is ${isRefused ? "" : "not "}refused`);
          if (isRefused) refused += 1;
        }
        expect(refused / count).toBeGreaterThan(0.2);
        expect(refused / count).toBeLessThan(0.8);
      },
    );
  }

  it("is refused where a tag is cut off inside each element", () => {
    const text = "<b><iframe><b </iframe>".repeat(MARKUP_DEPTH_LIMIT + 1);
    expect(() => cleanHtml(text)).toThrow(MarkupRefused);
    expect(() => cleanSvg(`<svg>${text}`)).toThrow(MarkupRefused);
  });

  it("opens no more for a tag that is cut off at the end than without it", () => {
    for (const cut of ["", "<g", "</iframe></foreignObject><g"])
      expect(
        observed(() => void cleanSvg(`<svg><foreignObject><iframe>${"<b/>".repeat(2000)}${cut}`)).mostOpen,
        cut,
      ).toBeLessThan(10);
  });
});

describe("text in an iframe", () => {
  it("is cleaned on its own at most as often as the limit says, in a text in HTML", () => {
    for (const { around, piece } of [
      { around: "<svg><iframe>", piece: "<" },
      { around: "<svg><iframe>", piece: "&lt;" },
      { around: "<p>", piece: "<iframe></iframe>" },
    ]) {
      const text = (pieces: number): string => "<b>".repeat(10) + around + piece.repeat(pieces);
      const allowed = around === "<p>" ? MARKUP_FRAME_LIMIT : MARKUP_FRAME_LIMIT - 1;
      expect(observed(() => void cleanHtml(text(allowed))).parsers, piece).toBeLessThanOrEqual(MARKUP_FRAME_LIMIT + 1);
      expect(
        observed(() => expect(() => cleanHtml(text(allowed + 1))).toThrow(new MarkupRefused("frames-too-complex")))
          .parsers,
        piece,
      ).toBeLessThanOrEqual(MARKUP_FRAME_LIMIT + 1);
    }
  });

  it("is cleaned no more often in a field with many texts", () => {
    const texts = Array.from({ length: 85 }, (_, n) => `${n}<svg><iframe>${"<".repeat(MARKUP_FRAME_LIMIT - 10)}`);
    const clean = (): unknown => sanitizeBySchema({ type: "array", items: { type: "string", format: "html" } }, texts);
    expect(
      observed(() => expect(clean).toThrow(new MarkupRefused("frames-too-complex", "/1"))).parsers,
    ).toBeLessThanOrEqual(MARKUP_FRAME_LIMIT + 5);
  });

  it("is never cleaned on its own in an SVG file", () => {
    for (const piece of ["<", "&lt;", "a<b"])
      expect(
        observed(() => void cleanSvg(`<svg><g><iframe>${piece.repeat(5000)}</iframe></g></svg>`)).parsers,
        piece,
      ).toBeLessThan(5);
  });
});
