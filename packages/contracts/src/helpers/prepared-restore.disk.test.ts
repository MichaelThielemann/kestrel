import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPreparedRestore } from "./prepared-restore.ts";
import { quotaError } from "../../../../test-fixtures/quotaError.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const refusal = vi.hoisted<{ error: Error }>(() => ({ error: new Error("unset") }));

vi.mock("node:fs", async (load) => {
  const actual = await load<typeof Fs>();
  return {
    ...actual,
    statSync: (path: string, options?: Fs.StatSyncOptions) => {
      const stats = actual.statSync(path, options);
      if (stats !== undefined && String(path).endsWith("volume")) Object.defineProperty(stats, "dev", { value: -1 });
      return stats;
    },
    writeSync: (fd: number) => {
      actual.writeSync(fd, "part");
      throw refusal.error;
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
  it.each([
    [
      "a full disk",
      Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
      "ENOSPC: no space left on device",
    ],
    ["an exhausted quota", quotaError("UNKNOWN", "copyfile"), "no space left (UNKNOWN: unknown error, copyfile)"],
  ])("names the file, the space it needs and the cause for %s, and leaves no part of a copy", (_name, error, cause) => {
    refusal.error = error;
    const dir = tempDir("kestrel-prepared-disk-");
    dirs.push(dir);
    mkdirSync(join(dir, "volume"));
    const file = join(dir, "app.db");
    const prepared = `${file}.restore`;
    database(join(dir, "volume", "data.db"));
    symlinkSync(join("volume", "data.db"), file);
    database(prepared);
    const size = statSync(prepared).size;
    expect(() => applyPreparedRestore(file, prepared)).toThrow(
      `cannot copy the prepared restore ${prepared} to ${join(realpathSync(dir), "volume")}, which needs ${size} bytes there: ${cause}`,
    );
    expect(readdirSync(join(dir, "volume"))).toEqual(["data.db"]);
    expect(existsSync(prepared)).toBe(true);
  });
});
