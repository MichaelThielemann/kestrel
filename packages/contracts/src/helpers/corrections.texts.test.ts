import { describe, expect, it } from "vitest";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { TransferReportLine } from "../transferContext.ts";
import { correctSentTexts, correctText, correctTexts, storableTexts } from "./corrections.texts.ts";
import { boundedPointer, CORRECTIONS_LIMIT, WRITTEN_LIMIT, withCorrections } from "./corrections.ts";

const TYPED = "\u0007 \u001b[2J\t\r\n\u0085\u2028\ufffe\u200b ";
const LONG = "x".repeat(WRITTEN_LIMIT + 1);

const context = (body: Record<string, unknown>, query: Record<string, unknown> = {}): Context =>
  createContext({ trigger: { kind: "http", name: "test" }, body, query });

describe("a text on its way into the store", () => {
  it("loses U+0000 and a surrogate without its partner and keeps every other character, white space at its edges too", () => {
    expect(correctText(`${TYPED}\u{1f600}`)).toEqual({ value: `${TYPED}\u{1f600}`, changes: [] });
    expect(correctText(` a\u0000b\ud800\u0007 `)).toEqual({
      value: " ab\u0007 ",
      changes: ["control-characters"],
      removed: ["U+0000", "U+D800"],
    });
  });

  it("is corrected wherever it stands in a value, with the place of each", () => {
    const value = {
      title: "a\u0000",
      blocks: [{ text: TYPED }, { "a/b": ["ok", "\udc00c"], n: 1, off: null, on: true }],
    };
    const { value: stored, corrected } = correctTexts(value, "/body");
    expect(stored).toEqual({
      title: "a",
      blocks: [{ text: TYPED }, { "a/b": ["ok", "c"], n: 1, off: null, on: true }],
    });
    expect(corrected.map((one) => ({ ...one, path: boundedPointer(one.path) }))).toEqual([
      { path: "/body/title", value: "a", changes: ["control-characters"], removed: ["U+0000"] },
      { path: "/body/blocks/1/a~1b/1", value: "c", changes: ["control-characters"], removed: ["U+DC00"] },
    ]);
    expect(correctTexts("a\u0000", "").corrected).toEqual([
      { path: "", value: "a", changes: ["control-characters"], removed: ["U+0000"] },
    ]);
  });

  it("answers the value itself when nothing is to be corrected, and leaves names of members, bytes and dates alone", () => {
    const value = { "a\u0000": { file: Buffer.from("a\u0000"), at: new Date(0) }, text: TYPED };
    expect(correctTexts(value, "")).toEqual({ value, corrected: [] });
    expect(storableTexts(value)).toBe(value);
    const parsed: unknown = JSON.parse('{"__proto__":{"text":"a\\u0000"}}');
    expect(JSON.stringify(storableTexts(parsed))).toBe('{"__proto__":{"text":"a"}}');
  });
});

describe("the texts a request sends", () => {
  it("are corrected in the payload and noted for the answer, each place once and a long text without its value", () => {
    const ctx = correctSentTexts(context({ title: "a\u0000", blocks: [{ text: `${LONG}\ud800` }], plain: TYPED }));
    expect(ctx.payload).toEqual({ title: "a", blocks: [{ text: LONG }], plain: TYPED });
    expect(withCorrections(ctx, {})).toEqual({
      _corrected: {
        corrections: [
          { path: "/title", written: "a", changes: ["control-characters"], removed: ["U+0000"] },
          { path: "/blocks/0/text", changes: ["control-characters"], removed: ["U+D800"] },
        ],
        total: 2,
      },
    });
    expect(correctSentTexts(ctx)).toEqual(ctx);
  });

  it("are named up to the limit and counted in full", () => {
    const ctx = correctSentTexts(context({ blocks: Array.from({ length: CORRECTIONS_LIMIT + 7 }, () => "a\u0000") }));
    const { _corrected } = withCorrections(ctx, {});
    expect([_corrected?.corrections.length, _corrected?.total]).toEqual([CORRECTIONS_LIMIT, CORRECTIONS_LIMIT + 7]);
    expect(
      correctSentTexts(context({ blocks: Array.from({ length: 200_000 }, () => "\u0000") })).corrections?.total,
    ).toBe(200_000);
  });

  it("leave a value alone that only the query carries, and a member another step corrects", () => {
    const sent = context({ folder: " a\u0000 ", title: "b\u0000" }, { filter: "c\u0000", title: "d\u0000" });
    const ctx = correctSentTexts(sent, { except: ["folder"] });
    expect(ctx.payload).toEqual({ filter: "c\u0000", folder: " a\u0000 ", title: "b" });
    const same = context({ title: "ok" }, { filter: "c\u0000" });
    expect(correctSentTexts(same)).toBe(same);
  });

  it("become lines of the report in the run of an import, with the value of the file", () => {
    const lines: TransferReportLine[] = [];
    const ctx: Context = {
      ...context({ title: "a\u0000", text: `${LONG}\u0000` }),
      transferJob: { mode: "import", report: (line) => void lines.push(line) },
    };
    correctSentTexts(ctx, { document: "settings" });
    expect(lines).toEqual([
      {
        reason: "corrected",
        document: "settings",
        field: "title",
        value: "a\u0000",
        written: "a",
        path: "/title",
        changes: ["control-characters"],
        removed: ["U+0000"],
      },
      {
        reason: "corrected",
        document: "settings",
        field: "text",
        path: "/text",
        changes: ["control-characters"],
        removed: ["U+0000"],
      },
    ]);
  });
});
