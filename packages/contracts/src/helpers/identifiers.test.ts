import { describe, expect, it } from "vitest";
import { CORRECTION_CHANGES, correctFolder, correctName, correctRedirectAddress, type CorrectedValue } from "./identifiers.ts";
import { controlCharactersIn, removedCharacters } from "./text-characters.ts";
import { canonicalName } from "./user-names.ts";

const CONTROL = ["\u0000", "\u0007", "\t", "\n", "\u001f", "\u007f", "\u0085", "\u009f", "\ufffe", "\uffff", "\ud800", "\udc00"];

const from = (address: string) => correctRedirectAddress(address, "from");
const to = (address: string) => correctRedirectAddress(address, "to");

type Row = [given: string, value: string, changes: CorrectedValue["changes"]];

const NAMES: Row[] = [
  ["max", "max", []],
  ["Max Muster", "Max Muster", []],
  ["MAX", "MAX", []],
  ["ma\u200bx", "ma\u200bx", []],
  ["", "", []],
  ["  max\u00a0", "max", ["edge-white-space"]],
  ["ma\u0007x", "max", ["control-characters"]],
  ["Rene\u0301", "Ren\u00e9", ["unicode-form"]],
  ["e\u0007\u0301", "\u00e9", ["control-characters", "unicode-form"]],
  [" Rene\u0301\u0000 ", "Ren\u00e9", ["edge-white-space", "control-characters", "unicode-form"]],
  ["\u0007 ", "", ["edge-white-space", "control-characters"]],
];

const FROM: Row[] = [
  ["/", "/", []],
  ["/a", "/a", []],
  ["/a//b", "/a//b", []],
  ["/a b", "/a b", []],
  ["/Rene\u0301", "/Rene\u0301", []],
  ["", "", []],
  [" /a ", "/a", ["edge-white-space"]],
  ["/a\u0085b", "/ab", ["control-characters"]],
  ["a", "/a", ["address-form"]],
  ["/a/", "/a", ["address-form"]],
  ["/blog/**//", "/blog/**", ["address-form"]],
  ["a / /", "/a", ["edge-white-space", "address-form"]],
  [" / ", "/", ["edge-white-space"]],
  ["/ /", "/ /", []],
  [" // /\u0007", "// /", ["edge-white-space", "control-characters"]],
  ["\u0007 a/", "/a", ["edge-white-space", "control-characters", "address-form"]],
  ["//a/", "//a/", []],
  ["https://example.org/a/", "https://example.org/a/", []],
];

const TO: Row[] = [
  ["/b/", "/b/", []],
  ["?x=1", "/?x=1", ["address-form"]],
  ["b", "/b", ["address-form"]],
  ["HTTPS://Example.org/a/", "HTTPS://Example.org/a/", []],
  [" https://example.org ", "https://example.org", ["edge-white-space"]],
  ["/\u0007/evil.org", "//evil.org", ["control-characters"]],
  ["java\u0007script:alert(1)", "javascript:alert(1)", ["control-characters"]],
  [" //evil.org", "//evil.org", ["edge-white-space"]],
];

const FOLDERS: Row[] = [
  ["", "", []],
  ["a/b", "a/b", []],
  ["a b", "a b", []],
  [" a / b ", "a/b", ["edge-white-space"]],
  ["a\u0007/b", "a/b", ["control-characters"]],
  ["/a//b/", "a/b", ["address-form"]],
  ["a/ /b", "a/b", ["edge-white-space", "address-form"]],
  ["/", "", ["address-form"]],
  [" ", "", ["edge-white-space"]],
  ["../\u0007a", "../a", ["control-characters"]],
];

const TABLES: Array<[string, (value: string) => CorrectedValue, Row[]]> = [
  ["a name", correctName, NAMES],
  ["the from of a redirect", from, FROM],
  ["the to of a redirect", to, TO],
  ["a folder name", correctFolder, FOLDERS],
];

describe("helpers/identifiers", () => {
  it("knows these changes and no other", () => {
    expect(CORRECTION_CHANGES).toEqual(["edge-white-space", "control-characters", "unicode-form", "address-form", "shortened"]);
  });

  describe.each(TABLES)("%s", (_name, correct, rows) => {
    it.each(rows)("%j", (given, value, changes) => {
      const removed = removedCharacters(controlCharactersIn(given));
      expect(correct(given)).toEqual({ value, changes, ...(removed.length === 0 ? {} : { removed }) });
    });

    it("changes nothing in a second run", () => {
      for (const [given] of rows) expect(correct(correct(given).value).changes, JSON.stringify(given)).toEqual([]);
    });

    it("removes every control character wherever it stands", () => {
      for (const character of CONTROL) {
        const { value, changes, removed } = correct(`/a${character}b/c`);
        expect([value, removed], JSON.stringify(character)).toEqual([correct("/ab/c").value, removedCharacters(controlCharactersIn(character))]);
        expect(changes).toContain("control-characters");
      }
    });

    it("keeps a character outside the basic plane", () => {
      expect(correct("/\u{1f600}").value).toContain("\u{1f600}");
    });

    it("says a change exactly when the value differs", () => {
      const alphabet = ["a", " ", "/", "\u0007", "\u0301", "e", ":", "."];
      const texts = [""];
      for (let length = 0; length < 5; length += 1) for (const text of texts.filter((known) => known.length === length)) for (const letter of alphabet) texts.push(text + letter);
      for (const text of texts) {
        const once = correct(text);
        if (once.changes.length > 0 !== (once.value !== text)) expect.fail(`${JSON.stringify(text)} gives ${JSON.stringify(once)}`);
        if (correct(once.value).value !== once.value) expect.fail(`${JSON.stringify(text)} is corrected again after ${JSON.stringify(once)}`);
      }
    });
  });

  it("gives a name without control characters the form it is stored in today", () => {
    for (const [given] of NAMES) if (!correctName(given).changes.includes("control-characters")) expect(correctName(given).value).toBe(canonicalName(given));
  });

  it("corrects a long address in a time that grows with its length", () => {
    const started = performance.now();
    from(`${"/ ".repeat(200_000)}a${"/ ".repeat(200_000)}`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
