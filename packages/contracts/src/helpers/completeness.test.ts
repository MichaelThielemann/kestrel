import { describe, expect, it } from "vitest";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { documentGaps, GAP_LIMIT, isEmptyValue, type GapRules } from "./completeness.ts";

const RULES: GapRules = {
  type: "notes",
  fields: { title: { type: "text", required: true }, remark: "text", tags: { type: "json", required: true }, body: { type: "json" }, "a/b": { type: "number", required: true } },
  completeness: createFakeCompleteness({ "notes.body": { entries: { required: ["text"] } }, "other.title": { required: ["x"] } }),
};
const FULL = { title: "Hours", tags: ["x"], "a/b": 0 };

describe("isEmptyValue", () => {
  it("holds for a missing value, null, an empty text and an empty list only", () => {
    for (const value of [undefined, null, "", []]) expect(isEmptyValue(value)).toBe(true);
    for (const value of [false, 0, " ", [null], {}, Number.NaN]) expect(isEmptyValue(value)).toBe(false);
  });
});

describe("documentGaps", () => {
  it("finds nothing in a complete document and in optional fields that are empty", () => {
    expect(documentGaps(RULES, { ...FULL, remark: "", body: null })).toEqual({ paths: [], total: 0 });
  });

  it("names an empty required field and an empty place inside a field, in the order of the fields", () => {
    expect(documentGaps(RULES, { body: [{ text: "a" }, { text: "" }], tags: [], title: null })).toEqual({ paths: ["/title", "/tags", "/body/1/text", "/a~1b"], total: 4 });
  });

  it("names the field itself for a value that is too large to look into", () => {
    const completeness = createFakeCompleteness({ "notes.body": { entries: { required: ["text"] } } }, { maxNodes: 2 });
    expect(documentGaps({ ...RULES, completeness }, { ...FULL, body: [{ text: "a" }, { text: "b" }] })).toEqual({ paths: ["/body"], total: 1 });
  });

  it("judges the fields alone without a provider and for a field the provider does not know", () => {
    const { completeness: _completeness, ...alone } = RULES;
    void _completeness;
    expect(documentGaps(alone, { ...FULL, title: "", body: [{ text: "" }] })).toEqual({ paths: ["/title"], total: 1 });
    expect(documentGaps({ ...RULES, type: "other" }, { ...FULL, title: { x: "" }, body: [{ text: "" }] })).toEqual({ paths: ["/title/x"], total: 1 });
  });

  it("names at most the limit over all fields and counts them all", () => {
    const document = { title: "", tags: ["x"], "a/b": null, body: [{}, {}, {}] };
    expect(documentGaps(RULES, document, 3)).toEqual({ paths: ["/title", "/body/0/text", "/body/1/text"], total: 5 });
    expect(documentGaps(RULES, document, 0)).toEqual({ paths: [], total: 5 });
    expect(documentGaps(RULES, { ...FULL, body: Array.from({ length: 80 }, () => ({})) })).toMatchObject({ paths: { length: GAP_LIMIT }, total: 80 });
  });
});
