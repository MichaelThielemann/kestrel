import { beforeEach, describe, expect, it } from "vitest";
import type { Completeness } from "./completeness.ts";

/** What is required inside a value, as the suite tells it to the provider under test. */
export interface RequiredPlaces {
  /** The members of an object that must hold a value. */
  required?: readonly string[];
  /** What is required inside a member. */
  members?: Readonly<Record<string, RequiredPlaces>>;
  /** What is required inside every entry of a list. */
  entries?: RequiredPlaces;
}

/** A provider under test. */
export interface CompletenessUnderTest {
  completeness: Completeness;
  /** A value larger than the provider looks into, whichever field it stands in; omitted by a provider without a limit. */
  oversized?: unknown;
}

const ROW: RequiredPlaces = { required: ["label"], members: { parts: { entries: { required: ["name"] } } } };

const FIELDS: Readonly<Record<string, RequiredPlaces>> = {
  "notes.body": { entries: { required: ["title", "count", "done", "tags"], members: { rows: { entries: ROW }, range: { required: ["from", "to"] } } } },
  "notes.period": { required: ["from", "to"] },
  "notes.keys": { required: ["c~d", "a/b", "B"] },
  "notes.inherited": { required: ["toString", "constructor"] },
  "notes.remark": { members: { rows: { entries: {} } } },
};

const FULL = { title: "Hours", count: 0, done: false, tags: ["a"] };

/** The suite every `completeness@1` provider passes; `make` answers a provider that knows exactly the given fields. */
export function completenessContractTests(make: (fields: Readonly<Record<string, RequiredPlaces>>) => Promise<CompletenessUnderTest>) {
  describe("completeness@1", () => {
    let completeness: Completeness;
    let oversized: unknown;

    beforeEach(async () => {
      ({ completeness, oversized } = await make(FIELDS));
    });

    const gaps = (value: unknown, limit = 100) => completeness.gaps("notes.body", value, limit);

    it("lists every field it looks into, one without a required place included", () => {
      expect([...completeness.targets()].sort()).toEqual(Object.keys(FIELDS).sort());
    });

    it("finds nothing in a complete value, where false, 0 and blank text are values", () => {
      expect(gaps([FULL, { ...FULL, title: " ", range: { from: 0, to: 0 }, rows: [{ label: "x", parts: [{ name: "y" }] }] }])).toEqual({ paths: [], total: 0 });
    });

    it("names a place that is missing or holds null, an empty text or an empty list", () => {
      expect(gaps([{ ...FULL, title: "" }, { ...FULL, title: null }, { ...FULL, tags: [] }, { title: "a", count: 1, done: true }])).toEqual({
        paths: ["/0/title", "/1/title", "/2/tags", "/3/tags"],
        total: 4,
      });
    });

    it("looks into nested objects and lists at every depth", () => {
      const value = [{ ...FULL, range: { from: 1, to: null }, rows: [{ label: "x", parts: [{ name: "y" }, { name: "" }, {}] }, { label: "" }] }];
      expect(gaps(value)).toEqual({ paths: ["/0/range/to", "/0/rows/0/parts/1/name", "/0/rows/0/parts/2/name", "/0/rows/1/label"], total: 4 });
    });

    it("does not ask for what is inside an optional place that is empty", () => {
      expect(gaps([{ ...FULL, rows: [], range: null }, FULL])).toEqual({ paths: [], total: 0 });
    });

    it("answers in the order of the value: entries by index, members as held, missing members last", () => {
      const entries = Array.from({ length: 11 }, () => ({ ...FULL, title: "" }));
      expect(gaps(entries).paths).toEqual(entries.map((_, index) => `/${index}/title`));
      expect(gaps([{ rows: [{ label: "" }], tags: [], title: "", done: true }]).paths).toEqual(["/0/rows/0/label", "/0/tags", "/0/title", "/0/count"]);
    });

    it("answers the members an object lacks by name, in code unit order, whatever order the rules name them in", () => {
      expect(gaps([{ range: {} }]).paths).toEqual(["/0/range/from", "/0/range/to", "/0/count", "/0/done", "/0/tags", "/0/title"]);
      expect(completeness.gaps("notes.keys", {}, 10).paths).toEqual(["/B", "/a~1b", "/c~0d"]);
    });

    it("follows the order of the members, so two objects that differ in it alone get two lists", () => {
      expect(gaps([{ ...FULL, tags: [], title: "" }]).paths).toEqual(["/0/title", "/0/tags"]);
      expect(gaps([{ tags: [], title: "", count: 0, done: false }]).paths).toEqual(["/0/tags", "/0/title"]);
    });

    it("asks for an own member, not for one every object inherits", () => {
      expect(completeness.gaps("notes.inherited", {}, 10)).toEqual({ paths: ["/constructor", "/toString"], total: 2 });
      expect(completeness.gaps("notes.inherited", { constructor: "a", toString: "b" }, 10)).toEqual({ paths: [], total: 0 });
    });

    it("answers the same list for the same value", () => {
      const value = [{ rows: [{}, { parts: [{}] }] }, {}];
      const first = gaps(value);
      expect(first.total).toBeGreaterThan(8);
      expect(gaps(structuredClone(value))).toEqual(first);
    });

    it("names at most limit places and counts them all", () => {
      const value = [{ ...FULL, title: "" }, { ...FULL, title: "" }, { ...FULL, title: "" }];
      expect(gaps(value, 2)).toEqual({ paths: ["/0/title", "/1/title"], total: 3 });
      expect(gaps(value, 0)).toEqual({ paths: [], total: 3 });
    });

    it("refuses a limit that is not a whole number from 0", () => {
      for (const limit of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => gaps([FULL], limit)).toThrow();
    });

    it("answers paths from the value down, with / and ~ escaped", () => {
      expect(completeness.gaps("notes.period", { from: null, to: 1 }, 10)).toEqual({ paths: ["/from"], total: 1 });
      expect(completeness.gaps("notes.keys", { "a/b": "", "c~d": "", B: 1 }, 10)).toEqual({ paths: ["/a~1b", "/c~0d"], total: 2 });
    });

    it("finds nothing in a null or missing value and in a field without a required place", () => {
      expect(gaps(null)).toEqual({ paths: [], total: 0 });
      expect(gaps(undefined)).toEqual({ paths: [], total: 0 });
      expect(completeness.gaps("notes.remark", { text: "" }, 10)).toEqual({ paths: [], total: 0 });
    });

    it("leaves a value of another shape to the schema check", () => {
      expect(gaps("text")).toEqual({ paths: [], total: 0 });
      expect(gaps([1, "a", null, [], { ...FULL, title: 5, rows: {} }])).toEqual({ paths: [], total: 0 });
    });

    it("throws for a target it does not know, also for a null value", () => {
      expect(() => completeness.gaps("notes.nope", [], 10)).toThrow();
      expect(() => completeness.gaps("notes.nope", null, 0)).toThrow();
    });

    it("answers one gap with the empty pointer for a value larger than it looks into", () => {
      if (oversized === undefined) return;
      expect(gaps(oversized)).toEqual({ paths: [""], total: 1 });
      expect(gaps(oversized, 0)).toEqual({ paths: [], total: 1 });
    });

    it("finds nothing in such a value either where no place is required", () => {
      if (oversized === undefined) return;
      expect(completeness.gaps("notes.remark", oversized, 10)).toEqual({ paths: [], total: 0 });
    });

    it("leaves the value as it was", () => {
      const value = [{ title: "", rows: [{}] }];
      const before = structuredClone(value);
      gaps(value);
      expect(value).toEqual(before);
    });
  });
}
