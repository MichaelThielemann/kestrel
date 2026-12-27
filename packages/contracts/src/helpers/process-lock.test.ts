import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";
import { lockDatabaseFile, withLockHealth } from "./process-lock.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function databaseFile(): string {
  const dir = tempDir("kestrel-process-lock-");
  dirs.push(dir);
  return join(dir, "kestrel.db");
}

describe("lockDatabaseFile", () => {
  it("keeps the lock file until the last module on the file lets go", () => {
    const file = databaseFile();
    const lockFile = instanceLockFile(file) ?? "";
    const first = lockDatabaseFile(file, "first/module", false);
    const second = lockDatabaseFile(file, "second/module", false);
    expect(existsSync(lockFile)).toBe(true);
    first.release();
    first.release();
    expect(existsSync(lockFile)).toBe(true);
    second.release();
    expect(existsSync(lockFile)).toBe(false);
  });

  it("refuses modules that disagree on allowConcurrentProcesses for one file, naming both", () => {
    const file = databaseFile();
    const open = lockDatabaseFile(file, "first/module", true);
    try {
      expect(() => lockDatabaseFile(file, "second/module", false)).toThrow(
        /second\/module is configured without allowConcurrentProcesses for .*, but first\/module names the same database file allowConcurrentProcesses: true/,
      );
      expect(() => lockDatabaseFile(file, "second/module", false)).toThrow(
        expect.objectContaining({ code: "invalid-module-config", module: "second/module" }),
      );
    } finally {
      open.release();
    }
    lockDatabaseFile(file, "second/module", false).release();
  });

  it("takes no lock file when concurrent processes are allowed", () => {
    const file = databaseFile();
    const lock = lockDatabaseFile(file, "first/module", true);
    expect(existsSync(instanceLockFile(file) ?? "")).toBe(false);
    expect(lock.health()).toEqual({ ok: true });
    lock.release();
  });

  it("keeps its claims in the process-global map that copies of the helper in other packages share", () => {
    const file = databaseFile();
    const lockPath = instanceLockFile(file) ?? "";
    const claims: unknown = Reflect.get(globalThis, Symbol.for("kestrel.instanceLocks.claims"));
    expect(claims).toBeInstanceOf(Map);
    const lock = lockDatabaseFile(file, "first/module", false);
    expect(claims instanceof Map && claims.get(lockPath)).toEqual([
      { module: "first/module", allowConcurrentProcesses: false },
    ]);
    lock.release();
    expect(claims instanceof Map && claims.has(lockPath)).toBe(false);
  });
});

describe("withLockHealth", () => {
  const held = { health: () => ({ ok: true as const, note: "lock note" }), release() {} };
  const lost = { health: () => ({ ok: false as const, reason: "lock lost", restartRequired: true }), release() {} };

  it("lets a lost lock override the module's own health", () => {
    expect(withLockHealth(lost, { ok: true })).toEqual({ ok: false, reason: "lock lost", restartRequired: true });
  });

  it("joins the notes of a healthy module and its lock", () => {
    expect(withLockHealth(held, { ok: true, note: "own" })).toEqual({ ok: true, note: "own; lock note" });
    expect(withLockHealth(held, { ok: true })).toEqual({ ok: true, note: "lock note" });
    expect(withLockHealth(held, { ok: true, progress: { what: "index", done: 1, total: 2 } })).toEqual({
      ok: true,
      note: "lock note",
      progress: { what: "index", done: 1, total: 2 },
    });
  });

  it("keeps an unhealthy module's own answer", () => {
    expect(withLockHealth(held, { ok: false, reason: "own", restartRequired: false })).toEqual({
      ok: false,
      reason: "own",
      restartRequired: false,
    });
  });
});
