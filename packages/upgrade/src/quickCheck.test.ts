import { rmSync, writeFileSync } from "node:fs";
import { DatabaseSync, type DatabaseSyncOptions } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quickCheck } from "./quickCheck.ts";
import { quotaError } from "../../../test-fixtures/quotaError.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

let dir: string;

beforeEach(() => {
  dir = tempDir("kestrel-upgrade-quick-check-");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function databaseWithNulls(count: number): string {
  const file = join(dir, "notes.db");
  const options: DatabaseSyncOptions & { defensive: boolean } = { defensive: false };
  const db = new DatabaseSync(file, options);
  db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
  for (let i = 0; i < count; i++) db.exec("INSERT INTO notes (body) VALUES (NULL)");
  db.exec("PRAGMA writable_schema = ON");
  db.exec(
    "UPDATE sqlite_schema SET sql = 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)' WHERE name = 'notes'",
  );
  db.close();
  return file;
}

describe("quickCheck", () => {
  it("passes a sound database", () => {
    expect(quickCheck(databaseWithNulls(0))).toEqual({ ok: true });
  });

  it("names the first rows quick_check answers, and how many more there are", () => {
    const row = "NULL value in notes.body";
    expect(quickCheck(databaseWithNulls(5))).toEqual({
      ok: false,
      unreadable: false,
      reason: `${row}; ${row}; ${row} and 2 more`,
    });
  });

  it("names why a file is no database", () => {
    const file = join(dir, "notes.txt");
    writeFileSync(file, "not a database");
    expect(quickCheck(file)).toEqual({ ok: false, unreadable: false, reason: "file is not a database" });
  });

  it("tells a file that cannot be opened from a damaged one", () => {
    expect(quickCheck(join(dir, "absent.db"))).toMatchObject({ ok: false, unreadable: true });
  });

  it.each([
    [
      "a full disk",
      Object.assign(new Error("ENOSPC: no space left on device, open"), { code: "ENOSPC" }),
      true,
      "ENOSPC: no space left on device, open",
    ],
    ["an exhausted quota", quotaError("UNKNOWN", "open"), true, "no space left (UNKNOWN: unknown error, open)"],
    [
      "an exhausted quota in SQLite",
      Object.assign(new Error("disk I/O error"), { code: "ERR_SQLITE_ERROR", errcode: 778 }),
      true,
      "disk I/O error",
    ],
    ["any other error", new Error("boom"), false, "boom"],
  ])("judges %s while it reads the file", (_name, thrown, unreadable, reason) => {
    const file = databaseWithNulls(0);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(() => {
      throw thrown;
    });
    try {
      expect(quickCheck(file)).toEqual({ ok: false, unreadable, reason });
    } finally {
      prepare.mockRestore();
    }
  });
});
