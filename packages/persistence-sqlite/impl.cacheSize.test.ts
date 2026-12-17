import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createPersistenceSqlite } from "./impl.ts";
import module from "./module.ts";

function cachePragmas(): () => string[] {
  const spy = vi.spyOn(DatabaseSync.prototype, "exec");
  return () => spy.mock.calls.map((call) => String(call[0])).filter((sql) => sql.startsWith("PRAGMA cache_size"));
}

describe("persistence/sqlite page cache", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sets the page cache in KiB from cacheSizeMiB", () => {
    const calls = cachePragmas();
    createPersistenceSqlite({ file: ":memory:", cacheSizeMiB: 32 }).close();
    expect(calls()).toEqual(["PRAGMA cache_size = -32768"]);
  });

  it("leaves the cache untouched without the key", () => {
    const calls = cachePragmas();
    createPersistenceSqlite({ file: ":memory:" }).close();
    expect(calls()).toEqual([]);
  });

  it("rejects a non-positive cache size in the config schema", () => {
    expect(module.configSchema.safeParse({ file: ":memory:", cacheSizeMiB: 0 }).success).toBe(false);
    expect(module.configSchema.safeParse({ file: ":memory:", cacheSizeMiB: 16 }).success).toBe(true);
  });
});
