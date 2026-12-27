import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messageOf, notesOf, OpsError } from "./errors.ts";
import { integrityCheck, integrityProblem, vacuumInto } from "./sqlite.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

let dir: string;
beforeEach(() => {
  dir = tempDir("kestrel-ops-sqlite-");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function thrown(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

describe("integrityProblem", () => {
  const file = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };

  it("is null for a sound database", () => {
    const sound = join(dir, "sound.db");
    const db = new DatabaseSync(sound);
    db.exec("CREATE TABLE pages (id TEXT)");
    db.close();
    expect(integrityProblem(sound)).toBeNull();
    expect(integrityCheck(sound)).toBe("ok");
  });

  it("calls a file damaged that SQLite refuses to read as a database", () => {
    const problem = integrityProblem(
      file("broken.db", "not a database, but long enough to be read as the header of one".repeat(20)),
    );
    expect(problem).toMatchObject({ damaged: true });
    expect(problem?.text).toMatch(/^fails integrity_check, so it is damaged: .*file is not a database/);
  });

  it("does not call a file damaged when the check could not run, and keeps the cause", () => {
    const problem = integrityProblem(join(dir, "missing.db"));
    expect(problem).toMatchObject({ damaged: false });
    expect(problem?.text).toMatch(
      /^could not be checked, so it is not known whether it is damaged: PRAGMA integrity_check failed: .*unable to open database file/,
    );
    expect(problem?.text).not.toContain("so it is damaged");
    expect(problem?.cause).toBeInstanceOf(Error);
  });
});

describe("vacuumInto", () => {
  it("copies a database into one file", () => {
    const source = join(dir, "source.db");
    const db = new DatabaseSync(source);
    db.exec("CREATE TABLE pages (id TEXT); INSERT INTO pages VALUES ('home')");
    db.close();
    vacuumInto(source, join(dir, "copy.db"));
    expect(existsSync(join(dir, "copy.db-wal"))).toBe(false);
  });

  it("names the file and the reason when the source is no database", () => {
    const source = join(dir, "source.db");
    writeFileSync(source, "not a database, but long enough to be read as the header of one".repeat(20));
    const error = thrown(() => vacuumInto(source, join(dir, "copy.db")));
    expect(error).toBeInstanceOf(OpsError);
    expect(error).toMatchObject({ exitCode: 1, element: "db.sqlite" });
    expect(messageOf(error)).toMatch(
      /^the database \S+source\.db cannot be copied: VACUUM INTO failed: .*damaged.* \(.*file is not a database.*\)$/,
    );
    expect(notesOf(error)).toEqual({});
  });

  it("names free space and the quota as the fix when SQLite reports a failed write, as it does over the quota", () => {
    const source = join(dir, "source.db");
    new DatabaseSync(source).close();
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(() => {
      throw Object.assign(new Error("disk I/O error"), { code: "ERR_SQLITE_ERROR", errcode: 10 });
    });
    try {
      const error = thrown(() => vacuumInto(source, join(dir, "copy.db")));
      expect(messageOf(error)).toBe(
        `the database ${source} cannot be copied: VACUUM INTO failed: read or write failed; the stored data may be intact (disk I/O error)`,
      );
      expect(notesOf(error)).toEqual({ hint: "free space on this machine, or raise its quota; check its disk" });
    } finally {
      prepare.mockRestore();
    }
  });
});
