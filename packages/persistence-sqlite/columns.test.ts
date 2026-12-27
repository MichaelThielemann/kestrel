import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { addMissingColumns, columnsOf } from "./columns.ts";
import { COLUMN_TYPE } from "./impl.ts";

const ended: Array<() => void> = [];
afterEach(() => {
  for (const end of ended.splice(0)) end();
});

function twoConnections(): [DatabaseSync, DatabaseSync] {
  const dir = tempDir("kestrel-columns-");
  const [own, other] = [new DatabaseSync(join(dir, "kestrel.db")), new DatabaseSync(join(dir, "kestrel.db"))];
  ended.push(() => {
    own.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  });
  own.exec('PRAGMA journal_mode = WAL; CREATE TABLE "things" ("id" TEXT PRIMARY KEY)');
  return [own, other];
}

const definitions = { name: { type: "string" }, size: { type: "number" } } as const;
const names = (db: DatabaseSync): string[] => columnsOf(db, '"things"').map(({ name }) => name);

describe("adding the columns of new fields", () => {
  it("adds the missing ones", () => {
    const [own] = twoConnections();
    expect(addMissingColumns(own, '"things"', definitions, columnsOf(own, '"things"'), COLUMN_TYPE)).toBe(false);
    expect(names(own)).toEqual(["id", "name", "size"]);
  });

  it("goes on when another process has added one meanwhile, and says so", () => {
    const [own, other] = twoConnections();
    const before = columnsOf(own, '"things"');
    other.exec('ALTER TABLE "things" ADD COLUMN "name" TEXT');
    expect(addMissingColumns(own, '"things"', definitions, before, COLUMN_TYPE)).toBe(true);
    expect(names(own)).toEqual(["id", "name", "size"]);
  });

  it("passes on what SQLite says when the column is not there afterwards either", () => {
    const [own] = twoConnections();
    own.exec('ALTER TABLE "things" ADD COLUMN "NAME" TEXT');
    expect(() => addMissingColumns(own, '"things"', definitions, columnsOf(own, '"things"'), COLUMN_TYPE)).toThrow(
      "duplicate column name: name",
    );
  });
});
