import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quickCheck } from "./quickCheck.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kestrel-upgrade-quick-check-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function databaseWithNulls(count: number): string {
  const file = join(dir, "notes.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
  for (let i = 0; i < count; i++) db.exec("INSERT INTO notes (body) VALUES (NULL)");
  db.exec("PRAGMA writable_schema = ON");
  db.exec("UPDATE sqlite_schema SET sql = 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)' WHERE name = 'notes'");
  db.close();
  return file;
}

describe("quickCheck", () => {
  it("passes a sound database", () => {
    expect(quickCheck(databaseWithNulls(0))).toEqual({ ok: true });
  });

  it("names the first rows quick_check answers, and how many more there are", () => {
    const row = "NULL value in notes.body";
    expect(quickCheck(databaseWithNulls(5))).toEqual({ ok: false, unreadable: false, reason: `${row}; ${row}; ${row} and 2 more` });
  });

  it("names why a file is no database", () => {
    const file = join(dir, "notes.txt");
    writeFileSync(file, "not a database");
    expect(quickCheck(file)).toEqual({ ok: false, unreadable: false, reason: "file is not a database" });
  });

  it("tells a file that cannot be opened from a damaged one", () => {
    expect(quickCheck(join(dir, "absent.db"))).toMatchObject({ ok: false, unreadable: true });
  });
});
