import { describe, expect, it } from "vitest";
import { applyEdits } from "./apply.ts";

describe("applyEdits", () => {
  it("splices non-overlapping edits in one pass", () => {
    const source = "abcdefgh";
    const { text, applied, conflicted } = applyEdits(source, [
      { file: "f", start: 1, end: 2, text: "X" },
      { file: "f", start: 5, end: 6, text: "Y" },
    ]);
    expect(text).toBe("aXcdeYgh");
    expect(applied).toHaveLength(2);
    expect(conflicted).toHaveLength(0);
  });

  it("lets an edit that fully contains an already-accepted one take its place", () => {
    const source = '  "a": "5.8.0",\n  "b": "1.0.0"\n';
    const bump = {
      file: "f",
      start: source.indexOf("5.8.0"),
      end: source.indexOf("5.8.0") + "5.8.0".length,
      text: "6.0.0",
    };
    const removeWholeLine = { file: "f", start: 0, end: source.indexOf("\n") + 1, text: "" };
    const { text, applied, conflicted } = applyEdits(source, [bump, removeWholeLine]);
    expect(text).toBe('  "b": "1.0.0"\n');
    expect(applied).toEqual([removeWholeLine]);
    expect(conflicted).toEqual([bump]);
  });

  it("keeps the edit with the higher start and drops the one it partially overlaps, on a genuine conflict", () => {
    const source = "abcdefgh";
    const higherStart = { file: "f", start: 4, end: 6, text: "Y" };
    const lowerStart = { file: "f", start: 2, end: 5, text: "X" };
    const { applied, conflicted } = applyEdits(source, [higherStart, lowerStart]);
    expect(applied).toEqual([higherStart]);
    expect(conflicted).toEqual([lowerStart]);
  });

  it("replaces every contained edit with the outer edit", () => {
    const source = "0123456789".repeat(11);
    const inner1 = { file: "f", start: 70, end: 80, text: "AAAAAAAAAAAAAAA" };
    const inner2 = { file: "f", start: 50, end: 60, text: "B" };
    const outer = { file: "f", start: 10, end: 100, text: "O" };
    const { text, applied, conflicted } = applyEdits(source, [inner1, inner2, outer]);
    expect(text).toBe(source.slice(0, 10) + "O" + source.slice(100));
    expect(applied).toEqual([outer]);
    expect(conflicted).toHaveLength(2);
    expect(conflicted).toContain(inner1);
    expect(conflicted).toContain(inner2);
  });

  it("drops the outer edit and keeps the rest when it partly overlaps a further edit", () => {
    const source = "0123456789".repeat(12);
    const inner1 = { file: "f", start: 70, end: 80, text: "AAAA" };
    const inner2 = { file: "f", start: 50, end: 60, text: "B" };
    const outer = { file: "f", start: 10, end: 100, text: "O" };
    const straddling = { file: "f", start: 95, end: 110, text: "C" };
    const { text, applied, conflicted } = applyEdits(source, [inner1, inner2, outer, straddling]);
    expect(text).toBe(
      source.slice(0, 50) + "B" + source.slice(60, 70) + "AAAA" + source.slice(80, 95) + "C" + source.slice(110),
    );
    expect(conflicted).toEqual([outer]);
    expect(applied).toEqual([inner2, inner1, straddling]);
  });

  it("keeps an insertion at the end of the outer edit", () => {
    const source = "0123456789".repeat(11);
    const inner1 = { file: "f", start: 70, end: 80, text: "A" };
    const outer = { file: "f", start: 10, end: 100, text: "O" };
    const insertion = { file: "f", start: 100, end: 100, text: "!" };
    const { text, applied, conflicted } = applyEdits(source, [inner1, outer, insertion]);
    expect(conflicted).toEqual([inner1]);
    expect(applied).toEqual([outer, insertion]);
    expect(text).toBe(source.slice(0, 10) + "O" + "!" + source.slice(100));
  });

  it("keeps an empty insertion at the start of the outer edit", () => {
    const source = "0123456789".repeat(11);
    const outer = { file: "f", start: 10, end: 100, text: "O" };
    const insertion = { file: "f", start: 10, end: 10, text: "!" };
    const { text, applied, conflicted } = applyEdits(source, [outer, insertion]);
    expect(conflicted).toEqual([]);
    expect(applied).toEqual([insertion, outer]);
    expect(text).toBe(source.slice(0, 10) + "!" + "O" + source.slice(100));
  });
});
