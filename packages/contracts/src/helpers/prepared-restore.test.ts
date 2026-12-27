import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyPreparedRestore, describeRestore, type PreparedRestoreOptions } from "./prepared-restore.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fresh(): { dir: string; file: string; prepared: string } {
  const dir = tempDir("kestrel-prepared-");
  dirs.push(dir);
  return { dir, file: join(dir, "app.db"), prepared: join(dir, "app.db.restore") };
}

function database(file: string, rows: number): void {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS t (x)");
  for (let i = 0; i < rows; i++) db.exec("INSERT INTO t VALUES (zeroblob(2000))");
  db.close();
}

function rows(file: string): number {
  const db = new DatabaseSync(file);
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM t").get()?.["n"]);
  } finally {
    db.close();
  }
}

function unclean(dir: string, file: string): void {
  const source = join(dir, "source.db");
  database(source, 3);
  const db = new DatabaseSync(source);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA wal_autocheckpoint = 0");
  for (let i = 0; i < 4; i++) db.exec("INSERT INTO t VALUES (1)");
  copyFileSync(source, file);
  copyFileSync(`${source}-wal`, `${file}-wal`);
  db.close();
  rmSync(source);
}

const apply = (file: string, prepared: string, options: PreparedRestoreOptions = {}) =>
  applyPreparedRestore(file, prepared, options);
const beside = (dir: string, part: string): string[] =>
  readdirSync(dir)
    .filter((name) => name.includes(part))
    .sort();
const previousDatabases = (dir: string): string[] =>
  beside(dir, ".previous-").filter((name) => !/-(wal|shm)$/.test(name));

describe("applyPreparedRestore", () => {
  it("answers none without a prepared file", () => {
    const { file, prepared } = fresh();
    database(file, 1);
    expect(apply(file, prepared)).toEqual({ outcome: "none" });
  });

  it("keeps the replaced database readable, with what was committed only to its log", () => {
    const { dir, file, prepared } = fresh();
    unclean(dir, file);
    database(prepared, 2);
    const result = apply(file, prepared);
    expect(result).toMatchObject({ outcome: "applied", file });
    expect(rows(file)).toBe(2);
    expect(existsSync(`${file}-wal`)).toBe(false);
    const previous = result.outcome === "applied" ? result.previous : null;
    expect(previous).not.toBeNull();
    expect(rows(previous ?? "")).toBe(7);
  });

  it("keeps the newest three replaced databases and logs each removal", () => {
    const { dir, file, prepared } = fresh();
    database(file, 1);
    const logged: string[] = [];
    for (const count of [2, 3, 4, 5, 6]) {
      database(prepared, count);
      apply(file, prepared, { log: (message, details) => void logged.push(`${message} ${String(details["file"])}`) });
    }
    expect(previousDatabases(dir).map((name) => rows(join(dir, name)))).toEqual([3, 4, 5]);
    expect(rows(file)).toBe(6);
    expect(logged).toHaveLength(2);
    for (const line of logged) expect(line).toMatch(/removed.*\.previous-/);
  });

  it.each([
    ["empty", () => Buffer.alloc(0)],
    ["truncated", (whole: Buffer) => whole.subarray(0, 8192)],
    ["cut inside the header", (whole: Buffer) => whole.subarray(0, 10)],
    ["not a database", () => Buffer.from("text".repeat(500))],
  ])("sets a prepared file that is %s aside and leaves the database", (_name, damage) => {
    const { dir, file, prepared } = fresh();
    database(file, 3);
    database(prepared, 20);
    writeFileSync(prepared, damage(readFileSync(prepared)));
    let swapped = false;
    const result = apply(file, prepared, { beforeSwap: () => void (swapped = true) });
    expect(result.outcome).toBe("rejected");
    expect(swapped).toBe(false);
    expect(rows(file)).toBe(3);
    expect(existsSync(prepared)).toBe(false);
    expect(beside(dir, ".restore-rejected-")).toHaveLength(1);
    expect(previousDatabases(dir)).toEqual([]);
  });

  it("sets a prepared file with a header SQLite does not support aside", () => {
    const { file, prepared } = fresh();
    database(file, 3);
    database(prepared, 2);
    const damaged = readFileSync(prepared);
    damaged[47] = 255;
    writeFileSync(prepared, damaged);
    expect(apply(file, prepared)).toMatchObject({ outcome: "rejected" });
    expect(rows(file)).toBe(3);
  });

  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "in a folder that can be written but not listed",
    () => {
      it("goes on without a prepared file and logs it", () => {
        const { dir, file, prepared } = fresh();
        database(file, 3);
        chmodSync(dir, 0o311);
        const logged: string[] = [];
        try {
          expect(apply(file, prepared, { log: (message) => void logged.push(message) })).toEqual({ outcome: "none" });
        } finally {
          chmodSync(dir, 0o755);
        }
        expect(logged.join("\n")).toContain("cannot list");
      });

      it("refuses a prepared restore", () => {
        const { dir, file, prepared } = fresh();
        database(file, 3);
        database(prepared, 2);
        chmodSync(dir, 0o311);
        try {
          expect(() => apply(file, prepared)).toThrow(prepared);
        } finally {
          chmodSync(dir, 0o755);
        }
        expect(rows(file)).toBe(3);
      });
    },
  );

  it("sets a database without a table aside", () => {
    const { file, prepared } = fresh();
    database(file, 3);
    const db = new DatabaseSync(prepared);
    db.exec("PRAGMA user_version = 1");
    db.close();
    expect(apply(file, prepared)).toMatchObject({ outcome: "rejected" });
    expect(rows(file)).toBe(3);
  });

  it.each([
    ["missing", null],
    ["empty", ""],
  ])("refuses a bad prepared file while the database is %s, naming it and leaving it", (_name, content) => {
    const { file, prepared } = fresh();
    if (content !== null) writeFileSync(file, content);
    writeFileSync(prepared, "");
    expect(() => apply(file, prepared)).toThrow(prepared);
    expect(existsSync(prepared)).toBe(true);
    expect(existsSync(file)).toBe(content !== null);
  });

  it("takes any non-empty file in place of a file that is no database when databases are not required", () => {
    const { file, prepared } = fresh();
    writeFileSync(file, "old");
    writeFileSync(prepared, "new");
    expect(apply(file, prepared, { databaseOnly: false }).outcome).toBe("applied");
    expect(readFileSync(file, "utf8")).toBe("new");
    writeFileSync(prepared, "");
    expect(apply(file, prepared, { databaseOnly: false }).outcome).toBe("rejected");
    expect(readFileSync(file, "utf8")).toBe("new");
  });

  it.skipIf(process.platform === "win32")("writes to the target of a symlinked database and keeps the link", () => {
    const { dir, file, prepared } = fresh();
    mkdirSync(join(dir, "volume"));
    const real = join(dir, "volume", "data.db");
    database(real, 3);
    symlinkSync(join("volume", "data.db"), file);
    database(prepared, 5);
    expect(apply(file, prepared)).toMatchObject({ outcome: "applied", file: real });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(rows(real)).toBe(5);
    expect(previousDatabases(join(dir, "volume")).map((name) => rows(join(dir, "volume", name)))).toEqual([3]);
  });

  describe("after a stop part way", () => {
    const moving = (file: string): string => `${file}.moving-20260101T000000000Z-wal`;

    it("finishes a restore stopped after the log was moved", () => {
      const { dir, file, prepared } = fresh();
      unclean(dir, file);
      renameSync(`${file}-wal`, moving(file));
      database(prepared, 2);
      expect(apply(file, prepared).outcome).toBe("applied");
      expect(rows(file)).toBe(2);
      expect(previousDatabases(dir).map((name) => rows(join(dir, name)))).toEqual([7]);
    });

    it("puts the log back when the prepared file was removed meanwhile", () => {
      const { dir, file, prepared } = fresh();
      unclean(dir, file);
      renameSync(`${file}-wal`, moving(file));
      expect(apply(file, prepared)).toEqual({ outcome: "none" });
      expect(rows(file)).toBe(7);
    });

    it("keeps the log with a database that was already renamed", () => {
      const { dir, file, prepared } = fresh();
      unclean(dir, file);
      renameSync(`${file}-wal`, moving(file));
      renameSync(file, `${file}.previous-20260101T000000000Z`);
      database(prepared, 2);
      expect(apply(file, prepared).outcome).toBe("applied");
      expect(rows(file)).toBe(2);
      expect(rows(`${file}.previous-20260101T000000000Z`)).toBe(7);
    });

    it("never leaves a log of an earlier database beside the restored one", () => {
      const { dir, file, prepared } = fresh();
      unclean(dir, file);
      rmSync(file);
      database(prepared, 2);
      expect(apply(file, prepared).outcome).toBe("applied");
      expect(existsSync(`${file}-wal`)).toBe(false);
      expect(rows(file)).toBe(2);
    });
  });
});

describe("describeRestore", () => {
  const FILE = "/data/site.db";

  it("names the files of a deferred restore by the module that prepared it", () => {
    expect(describeRestore(FILE, "backup", "backup", { outcome: "deferred" })?.facts).toEqual({
      code: "restore-prepared",
      deferred: true,
      preparedBy: "backup",
      preparedFile: `${FILE}.restore-pending`,
      markerFile: `${FILE}.restore-marker`,
    });
    expect(describeRestore(FILE, "replication", "replication", { outcome: "deferred" })?.facts).toEqual({
      code: "restore-prepared",
      deferred: true,
      preparedBy: "replication",
      preparedFile: `${FILE}.restore`,
      markerFile: `${FILE}.restore-staged`,
    });
  });

  it("has no facts for the restore a module prepared and applied itself", () => {
    expect(describeRestore(FILE, "backup", "backup", { outcome: "applied", file: FILE, previous: null })).toEqual({
      level: "info",
      message: "applied pending restore of backup-blobstore",
    });
    expect(describeRestore(FILE, "backup", "replication", { outcome: "none" })).toBeNull();
  });
});
