import { describe, expect, it } from "vitest";
import {
  brokenValueRules,
  patternRuleSentence,
  valueRuleSentence,
} from "@michaelthielemann/kestrel-contracts/helpers/value-rules";
import { PATTERN_RULE_CASES, VALUE_RULE_CASES } from "@michaelthielemann/kestrel-contracts/testing/valueRuleCases";
import { createValidator } from "./impl.ts";
import { sanitize } from "./sanitize.ts";

const logger = { step() {}, info() {}, error() {} };

function validator(schema: Record<string, unknown>) {
  return createValidator({ schemas: { "notes.field": schema }, maxDepth: 32, maxNodes: 20_000 }, ".", logger);
}

const email = valueRuleSentence("email");
const filled = valueRuleSentence("noEmptyContent");
const url = valueRuleSentence("url");

describe("x-kestrel-rules", () => {
  it.each(VALUE_RULE_CASES)("$rule on $kind $value: allowed $allowed", async ({ value, rule, kind, allowed }) => {
    const v = await validator({
      type: "string",
      "x-kestrel-rules": [rule],
      ...(kind === "html" ? { format: "html" } : {}),
    });
    expect(v.check("notes.field", value).problems).toEqual(
      allowed ? [] : [{ path: "/", message: valueRuleSentence(rule) }],
    );
  });

  it("reports one problem per broken rule at the path of the value, next to the other keywords", async () => {
    const v = await validator({
      type: "array",
      items: {
        type: "object",
        properties: { contact: { type: "string", minLength: 2, "x-kestrel-rules": ["url", "email"] } },
      },
    });
    expect(v.check("notes.field", [{}, { contact: " " }]).problems).toEqual([
      { path: "/1/contact", message: url },
      { path: "/1/contact", message: email },
      { path: "/1/contact", message: "must NOT have fewer than 2 characters" },
    ]);
  });

  it("judges the sanitized value at an html node and the value itself elsewhere", async () => {
    const html = await validator({ type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] });
    const value = "<script>alert(1)</script><p> </p>";
    expect(html.check("notes.field", value).problems).toEqual([{ path: "/", message: filled }]);
    const plain = await validator({ type: "string", "x-kestrel-rules": ["noEmptyContent"] });
    expect(plain.check("notes.field", value).ok).toBe(true);
  });

  it("does not judge a value the sanitizer empties", async () => {
    const v = await validator({ type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] });
    expect(v.check("notes.field", "<script>alert(1)</script>").ok).toBe(true);
  });

  it("leaves the value as it is", async () => {
    const v = await validator({
      type: "object",
      properties: { body: { type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] } },
    });
    const value = { body: "<script>a</script><p>b</p>" };
    v.check("notes.field", value);
    expect(value).toEqual({ body: "<script>a</script><p>b</p>" });
  });

  it("has no rule for null beside a string in anyOf", async () => {
    const v = await validator({
      type: "object",
      properties: { contact: { anyOf: [{ type: "string", "x-kestrel-rules": ["email"] }, { type: "null" }] } },
    });
    expect(v.check("notes.field", { contact: null }).ok).toBe(true);
    expect(v.check("notes.field", { contact: "a@example.org" }).ok).toBe(true);
    expect(v.check("notes.field", { contact: "a" }).problems).toEqual([
      { path: "/contact", message: email },
      { path: "/contact", message: "must be null" },
    ]);
  });

  it("keeps the rule problem and drops the null branch of a nullable object around it", async () => {
    const nullable = {
      anyOf: [
        { type: "object", properties: { contact: { type: "string", "x-kestrel-rules": ["email"] } } },
        { type: "null" },
      ],
    };
    const v = await validator({ type: "object", properties: { person: nullable } });
    expect(v.check("notes.field", { person: { contact: "a" } }).problems).toEqual([
      { path: "/person/contact", message: email },
    ]);
  });

  it.each([
    ["an unknown name", ["phone"]],
    ["a name of an object", ["toString"]],
    ["a name twice", ["email", "email"]],
    ["an empty list", []],
    ["a single name", "email"],
    ["an object", { email: true }],
    ["a number in the list", [1]],
    ["a pattern that is no string", [{ pattern: 1 }]],
    ["an empty pattern", [{ pattern: "" }]],
    ["a second key beside the pattern", [{ pattern: "a", message: "b" }]],
    ["a pattern twice", [{ pattern: "a" }, { pattern: "a" }]],
  ])("stops the boot for %s", async (_name, rules) => {
    await expect(validator({ type: "string", "x-kestrel-rules": rules, maxLength: 10 })).rejects.toThrow(
      /notes\.field: x-kestrel-rules at # must be a non-empty list of unique rules, each noEmptyContent, email, url or \{"pattern":"<RE2 syntax>"\}/,
    );
  });

  it.each(PATTERN_RULE_CASES)("$rule.pattern on $value: allowed $allowed", async ({ value, rule, allowed }) => {
    const v = await validator({ type: "string", maxLength: 100, "x-kestrel-rules": [rule] });
    expect(v.check("notes.field", value).problems).toEqual(
      allowed ? [] : [{ path: "/", message: patternRuleSentence(1) }],
    );
  });

  it("names a broken pattern by its place in the list, one problem per rule", async () => {
    const v = await validator({
      type: "object",
      properties: {
        code: {
          type: "string",
          maxLength: 20,
          "x-kestrel-rules": [{ pattern: "^a" }, "email", { pattern: "b$" }, { pattern: "x" }],
        },
      },
    });
    expect(v.check("notes.field", { code: "x" }).problems).toEqual([
      { path: "/code", message: patternRuleSentence(1) },
      { path: "/code", message: email },
      { path: "/code", message: patternRuleSentence(3) },
    ]);
  });

  it("judges the sanitized value of an html node against a pattern", async () => {
    const v = await validator({
      type: "string",
      format: "html",
      maxLength: 100,
      "x-kestrel-rules": [{ pattern: "^<p>a</p>$" }],
    });
    expect(v.check("notes.field", "<p>a</p><script>b</script>").ok).toBe(true);
  });

  it("judges no rule on a value that maxLength refuses, counted in code points", async () => {
    const v = await validator({ type: "string", maxLength: 2, "x-kestrel-rules": [{ pattern: "^z" }, "email"] });
    expect(v.check("notes.field", "abc").problems).toEqual([
      { path: "/", message: "must NOT have more than 2 characters" },
    ]);
    expect(v.check("notes.field", "\u{1f600}\u{1f600}").problems).toEqual([
      { path: "/", message: patternRuleSentence(1) },
      { path: "/", message: email },
    ]);
  });

  it.each(["(a+)+$", "(.*a){12}$"])("matches %s against the largest allowed value quickly", async (pattern) => {
    const v = await validator({ type: "string", maxLength: 5000, "x-kestrel-rules": [{ pattern }] });
    const value = `${"a".repeat(4999)}!`;
    v.check("notes.field", value);
    const times = Array.from({ length: 5 }, () => {
      const started = performance.now();
      expect(v.check("notes.field", value).ok).toBe(false);
      return performance.now() - started;
    });
    expect(Math.min(...times)).toBeLessThan(50);
  });

  it("stops the boot for a pattern that does not compile, with target, place, cause and fix", async () => {
    const schema = {
      type: "object",
      properties: { code: { type: "string", maxLength: 5, "x-kestrel-rules": ["url", { pattern: "(?=a)" }] } },
    };
    await expect(validator(schema)).rejects.toThrow(
      /notes\.field: x-kestrel-rules at #\/properties\/code: the pattern in place 2 does not compile: .*invalid or unsupported Perl syntax.*; write it in RE2 syntax/,
    );
  });

  it("stops the boot for a pattern without maxLength beside it", async () => {
    await expect(
      validator({ type: "object", properties: { code: { type: "string", "x-kestrel-rules": [{ pattern: "a" }] } } }),
    ).rejects.toThrow(
      /notes\.field: x-kestrel-rules at #\/properties\/code: a pattern rule needs maxLength beside it.*; add maxLength/,
    );
  });

  it.each([
    "<p></p>",
    "<p> </p>",
    "<p>a</p>",
    "<b><b><b>",
    "<x></x>",
    "<x>a</x>",
    "<p",
    "<p ",
    "<!-- c -->",
    "<!-- c --><p></p>",
    "<script>a</script><p></p>",
    "<style>a</style>",
    "<textarea><p>a</p></textarea>",
    "<option>a</option><br>",
    "<title><p></p></title>",
    "<xmp><p></p></xmp>",
    "<img>",
    "<br><br/>&nbsp;",
    "<p><? a ?></p>",
    "<!-- <p> -->",
  ])("answers for the html value %j as for its sanitized form", async (value) => {
    const v = await validator({ type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] });
    expect(v.check("notes.field", value).ok).toBe(
      brokenValueRules(sanitize(value), ["noEmptyContent"], "html").length === 0,
    );
  });

  it.each([
    ["<b> repeated without maxLength", "<b>".repeat(100_000), {}],
    ["<b> repeated and a letter", `${"<b>".repeat(100_000)}a`, {}],
    ["a value above maxLength", "<script>".repeat(40_000), { maxLength: 100 }],
  ])("answers quickly for %s", async (_name, value, bound) => {
    const v = await validator({ type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"], ...bound });
    const started = performance.now();
    v.check("notes.field", value);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it.each([
    ["an object node", { type: "object", "x-kestrel-rules": ["email"] }, "#"],
    [
      "a list node",
      { type: "object", properties: { a: { type: "array", "x-kestrel-rules": ["email"] } } },
      "#/properties/a",
    ],
    ["a node without a type", { "x-kestrel-rules": ["email"] }, "#"],
    [
      "a node around alternatives",
      { anyOf: [{ type: "string" }, { type: "null" }], "x-kestrel-rules": ["email"] },
      "#",
    ],
  ])("stops the boot for the keyword on %s, with the node and the fix", async (_name, schema, place) => {
    const failure = await validator(schema).then(
      () => "",
      (err: unknown) => String(err),
    );
    expect(failure).toContain(
      `x-kestrel-rules at ${place} is on a node whose type is not "string"; put it on a node with "type": "string"`,
    );
  });

  it("stops the boot for the keyword beside a $ref, which would hide the html of the referenced node", async () => {
    const schema = {
      $defs: { rich: { type: "string", format: "html" } },
      type: "object",
      properties: { a: { type: "string", $ref: "#/$defs/rich", "x-kestrel-rules": ["noEmptyContent"] } },
    };
    const failure = await validator(schema).then(
      () => "",
      (err: unknown) => String(err),
    );
    expect(failure).toContain("x-kestrel-rules at #/properties/a stands beside $ref; put it on the referenced node");
  });

  const htmlRule = () => validator({ type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] });
  const sanitizedAnswer = (value: string) => brokenValueRules(sanitize(value), ["noEmptyContent"], "html").length === 0;

  it.each([
    '<p><image src="https://example.org/a.png"></p>',
    "<noembed><p></p></noembed>",
    "<noframes><p></p></noframes>",
    "<plaintext><p></p>",
    "<a title='<b>",
    "<p></p><p/",
    "<b\u00a0>",
    "</b>",
    "</p>",
    "</br>",
  ])("reads the html value %j as the sanitizer does", async (value) => {
    expect((await htmlRule()).check("notes.field", value).ok).toBe(sanitizedAnswer(value));
  });

  it("reads random html values as the sanitizer does", async () => {
    const fragments = [
      "<p>",
      "</p>",
      "<b>",
      "</b>",
      "<br>",
      "<br/>",
      "</br>",
      "<img>",
      "<li>",
      "</li>",
      "<ul>",
      "<pre>",
      "<table>",
      "<td>",
      "<p >",
      "<P>",
      " ",
      "\n",
      "\u00a0",
      "&nbsp;",
      "&nbsp",
      "&#32;",
      "&Tab;",
      "&ensp",
      "&",
      "#",
      ";",
      "a",
      "<",
      ">",
      "/",
      "p",
      "b",
      "=",
      '"',
      "'",
      "!",
      "-",
      "?",
      "\u0000",
      "<image>",
      "<noembed>",
      "<noframes>",
      "<plaintext>",
      "<script>",
      "</script>",
      "<title>",
      "<x>",
      "<a title='",
      "<!--",
      "-->",
      " src=x",
    ];
    let state = 20260101;
    const next = (bound: number) => {
      state = (state * 48271) % 2147483647;
      return state % bound;
    };
    const v = await htmlRule();
    const differing: string[] = [];
    for (let round = 0; round < 20_000; round += 1) {
      const value = Array.from(
        { length: 1 + next(6) },
        () => fragments[next(round % 2 === 0 ? 30 : fragments.length)],
      ).join("");
      if (v.check("notes.field", value).ok !== sanitizedAnswer(value)) differing.push(value);
    }
    expect(differing.slice(0, 10)).toEqual([]);
  });
});
