import { describe, expect, it } from "vitest";
import { createValidator } from "./impl.ts";
import { compilePattern } from "./patterns.ts";
import { schemaPatterns } from "./schema-patterns.ts";

const logger = { step() {}, info() {}, error() {} };

function validator(schema: Record<string, unknown>) {
  return createValidator({ schemas: { "notes.field": schema }, maxDepth: 32, maxNodes: 20_000 }, ".", logger);
}

describe("patterns of a project's schemas", () => {
  it("finds pattern and patternProperties at schema positions and nowhere else", () => {
    const schema = {
      $defs: { a: { pattern: "d" } },
      type: "object",
      properties: { pattern: { type: "string", pattern: "p" }, "a/b": { items: [{ pattern: "t" }] } },
      patternProperties: { "^x~": { not: { pattern: "n" } } },
      anyOf: [{ if: { pattern: "i" } }],
      "x-kestrel-filled-unless": { properties: { a: { pattern: "u" } } },
      default: { pattern: "no" },
      const: { pattern: "no" },
      enum: [{ pattern: "no" }],
      examples: [{ pattern: "no" }],
    };
    expect(schemaPatterns(schema).sort((a, b) => a.place.localeCompare(b.place))).toEqual(
      [
        { place: "#/$defs/a/pattern", pattern: "d" },
        { place: "#/anyOf/0/if/pattern", pattern: "i" },
        { place: "#/patternProperties/^x~0", pattern: "^x~" },
        { place: "#/patternProperties/^x~0/not/pattern", pattern: "n" },
        { place: "#/properties/a~1b/items/0/pattern", pattern: "t" },
        { place: "#/properties/pattern/pattern", pattern: "p" },
        { place: "#/x-kestrel-filled-unless/properties/a/pattern", pattern: "u" },
      ].sort((a, b) => a.place.localeCompare(b.place)),
    );
  });

  it.each(["(a+)+$", "(.*a){12}$"])("runs %s as pattern and patternProperties in linear time", async (pattern) => {
    const v = await validator({ type: "object", properties: { text: { type: "string", pattern } }, patternProperties: { [pattern]: false } });
    const value = `${"a".repeat(199)}!`;
    const data = { text: value, [value]: 1 };
    v.check("notes.field", data);
    const started = performance.now();
    expect(v.check("notes.field", data).problems).toEqual([{ path: "/text", message: `must match pattern "${pattern}"` }]);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("keeps the patterns of one schema apart", async () => {
    const v = await validator({ type: "object", properties: { a: { pattern: "^a$" }, b: { pattern: "^b$" } } });
    expect(v.check("notes.field", { a: "a", b: "b" }).ok).toBe(true);
    expect(v.check("notes.field", { a: "b", b: "a" }).problems.map((p) => p.path)).toEqual(["/a", "/b"]);
  });

  it("applies RE2 meaning, where white space is ASCII only", async () => {
    const v = await validator({ type: "string", pattern: "^\\s$" });
    expect(v.check("notes.field", " ").ok).toBe(true);
    expect(v.check("notes.field", "\u00a0").ok).toBe(false);
  });

  it.each([
    ["pattern", { type: "object", properties: { code: { type: "string", pattern: "(?=a)" } } }, "#/properties/code/pattern"],
    ["patternProperties", { type: "object", patternProperties: { "(?!a)": true } }, "#/patternProperties/(?!a)"],
  ])("stops the boot for a lookahead in %s, with schema, place, cause and fix", async (_name, schema, place) => {
    const failure = await validator(schema).then(() => "", (err: unknown) => String(err));
    expect(failure).toContain("notes.field");
    expect(failure).toContain(`the pattern at ${place} does not compile: `);
    expect(failure).toContain("invalid or unsupported Perl syntax");
    expect(failure).toContain("write it in RE2 syntax");
  });

  it("has a written-out class for what JavaScript matched with \\s", () => {
    const written = compilePattern("^[\\s\\v\\p{Z}\\x{feff}]$");
    const differing: number[] = [];
    for (let code = 0; code <= 0xffff; code += 1) {
      const char = String.fromCharCode(code);
      if (written.test(char) !== /^\s$/u.test(char)) differing.push(code);
    }
    expect(differing).toEqual([]);
  });
});
