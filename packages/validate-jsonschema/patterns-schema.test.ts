import { describe, expect, it } from "vitest";
import { createValidator } from "./impl.ts";
import { compilePattern, schemaPatterns, unfollowedRefs } from "./patterns.ts";

const logger = { step() {}, info() {}, error() {} };

function validator(schema: Record<string, unknown>) {
  return createValidator({ schemas: { "notes.field": schema }, maxDepth: 32, maxNodes: 20_000 }, ".", logger);
}

describe("patterns of a project's schemas", () => {
  const places = (schema: unknown) =>
    schemaPatterns(schema)
      .map(({ place }) => place)
      .sort();

  it("finds a pattern under every keyword that holds a schema, and no other", () => {
    const at = (name: string) => ({ pattern: name });
    const schema = {
      $defs: { a: at("defs") },
      definitions: { a: at("definitions") },
      properties: { pattern: at("properties"), "a/b~": at("escaped") },
      patternProperties: { "^x": at("patternProperties") },
      dependentSchemas: { a: at("dependentSchemas") },
      dependencies: { a: at("dependencies") },
      items: [at("tuple")],
      additionalItems: at("additionalItems"),
      additionalProperties: at("additionalProperties"),
      unevaluatedItems: at("unevaluatedItems"),
      unevaluatedProperties: at("unevaluatedProperties"),
      propertyNames: at("propertyNames"),
      contains: at("contains"),
      contentSchema: at("contentSchema"),
      not: at("not"),
      if: at("if"),
      then: at("then"),
      else: at("else"),
      allOf: [at("allOf")],
      anyOf: [at("anyOf"), { items: at("items") }],
      oneOf: [at("oneOf")],
      prefixItems: [at("prefixItems")],
      "x-kestrel-filled-unless": at("filledUnless"),
      default: at("no"),
      const: at("no"),
      enum: [at("no")],
      examples: [at("no")],
      "x-other": at("no"),
    };
    expect(
      schemaPatterns(schema)
        .map(({ pattern }) => pattern)
        .sort(),
    ).toEqual([
      "^x",
      "additionalItems",
      "additionalProperties",
      "allOf",
      "anyOf",
      "contains",
      "contentSchema",
      "definitions",
      "defs",
      "dependencies",
      "dependentSchemas",
      "else",
      "escaped",
      "filledUnless",
      "if",
      "items",
      "not",
      "oneOf",
      "patternProperties",
      "prefixItems",
      "properties",
      "propertyNames",
      "then",
      "tuple",
      "unevaluatedItems",
      "unevaluatedProperties",
    ]);
    expect(places({ properties: { "a/b~": at("x") } })).toEqual(["#/properties/a~1b~0/pattern"]);
  });

  it("follows local references into any container, once each, also in a cycle", () => {
    const schema = {
      properties: {
        a: { $ref: "#/components/schemas/x" },
        b: { $ref: "#/shared/a%20b~1c" },
        c: { $ref: "#/components/schemas/x" },
        d: { $ref: "#/missing/x" },
        e: { $ref: "other.json#/x" },
      },
      components: {
        schemas: {
          x: { pattern: "x", properties: { again: { $ref: "#/components/schemas/x" }, deeper: { $ref: "#" } } },
        },
      },
      shared: { "a b/c": { pattern: "s" } },
      default: { $ref: "#/components/schemas/y" },
    };
    expect(places(schema)).toEqual(["#/components/schemas/x/pattern", "#/shared/a b~1c/pattern"]);
  });

  it("stops the boot for a pattern behind a reference into another container", async () => {
    const schema = {
      type: "object",
      properties: { a: { $ref: "#/components/schemas/x" } },
      components: { schemas: { x: { type: "string", pattern: "(?=a)" } } },
    };
    const failure = await validator(schema).then(
      () => "",
      (err: unknown) => String(err),
    );
    expect(failure).toContain("the pattern at #/components/schemas/x/pattern does not compile");
  });

  const unfollowable = [
    ["an anchor", { $ref: "#text" }, { $anchor: "text" }],
    ["an id", { $ref: "urn:example:text" }, { $id: "urn:example:text" }],
    ["an absolute address", { $ref: "https://example.org/text" }, { $id: "https://example.org/text" }],
  ] as const;

  it.each(unfollowable)("names the place of a reference through %s, which it cannot follow", (_name, ref, target) => {
    expect(
      unfollowedRefs({ type: "object", properties: { a: ref }, $defs: { t: { type: "string", ...target } } }),
    ).toEqual(["#/properties/a/$ref"]);
  });

  it("says where the reference stands and what to write when only the engine finds the pattern", async () => {
    const schema = {
      type: "object",
      properties: { a: { $ref: "#text" } },
      components: { t: { $anchor: "text", type: "string", pattern: "(?=a)" } },
    };
    const failure = await validator(schema).then(
      () => "",
      (err: unknown) => String(err),
    );
    expect(failure).toContain("notes.field");
    expect(failure).toContain('the pattern "(?=a)" does not compile: ');
    expect(failure).toContain(
      "the $ref at #/properties/a/$ref cannot be followed to say where it stands; refer by a JSON pointer such as #/$defs/name",
    );
  });

  it.each(["(a+)+$", "(.*a){12}$"])("runs %s as pattern and patternProperties in linear time", async (pattern) => {
    const v = await validator({
      type: "object",
      properties: { text: { type: "string", pattern } },
      patternProperties: { [pattern]: false },
    });
    const value = `${"a".repeat(199)}!`;
    const data = { text: value, [value]: 1 };
    v.check("notes.field", data);
    const started = performance.now();
    expect(v.check("notes.field", data).problems).toEqual([
      { path: "/text", message: `must match pattern "${pattern}"` },
    ]);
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
    [
      "pattern",
      { type: "object", properties: { code: { type: "string", pattern: "(?=a)" } } },
      "#/properties/code/pattern",
    ],
    ["patternProperties", { type: "object", patternProperties: { "(?!a)": true } }, "#/patternProperties/(?!a)"],
  ])("stops the boot for a lookahead in %s, with schema, place, cause and fix", async (_name, schema, place) => {
    const failure = await validator(schema).then(
      () => "",
      (err: unknown) => String(err),
    );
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
