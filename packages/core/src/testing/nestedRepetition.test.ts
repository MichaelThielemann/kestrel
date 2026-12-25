import { describe, it, expect } from "vitest";
import { findNestedRepetition } from "./nestedRepetition.ts";

describe("findNestedRepetition", () => {
  it.each([
    ["(a+)+$", "(a+)+"],
    ["^(?:a*)*$", "(?:a*)*"],
    ["^(\\d+\\.?)+$", "(\\d+\\.?)+"],
    ["^([a-z]+)*x", "([a-z]+)*"],
    ["^(?:(?:ab)+c)+$", "(?:(?:ab)+c)+"],
    ["^x(y(z+))*$", "(y(z+))*"],
    ["^(?:a|b+){2,}$", "(?:a|b+){2,}"],
    ["^(?:a?){25}$", "(?:a?){25}"],
    ["^(?:-[a-z-]+)*$", "(?:-[a-z-]+)*"],
    ["^(?:-a+a+)*$", "(?:-a+a+)*"],
    ["^(?:-?[a-z]+)*$", "(?:-?[a-z]+)*"],
    ["^(?=(a+)+b)", "(a+)+"],
    ["^(?:-\\x2d+)*$", "(?:-\\x2d+)*"],
    ["^(?:-\\u002d+)*$", "(?:-\\u002d+)*"],
    ["^(-)(?:-\\1+)*$", "(?:-\\1+)*"],
    ["^(?<n>-)(?:-\\k<n>+)*$", "(?:-\\k<n>+)*"],
  ])("names the nested repetition in %s", (pattern, group) => {
    expect(findNestedRepetition(pattern)).toBe(group);
  });

  it("misses repeated alternatives that overlap and reports a harmless group", () => {
    expect(findNestedRepetition("^(a|aa)+$")).toBeUndefined();
    expect(findNestedRepetition("^([a-z]+-)*$")).toBe("([a-z]+-)*");
  });

  it.each([
    "^[0-9a-f]{64}$",
    "^(0|[1-9][0-9]{0,8})$",
    "^[a-z0-9]+(?:-[a-z0-9]+)*$",
    "^(?:\\.[a-z]+){1,3}$",
    "^(?:ab)+$",
    "^(?:[0-9]{3})+$",
    "^(a+)?$",
    "^\\(a+\\)+$",
    "^(?:-\\x61+)*$",
    "^(?:-\\cM+)*$",
    "^[(+*]+$",
    "^a{,2}(?<name>b)+c*?$",
  ])("accepts %s", (pattern) => {
    expect(findNestedRepetition(pattern)).toBeUndefined();
  });
});
