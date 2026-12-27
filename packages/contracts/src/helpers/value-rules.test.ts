import { describe, expect, it } from "vitest";
import { VALUE_RULE_CASES } from "../testing/valueRuleCases.ts";
import {
  brokenValueRules,
  patternRuleSentence,
  VALUE_RULES,
  valueRuleOfSentence,
  valueRuleSentence,
} from "./value-rules.ts";

describe("the built-in value rules", () => {
  it("are noEmptyContent, email and url", () => {
    expect(VALUE_RULES).toEqual(["noEmptyContent", "email", "url"]);
  });

  it.each(VALUE_RULE_CASES)("$rule on $kind $value: allowed $allowed", ({ value, rule, kind, allowed }) => {
    expect(brokenValueRules(value, [rule], kind)).toEqual(allowed ? [] : [rule]);
  });

  it("names every broken rule in the order of the list", () => {
    expect(brokenValueRules(" ", ["url", "noEmptyContent", "email"], "text")).toEqual([
      "url",
      "noEmptyContent",
      "email",
    ]);
    expect(brokenValueRules("a@example.org", ["url", "noEmptyContent", "email"], "text")).toEqual(["url"]);
    expect(brokenValueRules(" ", [], "text")).toEqual([]);
  });

  it("has a sentence per rule that names it and leads back to it", () => {
    for (const rule of VALUE_RULES) {
      expect(valueRuleSentence(rule)).toContain(`(rule ${rule})`);
      expect(valueRuleOfSentence(valueRuleSentence(rule))).toBe(rule);
    }
    expect(valueRuleOfSentence("must be string")).toBeUndefined();
    expect(valueRuleOfSentence("toString")).toBeUndefined();
  });

  it("judges a pattern rule only with a matcher", () => {
    const rules = ["email" as const, { pattern: "^x" }];
    const matches = (pattern: string, value: string) => new RegExp(pattern).test(value);
    expect(brokenValueRules("a", rules, "text")).toEqual(["email"]);
    expect(brokenValueRules("a", rules, "text", matches)).toEqual(["email", { pattern: "^x" }]);
    expect(brokenValueRules("x", rules, "text", matches)).toEqual(["email"]);
    expect(brokenValueRules("", rules, "text", matches)).toEqual([]);
  });

  it("has a sentence per place of a pattern rule that leads back to it", () => {
    expect(patternRuleSentence(12)).toContain("(rule pattern, place 12 in the list)");
    expect(valueRuleOfSentence(patternRuleSentence(12))).toEqual({ place: 12 });
    expect(valueRuleOfSentence(patternRuleSentence(0))).toBeUndefined();
    expect(valueRuleOfSentence(`${patternRuleSentence(1)} `)).toBeUndefined();
  });

  const hostile = (part: string) => part.repeat(Math.ceil(100_000 / part.length)).slice(0, 100_000);

  it.each([
    ["noEmptyContent", "text", "white space", hostile(" "), false],
    ["noEmptyContent", "text", "white space before one letter", `${hostile("\u3000")}a`, true],
    ["noEmptyContent", "html", "many opening brackets", hostile("<"), true],
    ["noEmptyContent", "html", "many unclosed tags", hostile("<p "), false],
    ["noEmptyContent", "html", "many unclosed quoted attributes", hostile('<a b="'), false],
    ["noEmptyContent", "html", "many unclosed comments", hostile("<!--"), false],
    ["noEmptyContent", "html", "many comment dashes", hostile("<!----!"), false],
    ["noEmptyContent", "html", "many unclosed end tags", hostile("</"), false],
    ["noEmptyContent", "html", "many unclosed declarations", hostile("<!"), false],
    ["noEmptyContent", "html", "a long run of ampersands", hostile("&"), true],
    ["noEmptyContent", "html", "a long unterminated reference", `&${hostile("a")}`, true],
    ["noEmptyContent", "html", "many white space references", hostile("&nbsp"), false],
    ["noEmptyContent", "html", "a long numeric reference", `&#${hostile("0")}32;`, false],
    ["noEmptyContent", "html", "many empty elements", hostile("<br>"), false],
    ["noEmptyContent", "html", "a long attribute run", `<p ${hostile("a= ")}>`, false],
    ["email", "text", "a long run before a missing @", hostile("a"), false],
    ["email", "text", "many dots before a missing @", hostile("a."), false],
    ["email", "text", "many dots after the @", `a@${hostile(".")}`, false],
    ["email", "text", "many hyphens after the @", `a@${hostile("-")}`, false],
    ["email", "text", "a long label with hyphens", `a@a${hostile("-")}`, false],
    ["email", "text", "many labels before a bad end", `a@${hostile("a.")}`, false],
    ["email", "text", "many long labels before a bad end", `a@${hostile(`${"a-".repeat(31)}a.`)}!`, false],
    ["email", "text", "many @", hostile("a@"), false],
    ["url", "text", "a long path", `https://example.org/${hostile("a/")}`, true],
    ["url", "text", "a long host", `https://${hostile("a.")}`, true],
    ["url", "text", "many slashes and no host", `https:${hostile("/")}`, false],
    ["url", "text", "a space at the end", `https://example.org/${hostile("a")} `, false],
  ] as const)("judges %s on %s with %s quickly", (rule, kind, _name, value, allowed) => {
    brokenValueRules(value, [rule], kind);
    const times = Array.from({ length: 5 }, () => {
      const started = performance.now();
      expect(brokenValueRules(value, [rule], kind)).toEqual(allowed ? [] : [rule]);
      return performance.now() - started;
    });
    expect(Math.min(...times)).toBeLessThan(50);
  });
});
