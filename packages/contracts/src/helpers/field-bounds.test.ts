import { describe, expect, it } from "vitest";
import { validateSchema } from "@michaelthielemann/kestrel/schema";
import {
  decimalsOfSentence,
  decimalsSentence,
  isDecimals,
  MAX_DECIMALS,
  textLength,
  withinDecimals,
} from "./field-bounds.ts";

describe("textLength", () => {
  it.each<[string, number]>([
    ["", 0],
    ["abc", 3],
    ["für", 3],
    ["a\r\nb", 4],
    ["\u{1f600}\u{1f600}", 2],
    ["e\u0301", 2],
    ["\u{1f468}\u200d\u{1f469}", 3],
    ["a\ud83d", 2],
    ["\ude00\ud83d", 2],
  ])("counts %j as %i, like the length bounds of a schema", (text, length) => {
    expect(textLength(text)).toBe(length);
    expect(validateSchema({ type: "string", minLength: length, maxLength: length }, text)).toEqual([]);
  });
});

describe("withinDecimals", () => {
  it.each<[number, number]>([
    [0.07, 2],
    [19.99, 2],
    [1.1, 2],
    [-0.29, 2],
    [-0, 2],
    [5, 2],
    [5, 0],
    [1e21, 2],
    [123456789.12, 2],
    [0.1, 1],
    [1e-7, 7],
    [0.1, MAX_DECIMALS],
  ])("allows %d with %i decimal places", (value, decimals) => {
    expect(withinDecimals(value, decimals)).toBe(true);
  });

  it.each<[number, number]>([
    [1.239, 2],
    [1.005, 2],
    [1.00000001, 2],
    [-0.001, 2],
    [1e-7, 6],
    [0.1 + 0.2, 2],
    [1.5, 0],
  ])("refuses %d with %i decimal places", (value, decimals) => {
    expect(withinDecimals(value, decimals)).toBe(false);
  });

  it("allows every value written with two decimal places", () => {
    const refused = Array.from({ length: 100_001 }, (_, cents) => Number((cents / 100).toFixed(2))).filter(
      (value) => !withinDecimals(value, 2),
    );
    expect(refused).toEqual([]);
  });
});

describe("isDecimals", () => {
  it.each([0, 1, 2, MAX_DECIMALS])("takes %s", (value) => {
    expect(isDecimals(value)).toBe(true);
    expect(() => withinDecimals(1.5, value)).not.toThrow();
  });

  it.each([-1, 1.5, MAX_DECIMALS + 1, Number.NaN, Number.POSITIVE_INFINITY, "2", null, undefined, { max: 2 }])(
    "refuses %j",
    (value) => {
      expect(isDecimals(value)).toBe(false);
    },
  );
});

describe("decimalsSentence", () => {
  it.each([
    [0, "must have at most 0 decimal places"],
    [1, "must have at most 1 decimal place"],
    [2, "must have at most 2 decimal places"],
    [MAX_DECIMALS, "must have at most 100 decimal places"],
  ])("says what %i allows and leads back to it", (decimals, sentence) => {
    expect(decimalsSentence(decimals)).toBe(sentence);
    expect(decimalsOfSentence(sentence)).toBe(decimals);
  });

  it.each([
    "must be number",
    "must have at most two decimal places",
    "must have at most 2 decimal places.",
    "must have at most 1 decimal places",
    "must have at most 2 decimal place",
    "must have at most 002 decimal places",
    "must have at most 999 decimal places",
    "",
  ])("knows no number of places in %j", (sentence) => {
    expect(decimalsOfSentence(sentence)).toBeUndefined();
  });
});
