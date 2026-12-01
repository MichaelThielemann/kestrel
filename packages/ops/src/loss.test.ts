import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHarness } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { OpsError } from "./errors.ts";
import { lossReport } from "./sqlite.ts";

describe("loss report", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kestrel-ops-loss-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const database = (name: string, audit: Array<[string, number]>): string => {
    const file = join(dir, name);
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE audit_entries ("id" TEXT PRIMARY KEY, "event" TEXT, "at" REAL)`);
    for (const [id, at] of audit) db.prepare(`INSERT INTO audit_entries VALUES (?, 'login', ?)`).run(id, at);
    db.close();
    return file;
  };

  it("counts the audit entries the backup does not hold, also ones written before its manifest", () => {
    const backup = database("backup.db", [["a1", 900]]);
    const current = database("current.db", [["a1", 900], ["a2", 1100], ["a3", 1400]]);
    const report = lossReport(current, backup, 1300);
    expect(report.auditEntriesAfter).toBe(2);
  });

  it("reports changes since the replica state the backup holds, not since its manifest", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("loss-since")) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      expect(backup.code).toBe(0);
      const source: unknown = Reflect.get(Object(backup.json.manifest), "source");
      h.app.run(`INSERT INTO pages VALUES ('later', 'Later', 'x')`);
      await h.app.sync();
      const restored = await h.run(["restore", "--backup", String(backup.json.id), "--yes", "--answers", h.answers({ "access-changes": "accept" }), "--json"]);
      expect(restored.code).toBe(0);
      expect(Reflect.get(Object(restored.json.loss), "since")).toBe(Reflect.get(Object(source), "lastFrameAt"));
    } finally {
      await h.dispose();
    }
  });

  describe("access tables", () => {
    const USERS = `CREATE TABLE authn_users ("id" TEXT PRIMARY KEY, "username" TEXT, "passwordHash" TEXT, "roles" TEXT, "active" INTEGER, "createdAt" REAL)`;
    const SESSIONS = `CREATE TABLE authn_sessions ("id" TEXT PRIMARY KEY, "userId" TEXT, "expiresAt" REAL)`;
    const FACTORS = `CREATE TABLE mfa_factors ("id" TEXT PRIMARY KEY, "userId" TEXT, "secret" TEXT, "confirmed" INTEGER)`;
    const user = (id: string, name: string): string => `INSERT INTO authn_users VALUES ('${id}', '${name}', 'hash', '["editor"]', 1, 1)`;

    const build = (name: string, statements: string[]): string => {
      const file = join(dir, name);
      const db = new DatabaseSync(file);
      db.exec(statements.join(";\n"));
      db.close();
      return file;
    };

    it("names the missing table when the current database has only one of the users and sessions tables", () => {
      const backup = build("backup.db", [USERS, SESSIONS]);
      const noSessions = build("no-sessions.db", [USERS, user("u1", "ann")]);
      const noUsers = build("no-users.db", [SESSIONS]);
      expect(() => lossReport(noSessions, backup, 0)).toThrow(OpsError);
      expect(() => lossReport(noSessions, backup, 0)).toThrow(/no authn_sessions table/);
      expect(() => lossReport(noUsers, backup, 0)).toThrow(/no authn_users table/);
    });

    it("does not complain when only the backup lacks one of the two tables", () => {
      const backup = build("backup.db", [SESSIONS]);
      const current = build("current.db", [USERS, SESSIONS, user("u1", "ann")]);
      expect(lossReport(current, backup, 0).access).toMatchObject({ checked: true, created: ["ann"] });
    });

    it("reports checked false when neither database has the users table", () => {
      const report = lossReport(build("a.db", [`CREATE TABLE pages ("id" TEXT PRIMARY KEY)`]), build("b.db", [`CREATE TABLE pages ("id" TEXT PRIMARY KEY)`]), 0);
      expect(report.access).toEqual({ checked: false, created: [], deleted: [], deactivated: [], rolesChanged: [], mfaReset: [] });
    });

    it("lists every current user as created when the backup has no users table", () => {
      const current = build("current.db", [USERS, SESSIONS, user("u1", "ann"), user("u2", "bob")]);
      const report = lossReport(current, build("backup.db", [`CREATE TABLE pages ("id" TEXT PRIMARY KEY)`]), 0);
      expect(report.access).toMatchObject({ checked: true, created: ["ann", "bob"], deleted: [] });
    });

    it("lists every user of the backup as deleted when the current database has neither login table", () => {
      const backup = build("backup.db", [USERS, SESSIONS, user("u1", "ann"), user("u2", "bob")]);
      const report = lossReport(build("current.db", [`CREATE TABLE pages ("id" TEXT PRIMARY KEY)`]), backup, 0);
      expect(report.access).toMatchObject({ checked: true, deleted: ["ann", "bob"], created: [] });
    });

    it("lists the users whose factor only the backup holds as reset", () => {
      const backup = build("backup.db", [USERS, SESSIONS, FACTORS, user("u1", "ann"), `INSERT INTO mfa_factors VALUES ('f1', 'u1', 'secret', 1)`]);
      const current = build("current.db", [USERS, SESSIONS, user("u1", "ann")]);
      expect(lossReport(current, backup, 0).access.mfaReset).toEqual(["ann"]);
    });

    it("fails with the database's own error when the users table lacks a column the comparison reads", () => {
      const backup = build("backup.db", [USERS, SESSIONS]);
      const current = build("current.db", [`CREATE TABLE authn_users ("id" TEXT PRIMARY KEY, "username" TEXT, "roleList" TEXT, "active" INTEGER)`, SESSIONS]);
      expect(() => lossReport(current, backup, 0)).toThrow(/roles/);
    });
  });
});
