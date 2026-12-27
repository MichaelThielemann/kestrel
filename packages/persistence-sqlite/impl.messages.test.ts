import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AtomicOutcome } from "@michaelthielemann/kestrel/atomic";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite, persistenceFailure, type Config } from "./impl.ts";

const RAW = "disk I/O error in /srv/data/live.db";
const ioError = () => Object.assign(new Error(RAW), { code: "ERR_SQLITE_ERROR", errcode: 778 });
const diskFull = () => Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
const unknown = () => new Error("simulated failure in /srv/data");

afterEach(() => {
  vi.restoreAllMocks();
});

function failing(errors: Record<string, () => Error>): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through call, with the connection as this
  const original = DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    const error = Object.entries(errors).find(([start]) => sql.startsWith(start))?.[1];
    if (error !== undefined) throw error();
    original.call(this, sql);
  });
}

async function store(config: Partial<Config> = {}) {
  const lines: Array<{ level: "warn" | "error"; message: string; data: Record<string, unknown> | undefined }> = [];
  const logger = {
    ...silentLogger,
    warn: (message: string, data?: Record<string, unknown>) => void lines.push({ level: "warn", message, data }),
    error: (message: string, data?: Record<string, unknown>) => void lines.push({ level: "error", message, data }),
  };
  const db = createPersistenceSqlite({ file: ":memory:", ...config }, { logger });
  expectOk(await db.ensureCollection("rows", { name: { type: "string", unique: true } }));
  lines.length = 0;
  return { db, lines };
}

function failureOf(outcome: AtomicOutcome, phase: string): KestrelError {
  if (outcome.kind !== "failed") throw new Error(`the group ended with ${outcome.kind}`);
  expect(outcome.phase).toBe(phase);
  return outcome.error;
}

const GROUP = { pipeline: "publish", group: 1 };

describe("persistence/sqlite: what a failed transaction answers", () => {
  it("says that the outcome of a commit is open after a read or write error, and leaves the text of SQLite to the log", async () => {
    const { db } = await store();
    failing({ COMMIT: ioError });
    const failed = expectErr(await db.createMany("rows", [{ id: "a", name: "alpha" }]), "TRANSIENT");
    expect(failed).toMatchObject({
      message:
        "persistence/sqlite: commit failed; its changes are not stored, but a crash before the next successful write can bring them back: read or write failed; the stored data may be intact",
      retryable: false,
      details: { reason: "storage-io-failed" },
      cause: { message: RAW },
    });
    expect(failed.hint).toBe(
      "after a crash, check whether the changes are stored before making them again; free space or raise the quota; check the disk; run PRAGMA integrity_check on a database",
    );
    const group = failureOf(await db.scope(GROUP, async () => "commit"), "commit");
    expect(group).toMatchObject({
      code: "TRANSIENT",
      message: failed.message,
      retryable: false,
      details: { reason: "storage-io-failed" },
      hint: failed.hint,
    });
    db.close();
  });

  it("says that nothing of a commit is stored when the disk had no room for it", async () => {
    const { db } = await store();
    failing({ COMMIT: diskFull });
    const failed = expectErr(await db.createMany("rows", [{ id: "a", name: "alpha" }]), "TRANSIENT");
    expect(failed).toMatchObject({
      message: "persistence/sqlite: commit failed, so none of its changes are stored: no space left",
      details: { reason: "storage-full" },
      hint: "free space or raise the quota",
    });
    db.close();
  });

  it("names the reason a group could not begin", async () => {
    const { db } = await store();
    failing({ BEGIN: diskFull });
    expect(failureOf(await db.scope(GROUP, async () => "commit"), "begin")).toMatchObject({
      code: "TRANSIENT",
      message: "persistence/sqlite: could not begin the atomic group, so none of its changes are stored: no space left",
      details: { reason: "storage-full" },
    });
    db.close();
  });

  it("stays INTERNAL without the text of the error when the storage is not the cause", async () => {
    const { db } = await store();
    failing({ BEGIN: unknown });
    expect(failureOf(await db.scope(GROUP, async () => "commit"), "begin")).toMatchObject({
      code: "INTERNAL",
      message: "persistence/sqlite: could not begin the atomic group, so none of its changes are stored",
      cause: { message: "simulated failure in /srv/data" },
    });
    db.close();
  });

  it("names the pipeline and the limit of a group that ran too long", async () => {
    const { db } = await store({ scopeTimeoutMs: 20 });
    const failed = failureOf(await db.scope(GROUP, () => new Promise(() => {})), "timeout");
    expect(failed.message).toBe(
      'persistence/sqlite: the atomic group of pipeline "publish" ran longer than 20 ms (scopeTimeoutMs) and was rolled back',
    );
    expect(failed.details).toEqual({ reason: "scope-timeout", pipeline: "publish" });
    expect(failed.hint).toContain("scopeTimeoutMs");
    db.close();
  });

  it("says how long a call waited for the connection and that it did not run", async () => {
    const { db } = await store({ acquireTimeoutMs: 20, busyTimeoutMs: 1, scopeTimeoutMs: 5000 });
    let release: () => void = () => {};
    const group = db.scope(GROUP, async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return "commit";
    });
    const failed = expectErr(await db.createOne("rows", { id: "a", name: "alpha" }), "TRANSIENT");
    expect(failed).toMatchObject({
      message:
        "persistence/sqlite: the connection was not free within 20 ms (acquireTimeoutMs), so the call did not run",
      retryable: true,
    });
    expect(failed.details).toBeUndefined();
    release();
    await group;
    db.close();
  });
});

describe("persistence/sqlite: what a failed rollback logs and answers", () => {
  it("logs the cause as text and says what the store does from then on", async () => {
    const { db, lines } = await store();
    failing({ ROLLBACK: ioError });
    const failed = failureOf(await db.scope(GROUP, async () => "rollback"), "rollback");
    expect(failed).toMatchObject({
      code: "INTERNAL",
      message: "persistence/sqlite: rollback failed; the store refuses every call until the process restarts",
      details: { reason: "store-unusable" },
      hint: "restart the process",
    });
    expect(lines).toEqual([
      {
        level: "error",
        message: "persistence/sqlite: rollback failed; the store refuses every call until the process restarts",
        data: expect.objectContaining({
          error: expect.stringContaining("rollback") as unknown,
          cause: expect.stringContaining(RAW) as unknown,
          reason: "storage-io-failed",
          hint: "restart the process",
        }) as unknown,
      },
    ]);
    const later = expectErr(await db.createOne("rows", { id: "b", name: "beta" }), "TRANSIENT");
    expect(later).toMatchObject({
      message: "persistence/sqlite: the store refuses every call after a failed rollback until the process restarts",
      details: { reason: "store-unusable", retryAfterSeconds: 30 },
      hint: "restart the process",
    });
    db.close();
  });

  it("logs both causes when the rollback after a failed commit fails as well", async () => {
    const { db, lines } = await store();
    failing({ COMMIT: diskFull, ROLLBACK: ioError });
    const outcome = await db.scope(GROUP, async () => "commit");
    expect(failureOf(outcome, "rollback").details).toEqual({ reason: "store-unusable" });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.data).toMatchObject({
      cause: expect.stringContaining(RAW) as unknown,
      commit: { reason: "storage-full", cause: expect.stringContaining("database or disk is full") as unknown },
    });
    db.close();
  });

  it("logs the cause of a failed rollback outside a group too", async () => {
    const { db, lines } = await store();
    expectOk(await db.createOne("rows", { id: "seed", name: "seed" }));
    failing({ ROLLBACK: ioError });
    const twice = [
      { id: "a", name: "alpha" },
      { id: "b", name: "seed" },
    ];
    expectErr(await db.createMany("rows", twice), "TRANSIENT");
    expect(lines[0]?.data).toMatchObject({
      cause: expect.stringContaining(RAW) as unknown,
      reason: "storage-io-failed",
    });
    db.close();
  });
});

describe("persistence/sqlite: texts that name the cause", () => {
  it("says what a call after the end of its group does", async () => {
    const { db, lines } = await store();
    let late: Promise<unknown> = Promise.resolve();
    await db.scope(GROUP, async () => {
      setTimeout(() => {
        late = db.createOne("rows", { id: "a", name: "alpha" });
      }, 5);
      return "commit";
    });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    await late;
    expect(lines[0]).toEqual({
      level: "warn",
      message:
        "persistence/sqlite: call after the atomic scope committed; it runs on its own, so the group is stored even if this call fails",
      data: { collection: "rows", hint: "await the call inside its step" },
    });
    db.close();
  });

  it("says what a name may consist of", async () => {
    const { db } = await store();
    const rule = "a name starts with a letter or an underscore and goes on with letters, digits and underscores";
    await expect(db.ensureCollection("blog posts", {})).rejects.toThrow(
      `persistence/sqlite: invalid collection "blog posts"; ${rule}`,
    );
    await expect(db.ensureCollection("posts", { "sub title": "string" })).rejects.toThrow(
      `persistence/sqlite: invalid field "sub title"; ${rule}`,
    );
    db.close();
  });

  it("does not repeat the text of SQLite for a unique value it cannot attribute to a field", () => {
    const cause = Object.assign(new Error("UNIQUE constraint failed: index 'by lower name'"), { errcode: 2067 });
    expect(persistenceFailure(cause)).toMatchObject({
      code: "CONFLICT",
      message: "persistence/sqlite: a value that must be unique is already stored",
      cause,
    });
  });

  it("reports a storage fault in the health with its reason, not with the text of SQLite", async () => {
    const { db } = await store();
    failing({ COMMIT: ioError });
    expectErr(await db.createMany("rows", [{ id: "a", name: "alpha" }]), "TRANSIENT");
    expect(db.health()).toEqual({
      ok: false,
      reason:
        "persistence/sqlite: storage fault storage-io-failed: read or write failed; the stored data may be intact",
      restartRequired: false,
    });
    db.close();
  });
});
