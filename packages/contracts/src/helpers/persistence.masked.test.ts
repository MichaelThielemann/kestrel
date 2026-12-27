import { describe, expect, it } from "vitest";
import type { Document, Schema } from "../persistence2.ts";
import { createFakePersistence } from "../testing/fakePersistence.ts";
import { expectErr, expectOk } from "../testing/result.ts";
import { maskedPersistence } from "./persistence.masked.ts";

const ROWS: Schema = { path: "string", data: "json", n: "number" };
const SENT = "/a\u0000b\ud800\u0007\u{1f600}";
const SHOWN = "/a\\u0000b\\ud800\u0007\u{1f600}";

interface Row extends Document {
  path: string | null;
  data: unknown;
  n: number;
}

async function rows() {
  const store = createFakePersistence();
  const db = maskedPersistence(store);
  expectOk(await db.ensureCollection("rows", ROWS));
  return { store, db };
}

describe("a view of the store for the values of a module itself", () => {
  it("writes the two characters no text column holds as escapes and leaves every other value alone", async () => {
    const { store, db } = await rows();
    const data = { path: SENT, list: [SENT] };
    expect(
      expectErr(await store.createOne<Row>("rows", { id: "raw", path: SENT, data, n: 1 }), "TRANSIENT").details,
    ).toMatchObject({ reason: "text-not-storable" });

    expect(expectOk(await db.createOne<Row>("rows", { id: SENT, path: SENT, data, n: 1 }))).toEqual({
      id: SHOWN,
      path: SHOWN,
      data,
      n: 1,
    });
    expectOk(
      await db.createMany<Row>("rows", [
        { id: "b", path: SENT, data, n: 2 },
        { id: "c", path: null, data: null, n: 3 },
      ]),
    );
    expectOk(await db.updateOne<Row>("rows", "c", { path: `c${SENT}` }));
    expect(expectOk(await db.updateMany<Row>("rows", { n: { gte: 2 } }, { path: `d${SENT}`, n: 4 }))).toBe(2);
    expect(expectOk(await store.findMany<Row>("rows", {}, { sort: { id: "asc" } })).items).toEqual([
      { id: SHOWN, path: SHOWN, data, n: 1 },
      { id: "b", path: `d${SHOWN}`, data, n: 4 },
      { id: "c", path: `d${SHOWN}`, data: null, n: 4 },
    ]);
  });

  it("finds a row by the value it was given, wherever the filter names it", async () => {
    const { db } = await rows();
    expectOk(await db.createOne<Row>("rows", { id: SENT, path: SENT, data: null, n: 1 }));
    expect(expectOk(await db.findOne<Row>("rows", { path: SENT }))?.n).toBe(1);
    expect(expectOk(await db.count("rows", { id: { in: ["x", SENT] } }))).toBe(1);
    expect(expectOk(await db.findMany<Row>("rows", { path: { eq: SENT } }, { withTotal: true })).total).toBe(1);
    expect(expectOk(await db.updateOne<Row>("rows", SENT, { n: 2 })).n).toBe(2);
    expect(expectOk(await db.deleteMany("rows", { path: "other" }))).toBe(0);
    expectOk(await db.ensureCollection("rows", { path: { type: "string", unique: true }, n: "number" }));
    expectOk(await db.ensureCollection("rows", { n: "number" }));
    expect(expectOk(await db.undeclaredFields("rows"))).toEqual(["path", "data"]);
    expectOk(await db.writeUndeclared("rows", SENT, { path: `e${SENT}` }));
    expect(expectOk(await db.readUndeclared("rows", SENT))).toEqual({ path: `e${SHOWN}` });
    expect(expectOk(await db.takenUndeclared("rows", SENT, { path: `e${SENT}` }))).toEqual([]);
    expect(expectOk(await db.takenUndeclared("rows", "other", { path: `e${SENT}` }))).toEqual(["path"]);
    expectOk(await db.deleteOne("rows", SENT));
    expect(expectOk(await db.count("rows", {}))).toBe(0);
  });
});
