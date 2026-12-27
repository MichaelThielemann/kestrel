import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Schema } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createPersistenceSqlite, declaredIndexName, type PersistenceSqlite } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
const opened: PersistenceSqlite[] = [];

function open(): { db: PersistenceSqlite; indexesOf: (table: string) => string[] } {
  const dir = tempDir("kestrel-indexes-");
  dirs.push(dir);
  const file = join(dir, "db.sqlite");
  const db = createPersistenceSqlite({ file });
  opened.push(db);
  const indexesOf = (table: string): string[] => {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      return boundaryCast<Array<{ name: string }>>(reader.prepare(`PRAGMA index_list("${table}")`).all(), "host")
        .map((i) => i.name)
        .filter((name) => !name.startsWith("sqlite_autoindex_"))
        .sort();
    } finally {
      reader.close();
    }
  };
  return { db, indexesOf };
}

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const SCHEMA: Schema = { a: "string", b: "number", c: "boolean" };
const named = (collection: string, ...fields: string[]) => declaredIndexName(collection, fields);

describe("persistence/sqlite secondary indexes", () => {
  it("names an index after the collection and a hash of its field list", () => {
    expect(named("things", "a", "b")).toMatch(/^things_idx_[0-9a-f]{12}$/);
    expect(named("things", "a", "b")).not.toBe(named("things", "b", "a"));
    expect(named("things", "a_b")).not.toBe(named("things", "a", "b"));
    expect(named("things", "a")).not.toBe(named("other", "a"));
  });

  it("creates the declared indexes and drops one when the list no longer names it", async () => {
    const { db, indexesOf } = open();
    expectOk(await db.ensureCollection("things", SCHEMA, { indexes: [["a"], ["b", "c"]] }));
    expect(indexesOf("things")).toEqual([named("things", "a"), named("things", "b", "c")].sort());
    expectOk(await db.ensureCollection("things", SCHEMA, { indexes: [["a"], ["b", "c"]] }));
    expect(indexesOf("things")).toHaveLength(2);
    expectOk(await db.ensureCollection("things", SCHEMA, { indexes: [["a"]] }));
    expect(indexesOf("things")).toEqual([named("things", "a")]);
    expectOk(await db.ensureCollection("things", SCHEMA, { indexes: [] }));
    expect(indexesOf("things")).toEqual([]);
  });

  it("keeps every index when a call passes no list", async () => {
    const { db, indexesOf } = open();
    expectOk(await db.ensureCollection("things", SCHEMA, { indexes: [["a"], ["b"]] }));
    expectOk(await db.ensureCollection("things", SCHEMA));
    expectOk(await db.ensureCollection("things", { a: "string" }));
    expectOk(await db.ensureCollection("things", SCHEMA, {}));
    expect(indexesOf("things")).toEqual([named("things", "a"), named("things", "b")].sort());
  });

  it("drops an index only when all its fields are in the schema of the call that passes a list", async () => {
    const { db, indexesOf } = open();
    expectOk(await db.ensureCollection("things", SCHEMA, { indexes: [["a"], ["b", "c"]] }));
    expectOk(await db.ensureCollection("things", { a: "string", b: "number" }, { indexes: [] }));
    expect(indexesOf("things")).toEqual([named("things", "b", "c")]);
  });

  it("reads one index of two identical declarations", async () => {
    const { db, indexesOf } = open();
    expectOk(
      await db.ensureCollection("things", SCHEMA, {
        indexes: [
          ["a", "b"],
          ["a", "b"],
        ],
      }),
    );
    expect(indexesOf("things")).toEqual([named("things", "a", "b")]);
  });

  it("never touches a unique index, even for a field named like an index", async () => {
    const { db, indexesOf } = open();
    const schema: Schema = { idx_abcdef012345: { type: "string", unique: true }, a: "string" };
    expectOk(await db.ensureCollection("things", schema, { indexes: [["a"]] }));
    const unique = "things_idx_abcdef012345_unique";
    expect(indexesOf("things")).toContain(unique);
    expectOk(await db.ensureCollection("things", schema));
    expectOk(await db.ensureCollection("things", schema, { indexes: [] }));
    expect(indexesOf("things")).toContain(unique);
    expect(indexesOf("things")).not.toContain(named("things", "a"));
    expectOk(await db.createOne("things", { id: "1", idx_abcdef012345: "x", a: "p" }));
    const duplicate = await db.createOne("things", { id: "2", idx_abcdef012345: "x", a: "q" });
    expect(duplicate.ok).toBe(false);
  });

  it("keeps an index of another collection with the same fields apart", async () => {
    const { db, indexesOf } = open();
    expectOk(await db.ensureCollection("first", SCHEMA, { indexes: [["a"]] }));
    expectOk(await db.ensureCollection("second", SCHEMA, { indexes: [["a"]] }));
    expectOk(await db.ensureCollection("first", SCHEMA, { indexes: [] }));
    expect(indexesOf("first")).toEqual([]);
    expect(indexesOf("second")).toEqual([named("second", "a")]);
  });

  it("builds the indexes on an existing collection with data and keeps its rows", async () => {
    const { db, indexesOf } = open();
    expectOk(await db.ensureCollection("things", SCHEMA));
    expectOk(
      await db.createMany(
        "things",
        Array.from({ length: 200 }, (_, i) => ({ id: `r${i}`, a: `v${i % 7}`, b: i, c: i % 2 === 0 })),
      ),
    );
    expectOk(await db.ensureCollection("things", SCHEMA, { indexes: [["a", "b"]] }));
    expect(indexesOf("things")).toEqual([named("things", "a", "b")]);
    expect(expectOk(await db.count("things", { a: "v3" }))).toBe(29);
  });

  it("warns once when an index build takes longer than a second", async () => {
    const warnings: Array<{ message: string; fields: unknown }> = [];
    const logger: Logger = {
      step() {},
      info() {},
      error() {},
      warn: (message, fields) => void warnings.push({ message, fields }),
    };
    const clock = vi.spyOn(Date, "now");
    let now = 1000;
    clock.mockImplementation(() => (now += 1500));
    const db = createPersistenceSqlite({ file: ":memory:" }, { logger });
    opened.push(db);
    expectOk(await db.ensureCollection("things", SCHEMA, { indexes: [["a"]] }));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toMatchObject({ collection: "things", fields: ["a"] });
  });

  it("throws the wiring errors before it changes anything", async () => {
    const { db, indexesOf } = open();
    await expect(db.ensureCollection("things", SCHEMA, { indexes: [["id"]] })).rejects.toThrow(
      /"id" is indexed already/,
    );
    await expect(db.ensureCollection("things", SCHEMA, { indexes: [["a"], ["zzz"]] })).rejects.toThrow(
      /index field "zzz"/,
    );
    expect(indexesOf("things")).toEqual([]);
  });
});
