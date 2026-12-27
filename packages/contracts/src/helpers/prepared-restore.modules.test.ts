import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPreparedRestores } from "./prepared-restore.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const stop = vi.hoisted(() => ({ after: Number.POSITIVE_INFINITY, done: 0 }));

vi.mock("node:fs", async (load) => {
  const actual = await load<typeof Fs>();
  const step =
    <A extends unknown[], R>(change: (...args: A) => R) =>
    (...args: A): R => {
      if (stop.done >= stop.after) throw new Error("stopped");
      stop.done++;
      return change(...args);
    };
  return {
    ...actual,
    renameSync: step(actual.renameSync),
    rmSync: step(actual.rmSync),
    writeSync: step(actual.writeSync),
  };
});

const dirs: string[] = [];
afterEach(() => {
  stop.after = Number.POSITIVE_INFINITY;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function database(file: string, rows: number): void {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS t (x)");
  for (let i = 0; i < rows; i++) db.exec("INSERT INTO t VALUES (1)");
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

function prepared(): { dir: string; file: string } {
  const dir = tempDir("kestrel-restore-modules-");
  dirs.push(dir);
  const file = join(dir, "app.db");
  database(file, 3);
  database(`${file}.restore`, 9);
  database(`${file}.restore-pending`, 7);
  writeFileSync(`${file}.restore-marker`, "backups/db\nsqlite");
  writeFileSync(`${file}.restore-staged`, file);
  return { dir, file };
}

const holding = (dir: string, count: number): number =>
  readdirSync(dir).filter(
    (name) =>
      name.startsWith("app.db") &&
      !/-(wal|shm)$|restored-at|marker|staged/.test(name) &&
      rows(join(dir, name)) === count,
  ).length;

describe("applyPreparedRestores with a prepared file of the other module", () => {
  it("leaves one without a marker alone", async () => {
    const { file } = prepared();
    rmSync(`${file}.restore-staged`);
    expect((await applyPreparedRestores(file, "backup", 1)).replication.outcome).toBe("none");
    expect(existsSync(`${file}.restore`)).toBe(true);
    expect(rows(file)).toBe(7);
  });

  it("leaves one whose marker names another file alone", async () => {
    const { file } = prepared();
    writeFileSync(`${file}.restore-staged`, `${file}.other`);
    expect((await applyPreparedRestores(file, "backup", 1)).replication.outcome).toBe("none");
    expect(existsSync(`${file}.restore`)).toBe(true);
  });
});

describe.each(["replication", "backup"] as const)(
  "applyPreparedRestores with both restores prepared, %s first",
  (first) => {
    it("ends with the same files wherever the start stops", async () => {
      const second = first === "replication" ? "backup" : "replication";
      let boot = 0;
      const start = async (file: string): Promise<void> => {
        boot++;
        await applyPreparedRestores(file, first, boot);
        await applyPreparedRestores(file, second, boot);
      };
      let changes = 0;
      for (let after = 0; after === 0 || after <= changes; after++) {
        const { dir, file } = prepared();
        stop.done = 0;
        stop.after = Number.POSITIVE_INFINITY;
        if (after === 0) {
          await start(file);
          changes = stop.done;
        } else {
          stop.after = after - 1;
          await expect(start(file)).rejects.toThrow("stopped");
          stop.after = Number.POSITIVE_INFINITY;
          await start(file);
        }
        stop.after = Number.POSITIVE_INFINITY;
        expect({ after, database: rows(file), previous: holding(dir, 3), backup: holding(dir, 7) }).toEqual({
          after,
          database: 9,
          previous: 1,
          backup: 1,
        });
        expect(existsSync(`${file}.restore`) || existsSync(`${file}.restore-pending`)).toBe(false);
      }
      expect(changes).toBeGreaterThan(3);
    });
  },
);
