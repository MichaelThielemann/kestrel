import { openSync, closeSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { STORAGE_REASONS } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { createPersistenceSqlite, persistenceFailure } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

interface ExecFailure {
  sql: string;
  error: () => Error;
  runFirst?: string;
}

async function withFailingExec<T>(failures: readonly ExecFailure[], fn: () => Promise<T>): Promise<T> {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- captured to be re-invoked with an explicit `this` via `.call()` below
  const original = DatabaseSync.prototype.exec;
  const queue = [...failures];
  DatabaseSync.prototype.exec = function failingExec(this: DatabaseSync, sql: string) {
    if (queue[0]?.sql === sql) {
      const { error, runFirst } = queue.shift()!;
      if (runFirst !== undefined) original.call(this, runFirst);
      throw error();
    }
    return original.call(this, sql);
  };
  try {
    return await fn();
  } finally {
    DatabaseSync.prototype.exec = original;
  }
}

function recordingLogger(): { logger: Logger; errors: string[] } {
  const errors: string[] = [];
  return { errors, logger: { step() {}, info() {}, warn() {}, error: (message) => errors.push(message) } };
}

function gate(): { open: () => void; opened: Promise<void> } {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

function settle<T>(promise: Promise<T>): Promise<T | Error> {
  return promise.then(
    (value) => value,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );
}

const rollbackFailure = () => new Error("simulated rollback failure");
const busy = () => Object.assign(new Error("database is locked"), { errcode: 5 });
const ioError = () => Object.assign(new Error("disk I/O error"), { errcode: 10 });

describe("persistence/sqlite createMany outside a group: a failed COMMIT or ROLLBACK", () => {
  it("after a failed insert, the call answers TRANSIENT, health() asks for a restart, and later calls answer TRANSIENT", async () => {
    const { logger, errors } = recordingLogger();
    const db = createPersistenceSqlite({ file: ":memory:" }, { logger });
    expectOk(await db.ensureCollection("rows", { name: { type: "string", unique: true } }));
    expectOk(await db.createOne("rows", { id: "seed", name: "seed" }));

    const result = await withFailingExec([{ sql: "ROLLBACK", error: rollbackFailure }], () =>
      db.createMany("rows", [
        { id: "a", name: "alpha" },
        { id: "b", name: "seed" },
      ]),
    );

    expect(result).toMatchObject({ ok: false, error: { code: "TRANSIENT", status: 503, retryable: true } });
    expect(result).toMatchObject({
      error: {
        message: expect.stringContaining("until the process restarts") as unknown,
        details: { reason: "store-unusable" },
      },
    });
    expect(db.health()).toMatchObject({ ok: false, restartRequired: true });
    expect(errors).toEqual([expect.stringContaining("rollback failed")]);
    expect(await db.findMany("rows", {})).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
    db.close();
  });

  it("after a failed COMMIT, the call answers TRANSIENT and health() asks for a restart", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("rows", { name: "string" }));

    const result = await withFailingExec(
      [
        { sql: "COMMIT", error: busy },
        { sql: "ROLLBACK", error: rollbackFailure },
      ],
      () => db.createMany("rows", [{ id: "a", name: "alpha" }]),
    );

    expect(result).toMatchObject({ ok: false, error: { code: "TRANSIENT", retryable: true } });
    expect(db.health()).toMatchObject({ ok: false, restartRequired: true });
    db.close();
  });

  it("after a wiring error, the wiring error is still thrown and health() asks for a restart", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("rows", { name: "string" }));

    const call = withFailingExec([{ sql: "ROLLBACK", error: rollbackFailure }], () =>
      db.createMany("rows", [{ id: "a", name: "alpha", color: "red" }]),
    );

    await expect(call).rejects.toThrow(/unknown field "color"/);
    expect(db.health()).toMatchObject({ ok: false, restartRequired: true });
    db.close();
  });

  it("a COMMIT that fails with an I/O error is rolled back and answers TRANSIENT, and the store keeps serving", async () => {
    const db = createPersistenceSqlite({ file: ":memory:", reportStorageFaults: false });
    expectOk(await db.ensureCollection("rows", { name: "string" }));

    const result = await withFailingExec([{ sql: "COMMIT", error: ioError }], () =>
      db.createMany("rows", [{ id: "a", name: "alpha" }]),
    );

    expect(result).toMatchObject({ ok: false, error: { code: "TRANSIENT", status: 503, retryable: false } });
    expect(db.health()).toEqual({ ok: true });
    expectOk(await db.createMany("rows", [{ id: "b", name: "beta" }]));
    expect(expectOk(await db.findMany("rows", {})).items.map((row) => row.id)).toEqual(["b"]);
    db.close();
  });

  it("a COMMIT that throws something other than an SQLite error is rolled back and rethrown", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("rows", { name: "string" }));

    const call = withFailingExec([{ sql: "COMMIT", error: () => new Error("simulated wiring failure") }], () =>
      db.createMany("rows", [{ id: "a", name: "alpha" }]),
    );

    await expect(call).rejects.toThrow(/simulated wiring failure/);
    expect(db.health()).toEqual({ ok: true });
    expectOk(await db.createMany("rows", [{ id: "b", name: "beta" }]));
    expect(expectOk(await db.findMany("rows", {})).items.map((row) => row.id)).toEqual(["b"]);
    db.close();
  });

  it("a ROLLBACK that succeeds keeps the store usable", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("rows", { name: { type: "string", unique: true } }));
    expectOk(await db.createOne("rows", { id: "seed", name: "seed" }));

    const result = await db.createMany("rows", [
      { id: "a", name: "alpha" },
      { id: "b", name: "seed" },
    ]);

    expect(result).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(db.health()).toEqual({ ok: true });
    expect(expectOk(await db.findMany("rows", {})).items.map((row) => row.id)).toEqual(["seed"]);
    db.close();
  });
});

describe("persistence/sqlite: calls queued before a ROLLBACK fails never run on the unusable connection", () => {
  it("behind a group whose ROLLBACK fails and leaves the transaction open, every queued call, group, checkpoint and snapshot answers TRANSIENT", async () => {
    const dir = tempDir("kestrel-sqlite-unusable-");
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("rows", { name: "string" }));
    expectOk(await db.createOne("rows", { id: "seed", name: "seed" }));

    const answers = await withFailingExec([{ sql: "ROLLBACK", error: rollbackFailure }], async () => {
      const entered = gate();
      const release = gate();
      const group = db.scope({ pipeline: "p", group: 1 }, async () => {
        entered.open();
        await release.opened;
        return "rollback";
      });
      await entered.opened;
      const calls = [
        settle(db.createOne("rows", { id: "a", name: "alpha" })),
        settle(db.updateOne("rows", "seed", { name: "changed" })),
        settle(db.findMany("rows", {})),
        settle(db.createMany("rows", [{ id: "b", name: "beta" }])),
        settle(db.deleteOne("rows", "seed")),
      ];
      const laterGroup = db.scope({ pipeline: "p", group: 2 }, async () => "commit");
      const maintenance = [settle(db.checkpoint()), settle(db.snapshot(join(dir, "copy.db")))];
      release.open();
      return {
        group: await group,
        calls: await Promise.all(calls),
        laterGroup: await laterGroup,
        maintenance: await Promise.all(maintenance),
      };
    });

    expect(answers.group).toMatchObject({ kind: "failed", phase: "rollback" });
    for (const answer of answers.calls) expect(answer).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
    expect(answers.laterGroup).toMatchObject({ kind: "failed", phase: "begin", error: { code: "TRANSIENT" } });
    for (const answer of answers.maintenance) {
      expect(answer).toBeInstanceOf(Error);
      const mapped = persistenceFailure(answer);
      expect(mapped?.code).toBe("TRANSIENT");
      expect(mapped).toMatchObject({
        message: expect.stringContaining("until the process restarts") as unknown,
        details: { reason: "store-unusable" },
      });
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("calls queued in the same tick as a createMany whose ROLLBACK fails all answer TRANSIENT", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("rows", { name: { type: "string", unique: true } }));
    expectOk(await db.createOne("rows", { id: "seed", name: "seed" }));

    const answers = await withFailingExec([{ sql: "ROLLBACK", error: rollbackFailure }], () =>
      Promise.all([
        settle(
          db.createMany("rows", [
            { id: "a", name: "alpha" },
            { id: "b", name: "seed" },
          ]),
        ),
        settle(db.createOne("rows", { id: "c", name: "gamma" })),
        settle(db.updateOne("rows", "seed", { name: "changed" })),
        settle(db.findOne("rows", { id: "seed" })),
      ]),
    );

    for (const answer of answers) expect(answer).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
    expect(db.health()).toMatchObject({ ok: false, restartRequired: true });
    db.close();
  });
});

describe("persistence/sqlite: a ROLLBACK that fails because SQLite already rolled back keeps the store usable", () => {
  it("a group whose COMMIT fails after SQLite rolled back on its own reports the commit failure, not an unusable store", async () => {
    const db = createPersistenceSqlite({ file: ":memory:", reportStorageFaults: false });
    expectOk(await db.ensureCollection("rows", { name: "string" }));

    const outcome = await withFailingExec([{ sql: "COMMIT", runFirst: "ROLLBACK", error: ioError }], () =>
      db.scope({ pipeline: "p", group: 1 }, async () => {
        expectOk(await db.createOne("rows", { id: "a", name: "alpha" }));
        return "commit";
      }),
    );

    expect(outcome).toMatchObject({ kind: "failed", phase: "commit" });
    expect(db.health()).toEqual({ ok: true });
    expectOk(await db.createOne("rows", { id: "b", name: "beta" }));
    expect(expectOk(await db.findMany("rows", {})).items.map((row) => row.id)).toEqual(["b"]);
    db.close();
  });

  it("a createMany whose COMMIT fails after SQLite rolled back on its own answers TRANSIENT and leaves the store usable", async () => {
    const db = createPersistenceSqlite({ file: ":memory:", reportStorageFaults: false });
    expectOk(await db.ensureCollection("rows", { name: "string" }));

    const result = await withFailingExec([{ sql: "COMMIT", runFirst: "ROLLBACK", error: ioError }], () =>
      db.createMany("rows", [{ id: "a", name: "alpha" }]),
    );

    expect(result).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
    expect(result.ok === false && result.error.message).toMatch(/commit failed/);
    expect(db.health()).toEqual({ ok: true });
    expectOk(await db.createMany("rows", [{ id: "b", name: "beta" }]));
    expect(expectOk(await db.findMany("rows", {})).items.map((row) => row.id)).toEqual(["b"]);
    db.close();
  });
});

describe("persistence/sqlite: a database closed while a group runs", () => {
  for (const verdict of ["commit", "rollback"] as const) {
    it(`scope() resolves to a failed outcome when the body then answers ${verdict}, and marks the store unusable`, async () => {
      const db = createPersistenceSqlite({ file: ":memory:" });
      expectOk(await db.ensureCollection("rows", { name: "string" }));
      const entered = gate();
      const release = gate();
      const outcome = db.scope({ pipeline: "p", group: 1 }, async () => {
        expectOk(await db.createOne("rows", { id: "a", name: "alpha" }));
        entered.open();
        await release.opened;
        return verdict;
      });
      await entered.opened;
      db.close();
      release.open();

      expect(await settle(outcome)).toMatchObject({ kind: "failed", phase: "rollback" });
      expect(db.health()).toMatchObject({ ok: false, restartRequired: true });
    });
  }

  it("runPipeline answers a 5xx RunResult instead of rejecting", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("rows", { name: "string" }));
    const entered = gate();
    const release = gate();
    const pipeline = definePipeline({ name: "p", steps: [{ atomic: ["test.hold"] }] });
    const running = runPipeline(
      pipeline,
      { trigger: { kind: "http", name: "test" }, payload: {} },
      {
        logger: silentLogger,
        atomicScope: (info, body) => db.scope(info, body),
        steps: {
          "test.hold": async (ctx: Context) => {
            entered.open();
            await release.opened;
            return ok(ctx);
          },
        },
      },
    );
    await entered.opened;
    db.close();
    release.open();

    const result = await settle(running);
    expect(result).not.toBeInstanceOf(Error);
    expect(result instanceof Error ? 0 : result.status).toBeGreaterThanOrEqual(500);
  });
});

const FAULTS = [
  { errcode: 13, name: "FULL", reason: "storage-full" },
  { errcode: 10, name: "IOERR", reason: "storage-io-failed" },
  { errcode: 266, name: "IOERR_READ", reason: "storage-io-failed" },
  { errcode: 522, name: "IOERR_SHORT_READ", reason: "storage-io-failed" },
  { errcode: 778, name: "IOERR_WRITE", reason: "storage-io-failed" },
  { errcode: 1034, name: "IOERR_FSYNC", reason: "storage-io-failed" },
  { errcode: 1546, name: "IOERR_TRUNCATE", reason: "storage-io-failed" },
  { errcode: 11, name: "CORRUPT", reason: "storage-damaged" },
  { errcode: 267, name: "CORRUPT_VTAB", reason: "storage-damaged" },
  { errcode: 26, name: "NOTADB", reason: "storage-damaged" },
  { errcode: 8, name: "READONLY", reason: "storage-read-only" },
] as const;

function reasonOf(health: ModuleHealth): string {
  return health.ok ? "" : health.reason;
}

function sqliteError(message: string, errcode: number): Error {
  return Object.assign(new Error(message), { errcode });
}

async function withFailingPrepare<T>(match: RegExp, error: () => Error, fn: () => Promise<T>): Promise<T> {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- captured to be re-invoked with an explicit `this` via `.call()` below
  const original = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function failingPrepare(this: DatabaseSync, sql: string) {
    if (match.test(sql)) throw error();
    return original.call(this, sql);
  };
  try {
    return await fn();
  } finally {
    DatabaseSync.prototype.prepare = original;
  }
}

async function rowsStore(reportStorageFaults: boolean | undefined, restartOnStorageFault?: boolean) {
  const db = createPersistenceSqlite({
    file: ":memory:",
    ...(reportStorageFaults === undefined ? {} : { reportStorageFaults }),
    ...(restartOnStorageFault === undefined ? {} : { restartOnStorageFault }),
  });
  expectOk(await db.ensureCollection("rows", { name: { type: "string", unique: true } }));
  expectOk(await db.createOne("rows", { id: "seed", name: "seed" }));
  return db;
}

describe("persistence/sqlite: reportStorageFaults", () => {
  for (const { errcode, name, reason } of FAULTS) {
    it(`a statement that fails with ${name} is thrown as before and health() reports it unless the option is off`, async () => {
      for (const option of [true, false, undefined]) {
        const db = await rowsStore(option);
        const fault = sqliteError(`simulated ${name}`, errcode);
        await withFailingPrepare(
          /^UPDATE/,
          () => fault,
          async () => {
            await expect(db.updateOne("rows", "seed", { name: "alpha" })).rejects.toBe(fault);
          },
        );
        if (option !== false) {
          expect(db.health()).toEqual({
            ok: false,
            reason: `persistence/sqlite: storage fault ${reason}: ${STORAGE_REASONS[reason].text}`,
            restartRequired: false,
          });
        } else {
          expect(db.health()).toEqual({ ok: true });
        }
        db.close();
      }
    });
  }

  it("with restartOnStorageFault, requires a restart for an I/O error or a corrupt or foreign file and not for a full disk or a read-only database", async () => {
    for (const { errcode, name, reason } of FAULTS) {
      const db = await rowsStore(undefined, true);
      await withFailingPrepare(
        /^UPDATE/,
        () => sqliteError(`simulated ${name}`, errcode),
        async () => {
          await expect(db.updateOne("rows", "seed", { name: "alpha" })).rejects.toThrow();
        },
      );
      expect(db.health()).toEqual({
        ok: false,
        reason: `persistence/sqlite: storage fault ${reason}: ${STORAGE_REASONS[reason].text}`,
        restartRequired: /^(IOERR|CORRUPT|NOTADB)/.test(name),
      });
      db.close();
    }
  });

  it("the extended result code is reduced to its primary code", async () => {
    const db = await rowsStore(true);
    await withFailingPrepare(
      /^UPDATE/,
      () => sqliteError("simulated full", 13 | (2 << 8)),
      async () => {
        await expect(db.updateOne("rows", "seed", { name: "alpha" })).rejects.toThrow(/simulated full/);
      },
    );
    expect(db.health()).toMatchObject({ ok: false, restartRequired: false });
    expect(reasonOf(db.health())).toContain("storage-full");
    db.close();
  });

  it("a failing COMMIT of createMany still answers TRANSIENT and is reported", async () => {
    const db = await rowsStore(true);
    const result = await withFailingExec([{ sql: "COMMIT", error: () => sqliteError("simulated full", 13) }], () =>
      db.createMany("rows", [{ id: "a", name: "alpha" }]),
    );
    expect(result).toMatchObject({ ok: false, error: { code: "TRANSIENT", retryable: false } });
    expect(db.health()).toMatchObject({ ok: false, restartRequired: false });
    db.close();
  });

  it("a failing COMMIT or BEGIN of a group still fails the group and is reported", async () => {
    for (const sql of ["COMMIT", "BEGIN IMMEDIATE"]) {
      const db = await rowsStore(true);
      const outcome = await withFailingExec([{ sql, error: () => sqliteError("simulated I/O", 10) }], () =>
        db.scope({ pipeline: "p", group: 1 }, async () => {
          if (sql === "COMMIT") expectOk(await db.createOne("rows", { id: "a", name: "alpha" }));
          return "commit";
        }),
      );
      expect(outcome).toMatchObject({ kind: "failed", phase: sql === "COMMIT" ? "commit" : "begin" });
      expect(db.health()).toMatchObject({ ok: false, restartRequired: false });
      expect(reasonOf(db.health())).toContain("storage-io-failed");
      db.close();
    }
  });

  it("checkpoint() and snapshot() that fail are rejected as before and are reported, except a snapshot whose copy found its disk full", async () => {
    const checkpoint = await rowsStore(true);
    const walFault = sqliteError("simulated I/O", 10);
    await withFailingExec([{ sql: "PRAGMA wal_checkpoint(TRUNCATE)", error: () => walFault }], async () => {
      await expect(checkpoint.checkpoint()).rejects.toBe(walFault);
    });
    expect(checkpoint.health()).toMatchObject({ ok: false, restartRequired: false });
    expect(reasonOf(checkpoint.health())).toContain("storage-io-failed");
    checkpoint.close();

    const copy = join(process.env.TMPDIR ?? tmpdir(), "kestrel-unused-copy.db");
    const full = await rowsStore(true);
    const copyFull = sqliteError("simulated full", 13);
    await withFailingPrepare(
      /VACUUM INTO/,
      () => copyFull,
      async () => {
        await expect(full.snapshot(copy)).rejects.toBe(copyFull);
      },
    );
    expect(full.health()).toEqual({ ok: true });
    full.close();

    const snapshot = await rowsStore(true);
    const copyFault = sqliteError("simulated I/O", 10);
    await withFailingPrepare(
      /VACUUM INTO/,
      () => copyFault,
      async () => {
        await expect(snapshot.snapshot(copy)).rejects.toBe(copyFault);
      },
    );
    expect(snapshot.health()).toMatchObject({ ok: false, restartRequired: false });
    expect(reasonOf(snapshot.health())).toContain("storage-io-failed");
    snapshot.close();
  });

  it("a busy database, a unique conflict and a wiring error leave health() untouched", async () => {
    const db = await rowsStore(true);
    await withFailingPrepare(
      /^UPDATE/,
      () => sqliteError("database is locked", 5),
      async () => {
        expect(await db.updateOne("rows", "seed", { name: "alpha" })).toMatchObject({
          ok: false,
          error: { code: "TRANSIENT" },
        });
      },
    );
    expect(await db.createOne("rows", { id: "b", name: "seed" })).toMatchObject({
      ok: false,
      error: { code: "CONFLICT" },
    });
    await expect(db.createOne("rows", { id: "c", name: "x", color: "red" })).rejects.toThrow(/unknown field "color"/);
    expect(db.health()).toEqual({ ok: true });
    db.close();
  });

  it("an unusable store keeps its own report, with a restart required", async () => {
    const db = await rowsStore(true);
    await withFailingExec(
      [
        { sql: "COMMIT", error: () => sqliteError("simulated full", 13) },
        { sql: "ROLLBACK", error: rollbackFailure },
      ],
      () => db.createMany("rows", [{ id: "a", name: "alpha" }]),
    );
    expect(db.health()).toMatchObject({ ok: false, restartRequired: true });
    expect(reasonOf(db.health())).toContain("unusable");
    db.close();
  });

  it("a fault in one store does not change health() of another in the same process", async () => {
    const faulty = await rowsStore(true);
    const healthy = await rowsStore(true);
    await withFailingPrepare(
      /^UPDATE/,
      () => sqliteError("simulated full", 13),
      async () => {
        await expect(faulty.updateOne("rows", "seed", { name: "alpha" })).rejects.toThrow();
      },
    );
    expect(faulty.health()).toMatchObject({ ok: false });
    expect(healthy.health()).toEqual({ ok: true });
    faulty.close();
    healthy.close();
  });

  it("a database file damaged underneath the store is reported as storage-damaged", async () => {
    const dir = tempDir("kestrel-sqlite-");
    const file = join(dir, "damaged.db");
    const seed = createPersistenceSqlite({ file });
    expectOk(await seed.ensureCollection("rows", { name: "string" }));
    for (let i = 0; i < 200; i++) expectOk(await seed.createOne("rows", { name: "x".repeat(200) }));
    await seed.checkpoint();
    seed.close();

    const withOption = createPersistenceSqlite({ file });
    const without = createPersistenceSqlite({ file, reportStorageFaults: false });
    expectOk(await withOption.ensureCollection("rows", { name: "string" }));
    expectOk(await without.ensureCollection("rows", { name: "string" }));
    const fd = openSync(file, "r+");
    writeSync(fd, Buffer.alloc(16384, 0xab), 0, 16384, 4096);
    closeSync(fd);

    await expect(withOption.findMany("rows", {})).rejects.toThrow();
    await expect(without.findMany("rows", {})).rejects.toThrow();
    expect(withOption.health()).toMatchObject({ ok: false, restartRequired: false });
    expect(reasonOf(withOption.health())).toMatch(/storage fault storage-damaged: /);
    expect(without.health()).toEqual({ ok: true });
    withOption.close();
    without.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
