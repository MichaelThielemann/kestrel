import { describe, it, expect } from "vitest";
import { cronMatches, cronSyntaxProblems, parseCron } from "./cronMatch.ts";

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi);

describe("cron", () => {
  it("* * * * * matches every minute", () => {
    expect(cronMatches(parseCron("* * * * *"), at(2026, 8, 27, 12, 34))).toBe(true);
  });

  it("0 3 * * * matches only 03:00", () => {
    const spec = parseCron("0 3 * * *");
    expect(cronMatches(spec, at(2026, 8, 27, 3, 0))).toBe(true);
    expect(cronMatches(spec, at(2026, 8, 27, 3, 1))).toBe(false);
    expect(cronMatches(spec, at(2026, 8, 27, 4, 0))).toBe(false);
  });

  it("supports steps, ranges and lists", () => {
    const spec = parseCron("*/15 9-17 1,15 * 1-5");
    expect(cronMatches(spec, at(2026, 9, 1, 9, 30))).toBe(true);
    expect(cronMatches(spec, at(2026, 9, 1, 9, 20))).toBe(false);
    expect(cronMatches(spec, at(2026, 9, 1, 18, 0))).toBe(false);
  });

  it("either day field matches when both are restricted", () => {
    const spec = parseCron("0 0 13 * 5");
    expect(cronMatches(spec, at(2026, 8, 13, 0, 0))).toBe(true);
    expect(cronMatches(spec, at(2026, 8, 14, 0, 0))).toBe(true);
    expect(cronMatches(spec, at(2026, 8, 15, 0, 0))).toBe(false);
  });

  it("treats 7 as Sunday", () => {
    expect(cronMatches(parseCron("0 0 * * 7"), at(2026, 8, 30, 0, 0))).toBe(true);
  });

  it("rejects invalid expressions", () => {
    expect(() => parseCron("* * * *")).toThrow(/5 fields/);
    expect(() => parseCron("60 * * * *")).toThrow(/outside 0-59/);
    expect(() => parseCron("* * * 13 *")).toThrow(/outside 1-12/);
    expect(() => parseCron("*/0 * * * *")).toThrow(/invalid step/);
    expect(() => parseCron("5-1 * * * *")).toThrow();
  });

  it("throws for every form outside the documented syntax, naming the field and the part", () => {
    const cases: Array<[string, RegExp]> = [
      ["-5 * * * *", /minute "-5"/],
      ["0- * * * *", /minute "0-"/],
      ["1-2-3 * * * *", /minute "1-2-3"/],
      ["0x1 * * * *", /minute "0x1"/],
      ["1e1 * * * *", /minute "1e1"/],
      ["+5 * * * *", /minute "\+5"/],
      ["*/0x5 * * * *", /minute "\*\/0x5"/],
      ["*/5/3 * * * *", /minute "\*\/5\/3"/],
      ["0 3 * * -1", /day of week "-1"/],
    ];
    for (const [expression, problem] of cases) {
      expect(() => parseCron(expression), expression).toThrow(problem);
    }
  });

  it("names one problem with its field for each form outside the documented syntax", () => {
    const cases: Array<[string, RegExp]> = [
      ["-5 * * * *", /^minute "-5": /],
      ["0- * * * *", /^minute "0-": /],
      ["1-2-3 * * * *", /^minute "1-2-3": /],
      ["0x1 * * * *", /^minute "0x1": /],
      ["1e1 * * * *", /^minute "1e1": /],
      ["+5 * * * *", /^minute "\+5": /],
      ["*/0x5 * * * *", /^minute "\*\/0x5": /],
      ["*/5/3 * * * *", /^minute "\*\/5\/3": /],
      ["0 3 * * -1", /^day of week "-1": /],
    ];
    for (const [expression, problem] of cases) {
      const problems = cronSyntaxProblems(expression);
      expect(problems, expression).toHaveLength(1);
      expect(problems[0], expression).toMatch(problem);
    }
  });

  it("finds no problem in the documented syntax and leaves a wrong field count to parseCron", () => {
    for (const expression of [
      "* * * * *",
      "0 3 * * *",
      "*/15 9-17 1,15 * 1-5",
      "0 0 13 * 5",
      "0 0 * * 7",
      "5-1 * * * *",
      "60 * * * *",
      "  0  3 * * *  ",
      "0-30/5 * * * *",
    ]) {
      expect(cronSyntaxProblems(expression), expression).toEqual([]);
    }
    expect(cronSyntaxProblems("* * * *")).toEqual([]);
    expect(cronSyntaxProblems("x y")).toEqual([]);
  });
});
