import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { messageOf, OpsError } from "./errors.ts";
import { vacuumInto } from "./sqlite.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kestrel-ops-sqlite-"));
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
    expect(messageOf(error)).toMatch(/^the database \S+source\.db cannot be copied: VACUUM INTO failed: .*damaged.* \(.*file is not a database.*\)$/);
  });
});
