import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compilePattern, matchesPattern, PatternError } from "./patterns.ts";

describe("patterns", () => {
  it("searches the value for the pattern, without anchors", () => {
    expect(compilePattern("a+$").test("xaa")).toBe(true);
    expect(compilePattern("a+$").test("aax")).toBe(false);
    expect(matchesPattern("b", "abc")).toBe(true);
    expect(matchesPattern("b", "ac")).toBe(false);
  });

  it("throws for a pattern that does not compile, with the cause", () => {
    expect(() => compilePattern("(a)\\1")).toThrow(PatternError);
    expect(() => compilePattern("(a)\\1")).toThrow(/invalid escape sequence/);
    expect(() => matchesPattern("(", "a")).toThrow(PatternError);
  });

  it("imports only the engine, so a browser bundle takes nothing else along", () => {
    const source = readFileSync(new URL("./patterns.ts", import.meta.url), "utf8");
    expect([...source.matchAll(/from "([^"]+)"/g)].map((found) => found[1])).toEqual(["re2js"]);
  });
});
