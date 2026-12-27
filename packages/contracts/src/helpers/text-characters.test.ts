import { describe, expect, it } from "vitest";
import {
  controlCharactersIn,
  REMOVED_LIMIT,
  removedCharacters,
  unstorableCharactersIn,
  withoutControlCharacters,
  withoutUnstorableCharacters,
} from "./text-characters.ts";

describe("helpers/text-characters", () => {
  it("names every control character with its code point and its position", () => {
    expect(controlCharactersIn("a\u0007b\tc\u{1f600}\u0085")).toEqual([
      { character: "U+0007", position: 1 },
      { character: "U+0009", position: 3 },
      { character: "U+0085", position: 7 },
    ]);
    expect(controlCharactersIn("max")).toEqual([]);
  });

  it("holds the C0 and C1 ranges, the two noncharacters and a surrogate without its partner, and nothing beside them", () => {
    const inRanges = (code: number) =>
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0xd800 && code <= 0xdfff) ||
      code === 0xfffe ||
      code === 0xffff;
    for (let code = 0; code <= 0xffff; code += 1) {
      const text = String.fromCharCode(code);
      if ((withoutControlCharacters(text) === "") !== inRanges(code)) expect.fail(`U+${code.toString(16)}`);
      if ((controlCharactersIn(text).length === 1) !== inRanges(code)) expect.fail(`U+${code.toString(16)}`);
    }
  });

  it("counts U+0000 and a surrogate without its partner as the characters no text column holds, and no other one", () => {
    for (let code = 0; code <= 0xffff; code += 1) {
      const text = String.fromCharCode(code);
      const holds = code !== 0 && (code < 0xd800 || code > 0xdfff);
      if ((withoutUnstorableCharacters(text) === text) !== holds) expect.fail(`U+${code.toString(16)}`);
      if ((unstorableCharactersIn(text).length === 0) !== holds) expect.fail(`U+${code.toString(16)}`);
    }
    expect(unstorableCharactersIn("a\u0000\u{1f600}\ude00\u0007")).toEqual([
      { character: "U+0000", position: 1 },
      { character: "U+DE00", position: 4 },
    ]);
    expect(withoutUnstorableCharacters("a\u0000\u{1f600}\ude00\u0007")).toBe("a\u{1f600}\u0007");
  });

  it("names each found character once, in the order they stand, up to the limit", () => {
    expect(removedCharacters(controlCharactersIn("\u0007a\u0000b\u0007"))).toEqual(["U+0007", "U+0000"]);
    const all = Array.from({ length: REMOVED_LIMIT + 1 }, (_, code) => String.fromCharCode(code)).join("");
    expect(removedCharacters(controlCharactersIn(all))).toHaveLength(REMOVED_LIMIT);
  });

  it("answers the same on every call", () => {
    expect([1, 2, 3].map(() => controlCharactersIn("\u0007").length)).toEqual([1, 1, 1]);
  });
});
