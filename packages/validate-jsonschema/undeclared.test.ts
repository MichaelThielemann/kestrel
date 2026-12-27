import { describe, expect, it } from "vitest";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createValidator } from "./impl.ts";

type Schema = Record<string, unknown>;

const TEXT: Schema = {
  type: "object",
  properties: {
    type: { const: "text" },
    html: { type: "string", format: "html", "x-kestrel-max-text": 5 },
    size: { enum: ["s", "m"] },
    rows: {
      type: "array",
      maxItems: 2,
      items: { type: "object", properties: { label: { type: "string" } }, additionalProperties: false },
    },
  },
  required: ["type"],
  additionalProperties: false,
};
const BODY: Schema = {
  type: "array",
  items: {
    oneOf: [
      TEXT,
      {
        type: "object",
        properties: { type: { const: "box" }, children: { type: "array", items: { $ref: "#" } } },
        required: ["type"],
        additionalProperties: false,
      },
    ],
  },
};

const make = (limits: { maxDepth?: number; maxNodes?: number } = {}, schema: Schema = BODY) =>
  createValidator({ schemas: { "notes.body": schema }, maxDepth: 32, maxNodes: 20_000, ...limits }, "/", silentLogger);
const nested = (levels: number): unknown => JSON.parse(`${"[".repeat(levels)}${"]".repeat(levels)}`) as unknown;

describe("validate/jsonschema withoutUndeclared", () => {
  it("keeps what breaks a rule of the schema beside what it leaves out", async () => {
    const validator = await make();
    const kept = {
      type: "text",
      html: "<p>longer than five</p>",
      size: "xl",
      rows: [{ label: "a" }, { label: "b" }, { label: 3 }],
    };
    expect(validator.withoutUndeclared("notes.body", [{ ...kept, old: 1 }, { type: "gone" }])).toEqual({
      value: [kept],
    });
  });

  it("leaves parts out of a value with HTML that a rule cannot read", async () => {
    const validator = await make();
    const html = `${"<div>".repeat(600)}x${"</div>".repeat(600)}`;
    expect(validator.withoutUndeclared("notes.body", [{ type: "text", html, old: 1 }])).toEqual({
      value: [{ type: "text", html }],
    });
  });

  it("answers a value over maxDepth or maxNodes as unread, with the limit and what the value has", async () => {
    const validator = await make({ maxDepth: 4, maxNodes: 6 });
    expect(validator.withoutUndeclared("notes.body", nested(6))).toEqual({
      unread: {
        cause: "it nests 5 levels deep and maxDepth of validate-jsonschema allows 4",
        fix: "take out lists and objects that only wrap others, or raise maxDepth",
      },
    });
    expect(validator.withoutUndeclared("notes.body", [1, 2, 3, 4, 5, 6])).toEqual({
      unread: {
        cause: "it holds 7 values and maxNodes of validate-jsonschema allows 6",
        fix: "spread the content over several entries, or raise maxNodes",
      },
    });
  });

  it("reads up to 512 levels when maxDepth is raised, and never runs out of call stack above them", async () => {
    const validator = await make({ maxDepth: 100_000, maxNodes: 1_000_000 }, { type: "array", items: { $ref: "#" } });
    expect(validator.withoutUndeclared("notes.body", nested(512))).toHaveProperty("value");
    for (const levels of [600, 5000])
      expect(validator.withoutUndeclared("notes.body", nested(levels))).toEqual({
        unread: {
          cause: `it nests ${levels - 1} levels deep and a json field may have 512`,
          fix: "take out lists and objects that only wrap others",
        },
      });
  });
});
