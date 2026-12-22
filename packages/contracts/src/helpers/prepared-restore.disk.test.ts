import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import type * as Fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPreparedRestore } from "./prepared-restore.ts";

vi.mock("node:fs", async (load) => {
  const actual = await load<typeof Fs>();
  return {
    ...actual,
    statSync: (path: string, options?: Fs.StatSyncOptions) => {
      const stats = actual.statSync(path, options);
      if (stats !== undefined && String(path).endsWith("volume")) Object.defineProperty(stats, "dev", { value: -1 });
      return stats;
    },
    copyFileSync: (_from: string, to: string) => {
      actual.writeFileSync(to, "part");
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function database(file: string): void {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE t (x)");
  db.close();
}

describe.skipIf(process.platform === "win32")("applyPreparedRestore onto another file system without room", () => {
  it("names the file and the space it needs, and leaves no part of a copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "kestrel-prepared-disk-"));
    dirs.push(dir);
    mkdirSync(join(dir, "volume"));
    const file = join(dir, "app.db");
    const prepared = `${file}.restore`;
    database(join(dir, "volume", "data.db"));
    symlinkSync(join("volume", "data.db"), file);
    database(prepared);
    const size = statSync(prepared).size;
    expect(() => applyPreparedRestore(file, prepared)).toThrow(new RegExp(`${prepared}.*${size} bytes`));
    expect(readdirSync(join(dir, "volume"))).toEqual(["data.db"]);
    expect(existsSync(prepared)).toBe(true);
  });
});
