import { beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Completeness } from "./completeness.ts";

/** What is required and what is declared inside a value, and which places are texts, as the suite tells it to the provider under test. */
export interface RequiredPlaces {
  /** The members of an object that must hold a value. */
  required?: readonly string[];
  /** What is required inside a member. */
  members?: Readonly<Record<string, RequiredPlaces>>;
  /** What is required inside every entry of a list. */
  entries?: RequiredPlaces;
  /** The members of an object that hold a text or `null`. */
  texts?: readonly string[];
  /** The only members an object can have; without it every member is declared. */
  known?: readonly string[];
  /** What holds for an object by the text in its member `type`; an object with another text there is no part of the field. */
  kinds?: Readonly<Record<string, RequiredPlaces>>;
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
  "notes.cards": { entries: { required: ["title"], texts: ["title", "caption"], members: { link: { texts: ["label"] }, rows: { entries: { texts: ["label"] } } } } },
  "notes.blocks": {
    entries: {
      kinds: {
        text: { known: ["type", "text", "rows"], required: ["text"], members: { rows: { entries: { known: ["label", "a/b"] } } } },
        box: { known: ["type", "children"], members: { children: { entries: { kinds: { text: { known: ["type", "text"] } } } } } },
      },
    },
  },
  "notes.link": { known: ["url", "label"] },
  "notes.teaser": { kinds: { text: { known: ["type", "text"] } } },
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

    describe("withoutEmptyTexts", () => {
      const without = (value: unknown) => completeness.withoutEmptyTexts("notes.cards", value);

      it("replaces an empty text by null at every depth, required or not", () => {
        expect(without([{ title: "", caption: "", link: { label: "", url: "/a" }, rows: [{ label: "" }, { label: "x" }] }, { title: "a", caption: "" }])).toEqual([
          { title: null, caption: null, link: { label: null, url: "/a" }, rows: [{ label: null }, { label: "x" }] },
          { title: "a", caption: null },
        ]);
      });

      it("keeps blank text, null, an empty list and what is no text, and adds no member", () => {
        const value = [{ title: " ", caption: null, rows: [], count: 0, done: false }, {}];
        expect(without(value)).toEqual([{ title: " ", caption: null, rows: [], count: 0, done: false }, {}]);
      });

      it("keeps an empty text at a place it does not know as a text that may be null", () => {
        const value = [{ title: "a", id: "", tags: [""], link: { url: "" } }];
        expect(without(value)).toEqual([{ title: "a", id: "", tags: [""], link: { url: "" } }]);
        expect(completeness.withoutEmptyTexts("notes.body", [{ title: "" }])).toEqual([{ title: "" }]);
      });

      it("keeps the order of the members", () => {
        expect(JSON.stringify(without([{ rows: [{ label: "" }], caption: "", z: 1, title: "a" }]))).toBe('[{"rows":[{"label":null}],"caption":null,"z":1,"title":"a"}]');
      });

      it("answers a value that is itself empty as it is", () => {
        expect(without("")).toBe("");
        expect(without(null)).toBeNull();
        expect(without(undefined)).toBeUndefined();
      });

      it("answers the same object where there is nothing to replace, a second time included", () => {
        const value = [{ title: "a", caption: null }];
        expect(without(value)).toBe(value);
        const replaced = without([{ title: "", caption: "" }]);
        expect(without(replaced)).toBe(replaced);
      });

      it("leaves the value as it was", () => {
        const value = [{ title: "", rows: [{ label: "" }] }];
        const before = structuredClone(value);
        expect(without(value)).not.toEqual(before);
        expect(value).toEqual(before);
      });

      it("throws for a target it does not know, also for a value without an empty text", () => {
        expect(() => completeness.withoutEmptyTexts("notes.nope", [{ title: "" }])).toThrow();
        expect(() => completeness.withoutEmptyTexts("notes.nope", null)).toThrow();
      });

      it("answers a value larger than it looks into as it is", () => {
        if (!Array.isArray(oversized)) return;
        const value = [{ title: "" }, ...boundaryCast<unknown[]>(oversized, "host")];
        expect(without(value)).toBe(value);
      });
    });

    describe("withoutUndeclared", () => {
      const declared = (value: unknown, target = "notes.blocks") => completeness.withoutUndeclared(target, value);

      it("leaves out an entry of a kind that is gone, at every depth, with all that stands inside it", () => {
        const text = { type: "text", text: "a" };
        expect(declared([text, { type: "gone", children: [text] }, { type: "box", children: [{ type: "box", children: [] }, text] }])).toEqual({ value: [text, { type: "box", children: [text] }] });
      });

      it("leaves out a member the object around it does not know, in a row too", () => {
        expect(declared([{ type: "text", text: "a", old: { deep: [1] }, rows: [{ label: "x", old: 1 }, { "a/b": 1, old: null }] }])).toEqual({ value: [{ type: "text", text: "a", rows: [{ label: "x" }, { "a/b": 1 }] }] });
        expect(declared({ url: "/a", old: "" }, "notes.link")).toEqual({ value: { url: "/a" } });
      });

      it("leaves out a hidden block as a whole when it does not know the mark `hidden`, so that no hidden block comes back as a visible one", () => {
        const text = (name: string, hidden?: unknown) => ({ type: "text", text: name, ...(hidden === undefined ? {} : { hidden }) });
        const value = [text("a"), text("b", true), { type: "box", children: [text("c", true), text("d", false)], hidden: "true" }, { type: "box", children: [text("e")], hidden: true }];
        expect(declared(value)).toEqual({ value: [text("a"), { type: "box", children: [text("d")] }] });
        expect(declared([{ type: "text", text: "a", rows: [{ label: "x", hidden: true }] }])).toEqual({ value: [{ type: "text", text: "a", rows: [{ label: "x" }] }] });
        expect(declared([{ title: "a", hidden: true }], "notes.body")).toEqual({ value: [{ title: "a", hidden: true }] });
      });

      it("keeps what breaks another rule: an empty required place, an entry of another shape, an object without a kind", () => {
        const value = [{ type: "text", text: "" }, "loose", 3, null, { text: "a" }];
        expect(declared(value)).toEqual({ value });
      });

      it("keeps every member of an object that is open", () => {
        const value = [{ title: "a", anything: { inside: [{ type: "gone" }] } }];
        expect(declared(value, "notes.body")).toEqual({ value });
      });

      it("answers the same object where there is nothing to leave out, and an empty value as it is", () => {
        const value = [{ type: "text", text: "a" }];
        expect(declared(value)).toHaveProperty("value", value);
        const answer = declared(value);
        expect("value" in answer && answer.value).toBe(value);
        for (const empty of [null, undefined, "", []]) expect(declared(empty)).toEqual({ value: empty });
      });

      it("leaves the value as it was", () => {
        const value = [{ type: "gone" }, { type: "text", text: "a", old: 1 }];
        const before = structuredClone(value);
        expect(declared(value)).toEqual({ value: [{ type: "text", text: "a" }] });
        expect(value).toEqual(before);
      });

      it("answers a value larger than it looks into as unread, with a cause and a fix", () => {
        if (oversized === undefined) return;
        for (const target of ["notes.blocks", "notes.remark"]) expect(declared(oversized, target)).toEqual({ unread: { cause: expect.stringMatching(/\S/) as unknown, fix: expect.stringMatching(/\S/) as unknown } });
      });

      it("throws for a target it does not know, also for a null value", () => {
        expect(() => declared([], "notes.nope")).toThrow();
        expect(() => declared(null, "notes.nope")).toThrow();
      });
    });

    describe("undeclared", () => {
      const parts = (value: unknown, limit = 100, target = "notes.blocks") => completeness.undeclared(target, value, limit);
      const text = { type: "text", text: "a" };

      it("names what withoutUndeclared leaves out, in the order of the value and each part without those inside it", () => {
        const value = [{ ...text, old: { deep: [1] }, rows: [{ label: "x", "a/b~c": 1 }] }, { type: "gone", children: [{ type: "gone" }] }, { type: "box", children: [text, { type: "gone" }] }];
        const places = [
          { path: "/0/old", kind: "member", name: "old" },
          { path: "/0/rows/0/a~1b~0c", kind: "member", name: "a/b~c" },
          { path: "/1", kind: "type", name: "gone" },
          { path: "/2/children/1", kind: "type", name: "gone" },
        ];
        expect(parts(value)).toEqual({ places, total: 4, unhidden: 0 });
        expect(parts(value, 1)).toEqual({ places: places.slice(0, 1), total: 4, unhidden: 0 });
        expect(parts(value, 0)).toEqual({ places: [], total: 4, unhidden: 0 });
        expect(parts({ type: "gone" }, 1, "notes.teaser")).toEqual({ places: [{ path: "", kind: "type", name: "gone" }], total: 1, unhidden: 0 });
      });

      it("counts the hidden blocks that would be visible without the parts it names", () => {
        const hidden = { ...text, hidden: true };
        const value = [hidden, { type: "box", hidden: true, children: [hidden, { ...text, hidden: "true" }] }, { type: "gone", hidden: true, children: [hidden] }, { ...text, rows: [{ label: "x", hidden: true }] }];
        expect(parts(value, 0)).toEqual({ places: [], total: 6, unhidden: 3 });
        expect(parts([{ title: "a", hidden: true }], 0, "notes.body")).toEqual({ places: [], total: 0, unhidden: 0 });
      });

      it("names nothing in a value that has nothing undeclared, whatever else is wrong with it", () => {
        for (const value of [null, undefined, "", [], [{ type: "text", text: "" }, "loose", 3, null, { text: "a" }]]) expect(parts(value)).toEqual({ places: [], total: 0, unhidden: 0 });
      });

      it("answers a value larger than it looks into as unread, as withoutUndeclared does", () => {
        if (oversized === undefined) return;
        expect(parts(oversized)).toEqual(completeness.withoutUndeclared("notes.blocks", oversized));
      });

      it("throws for a target it does not know and for a limit that is no whole number from 0", () => {
        expect(() => parts([], 1, "notes.nope")).toThrow();
        for (const limit of [-1, 1.5, Number.NaN]) expect(() => parts([], limit)).toThrow();
      });
    });
  });
}
