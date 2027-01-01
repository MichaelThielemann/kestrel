import { describe, it, expect, beforeEach } from "vitest";
import type { Result } from "./errors.ts";
import type { Document, Filter, Persistence, PersistenceError, Schema } from "./persistence2.ts";
import { expectErr, expectOk } from "./testing/result.ts";

interface Thing extends Document {
  name: string;
  n: number;
  done: boolean;
  meta: { tags: string[] };
}

export function persistenceContractTests(make: () => Promise<Persistence>) {
  describe("persistence@2", () => {
    let db: Persistence;
    beforeEach(async () => {
      db = await make();
      expectOk(await db.ensureCollection("things", { name: "string", n: "number", done: "boolean", meta: "json" }));
    });

    const seed = () =>
      db.createMany<Thing>("things", [
        { id: "a", name: "alpha", n: 1, done: false, meta: { tags: ["x"] } },
        { id: "b", name: "beta", n: 2, done: true, meta: { tags: [] } },
        { id: "c", name: "gamma", n: 3, done: false, meta: { tags: ["x", "y"] } },
      ]);

    const idsOf = async (filter: Filter) => expectOk(await db.findMany<Thing>("things", filter, { sort: { id: "asc" } })).items.map((d) => d.id);

    it("fills schema fields absent from the stored document with null on every read", async () => {
      expectOk(await db.createOne("things", { id: "bare", name: "bare" }));
      const expected = { id: "bare", name: "bare", n: null, done: null, meta: null };
      expect(expectOk(await db.findOne("things", { id: "bare" }))).toEqual(expected);
      expect(expectOk(await db.findMany("things", { id: "bare" })).items).toEqual([expected]);
      expect(expectOk(await db.updateOne("things", "bare", { n: 7 }))).toEqual({ ...expected, n: 7 });
    });

    it("rejects fields that are not in the schema", async () => {
      expectOk(await seed());
      await expect(db.findMany("things", { bogus: 1 })).rejects.toThrow(/unknown field "bogus"/);
      await expect(db.findOne("things", { bogus: 1 })).rejects.toThrow(/unknown field "bogus"/);
      await expect(db.count("things", { bogus: 1 })).rejects.toThrow(/unknown field "bogus"/);
      await expect(db.findMany("things", {}, { sort: { bogus: "asc" } })).rejects.toThrow(/unknown field "bogus"/);
      await expect(db.createOne("things", { name: "x", bogus: 1 })).rejects.toThrow(/unknown field "bogus"/);
      await expect(db.updateOne("things", "a", { bogus: 1 })).rejects.toThrow(/unknown field "bogus"/);
      await expect(db.updateMany("things", {}, { bogus: 1 })).rejects.toThrow(/unknown field "bogus"/);
    });

    it("ensureCollection is idempotent", async () => {
      expect(expectOk(await db.ensureCollection("things", { name: "string", n: "number", done: "boolean", meta: "json" }))).toBeUndefined();
    });

    it("a schema declaring id throws", async () => {
      await expect(db.ensureCollection("with_id", { id: "string", name: "string" })).rejects.toThrow(/id/);
    });

    it("unknown collection throws", async () => {
      await expect(db.findMany("nope", {})).rejects.toThrow();
    });

    it("createOne returns the document with the given id", async () => {
      const doc = expectOk(await db.createOne<Thing>("things", { id: "a", name: "alpha", n: 1, done: false, meta: { tags: [] } }));
      expect(doc).toEqual({ id: "a", name: "alpha", n: 1, done: false, meta: { tags: [] } });
    });

    it("createOne without id generates a unique string id", async () => {
      const x = expectOk(await db.createOne<Thing>("things", { name: "x", n: 0, done: false, meta: { tags: [] } }));
      const y = expectOk(await db.createOne<Thing>("things", { name: "y", n: 0, done: false, meta: { tags: [] } }));
      expect(typeof x.id).toBe("string");
      expect(x.id.length).toBeGreaterThan(0);
      expect(x.id).not.toBe(y.id);
    });

    it("createOne with an existing id is a CONFLICT", async () => {
      expectOk(await seed());
      expectErr(await db.createOne<Thing>("things", { id: "a", name: "dup", n: 0, done: false, meta: { tags: [] } }), "CONFLICT");
    });

    it("createMany returns all documents in order", async () => {
      const docs = expectOk(await seed());
      expect(docs.map((d) => d.id)).toEqual(["a", "b", "c"]);
    });

    it("findOne by id and by field, null when absent", async () => {
      expectOk(await seed());
      expect(expectOk(await db.findOne<Thing>("things", { id: "b" }))?.name).toBe("beta");
      expect(expectOk(await db.findOne<Thing>("things", { name: "gamma" }))?.id).toBe("c");
      expect(expectOk(await db.findOne<Thing>("things", { name: "nope" }))).toBeNull();
    });

    it("findMany with empty filter returns everything", async () => {
      expectOk(await seed());
      const page = expectOk(await db.findMany<Thing>("things", {}));
      expect(page.items.map((d) => d.id).sort()).toEqual(["a", "b", "c"]);
    });

    it("findMany combines conditions with AND", async () => {
      expectOk(await seed());
      const page = expectOk(await db.findMany<Thing>("things", { done: false, n: { gte: 2 } }));
      expect(page.items.map((d) => d.id)).toEqual(["c"]);
    });

    it("findMany supports eq, ne, gt, gte, lt, lte, in, like", async () => {
      expectOk(await seed());
      const ids = async (filter: Record<string, unknown>) => expectOk(await db.findMany<Thing>("things", filter, { sort: { n: "asc" } })).items.map((d) => d.id);
      expect(await ids({ n: { eq: 2 } })).toEqual(["b"]);
      expect(await ids({ n: { ne: 2 } })).toEqual(["a", "c"]);
      expect(await ids({ n: { gt: 1 } })).toEqual(["b", "c"]);
      expect(await ids({ n: { gte: 2 } })).toEqual(["b", "c"]);
      expect(await ids({ n: { lt: 2 } })).toEqual(["a"]);
      expect(await ids({ n: { lte: 2 } })).toEqual(["a", "b"]);
      expect(await ids({ name: { in: ["alpha", "gamma"] } })).toEqual(["a", "c"]);
      expect(await ids({ name: { like: "%a" } })).toEqual(["a", "b", "c"]);
      expect(await ids({ name: { like: "g_mma" } })).toEqual(["c"]);
      expect(await ids({ name: { like: "al%" } })).toEqual(["a"]);
    });

    it("like folds ASCII case only", async () => {
      expectOk(await seed());
      expectOk(
        await db.createMany<Thing>("things", [
          { id: "d", name: "Ärger", n: 4, done: false, meta: { tags: [] } },
          { id: "e", name: "ärger", n: 5, done: false, meta: { tags: [] } },
        ]),
      );
      expect(await idsOf({ name: { like: "AL%" } })).toEqual(["a"]);
      expect(await idsOf({ name: { like: "%MM%" } })).toEqual(["c"]);
      expect(await idsOf({ name: { like: "BETA" } })).toEqual(["b"]);
      expect(await idsOf({ name: { like: "Ärger" } })).toEqual(["d"]);
      expect(await idsOf({ name: { like: "ärger" } })).toEqual(["e"]);
      expect(await idsOf({ name: { like: "ÄRGER" } })).toEqual(["d"]);
    });

    it("like applies to the text form of non-string fields", async () => {
      expectOk(await seed());
      expect(await idsOf({ n: { like: "%" } })).toEqual(["a", "b", "c"]);
      expect(await idsOf({ n: { like: "%1%" } })).toEqual(["a"]);
      expect(await idsOf({ meta: { like: "%x%" } })).toEqual(["a", "c"]);
    });

    it("a missing field is null and satisfies no operator but eq/ne null", async () => {
      expectOk(await seed());
      expectOk(await db.createOne<Document>("things", { id: "d", name: "delta" }));
      expect(await idsOf({ n: { gt: 0 } })).toEqual(["a", "b", "c"]);
      expect(await idsOf({ n: { gte: 0 } })).toEqual(["a", "b", "c"]);
      expect(await idsOf({ n: { lt: 99 } })).toEqual(["a", "b", "c"]);
      expect(await idsOf({ n: { lte: 99 } })).toEqual(["a", "b", "c"]);
      expect(await idsOf({ n: { eq: 1 } })).toEqual(["a"]);
      expect(await idsOf({ n: { ne: 1 } })).toEqual(["b", "c"]);
      expect(await idsOf({ n: { in: [1, 2, 3] } })).toEqual(["a", "b", "c"]);
      expect(await idsOf({ n: { like: "%" } })).toEqual(["a", "b", "c"]);
      expect(await idsOf({ done: { ne: true } })).toEqual(["a", "c"]);
      expect(await idsOf({ n: null })).toEqual(["d"]);
      expect(await idsOf({ n: { eq: null } })).toEqual(["d"]);
      expect(await idsOf({ n: { ne: null } })).toEqual(["a", "b", "c"]);
      expect(await idsOf({ meta: { eq: null } })).toEqual(["d"]);
    });

    it("filters on a json field compare the value structurally", async () => {
      expectOk(await seed());
      expect(await idsOf({ meta: { tags: ["x"] } })).toEqual(["a"]);
      expect(await idsOf({ meta: { eq: { tags: [] } } })).toEqual(["b"]);
      expect(await idsOf({ meta: { ne: { tags: ["x"] } } })).toEqual(["b", "c"]);
      expect(await idsOf({ meta: { in: [{ tags: [] }, { tags: ["x", "y"] }] } })).toEqual(["b", "c"]);
    });

    it("reads a json filter value whose only key is an Object.prototype name as an equality value", async () => {
      expectOk(await db.ensureCollection("blobs", { payload: "json" }));
      const shadow = Object.fromEntries([["toString", 1]]);
      expectOk(await db.createOne("blobs", { id: "a", payload: shadow }));
      expectOk(await db.createOne("blobs", { id: "b", payload: { other: 1 } }));
      expect(expectOk(await db.findMany("blobs", { payload: shadow })).items.map((d) => d.id)).toEqual(["a"]);
    });

    it("in matches string, number, boolean and json values exactly", async () => {
      expectOk(await seed());
      expect(await idsOf({ id: { in: ["a", "c"] } })).toEqual(["a", "c"]);
      expect(await idsOf({ name: { in: ["alpha", "gamma"] } })).toEqual(["a", "c"]);
      expect(await idsOf({ name: { in: ["ALPHA"] } })).toEqual([]);
      expect(await idsOf({ n: { in: [1, 3] } })).toEqual(["a", "c"]);
      expect(await idsOf({ done: { in: [true] } })).toEqual(["b"]);
      expect(await idsOf({ meta: { in: [{ tags: ["x"] }] } })).toEqual(["a"]);
      expect(await idsOf({ n: { in: [] } })).toEqual([]);
    });

    it("findMany sorts, limits and offsets", async () => {
      expectOk(await seed());
      const page = expectOk(await db.findMany<Thing>("things", {}, { sort: { n: "desc" }, limit: 2, offset: 1 }));
      expect(page.items.map((d) => d.id)).toEqual(["b", "a"]);
    });

    it("findMany sorts strings", async () => {
      expectOk(await seed());
      const page = expectOk(await db.findMany<Thing>("things", {}, { sort: { name: "desc" } }));
      expect(page.items.map((d) => d.name)).toEqual(["gamma", "beta", "alpha"]);
    });

    it("findMany sorts strings by binary collation, not by locale", async () => {
      expectOk(await db.createMany<Document>("things", [{ id: "1", name: "alpha" }, { id: "2", name: "Beta" }, { id: "3", name: "Zulu" }, { id: "4", name: "apple" }]));
      const page = expectOk(await db.findMany<Thing>("things", {}, { sort: { name: "asc" } }));
      expect(page.items.map((d) => d.name)).toEqual(["Beta", "Zulu", "alpha", "apple"]);
    });

    it("findMany orders strings by their UTF-8 bytes, so a character beyond U+FFFF follows U+FFFD", async () => {
      expectOk(await db.createMany<Document>("things", [{ id: "1", name: "\u{1F600}" }, { id: "2", name: "\uFFFD" }, { id: "3", name: "z" }, { id: "4", name: "\uFFFD\u{1F600}" }]));
      const page = expectOk(await db.findMany<Thing>("things", {}, { sort: { name: "asc" } }));
      expect(page.items.map((d) => d.id)).toEqual(["3", "2", "4", "1"]);
      const above = expectOk(await db.findMany<Thing>("things", { name: { gt: "\uFFFD" } }, { sort: { name: "asc" } }));
      expect(above.items.map((d) => d.id)).toEqual(["4", "1"]);
    });

    describe("withTotal", () => {
      it("counts every match, not only the page, when it is true", async () => {
        expectOk(await seed());
        expect(expectOk(await db.findMany<Thing>("things", {}, { limit: 1, withTotal: true })).total).toBe(3);
        expect(expectOk(await db.findMany<Thing>("things", { done: false }, { limit: 1, withTotal: true })).total).toBe(2);
        expect(expectOk(await db.findMany<Thing>("things", {}, { sort: { n: "desc" }, limit: 2, offset: 1, withTotal: true })).total).toBe(3);
      });

      it("returns the items without a total when it is false or left out", async () => {
        expectOk(await seed());
        const skipped = expectOk(await db.findMany<Thing>("things", { done: false }, { sort: { id: "asc" }, limit: 1 }));
        expect(skipped.items.map((d) => d.id)).toEqual(["a"]);
        expect("total" in skipped).toBe(false);
        const refused = expectOk(await db.findMany<Thing>("things", { done: false }, { sort: { id: "asc" }, limit: 1 }));
        expect(refused.items.map((d) => d.id)).toEqual(["a"]);
        expect("total" in refused).toBe(false);
        expect("total" in expectOk(await db.findMany<Thing>("things", {}))).toBe(false);
      });

      it("types the result by the flag", async () => {
        expectOk(await seed());
        const counted = expectOk(await db.findMany<Thing>("things", {}, { withTotal: true }));
        const uncounted = expectOk(await db.findMany<Thing>("things", {}));
        const total: number = counted.total;
        // @ts-expect-error a page requested without a total has none
        void uncounted.total;
        expect(total).toBe(3);
      });
    });

    describe("indexes", () => {
      const schema: Schema = { name: "string", n: "number", done: "boolean", meta: "json" };
      const names = ["alpha", "beta", "gamma", "delta", "epsilon"];
      const fill = async (collection: string) => {
        expectOk(await db.createMany<Document>(collection, names.map((name, i) => ({ id: `r${i}`, name, n: i % 3, done: i % 2 === 0, meta: { i } }))));
      };
      const queries: Array<[Filter, { sort?: Record<string, "asc" | "desc">; limit?: number; offset?: number }]> = [
        [{ name: "beta" }, {}],
        [{ n: 1, done: false }, { sort: { id: "asc" } }],
        [{ n: { gte: 1 } }, { sort: { n: "desc", id: "asc" }, limit: 2, offset: 1 }],
        [{ name: { in: ["alpha", "gamma", "nope"] } }, { sort: { name: "asc" } }],
        [{ name: { like: "%a" } }, { sort: { name: "asc" } }],
        [{ done: true }, { sort: { n: "asc", name: "asc" }, limit: 2 }],
      ];

      it("returns the same results with and without indexes", async () => {
        expectOk(await db.ensureCollection("plain", schema));
        expectOk(await db.ensureCollection("indexed", schema, { indexes: [["name"], ["n", "done"], ["done", "n", "name"]] }));
        await fill("plain");
        await fill("indexed");
        for (const [filter, options] of queries) {
          const plain = expectOk(await db.findMany<Thing>("plain", filter, { ...options, withTotal: true }));
          const indexed = expectOk(await db.findMany<Thing>("indexed", filter, { ...options, withTotal: true }));
          expect(indexed).toEqual(plain);
        }
      });

      it("accepts the same declaration again, fewer indexes, none and an empty list", async () => {
        const indexes = [["name"], ["n", "done"]];
        expectOk(await db.ensureCollection("again", schema, { indexes }));
        expectOk(await db.ensureCollection("again", schema, { indexes }));
        expectOk(await db.ensureCollection("again", schema, { indexes: [["name"]] }));
        expectOk(await db.ensureCollection("again", schema, { indexes: [] }));
        expectOk(await db.ensureCollection("again", schema));
        expectOk(await db.createOne("again", { id: "x", name: "x" }));
        expect(expectOk(await db.findMany("again", { name: "x" })).items).toHaveLength(1);
      });

      it("keeps the documents and the results when indexes are added to a filled collection", async () => {
        expectOk(await db.ensureCollection("late", schema));
        await fill("late");
        const before = expectOk(await db.findMany<Thing>("late", { n: { gte: 1 } }, { sort: { id: "asc" }, withTotal: true }));
        expectOk(await db.ensureCollection("late", schema, { indexes: [["n"], ["name", "n"]] }));
        expect(expectOk(await db.findMany<Thing>("late", { n: { gte: 1 } }, { sort: { id: "asc" }, withTotal: true }))).toEqual(before);
      });

      it("accepts an index on a unique field and keeps the constraint", async () => {
        const unique: Schema = { email: { type: "string", unique: true }, name: "string" };
        expectOk(await db.ensureCollection("people", unique, { indexes: [["email"], ["name", "email"]] }));
        expectOk(await db.createOne("people", { id: "1", email: "a@x", name: "A" }));
        expectErr(await db.createOne("people", { id: "2", email: "a@x", name: "B" }), "CONFLICT");
        expectOk(await db.ensureCollection("people", unique, { indexes: [] }));
        expectErr(await db.createOne("people", { id: "3", email: "a@x", name: "C" }), "CONFLICT");
      });

      it("leaves the results of a partial schema call alone", async () => {
        expectOk(await db.ensureCollection("partial", schema, { indexes: [["name"], ["n"]] }));
        await fill("partial");
        expectOk(await db.ensureCollection("partial", { name: "string" }));
        expectOk(await db.ensureCollection("partial", schema));
        expect(expectOk(await db.findMany<Thing>("partial", { name: "beta" })).items.map((d) => d.id)).toEqual(["r1"]);
      });

      it("throws a wiring error for id, an unknown field, an empty list and a repeated field", async () => {
        await expect(db.ensureCollection("bad", schema, { indexes: [["id"]] })).rejects.toThrow(/id/);
        await expect(db.ensureCollection("bad", schema, { indexes: [["name", "id"]] })).rejects.toThrow(/id/);
        await expect(db.ensureCollection("bad", schema, { indexes: [["bogus"]] })).rejects.toThrow(/"bogus"/);
        await expect(db.ensureCollection("bad", schema, { indexes: [[]] })).rejects.toThrow(/no field/);
        await expect(db.ensureCollection("bad", schema, { indexes: [["name", "n", "name"]] })).rejects.toThrow(/twice/);
      });

      it("treats two identical lists as one index", async () => {
        expectOk(await db.ensureCollection("twin", schema, { indexes: [["name", "n"], ["name", "n"]] }));
        expectOk(await db.createOne("twin", { id: "1", name: "x", n: 1 }));
        expect(expectOk(await db.findMany("twin", { name: "x" })).items).toHaveLength(1);
      });
    });

    describe("retired fields", () => {
      it("keeps the values of a field the caller gave up and returns them when it is declared again", async () => {
        expectOk(await db.ensureCollection("legacy", { title: "string", teaser: "string" }));
        expectOk(await db.createOne("legacy", { id: "1", title: "a", teaser: "kept" }));
        expectOk(await db.ensureCollection("legacy", { title: "string" }, { retiredFields: ["teaser"] }));
        expect(expectOk(await db.findOne("legacy", { id: "1" }))).toMatchObject({ id: "1", title: "a" });
        expectOk(await db.ensureCollection("legacy", { title: "string", teaser: "string" }));
        expect(expectOk(await db.findOne("legacy", { id: "1" }))).toEqual({ id: "1", title: "a", teaser: "kept" });
      });

      it("ignores a retired name without a stored field", async () => {
        expectOk(await db.ensureCollection("fresh", { title: "string" }, { retiredFields: ["never_stored"] }));
      });

      it("throws a wiring error for a retired name that is also in the schema", async () => {
        await expect(db.ensureCollection("clash", { title: "string" }, { retiredFields: ["title"] })).rejects.toThrow(/"title"/);
      });
    });

    describe("fields outside the schema", () => {
      const TYPES = { note: "string", price: "number", hidden: "boolean", sold: "boolean", body: "json", tag: "json" } as const;
      const HELD = { note: 'a "text"\nü 😀', price: -0.1, hidden: false, sold: true, body: { b: [1, { a: null }], a: "\u0000" }, tag: "5" };
      const STORED = { note: HELD.note, price: -0.1, hidden: 0, sold: 1, body: JSON.stringify(HELD.body), tag: '"5"' };
      const undeclare = async (): Promise<void> => {
        expectOk(await db.ensureCollection("held", { title: "string", ...TYPES }));
        expectOk(await db.createOne("held", { id: "1", title: "a", ...HELD }));
        expectOk(await db.createOne("held", { id: "2", title: "b", note: "" }));
        expectOk(await db.ensureCollection("held", { title: "string" }, { retiredFields: ["note"] }));
      };

      it("are named, retired or not, and none where every field is declared", async () => {
        expectOk(await db.ensureCollection("held", { title: "string", ...TYPES }));
        expect(expectOk(await db.undeclaredFields("held"))).toEqual([]);
        await undeclare();
        expect(expectOk(await db.undeclaredFields("held")).sort()).toEqual(Object.keys(TYPES).sort());
        expect(expectOk(await db.findOne("held", { id: "1" }))).toEqual({ id: "1", title: "a" });
      });

      it("are read as they are stored, without those that hold nothing", async () => {
        await undeclare();
        expect(expectOk(await db.readUndeclared("held", "1"))).toEqual(STORED);
        expect(expectOk(await db.readUndeclared("held", "2"))).toEqual({ note: "" });
      });

      it("take the stored form back, so that a field declared again reads the same value", async () => {
        await undeclare();
        const values = expectOk(await db.readUndeclared("held", "1"));
        expectOk(await db.deleteOne("held", "1"));
        expectOk(await db.createOne("held", { id: "1", title: "back" }));
        expect(expectOk(await db.readUndeclared("held", "1"))).toEqual({});
        expectOk(await db.writeUndeclared("held", "1", values));
        expect(expectOk(await db.readUndeclared("held", "1"))).toEqual(STORED);
        expect(expectOk(await db.readUndeclared("held", "2"))).toEqual({ note: "" });
        expectOk(await db.ensureCollection("held", { title: "string", ...TYPES }));
        expect(expectOk(await db.findOne("held", { id: "1" }))).toEqual({ id: "1", title: "back", ...HELD });
      });

      it("are matched by a filter on their value once declared again, in whatever notation the JSON text was written", async () => {
        await undeclare();
        expectOk(await db.writeUndeclared("held", "1", { tag: '[ "q", 1.0 ]' }));
        expectOk(await db.writeUndeclared("held", "2", { tag: '["other"]' }));
        expectOk(await db.ensureCollection("held", { title: "string", ...TYPES }));
        const idsBy = async (tag: unknown): Promise<string[]> => expectOk(await db.findMany("held", { tag })).items.map((d) => d.id);
        expect(await idsBy(["q", 1])).toEqual(["1"]);
        expect(await idsBy({ in: [["q", 1]] })).toEqual(["1"]);
        expect(await idsBy({ ne: ["q", 1] })).toEqual(["2"]);
        expect(expectOk(await db.updateMany("held", { id: "1", tag: { eq: ["q", 1] } }, { title: "new" }))).toBe(1);
      });

      it("stay unique where they were: a value another document holds is named before the write and refused by it", async () => {
        const fields = { title: "string", sku: { type: "string", unique: true }, rank: { type: "number", unique: true }, note: "string" } as const;
        expectOk(await db.ensureCollection("goods", fields));
        expectOk(await db.createOne("goods", { id: "1", title: "a", sku: "X-1", rank: 1, note: "n" }));
        expectOk(await db.createOne("goods", { id: "2", title: "b" }));
        expectOk(await db.ensureCollection("goods", { title: "string" }));
        const values = { sku: "X-1", rank: 2, note: "n" };
        for (const id of ["2", "gone"]) expect(expectOk(await db.takenUndeclared("goods", id, values))).toEqual(["sku"]);
        expect(expectOk(await db.takenUndeclared("goods", "1", values))).toEqual([]);
        expect(expectOk(await db.takenUndeclared("goods", "2", { sku: null, rank: null, note: null }))).toEqual([]);
        expect(expectErr(await db.writeUndeclared("goods", "2", values), "CONFLICT").details).toMatchObject({ collection: "goods", field: "sku" });
        expect(expectOk(await db.readUndeclared("goods", "2"))).toEqual({});
        expectOk(await db.writeUndeclared("goods", "2", { rank: 2, note: "n" }));
        expectOk(await db.ensureCollection("goods", fields));
        expect(expectOk(await db.findOne("goods", { rank: 2 }))).toEqual({ id: "2", title: "b", sku: null, rank: 2, note: "n" });
      });

      it("are cleared by null and kept where they are not named", async () => {
        await undeclare();
        expectOk(await db.writeUndeclared("held", "1", {}));
        expectOk(await db.writeUndeclared("held", "1", { note: null, price: 7 }));
        expect(expectOk(await db.readUndeclared("held", "1"))).toEqual({ price: 7, hidden: 0, sold: 1, body: STORED.body, tag: STORED.tag });
      });

      it("stay as they are when the document is updated", async () => {
        await undeclare();
        expectOk(await db.updateOne("held", "1", { title: "new" }));
        expect(expectOk(await db.readUndeclared("held", "1"))).toEqual(STORED);
      });

      it("answer NOT_FOUND for a document that is not stored", async () => {
        await undeclare();
        expectErr(await db.readUndeclared("held", "none"), "NOT_FOUND");
        expectErr(await db.writeUndeclared("held", "none", { note: "x" }), "NOT_FOUND");
        expectErr(await db.writeUndeclared("held", "none", {}), "NOT_FOUND");
      });

      it("throw a wiring error for an unknown name, a declared one and an unknown collection", async () => {
        await undeclare();
        for (const name of ["never", "title", "id", "constructor"]) await expect(db.writeUndeclared("held", "1", { price: 1, [name]: "x" })).rejects.toThrow(`"${name}"`);
        await expect(db.undeclaredFields("nowhere")).rejects.toThrow(/nowhere/);
        await expect(db.readUndeclared("nowhere", "1")).rejects.toThrow(/nowhere/);
        await expect(db.writeUndeclared("nowhere", "1", {})).rejects.toThrow(/nowhere/);
        await expect(db.takenUndeclared("nowhere", "1", {})).rejects.toThrow(/nowhere/);
        await expect(db.takenUndeclared("held", "1", { never: "x" })).rejects.toThrow('"never"');
        expect(expectOk(await db.readUndeclared("held", "1"))).toEqual(STORED);
      });

      it("refuse a text the store cannot give back, and write nothing then", async () => {
        await undeclare();
        expect(expectErr(await db.writeUndeclared("held", "1", { price: 1, note: "a\u0000b" }), "TRANSIENT").details).toMatchObject({ reason: "text-not-storable", collection: "held", field: "note" });
        expect(expectOk(await db.readUndeclared("held", "1"))).toEqual(STORED);
      });
    });

    it("treats names that Object.prototype defines as unknown fields", async () => {
      expectOk(await seed());
      const sort: Record<string, "asc" | "desc"> = { ["constructor"]: "asc" as const };
      await expect(db.findMany("things", {}, { sort })).rejects.toThrow(/unknown field "constructor"/);
      await expect(db.findMany("things", { toString: 1 })).rejects.toThrow(/unknown field "toString"/);
      await expect(db.findMany("things", { hasOwnProperty: { eq: 1 } })).rejects.toThrow(/unknown field "hasOwnProperty"/);
      await expect(db.createOne("things", { name: "x", valueOf: 1 })).rejects.toThrow(/unknown field "valueOf"/);
    });

    it("stores null for an omitted field named like an Object.prototype member", async () => {
      const schema: Schema = {};
      schema["valueOf"] = "boolean";
      schema["constructor"] = "string";
      schema["toString"] = "json";
      expectOk(await db.ensureCollection("shadowed", schema));
      const created = expectOk(await db.createOne("shadowed", { id: "1" }));
      expect(created).toEqual({ id: "1", valueOf: null, constructor: null, toString: null });
      expect(expectOk(await db.findMany("shadowed", { valueOf: true })).items).toEqual([]);
    });

    it("findMany sorts null fields first ascending and last descending", async () => {
      expectOk(await seed());
      expectOk(await db.createOne<Document>("things", { id: "d", name: "delta" }));
      const order = async (dir: "asc" | "desc") => expectOk(await db.findMany<Thing>("things", {}, { sort: { n: dir } })).items.map((x) => x.id);
      expect(await order("asc")).toEqual(["d", "a", "b", "c"]);
      expect(await order("desc")).toEqual(["c", "b", "a", "d"]);
      expect(expectOk(await db.findMany<Thing>("things", {}, { sort: { done: "asc", id: "asc" } })).items.map((x) => x.id)).toEqual(["d", "a", "c", "b"]);
    });

    it("json fields round-trip", async () => {
      expectOk(await seed());
      expect(expectOk(await db.findOne<Thing>("things", { id: "c" }))?.meta).toEqual({ tags: ["x", "y"] });
    });

    it("count", async () => {
      expectOk(await seed());
      expect(expectOk(await db.count("things", {}))).toBe(3);
      expect(expectOk(await db.count("things", { done: false }))).toBe(2);
    });

    it("updateOne merges, keeps id and returns the document", async () => {
      expectOk(await seed());
      const doc = expectOk(await db.updateOne<Thing>("things", "a", { n: 10 }));
      expect(doc).toEqual({ id: "a", name: "alpha", n: 10, done: false, meta: { tags: ["x"] } });
      expect(expectOk(await db.findOne<Thing>("things", { id: "a" }))?.n).toBe(10);
    });

    it("updateOne of unknown id is NOT_FOUND", async () => {
      expectErr(await db.updateOne<Thing>("things", "missing", { n: 1 }), "NOT_FOUND");
    });

    it("updateMany returns the number of changed documents", async () => {
      expectOk(await seed());
      expect(expectOk(await db.updateMany<Thing>("things", { done: false }, { done: true }))).toBe(2);
      expect(expectOk(await db.count("things", { done: true }))).toBe(3);
      expect(expectOk(await db.updateMany<Thing>("things", { name: "nope" }, { done: false }))).toBe(0);
    });

    it("deleteOne removes and is idempotent", async () => {
      expectOk(await seed());
      expectOk(await db.deleteOne("things", "a"));
      expect(expectOk(await db.deleteOne("things", "a"))).toBeUndefined();
      expect(expectOk(await db.count("things", {}))).toBe(2);
    });

    it("deleteMany returns the number of removed documents", async () => {
      expectOk(await seed());
      expect(expectOk(await db.deleteMany("things", { done: false }))).toBe(2);
      expect(expectOk(await db.findMany<Thing>("things", {})).items.map((d) => d.id)).toEqual(["b"]);
    });

    describe("unique fields", () => {
      beforeEach(async () => {
        expectOk(await db.ensureCollection("users", { email: { type: "string", unique: true }, name: "string" }));
      });

      it("rejects a second document with the same value on create and update, with the field in details", async () => {
        expectOk(await db.createOne("users", { id: "a", email: "a@x", name: "A" }));
        expectOk(await db.createOne("users", { id: "b", email: "b@x", name: "B" }));
        const conflict = expectErr(await db.createOne("users", { id: "c", email: "a@x", name: "C" }), "CONFLICT");
        expect(conflict.status).toBe(409);
        expect(conflict.details).toEqual({ collection: "users", field: "email" });
        expect(expectOk(await db.count("users", {}))).toBe(2);
        expectErr(await db.createMany("users", [{ id: "d", email: "d@x", name: "D" }, { id: "e", email: "b@x", name: "E" }]), "CONFLICT");
        expect(expectOk(await db.count("users", {}))).toBe(2);
        expect(expectErr(await db.updateOne("users", "b", { email: "a@x" }), "CONFLICT").details).toEqual({ collection: "users", field: "email" });
        expect(expectOk(await db.updateOne("users", "a", { email: "a@x", name: "A2" }))).toEqual({ id: "a", email: "a@x", name: "A2" });
        expectErr(await db.updateMany("users", { name: "B" }, { email: "a@x" }), "CONFLICT");
        expect(expectOk(await db.findOne("users", { id: "b" }))).toMatchObject({ email: "b@x" });
      });

      it("allows null more than once and the same value in different collections", async () => {
        expectOk(await db.createOne("users", { id: "a", email: null, name: "A" }));
        expectOk(await db.createOne("users", { id: "b", name: "B" }));
        expectOk(await db.ensureCollection("aliases", { email: { type: "string", unique: true } }));
        expectOk(await db.createOne("users", { id: "c", email: "c@x", name: "C" }));
        expectOk(await db.createOne("aliases", { id: "c", email: "c@x" }));
        expect(expectOk(await db.count("users", { email: null }))).toBe(2);
      });

      it("lets exactly one of two concurrent creates through", async () => {
        const results = await Promise.all([db.createOne("users", { email: "race@x", name: "1" }), db.createOne("users", { email: "race@x", name: "2" })]);
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(results.filter((r) => !r.ok && r.error.code === "CONFLICT")).toHaveLength(1);
      });

      it("is idempotent and can be declared later, unless stored rows already collide", async () => {
        expectOk(await db.ensureCollection("users", { email: { type: "string", unique: true }, name: "string" }));
        expectOk(await db.ensureCollection("tags", { name: "string" }));
        expectOk(await db.createOne("tags", { id: "1", name: "x" }));
        expectOk(await db.createOne("tags", { id: "2", name: "x" }));
        await expect(db.ensureCollection("tags", { name: { type: "string", unique: true } })).rejects.toThrow(/"tags\.name" unique.*"x".*2 times/);
        expectOk(await db.deleteOne("tags", "2"));
        expectOk(await db.ensureCollection("tags", { name: { type: "string", unique: true } }));
        expectErr(await db.createOne("tags", { id: "3", name: "x" }), "CONFLICT");
      });

      it("stops enforcing once the declaration is withdrawn", async () => {
        expectOk(await db.createOne("users", { id: "a", email: "a@x", name: "A" }));
        expectOk(await db.ensureCollection("users", { email: "string", name: "string" }));
        expectOk(await db.createOne("users", { id: "b", email: "a@x", name: "B" }));
      });
    });

    describe("gives a text back as it was written, or refuses it and writes nothing", () => {
      const awkward = { "U+0000": "\u0000", "a surrogate without its partner": "\ud800", "U+0007": "\u0007", "U+0085": "\u0085", "U+2028": "\u2028", "U+FFFE": "\ufffe", "a line break": "\r\n" };
      const refusable = new Set(["U+0000", "a surrogate without its partner"]);
      const cases = Object.entries(awkward).map(([name, character]) => ({ name, text: `ab${character}cd`, found: { character: character === "\ud800" ? "U+D800" : "U+0000", position: 2 } }));
      const refusal = (field: string, found: object) => ({ code: "TRANSIENT", status: 503, retryable: false, details: { reason: "text-not-storable", collection: "things", field, ...found } });

      it.each(cases)("$name in a text column", async ({ name, text, found }) => {
        expectOk(await seed());
        const writes: [string, () => Promise<Result<unknown, PersistenceError>>, Filter, string][] = [
          ["name", () => db.createOne("things", { id: "new", name: text }), { id: "new" }, "name"],
          ["name", () => db.createMany("things", [{ id: "first", name: "good" }, { id: "second", name: text }]), { id: "second" }, "name"],
          ["name", () => db.updateOne("things", "a", { name: text }), { id: "a" }, "name"],
          ["name", () => db.updateMany("things", { id: { in: ["b", "c"] } }, { n: 9, name: text }), { id: "c" }, "name"],
          ["id", () => db.createOne("things", { id: text, name: "by its id" }), { name: "by its id" }, "id"],
        ];
        for (const [field, write, filter, read] of writes) {
          const before = expectOk(await db.findMany("things", {}, { sort: { id: "asc" } })).items;
          const written = await write();
          if (written.ok) {
            expect(expectOk(await db.findOne("things", filter))?.[read]).toBe(text);
            continue;
          }
          expect(refusable.has(name)).toBe(true);
          expect(written.error).toMatchObject(refusal(field, found));
          expect(written.error.message).not.toContain(text);
          expect(expectOk(await db.findMany("things", {}, { sort: { id: "asc" } })).items).toEqual(before);
        }
      });

      it.each(cases)("$name in a JSON column, which holds every text", async ({ text }) => {
        const meta = { tags: [text], [text]: { deep: text } };
        expectOk(await db.createOne("things", { id: "a", meta }));
        expect(expectOk(await db.findOne("things", { id: "a" }))).toMatchObject({ meta });
        expect(expectOk(await db.updateOne("things", "a", { meta: { tags: [text, "b"] } }))).toMatchObject({ meta: { tags: [text, "b"] } });
      });
    });

    it("returned documents are copies", async () => {
      expectOk(await seed());
      const doc = expectOk(await db.findOne<Thing>("things", { id: "a" }));
      if (doc) doc.meta.tags.push("mutated");
      expect(expectOk(await db.findOne<Thing>("things", { id: "a" }))?.meta.tags).toEqual(["x"]);
    });
  });
}
