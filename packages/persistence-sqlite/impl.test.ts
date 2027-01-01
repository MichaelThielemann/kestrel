import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";
import { persistenceContractTests } from "@michaelthielemann/kestrel-contracts/persistence2.contract.test";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { isOk, type Result } from "@michaelthielemann/kestrel/result";
import { createPersistenceSqlite, type PersistenceSqlite } from "./impl.ts";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

persistenceContractTests(async () => createPersistenceSqlite({ file: ":memory:" }));

describe("persistence/sqlite", () => {
  it("rejects unsafe identifiers", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    await expect(db.ensureCollection('x"; DROP TABLE y; --', {})).rejects.toThrow(/invalid collection/);
    await expect(db.ensureCollection("ok", { "bad name": "string" })).rejects.toThrow(/invalid field/);
  });

  it("rejects unknown fields loudly", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("t", { a: "string" }));
    await expect(db.createOne("t", { a: "x", b: "y" })).rejects.toThrow(/unknown field "b"/);
    await expect(db.findMany("t", { b: 1 })).rejects.toThrow(/unknown field "b"/);
  });

  it("ensureCollection adds new columns to an existing table", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("t", { a: "string" }));
    expectOk(await db.createOne("t", { id: "1", a: "x" }));
    expectOk(await db.ensureCollection("t", { a: "string", b: "number" }));
    expect(expectOk(await db.findOne("t", { id: "1" }))).toEqual({ id: "1", a: "x", b: null });
  });

  it("null and boolean round-trip", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("t", { a: "string", f: "boolean" }));
    expectOk(await db.createOne("t", { id: "1", a: null, f: true }));
    expect(expectOk(await db.findOne("t", { a: null }))).toEqual({ id: "1", a: null, f: true });
    expect(expectOk(await db.count("t", { a: { ne: null } }))).toBe(0);
    expect(expectOk(await db.count("t", { f: true }))).toBe(1);
  });

  it("checkpoint folds the WAL into the main file", async () => {
    const dir = tempDir("kestrel-sqlite-");
    const file = join(dir, "t.db");
    const db = createPersistenceSqlite({ file });
    expectOk(await db.ensureCollection("t", { a: "string" }));
    for (let i = 0; i < 50; i++) expectOk(await db.createOne("t", { a: "x".repeat(500) }));
    const before = statSync(file).size;
    await db.checkpoint();
    expect(statSync(file).size).toBeGreaterThan(before);
    expect(statSync(`${file}-wal`).size).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("snapshot writes a consistent, openable copy", async () => {
    const dir = tempDir("kestrel-sqlite-");
    const db = createPersistenceSqlite({ file: join(dir, "live.db") });
    expectOk(await db.ensureCollection("t", { a: "string" }));
    expectOk(await db.createOne("t", { id: "1", a: "x" }));
    await db.snapshot(join(dir, "snap", "copy.db"));
    const copy = createPersistenceSqlite({ file: join(dir, "snap", "copy.db") });
    expectOk(await copy.ensureCollection("t", { a: "string" }));
    expect(expectOk(await copy.findOne("t", { id: "1" }))).toEqual({ id: "1", a: "x" });
    await db.snapshot(join(dir, "snap", "copy.db"));
    rmSync(dir, { recursive: true, force: true });
  });

  it("a locked database is TRANSIENT after busy_timeout, not a throw", async () => {
    const dir = tempDir("kestrel-sqlite-");
    const file = join(dir, "locked.db");
    const setup = createPersistenceSqlite({ file });
    expectOk(await setup.ensureCollection("t", { a: "string" }));
    setup.close();

    const write = async (busyTimeoutMs: number): Promise<number> => {
      const blocker = new DatabaseSync(file);
      blocker.exec("PRAGMA journal_mode = WAL");
      blocker.exec("BEGIN IMMEDIATE");
      const db = createPersistenceSqlite({ file, busyTimeoutMs });
      expectOk(await db.ensureCollection("t", { a: "string" }));
      const started = Date.now();
      try {
        const error = expectErr(await db.createOne("t", { a: "x" }), "TRANSIENT");
        expect(error.status).toBe(503);
        expect(error.retryable).toBe(true);
        expect(error.details).toEqual({ retryAfterSeconds: 1 });
        return Date.now() - started;
      } finally {
        db.close();
        blocker.exec("ROLLBACK");
        blocker.close();
      }
    };

    expect(await write(0)).toBeLessThan(150);
    expect(await write(400)).toBeGreaterThanOrEqual(350);
    rmSync(dir, { recursive: true, force: true });
  });

  it("createMany is atomic and reports the duplicate as CONFLICT", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("t", { a: "string" }));
    const error = expectErr(
      await db.createMany("t", [
        { id: "1", a: "x" },
        { id: "1", a: "y" },
      ]),
      "CONFLICT",
    );
    expect(error.message).toMatch(/already exists/);
    expect(error.status).toBe(409);
    expect(expectOk(await db.count("t", {}))).toBe(0);
  });
});

const ctx = (params: Record<string, string> = {}, payload: Record<string, unknown> = {}): Context =>
  createContext({ trigger: { kind: "http", name: "t" }, params, payload });

const stepsOf = (db: PersistenceSqlite) => module.steps!(db);

function fakeDb(): PersistenceSqlite & { failNext(code: "TRANSIENT" | "CONFLICT"): void } {
  return Object.assign(createFakePersistence(), {
    checkpoint: async () => {},
    snapshot: async () => {},
    close: () => {},
    health: () => ({ ok: true as const }),
    usage: () => ({ busyMs: 0, waits: { count: 0, over10Ms: 0, timedOut: 0, totalMs: 0, maxMs: 0 } }),
  });
}

describe("persistence/sqlite steps", () => {
  it("findOne answers NOT_FOUND, updateOne and deleteOne VALIDATION without an id", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("t", { a: "string" }));
    expectOk(await db.createOne("t", { id: "1", a: "x" }));
    const steps = stepsOf(db);

    const found = await steps.findOne("t")(ctx({ id: "1" }));
    expect(isOk(found) && found.value.result).toEqual({ id: "1", a: "x" });
    expectErr(await steps.findOne("t")(ctx({ id: "nope" })), "NOT_FOUND");
    expectErr(await steps.updateOne("t")(ctx()), "VALIDATION");
    expectErr(await steps.deleteOne("t")(ctx()), "VALIDATION");
    expectErr(await steps.updateOne("t")(ctx({ id: "nope" }, { a: "y" })), "NOT_FOUND");
    expectErr(await steps.createOne("t")(ctx({}, { id: "1", a: "z" })), "CONFLICT");
    db.close();
  });

  it("every contract-backed step propagates a transient failure as a retryable 503", async () => {
    const db = fakeDb();
    expectOk(await db.ensureCollection("t", { a: "string" }));
    const steps = stepsOf(db);
    const calls: Array<() => Promise<Result<Context, KestrelError>>> = [
      () => steps.createOne("t")(ctx({}, { a: "x" })),
      () => steps.findOne("t")(ctx({ id: "1" })),
      () => steps.findMany("t")(ctx()),
      () => steps.updateOne("t")(ctx({ id: "1" }, { a: "y" })),
      () => steps.deleteOne("t")(ctx({ id: "1" })),
    ];
    for (const call of calls) {
      db.failNext("TRANSIENT");
      const error = expectErr(await call(), "TRANSIENT");
      expect(error.status).toBe(503);
      expect(error.retryable).toBe(true);
    }
  });

  it("checkpoint and snapshot report a busy database as TRANSIENT and rethrow anything else", async () => {
    const busy = Object.assign(new Error("persistence/sqlite: locked"), { errcode: 261 });
    const steps = stepsOf(
      Object.assign(createFakePersistence(), {
        checkpoint: () => {
          throw busy;
        },
        snapshot: () => {
          throw new Error("boom");
        },
        close: () => {},
        health: () => ({ ok: true as const }),
        usage: () => ({ busyMs: 0, waits: { count: 0, over10Ms: 0, timedOut: 0, totalMs: 0, maxMs: 0 } }),
      }),
    );
    expectErr(await steps.checkpoint(ctx()), "TRANSIENT");
    await expect(steps.snapshot("copy.db")(ctx())).rejects.toThrow(/boom/);
  });
});

interface Warning {
  message: string;
  data: Record<string, unknown> | undefined;
}

function warningRecorder(): { logger: Logger; warnings: Warning[] } {
  const warnings: Warning[] = [];
  return {
    warnings,
    logger: { step() {}, info() {}, warn: (message, data) => warnings.push({ message, data }), error() {} },
  };
}

describe("persistence/sqlite: schema drift on an existing table", () => {
  it("refuses a column stored as text that is declared as a number with CONFLICT, before it changes the table", async () => {
    const { logger, warnings } = warningRecorder();
    const db = createPersistenceSqlite({ file: ":memory:" }, { logger });
    expectOk(await db.ensureCollection("docs", { views: "string", title: "string" }));
    expectOk(await db.createOne("docs", { id: "1", views: "9", title: "a" }));

    const error = expectErr(
      await db.ensureCollection("docs", { views: "number", title: "string", added: "string" }),
      "CONFLICT",
    );

    expect(error.retryable).toBe(false);
    expect(error.message).toContain('"docs.views" is declared as REAL but stored as TEXT');
    expect(error.message).toContain("Declare the field with its stored type again");
    expect(error.details).toEqual({
      collection: "docs",
      columns: [{ field: "views", stored: "TEXT", declared: "REAL" }],
    });
    expect(warnings).toHaveLength(0);
    expectOk(await db.ensureCollection("docs", { views: "string", title: "string" }));
    expect(expectOk(await db.findOne("docs", { id: "1" }))).toEqual({ id: "1", views: "9", title: "a" });
  });

  it("refuses a column stored as a number that is declared as text, naming every such column", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("docs", { views: "number", shown: "boolean", title: "string" }));
    const error = expectErr(
      await db.ensureCollection("docs", { views: "string", shown: "json", title: "string" }),
      "CONFLICT",
    );
    expect(error.details).toEqual({
      collection: "docs",
      columns: [
        { field: "views", stored: "REAL", declared: "TEXT" },
        { field: "shown", stored: "INTEGER", declared: "TEXT" },
      ],
    });
  });

  it("warns, and answers ok, for a stored type of the same comparison class and for a column without a type", async () => {
    const dir = tempDir("kestrel-sqlite-");
    const file = join(dir, "t.db");
    const raw = new DatabaseSync(file);
    raw.exec('CREATE TABLE "t" ("id" TEXT PRIMARY KEY, "a" INTEGER, "b" REAL, "c", "d" VARCHAR(20))');
    raw.close();
    const { logger, warnings } = warningRecorder();
    const db = createPersistenceSqlite({ file }, { logger });
    expectOk(await db.ensureCollection("t", { a: "number", b: "boolean", c: "string", d: "json" }));
    expect(warnings.map((w) => w.data?.field)).toEqual(["a", "b", "c", "d"]);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("warns once per column whose declared type differs from the stored one, and still answers ok, with incompatibleColumns set to warn", async () => {
    const { logger, warnings } = warningRecorder();
    const db = createPersistenceSqlite({ file: ":memory:", incompatibleColumns: "warn" }, { logger });
    expectOk(await db.ensureCollection("docs", { views: "string", title: "string" }));
    expectOk(await db.createOne("docs", { id: "1", views: "9", title: "a" }));
    expect(warnings).toHaveLength(0);

    expectOk(await db.ensureCollection("docs", { views: "number", title: "string" }));

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toEqual({ collection: "docs", field: "views", stored: "TEXT", declared: "REAL" });
    expect(warnings[0]?.message).toContain('"docs.views"');
    expect(warnings[0]?.message).toContain("TEXT");
    expect(warnings[0]?.message).toContain("REAL");
  });

  it("compares the stored type case-insensitively and does not tell string from json", async () => {
    const dir = tempDir("kestrel-sqlite-");
    const file = join(dir, "t.db");
    const raw = new DatabaseSync(file);
    raw.exec('CREATE TABLE "t" ("id" TEXT PRIMARY KEY, "a" text, "b" real, "c" integer)');
    raw.close();
    const { logger, warnings } = warningRecorder();
    const db = createPersistenceSqlite({ file }, { logger });
    expectOk(await db.ensureCollection("t", { a: "json", b: "number", c: "boolean" }));
    expect(warnings).toHaveLength(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("warns about an orphaned column that holds values, with the count, and ignores an empty one", async () => {
    const { logger, warnings } = warningRecorder();
    const db = createPersistenceSqlite({ file: ":memory:" }, { logger });
    expectOk(await db.ensureCollection("docs", { teaser: "string", legacy: "string", title: "string" }));
    expectOk(await db.createOne("docs", { id: "1", teaser: "x", legacy: null, title: "a" }));
    expectOk(await db.createOne("docs", { id: "2", teaser: "y", legacy: null, title: "b" }));
    expectOk(await db.createOne("docs", { id: "3", teaser: null, legacy: null, title: "c" }));

    expectOk(await db.ensureCollection("docs", { summary: "string", title: "string" }));

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toEqual({ collection: "docs", column: "teaser", values: 2 });
    expect(warnings[0]?.message).toContain('"docs.teaser"');
    expect(expectOk(await db.findOne("docs", { id: "1" }))).toEqual({ id: "1", summary: null, title: "a" });
  });

  it("does not report a retired column but still reports other orphans", async () => {
    const { logger, warnings } = warningRecorder();
    const db = createPersistenceSqlite({ file: ":memory:" }, { logger });
    expectOk(await db.ensureCollection("docs", { teaser: "string", legacy: "string", title: "string" }));
    expectOk(await db.createOne("docs", { id: "1", teaser: "x", legacy: "y", title: "a" }));

    expectOk(await db.ensureCollection("docs", { title: "string" }, { retiredFields: ["teaser"] }));

    expect(warnings.map((w) => w.data)).toEqual([{ collection: "docs", column: "legacy", values: 1 }]);
  });

  it("stays silent when the schema is unchanged, for all four field types", async () => {
    const { logger, warnings } = warningRecorder();
    const schema = { s: "string", n: "number", b: "boolean", j: "json" } as const;
    const db = createPersistenceSqlite({ file: ":memory:" }, { logger });
    expectOk(await db.ensureCollection("t", schema));
    expectOk(await db.createOne("t", { id: "1", s: "x", n: 1, b: true, j: { a: 1 } }));
    expectOk(await db.ensureCollection("t", schema));
    expectOk(await db.ensureCollection("t", { ...schema, extra: "string" }));
    expect(warnings).toHaveLength(0);
  });
});

describe("persistence/sqlite: updateMany on unique fields and with an empty patch", () => {
  const setup = async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    expectOk(await db.ensureCollection("users", { email: { type: "string", unique: true }, name: "string" }));
    expectOk(await db.createOne("users", { id: "a", email: "a@x", name: "A" }));
    expectOk(await db.createOne("users", { id: "b", email: "b@x", name: "B" }));
    return db;
  };

  it("answers CONFLICT and writes nothing when one new unique value would land on several rows", async () => {
    const db = await setup();
    const conflict = expectErr(await db.updateMany("users", {}, { email: "same@x" }), "CONFLICT");
    expect(conflict.details).toEqual({ collection: "users", field: "email" });
    expect(expectOk(await db.findMany("users", {})).items).toEqual([
      { id: "a", email: "a@x", name: "A" },
      { id: "b", email: "b@x", name: "B" },
    ]);
  });

  it("allows one unique value on a single hit and null on several rows", async () => {
    const db = await setup();
    expect(expectOk(await db.updateMany("users", { name: "A" }, { email: "same@x" }))).toBe(1);
    expect(expectOk(await db.updateMany("users", {}, { email: null }))).toBe(2);
  });

  it("answers 0 for an empty patch and still throws on an unknown field", async () => {
    const db = await setup();
    expect(expectOk(await db.updateMany("users", {}, {}))).toBe(0);
    expect(expectOk(await db.updateMany("users", { nope: 1 }, {}))).toBe(0);
    await expect(db.updateMany("users", {}, { nope: 1 })).rejects.toThrow(/unknown field "nope"/);
  });
});

describe("persistence/sqlite: a filter on a json field", () => {
  it("compares the value, also where a row holds its text in another notation", async () => {
    const file = join(tempDir("kestrel-persistence-sqlite-"), "notation.db");
    const db = createPersistenceSqlite({ file });
    expectOk(await db.ensureCollection("t", { a: "json" }));
    for (const id of ["spaced", "escaped", "own", "other", "none"])
      expectOk(await db.createOne("t", { id, a: id === "none" ? null : id === "other" ? ["y"] : ["\u00e9"] }));
    const raw = new DatabaseSync(file);
    raw.exec(`UPDATE t SET a = '[ "\u00e9" ]' WHERE id = 'spaced'`);
    raw.exec(`UPDATE t SET a = '["\\u00e9"]' WHERE id = 'escaped'`);
    raw.close();
    const ids = async (a: unknown) =>
      expectOk(await db.findMany("t", { a }, { sort: { id: "asc" } })).items.map(({ id }) => id);
    const same = ["escaped", "own", "spaced"];
    expect(await ids({ eq: ["\u00e9"] })).toEqual(same);
    expect(await ids({ in: [["\u00e9"], ["z"]] })).toEqual(same);
    expect(await ids({ ne: ["\u00e9"] })).toEqual(["other"]);
    expect(await ids({ eq: null })).toEqual(["none"]);
    expect(expectOk(await db.updateMany("t", { id: "spaced", a: { eq: ["\u00e9"] } }, { a: ["z"] }))).toBe(1);
    db.close();
  });

  it("answers for the rows that hold a value when another one holds a text that is no JSON", async () => {
    const file = join(tempDir("kestrel-persistence-sqlite-"), "broken.db");
    const db = createPersistenceSqlite({ file });
    expectOk(await db.ensureCollection("t", { a: "json" }));
    for (const id of ["broken", "own"]) expectOk(await db.createOne("t", { id, a: ["x"] }));
    const raw = new DatabaseSync(file);
    raw.exec(`UPDATE t SET a = '[' WHERE id = 'broken'`);
    raw.close();
    expect(expectOk(await db.count("t", { a: ["x"] }))).toBe(1);
    db.close();
  });
});
