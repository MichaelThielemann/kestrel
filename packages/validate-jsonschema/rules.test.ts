import { describe, expect, it } from "vitest";
import { valueRuleSentence } from "@michaelthielemann/kestrel-contracts/helpers/value-rules";
import { VALUE_RULE_CASES } from "@michaelthielemann/kestrel-contracts/testing/valueRuleCases";
import { createValidator } from "./impl.ts";

const logger = { step() {}, info() {}, error() {} };

function validator(schema: Record<string, unknown>) {
  return createValidator({ schemas: { "notes.field": schema }, maxDepth: 32, maxNodes: 20_000 }, ".", logger);
}

const email = valueRuleSentence("email");
const filled = valueRuleSentence("noEmptyContent");
const url = valueRuleSentence("url");

describe("x-kestrel-rules", () => {
  it.each(VALUE_RULE_CASES)("$rule on $kind $value: allowed $allowed", async ({ value, rule, kind, allowed }) => {
    const v = await validator({ type: "string", "x-kestrel-rules": [rule], ...(kind === "html" ? { format: "html" } : {}) });
    expect(v.check("notes.field", value).problems).toEqual(allowed ? [] : [{ path: "/", message: valueRuleSentence(rule) }]);
  });

  it("reports one problem per broken rule at the path of the value, next to the other keywords", async () => {
    const v = await validator({
      type: "array",
      items: { type: "object", properties: { contact: { type: "string", maxLength: 0, "x-kestrel-rules": ["url", "email"] } } },
    });
    expect(v.check("notes.field", [{}, { contact: " " }]).problems).toEqual([
      { path: "/1/contact", message: "must NOT have more than 0 characters" },
      { path: "/1/contact", message: url },
      { path: "/1/contact", message: email },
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
    const v = await validator({ type: "object", properties: { body: { type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] } } });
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
    const nullable = { anyOf: [{ type: "object", properties: { contact: { type: "string", "x-kestrel-rules": ["email"] } } }, { type: "null" }] };
    const v = await validator({ type: "object", properties: { person: nullable } });
    expect(v.check("notes.field", { person: { contact: "a" } }).problems).toEqual([{ path: "/person/contact", message: email }]);
  });

  it.each([
    ["an unknown name", ["phone"]],
    ["a name of an object", ["toString"]],
    ["a name twice", ["email", "email"]],
    ["an empty list", []],
    ["a single name", "email"],
    ["an object", { email: true }],
    ["a number in the list", [1]],
  ])("stops the boot for %s", async (_name, rules) => {
    await expect(validator({ type: "string", "x-kestrel-rules": rules })).rejects.toThrow(
      /notes\.field: x-kestrel-rules must be a non-empty list of unique rule names out of noEmptyContent, email, url/,
    );
  });
});
