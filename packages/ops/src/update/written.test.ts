import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";
import { compareWritten, writtenRows } from "./written.ts";

const STARTED = [
  `CREATE TABLE content_migrations ("id" TEXT PRIMARY KEY, "appliedAt" REAL, "documents" REAL, "durationMs" REAL, "announced" INTEGER)`,
  "INSERT INTO content_migrations VALUES ('m1', 1, 2, 3, NULL), ('m2', 4, 5, 6, 0), ('m3', 7, 8, 9, 0)",
  `CREATE TABLE news ("id" TEXT PRIMARY KEY, "title" TEXT)`,
  "INSERT INTO news VALUES ('n1', 'Kept')",
];
const RAISED = "UPDATE content_migrations SET announced = 1 WHERE announced = 0";

function written(since: readonly string[], started: readonly string[] = STARTED): ReturnType<typeof compareWritten> {
  const dir = tempDir("kestrel-ops-written-");
  const [current, start] = [join(dir, "current.db"), join(dir, "start.db")];
  for (const [file, statements] of [
    [start, started],
    [current, [...started, ...since]],
  ] as const) {
    const db = new DatabaseSync(file);
    for (const sql of statements) db.exec(sql);
    db.close();
  }
  return compareWritten(current, start, 0, []);
}

describe("what a release wrote into the record of the content migrations", () => {
  it("is no stored content when it only notes that migrations.applied was raised", () => {
    const wrote = written([RAISED]);
    expect(wrote).toMatchObject({ content: [], bookkeeping: ["content_migrations"] });
    expect(writtenRows(wrote)).toEqual({
      content: {},
      bookkeeping: { content_migrations: { added: 0, changed: 2, removed: 0 } },
    });
  });

  it.each([
    ["another column of a noted row changed", [RAISED, "UPDATE content_migrations SET documents = 9 WHERE id = 'm2'"]],
    ["another column of another row changed", [RAISED, "UPDATE content_migrations SET appliedAt = 9 WHERE id = 'm1'"]],
    ["a migration was added", [RAISED, "INSERT INTO content_migrations VALUES ('m4', 1, 1, 1, 1)"]],
    ["a migration was removed", [RAISED, "DELETE FROM content_migrations WHERE id = 'm1'"]],
    ["one migration took the place of another", [RAISED, "UPDATE content_migrations SET id = 'm4' WHERE id = 'm1'"]],
    [
      "a column with a value was added",
      [RAISED, `ALTER TABLE content_migrations ADD COLUMN "by" TEXT`, `UPDATE content_migrations SET "by" = 'x'`],
    ],
  ])("is stored content when %s", (_what, since) => {
    expect(written(since)).toMatchObject({ content: ["content_migrations"], bookkeeping: [] });
  });

  it("is stored content when only one of the databases has the record", () => {
    const without = STARTED.slice(2);
    expect(written(STARTED.slice(0, 2), without).content).toEqual(["content_migrations"]);
    expect(written(["DROP TABLE content_migrations"]).content).toEqual(["content_migrations"]);
  });

  it("leaves what a listener of the event wrote stored content", () => {
    expect(written([RAISED, "INSERT INTO news VALUES ('n2', 'From a listener')"])).toMatchObject({
      content: ["news"],
      bookkeeping: ["content_migrations"],
    });
  });
});
