import { describe, expect, it } from "vitest";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import {
  documentGaps,
  GAP_LIMIT,
  incompleteCause,
  incompleteHint,
  incompleteIn,
  isEmptyValue,
  type GapRules,
} from "./completeness.ts";
import { MarkupRefused, unjudgedFailure } from "./markup.ts";

const RULES: GapRules = {
  type: "notes",
  fields: {
    title: { type: "text", required: true },
    remark: "text",
    tags: { type: "json", required: true },
    body: { type: "json" },
    "a/b": { type: "number", required: true },
  },
  completeness: createFakeCompleteness({
    "notes.body": { entries: { required: ["text"] } },
    "other.title": { required: ["x"] },
  }),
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
    expect(documentGaps(RULES, { body: [{ text: "a" }, { text: "" }], tags: [], title: null })).toEqual({
      paths: ["/title", "/tags", "/body/1/text", "/a~1b"],
      total: 4,
    });
  });

  it("names the place in the document, and the language, of a text that a rule cannot read", () => {
    const completeness = {
      targets: () => ["notes.a/b"],
      gaps: () => {
        throw new MarkupRefused("markup-too-deep", "/0/text");
      },
      withoutEmptyTexts: (_target: string, value: unknown) => value,
      withoutUndeclared: (_target: string, value: unknown) => ({ value }),
      undeclared: () => ({ places: [], total: 0, unhidden: 0 }),
    };
    const rules: GapRules = { type: "notes", fields: { "a/b": "json" }, completeness };
    expect(() => documentGaps(rules, { "a/b": [{}] })).toThrow(new MarkupRefused("markup-too-deep", "/a~1b/0/text"));
    let thrown: unknown;
    try {
      incompleteIn(rules, [
        { locale: "de", document: {} },
        { locale: "en", document: { "a/b": [{}] } },
      ]);
    } catch (error) {
      thrown = error;
    }
    if (!(thrown instanceof MarkupRefused)) throw new Error("the text was read");
    expect(unjudgedFailure("notes", thrown, "keeps notes/a from standing live", "shorten it")).toMatchObject({
      message:
        "notes: the HTML at /a~1b/0/text (en) keeps notes/a from standing live, because it has more than 512 elements inside each other, and reading it could keep the server busy",
      details: { reason: "markup-too-deep", field: "a/b", path: "/a~1b/0/text", locale: "en", depth: 513, limit: 512 },
      hint: "shorten it",
    });
  });

  it("takes a field the document does not hold for empty, also one named like an inherited member", () => {
    const fields: GapRules["fields"] = Object.fromEntries([["constructor", { type: "text", required: true }]]);
    expect(documentGaps({ type: "notes", fields }, {})).toEqual({ paths: ["/constructor"], total: 1 });
  });

  it("names the field itself for a value that is too large to look into", () => {
    const completeness = createFakeCompleteness({ "notes.body": { entries: { required: ["text"] } } }, { maxNodes: 2 });
    expect(documentGaps({ ...RULES, completeness }, { ...FULL, body: [{ text: "a" }, { text: "b" }] })).toEqual({
      paths: ["/body"],
      total: 1,
    });
  });

  it("judges the fields alone without a provider and for a field the provider does not know", () => {
    const { completeness: _completeness, ...alone } = RULES;
    void _completeness;
    expect(documentGaps(alone, { ...FULL, title: "", body: [{ text: "" }] })).toEqual({ paths: ["/title"], total: 1 });
    expect(documentGaps({ ...RULES, type: "other" }, { ...FULL, title: { x: "" }, body: [{ text: "" }] })).toEqual({
      paths: ["/title/x"],
      total: 1,
    });
  });

  it("names at most the limit over all fields and counts them all", () => {
    const document = { title: "", tags: ["x"], "a/b": null, body: [{}, {}, {}] };
    expect(documentGaps(RULES, document, 3)).toEqual({ paths: ["/title", "/body/0/text", "/body/1/text"], total: 5 });
    expect(documentGaps(RULES, document, 0)).toEqual({ paths: [], total: 5 });
    expect(documentGaps(RULES, { ...FULL, body: Array.from({ length: 80 }, () => ({})) })).toMatchObject({
      paths: { length: GAP_LIMIT },
      total: 80,
    });
  });
});

describe("incompleteIn", () => {
  it("answers null when no language has a gap", () => {
    expect(
      incompleteIn(RULES, [
        { locale: "de", document: FULL },
        { locale: "en", document: FULL },
      ]),
    ).toBeNull();
    expect(incompleteIn(RULES, [])).toBeNull();
  });

  it("names every language with a gap, the first one as the language of the answer", () => {
    const documents = [
      { locale: "de", document: FULL },
      { locale: "en", document: { ...FULL, title: "" } },
      { locale: "fr", document: { ...FULL, tags: [], title: null } },
    ];
    expect(incompleteIn(RULES, documents)).toEqual({
      locale: "en",
      gaps: [
        { locale: "en", paths: ["/title"], total: 1 },
        { locale: "fr", paths: ["/title", "/tags"], total: 2 },
      ],
      total: 3,
    });
  });

  it("names no language for a document that has none", () => {
    expect(incompleteIn(RULES, [{ document: { ...FULL, title: "" } }])).toEqual({
      gaps: [{ paths: ["/title"], total: 1 }],
      total: 1,
    });
  });

  it("judges a language by the fields named for it", () => {
    const empty = { title: "", tags: [], "a/b": null };
    expect(
      incompleteIn(RULES, [
        { locale: "de", document: empty, only: ["tags", "gone"] },
        { locale: "en", document: empty, only: [] },
      ]),
    ).toEqual({ locale: "de", gaps: [{ locale: "de", paths: ["/tags"], total: 1 }], total: 1 });
  });

  it("holds the limit over all languages, and still names each language and counts its places", () => {
    const empty = { title: "", tags: [], "a/b": null };
    const documents = ["de", "en", "fr"].map((locale) => ({ locale, document: empty }));
    expect(incompleteIn(RULES, documents, 4)).toEqual({
      locale: "de",
      gaps: [
        { locale: "de", paths: ["/title", "/tags", "/a~1b"], total: 3 },
        { locale: "en", paths: ["/title"], total: 3 },
        { locale: "fr", paths: [], total: 3 },
      ],
      total: 9,
    });
  });
});

describe("incompleteCause", () => {
  it("names the languages with the number of places in each", () => {
    const gap = (locale: string, total: number) => ({ locale, paths: [], total });
    expect(incompleteCause({ gaps: [{ paths: [], total: 2 }], total: 2 })).toBe("required fields are empty (2)");
    expect(incompleteCause({ locale: "de", gaps: [gap("de", 2)], total: 2 })).toBe(
      "required fields are empty in de (2)",
    );
    expect(incompleteCause({ locale: "de", gaps: [gap("de", 2), gap("en", 1)], total: 3 })).toBe(
      "required fields are empty in de (2) and en (1)",
    );
    expect(incompleteCause({ locale: "de", gaps: [gap("de", 2), gap("en", 1), gap("fr", 7)], total: 10 })).toBe(
      "required fields are empty in de (2), en (1) and fr (7)",
    );
  });
});

describe("incompleteHint", () => {
  const FILL = "fill the fields named under gaps, remove the row or hide the block";
  const found = (...locales: string[]) => ({
    gaps: locales.map((locale) => ({ locale, paths: [], total: 1 })),
    total: locales.length,
  });

  it("says how to close a gap, in a model without languages as well", () => {
    expect(incompleteHint({ gaps: [{ paths: ["/title"], total: 1 }], total: 1 })).toBe(FILL);
    expect(incompleteHint(found("de"), ["de"])).toBe(FILL);
  });

  it("names the removal of a translation, after what it costs, for a language that can go", () => {
    expect(incompleteHint(found("de", "en"), ["de"])).toBe(
      `${FILL}; removing a translation deletes its stored texts, and closes the gaps in en as well`,
    );
    expect(incompleteHint(found("en", "fr"), ["de"])).toBe(
      `${FILL}; removing a translation deletes its stored texts, and closes the gaps in en or fr as well`,
    );
  });
});
