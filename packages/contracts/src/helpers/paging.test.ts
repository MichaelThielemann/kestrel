import { describe, expect, it, vi } from "vitest";
import type { Document } from "../persistence2.ts";
import { err, failure, ok } from "../errors.ts";
import { createFakePersistence } from "../testing/fakePersistence.ts";
import { expectErr, expectOk } from "../testing/result.ts";
import { eachPage } from "./paging.ts";

interface Row extends Document {
  group: string;
}

async function store(count: number) {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection("rows", { group: "string" }));
  for (let n = 0; n < count; n += 1)
    expectOk(
      await db.createOne<Row>("rows", { id: `r${String(n).padStart(3, "0")}`, group: n % 2 === 0 ? "even" : "odd" }),
    );
  return db;
}

describe("eachPage", () => {
  it("visits every row in id order across several pages", async () => {
    const db = await store(7);
    const pages: string[][] = [];
    expectOk(
      await eachPage<Row>(db, "rows", { pageSize: 3 }, (items) => {
        pages.push(items.map((row) => row.id));
        return ok();
      }),
    );
    expect(pages).toEqual([["r000", "r001", "r002"], ["r003", "r004", "r005"], ["r006"]]);
  });

  it("asks for one more page after a full last page and ends on the empty one", async () => {
    const db = await store(6);
    const pages: number[] = [];
    expectOk(
      await eachPage<Row>(db, "rows", { pageSize: 3 }, (items) => {
        pages.push(items.length);
        return ok();
      }),
    );
    expect(pages).toEqual([3, 3, 0]);
  });

  it("applies the filter to every page", async () => {
    const db = await store(9);
    const seen: string[] = [];
    expectOk(
      await eachPage<Row>(db, "rows", { filter: { group: "even" }, pageSize: 2 }, (items) => {
        seen.push(...items.map((row) => row.id));
        return ok();
      }),
    );
    expect(seen).toEqual(["r000", "r002", "r004", "r006", "r008"]);
  });

  it("starts at the first id that is at least `from`", async () => {
    const db = await store(6);
    const seen: string[] = [];
    expectOk(
      await eachPage<Row>(db, "rows", { pageSize: 2, from: "r003" }, (items) => {
        seen.push(...items.map((row) => row.id));
        return ok();
      }),
    );
    expect(seen).toEqual(["r003", "r004", "r005"]);
  });

  it("ends the walk when the visitor answers stop, without reading another page", async () => {
    const db = await store(9);
    let pages = 0;
    expectOk(
      await eachPage<Row>(db, "rows", { pageSize: 3 }, () => {
        pages += 1;
        return ok(pages === 2 ? "stop" : undefined);
      }),
    );
    expect(pages).toBe(2);
  });

  it("asks the store for no count", async () => {
    const db = await store(4);
    const find = vi.spyOn(db, "findMany");
    expectOk(await eachPage<Row>(db, "rows", { pageSize: 3 }, () => ok()));
    expect(find.mock.calls.map((call) => call[2])).toEqual([
      { sort: { id: "asc" }, limit: 3 },
      { sort: { id: "asc" }, limit: 3 },
    ]);
  });

  it("returns the error of a page unchanged and visits no later page", async () => {
    const db = await store(9);
    const visited: number[] = [];
    const result = await eachPage<Row>(db, "rows", { pageSize: 3 }, (items) => {
      visited.push(items.length);
      db.failNext("TRANSIENT");
      return ok();
    });
    expect(expectErr(result, "TRANSIENT").message).toBe("fakePersistence: injected TRANSIENT");
    expect(visited).toEqual([3]);
  });

  it("refuses a filter that names id, before reading a page", async () => {
    const db = await store(3);
    let visited = 0;
    const result = await eachPage<Row>(db, "rows", { filter: { id: { gt: "r000" } }, pageSize: 3 }, () => {
      visited += 1;
      return ok();
    });
    expect(expectErr(result, "VALIDATION").message).toBe("eachPage: the filter must not name id, which pages the walk");
    expect(visited).toBe(0);
  });

  it("returns the error of the visitor and ends the walk", async () => {
    const db = await store(9);
    let pages = 0;
    const visitorError = failure("VALIDATION", "bad row");
    const result = await eachPage<Row, typeof visitorError>(db, "rows", { pageSize: 3 }, () => {
      pages += 1;
      return err(visitorError);
    });
    expect(expectErr(result, "VALIDATION")).toBe(visitorError);
    expect(pages).toBe(1);
  });
});
