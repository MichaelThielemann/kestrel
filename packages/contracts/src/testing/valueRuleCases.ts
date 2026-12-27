import type { PatternRule, ValueKind, ValueRuleName } from "../helpers/value-rules.ts";

/** One value, one rule and whether the rule allows it, for a check of the same rule elsewhere, such as in a form. */
export interface ValueRuleCase {
  value: string;
  rule: ValueRuleName;
  /** `"html"` for rich text, where `noEmptyContent` judges the text and images of the markup. */
  kind: ValueKind;
  allowed: boolean;
}

function cases(rule: ValueRuleName, kind: ValueKind, allowed: boolean, values: readonly string[]): ValueRuleCase[] {
  return values.map((value) => ({ value, rule, kind, allowed }));
}

/** The shared cases of the built-in value rules. The HTML values are ones the sanitizer keeps the meaning of. */
export const VALUE_RULE_CASES: readonly ValueRuleCase[] = [
  ...cases("noEmptyContent", "text", true, [
    "",
    "a",
    "  a  ",
    "0",
    ".",
    "\u200b",
    "\u2060",
    "\ufeff",
    "<p></p>",
    "&nbsp;",
  ]),
  ...cases("noEmptyContent", "text", false, [" ", "   ", "\t\n\r", "\u00a0", "\u2003\u3000", "\u2028", "\u0085"]),
  ...cases("noEmptyContent", "html", true, [
    "",
    "<p>a</p>",
    "a",
    '<p><img src="https://example.org/a.png" alt=""></p>',
    '<IMG SRC="https://example.org/a.png">',
    "<p>\u200b</p>",
    "<p>&#8203;</p>",
    "<p>&amp;</p>",
    "<p>&lt;p&gt;</p>",
    "<p>1 < 2</p>",
    '<p title="a > b">c</p>',
  ]),
  ...cases("noEmptyContent", "html", false, [
    " ",
    "<p></p>",
    "<p> </p>",
    "<p><br></p>",
    "<p><br /></p>\n<p></p>",
    "<p>\u00a0</p>",
    "<p>&nbsp;</p>",
    "<p>&nbsp;&nbsp; &ensp;&emsp;&thinsp;</p>",
    "<p>&#160;&#xA0;&#Xa0;&#32;&#x3000;&#9;&#10;</p>",
    "<p>&Tab;&NewLine;&NonBreakingSpace;</p>",
    "<!-- a comment --><p></p>",
    "<p><!-- a > b --></p>",
    '<p class="a>b"></p>',
    '<ul><li><a href="https://example.org"> </a></li></ul>',
  ]),
  ...cases("email", "text", true, [
    "",
    "a@example.org",
    "first.last+tag@sub.example.org",
    "a@localhost",
    "o'brien@example.org",
    "a@xn--mller-kva.de",
    `a@${"b".repeat(63)}.org`,
  ]),
  ...cases("email", "text", false, [
    " ",
    "a",
    "a@",
    "@example.org",
    "a@@example.org",
    " a@example.org",
    "a@example.org ",
    "a@example.org\n",
    "a b@example.org",
    "a@example.org, b@example.org",
    "a@example.org;b@example.org",
    "Ada <a@example.org>",
    "mailto:a@example.org",
    "a@-example.org",
    "a@example-.org",
    "a@example..org",
    "a@example.org.",
    `a@${"b".repeat(64)}.org`,
    "müller@example.org",
    "a@müller.de",
  ]),
  ...cases("url", "text", true, [
    "",
    "http://example.org",
    "https://example.org/a/b?c=d&e=%20#f",
    "HTTPS://EXAMPLE.ORG",
    "http://localhost:8080/",
    "https://user:pw@example.org/",
    "https://müller.de/ü",
    "http://[::1]/",
  ]),
  ...cases("url", "text", false, [
    " ",
    "example.org",
    "www.example.org",
    "/a/b",
    "../a",
    "//example.org",
    "http:example.org",
    "http:/example.org",
    "http:\\\\example.org",
    "http://",
    "https://exa mple.org",
    " https://example.org",
    "https://example.org ",
    "https://example.org/a b",
    "https://exam\nple.org",
    "ht\ttps://example.org",
    "https://example.org/\u0000",
    "https://example.org/\u007f",
    "https://example.org/\u00a0",
    "https://example.org:99999",
    "ftp://example.org",
    "mailto:a@example.org",
    "javascript:alert(1)",
    "javascript://example.org/%0Aalert(1)",
    "data:text/plain,a",
  ]),
];

/** A case of a pattern rule, in RE2 syntax. It needs a matcher, see `brokenValueRules`. */
export interface PatternRuleCase extends Omit<ValueRuleCase, "rule"> {
  rule: PatternRule;
}

function patternCases(pattern: string, allowed: readonly string[], refused: readonly string[]): PatternRuleCase[] {
  const rule = { pattern };
  return [
    ...allowed.map((value) => ({ value, rule, kind: "text" as const, allowed: true })),
    ...refused.map((value) => ({ value, rule, kind: "text" as const, allowed: false })),
  ];
}

/** The shared cases of pattern rules, those in which RE2 and JavaScript differ included. */
export const PATTERN_RULE_CASES: readonly PatternRuleCase[] = [
  ...patternCases("^[A-Z]{2}[0-9]{4}$", ["", "AB1234"], [" ", "ab1234", "AB1234 ", "AB123", "AB1234\n"]),
  ...patternCases("[0-9]", ["a1b"], ["ab"]),
  ...patternCases("^\\s$", [" ", "\t"], ["\u00a0", "\u2003", "\u000b"]),
  ...patternCases("^\\S$", ["\u00a0", "\u000b"], [" "]),
  ...patternCases("^.$", ["\r", "\u2028", "\u{1f600}"], ["\n"]),
  ...patternCases("^\\p{L}+$", ["Zoë"], ["a1"]),
  ...patternCases("(?i)^abc$", ["ABC"], ["abd"]),
];
