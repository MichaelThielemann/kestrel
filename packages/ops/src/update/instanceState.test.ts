import { execFileSync } from "node:child_process";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";
import { listBackups } from "../backup.ts";
import { LOCATION } from "../harness.fixture.ts";
import { jsonBytes, keys } from "../layout.ts";
import { sha256File } from "../sqlite.ts";
import { abort } from "./abort.ts";
import { BUILT_RELEASE } from "./builtRelease.fixture.ts";
import { deploy } from "./deploy.ts";
import { createUpdateHarness, useVirtualTime, type UpdateHarness } from "./harness.fixture.ts";
import { contentTables } from "./instanceStateTables.ts";
import { readUpdateRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { resume } from "./resume.ts";
import { rollbackCommand } from "./rollback.ts";
import {
  UPDATE_EXIT,
  type DatabaseCheckResult,
  type MigrateInput,
  type MigrateResult,
  type UpdateContext,
  type UpdateOutcome,
  type UpdatePlan,
  type UpdateReceipt,
  type UpdateRun,
  type VerifyResult,
} from "./types.ts";

useVirtualTime();

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

const FAILED: VerifyResult = {
  verdict: "failed",
  checks: [{ name: "ready", ok: false, hard: true, detail: "answers 503" }],
  ready: { outcome: "not-ready", status: 503 },
  ownGeneration: null,
};
const UNVERIFIABLE: VerifyResult = { ...FAILED, verdict: "unverifiable" };

const RENDERED = `INSERT INTO render_status VALUES ('/new', 'site/new.html', 'abc')`;
const LOGIN_FAILED = `INSERT INTO audit_entries ("id", "event", "at") VALUES ('a8', 'auth.loginFailed', 5), ('a9', 'auth.loginFailed', 6)`;
const PAGE = `INSERT INTO pages VALUES ('during', 'Saved by an editor', 'Kept')`;
const SUBTITLE = `ALTER TABLE pages ADD COLUMN "subtitle" TEXT`;
const FEATURED = `ALTER TABLE pages ADD COLUMN "featured" INTEGER NOT NULL DEFAULT 0`;
const NAMED = ["render_status", "search_index"];
const modelOf = (type: string): string[] => [
  `CREATE TABLE content_model ("id" TEXT PRIMARY KEY, "type" TEXT UNIQUE)`,
  `INSERT INTO content_model VALUES ('m1', '${type}')`,
];

interface Case {
  h: UpdateHarness;
  ctx: UpdateContext;
}

async function deploying(
  writes: readonly string[],
  options: {
    tables?: readonly string[];
    declared?: readonly string[];
    settled?: readonly string[];
    atStart?: readonly string[];
    before?: readonly string[];
    verdict?: VerifyResult;
    previousReady?: "ready" | "forbidden";
  } = {},
): Promise<Case> {
  const h = createUpdateHarness({
    from: { renders: false, ready: options.previousReady ?? "ready" },
    to: { renders: false },
    update: { syncWindowSeconds: 30 },
  });
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  for (const sql of options.before ?? []) h.target.app?.run(sql);
  await h.target.app?.sync();
  const migrateCopy = async (ctx: UpdateContext, input: MigrateInput): Promise<MigrateResult> => {
    const data = await ctx.backups.get(LOCATION + keys.db(input.cutoverBackup));
    if (data === null) throw new Error("no cutover database");
    writeFileSync(input.outFile, data);
    return { sha256: sha256File(input.outFile), storage: [], content: [], changedTables: [] };
  };
  const verify = async (): Promise<VerifyResult> => {
    for (const sql of writes) h.target.app?.run(sql);
    await h.target.app?.sync();
    return options.verdict ?? FAILED;
  };
  const checkDatabase = async (database: string): Promise<DatabaseCheckResult> => {
    const file = `${database}.started`;
    copyFileSync(database, file);
    const db = new DatabaseSync(file);
    for (const sql of options.atStart ?? []) db.exec(sql);
    db.close();
    return {
      problems: [],
      refusal: null,
      started: {
        file,
        named: [{ module: "pages/default", instanceState: options.declared ?? [], settled: options.settled ?? [] }],
        bootMs: 1,
      },
    };
  };
  const ctx = await h.context({
    steps: { ...(options.atStart === undefined ? { migrateCopy } : {}), verify },
    checkDatabase,
  });
  if (options.tables !== undefined) ctx.host = { instanceStateTables: options.tables };
  const plan: UpdatePlan = {
    versions: { from: null, to: versionSet(ctx.release.versions) },
    storage: [],
    content: [],
    questions: [],
  };
  const hash = planHash(plan);
  const receipt: UpdateReceipt = {
    schema: "kestrel-ops/update-receipt@1",
    env: "prod",
    runId: "prep01",
    createdAt: 1,
    tool: ctx.tool,
    versions: plan.versions,
    planHash: hash,
    plan,
    rehearsal: {
      ok: true,
      checks: [{ name: "database-check", ok: true, detail: "no problem found", accepted: [] }],
      timings: {},
      peakRssBytes: null,
      fullMedia: false,
    },
  };
  await ctx.backups.put(LOCATION + updateKeys.receipt("prod", hash, "prep01"), jsonBytes(receipt));
  return { h, ctx };
}

type Command = (ctx: UpdateContext, run: UpdateRun) => Promise<UpdateOutcome>;

async function later({ h, ctx }: Case, command: Command, answers: Record<string, string> = {}): Promise<UpdateOutcome> {
  const next = await h.context({
    run: await readUpdateRun(ctx, ctx.run.id),
    answers,
    yes: false,
    steps: { verify: async () => FAILED },
  });
  return command(next, await readUpdateRun(next, ctx.run.id));
}

async function safetyBackup(h: UpdateHarness): Promise<{ id: string; rows: (table: string) => string[] }> {
  const [found, ...others] = (await listBackups({ envName: "prod", backups: h.store, location: LOCATION })).filter(
    (b) => b.kind === "pre-restore",
  );
  if (found === undefined || others.length > 0) throw new Error("exactly one pre-restore backup expected");
  const data = await h.store.get(LOCATION + keys.db(found.id));
  if (data === null) throw new Error("no database in the backup");
  const file = `${h.root}/${found.id}.read.db`;
  writeFileSync(file, data);
  return {
    id: found.id,
    rows: (table) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db
          .prepare(`SELECT "id" FROM ${table} ORDER BY "id"`)
          .all()
          .map((row) => String(row.id));
      } finally {
        db.close();
      }
    },
  };
}

function expectBack(h: UpdateHarness, outcome: UpdateOutcome, exitCode: number): void {
  expect(outcome, outcome.message).toMatchObject({ exitCode, state: "rolled-back" });
  expect(h.target.release.runtime).toBe("6.0.0");
}

function expectHeld(h: UpdateHarness, outcome: UpdateOutcome, rows: string): void {
  expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
  expect(outcome.message).toContain(
    `but the new release wrote since its start: ${rows}; nothing was rolled back automatically`,
  );
  expect(h.target.release.runtime).toBe("7.0.0");
}

describe("a host that names a table with stored content as instance state", { timeout: 60_000 }, () => {
  it.each([
    [
      "the documents of a content type",
      ["render_status", "pages"],
      modelOf("pages"),
      "pages (documents of a content type)",
    ],
    ["the originals of the media library", ["media_items"], [], "media_items (the media library)"],
    [
      "accounts and second factors",
      ["authn_users", "mfa_factors"],
      [],
      "authn_users (user accounts), mfa_factors (second factors)",
    ],
    ["the audit log", ["audit_entries"], [], "audit_entries (the audit log)"],
    [
      "versions, trash, approvals and scheduled publications",
      ["revisions_entries", "revisions_working_copies", "content_trash", "workflow_history", "workflow_schedules"],
      [],
      "revisions_entries (the versions of documents), revisions_working_copies (changes that are not published yet), content_trash (deleted documents), workflow_history (the approvals and their history), workflow_schedules (scheduled publications)",
    ],
    ["the folders of the media library", ["media_folders"], [], "media_folders (the folders of the media library)"],
  ])("ends the deploy before the stop when it holds %s", async (_what, tables, before, named) => {
    const { h, ctx } = await deploying([], { tables, before });
    const refused = await deploy(ctx);
    expect(refused).toMatchObject({ exitCode: 2, state: "untouched" });
    expect(refused.message).toBe(
      `the deploy stopped at gate before the app was stopped; production is unchanged: instanceStateTables of the ops hook names ${named}: a rollback of the update would discard what is saved there without a question`,
    );
    expect(refused.notes?.hint).toBe(
      `take ${tables.filter((table) => named.includes(table)).join(", ")} out of instanceStateTables of the ops hook in the host plugin`,
    );
    expect(h.target.actions).not.toContain("stop");
    expect(h.target.release.runtime).toBe("6.0.0");
  });

  it("goes on when the content model holds other types than the named tables", async () => {
    const { h, ctx } = await deploying([RENDERED], { tables: NAMED, before: modelOf("pages") });
    expectBack(h, await deploy(ctx), UPDATE_EXIT.rolledBack);
  });

  it("counts the table as stored content when only the content model of the new release shows it", async () => {
    const { h, ctx } = await deploying([...modelOf("pages"), PAGE], { tables: ["pages"] });
    expectHeld(h, await deploy(ctx), "content_model (1 added), pages (1 added)");
  });

  it("reads the content model that content/default stores", () => {
    const dir = tempDir("kestrel-ops-model-");
    try {
      const script = join(dir, "release.mjs");
      writeFileSync(script, BUILT_RELEASE);
      execFileSync(process.execPath, [script], {
        env: { DB: join(dir, "live.db"), PATH: process.env.PATH ?? "" },
        stdio: "pipe",
      });
      expect([...contentTables(join(dir, "live.db"))]).toEqual(["article"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the automatic rollback of a release that wrote its own bookkeeping", { timeout: 60_000 }, () => {
  it("goes back when only tables the host names as instance state changed, and names the rows and the backup", async () => {
    const { h, ctx } = await deploying([RENDERED], { tables: NAMED });
    const outcome = await deploy(ctx);
    expectBack(h, outcome, UPDATE_EXIT.rolledBack);
    const safety = await safetyBackup(h);
    expect(outcome.message).toContain(
      `; it discarded nothing but login sessions and render_status (1 added), and the pre-restore backup ${safety.id} holds the stopped state`,
    );
    expect(safety.rows("render_status")).toContain("/new");
  });

  it("goes back when only audit entries were added, and names how many and the backup that holds them", async () => {
    const { h, ctx } = await deploying([LOGIN_FAILED]);
    const outcome = await deploy(ctx);
    expectBack(h, outcome, UPDATE_EXIT.rolledBack);
    const safety = await safetyBackup(h);
    expect(outcome.message).toContain(
      `; it discarded nothing but login sessions and audit_entries (2 added), and the pre-restore backup ${safety.id} holds the stopped state`,
    );
    expect(safety.rows("audit_entries")).toEqual(expect.arrayContaining(["a8", "a9"]));
  });

  const held: Record<string, { writes: string[]; tables?: readonly string[]; before?: string[]; rows: string }> = {
    "the host names no table": { writes: [RENDERED], rows: "render_status (1 added)" },
    "a page changed as well": { writes: [RENDERED, LOGIN_FAILED, PAGE], tables: NAMED, rows: "pages (1 added)" },
    "the new release added a table nobody names": {
      writes: [`CREATE TABLE search_index ("id" TEXT PRIMARY KEY)`, `INSERT INTO search_index VALUES ('i1')`],
      tables: ["render_status"],
      rows: "search_index (1 added)",
    },
    "only the state it started on has the named table": {
      before: [`CREATE TABLE search_index ("id" TEXT PRIMARY KEY)`, `INSERT INTO search_index VALUES ('i1')`],
      writes: ["DROP TABLE search_index"],
      tables: NAMED,
      rows: "search_index (1 removed)",
    },
    "an audit entry was changed": {
      before: [LOGIN_FAILED],
      writes: [`UPDATE audit_entries SET "identityId" = 'removed' WHERE "id" = 'a8'`],
      rows: "audit_entries (1 changed)",
    },
    "a person filled a column only the new release has": {
      writes: [SUBTITLE, `UPDATE pages SET "subtitle" = 'Saved by an editor' WHERE "id" = 'home'`],
      rows: "pages (1 changed)",
    },
    "a person changed what a new column holds by default": {
      writes: [FEATURED, `UPDATE pages SET "featured" = 1 WHERE "id" = 'home'`],
      rows: "pages (1 changed)",
    },
    "a column only the state it started on has held a value": {
      before: [SUBTITLE, `UPDATE pages SET "subtitle" = 'Kept' WHERE "id" = 'home'`],
      writes: [`ALTER TABLE pages DROP COLUMN "subtitle"`],
      rows: "pages (1 changed)",
    },
  };
  for (const [what, { writes, tables, before, rows }] of Object.entries(held)) {
    it(`holds the run when ${what}`, async () => {
      const { h, ctx } = await deploying(writes, {
        ...(tables === undefined ? {} : { tables }),
        ...(before === undefined ? {} : { before }),
      });
      expectHeld(h, await deploy(ctx), rows);
    });
  }

  it("goes back when the new release only added columns that are empty or hold their default", async () => {
    const { h, ctx } = await deploying([SUBTITLE, FEATURED]);
    const outcome = await deploy(ctx);
    expectBack(h, outcome, UPDATE_EXIT.rolledBack);
    expect(outcome.message).toContain("; it discarded nothing but login sessions, and the pre-restore backup");
  });

  it("goes back when the release added a table that it names as instance state, and filled it after its start", async () => {
    const { h, ctx } = await deploying(
      [`CREATE TABLE search_index ("id" TEXT PRIMARY KEY)`, `INSERT INTO search_index VALUES ('i1')`],
      { declared: NAMED },
    );
    const outcome = await deploy(ctx);
    expectBack(h, outcome, UPDATE_EXIT.rolledBack);
    expect(outcome.message).toContain("search_index (1 added)");
  });

  it("goes back when the modules of the release name the changed tables themselves and the host names none", async () => {
    const { h, ctx } = await deploying([RENDERED], { declared: NAMED });
    expectBack(h, await deploy(ctx), UPDATE_EXIT.rolledBack);
  });

  it("holds the run when a module names stored content as its state and a person saved there", async () => {
    const { h, ctx } = await deploying([PAGE], { declared: ["pages"], before: modelOf("pages") });
    expectHeld(h, await deploy(ctx), "pages (1 added)");
  });

  it("promotes what a module names as the result of its work at the start on the copy, so only what is written after the start counts", async () => {
    const converted = `UPDATE pages SET "title" = 'Converted' WHERE "id" = 'home'`;
    const { h, ctx } = await deploying([converted, RENDERED], {
      declared: NAMED,
      settled: ["pages"],
      atStart: [converted, RENDERED, `CREATE TABLE search_index ("id" TEXT PRIMARY KEY)`],
    });
    const outcome = await deploy(ctx);
    expectBack(h, outcome, UPDATE_EXIT.rolledBack);
    const steps = (await readUpdateRun(ctx, ctx.run.id)).records.filter((r) => r.state === "done");
    expect(steps.find((r) => r.step === "database-check")?.data).toMatchObject({
      wrote: ["pages"],
      instanceStateTables: NAMED,
    });
    expect(steps.find((r) => r.step === "take-over")?.data).toMatchObject({ tables: ["pages"] });
    expect(steps.find((r) => r.step === "migrate")?.data).toMatchObject({
      migrated: true,
      changedTables: ["kestrel_storage_versions", "pages"],
    });
  });

  it("holds the run when no module names what the release changes at its start, as the warning before the start says", async () => {
    const converted = `UPDATE pages SET "title" = 'Converted' WHERE "id" = 'home'`;
    const { h, ctx } = await deploying([converted], { atStart: [converted] });
    const outcome = await deploy(ctx);
    expect(h.output.warn.join("\n")).toContain(
      "the release changes pages at its start, and no module of it names that as the result of its own work",
    );
    expectHeld(h, outcome, "pages (1 changed)");
  });

  it("promotes the cutover database as it is when the release changed only its own state at its start", async () => {
    const { h, ctx } = await deploying([], { declared: NAMED, atStart: [RENDERED] });
    await deploy(ctx);
    const steps = (await readUpdateRun(ctx, ctx.run.id)).records.filter((r) => r.state === "done");
    expect(steps.find((r) => r.step === "migrate")?.data).toMatchObject({ migrated: false });
    expect(h.target.release.runtime).toBe("6.0.0");
  });

  it.each([
    ["the host names", { tables: NAMED }],
    ["a module names", { declared: NAMED }],
  ])("reads the tables %s of a later command from the journal of the deploy", async (_who, named) => {
    const run = await deploying([RENDERED], { ...named, verdict: UNVERIFIABLE });
    expect((await deploy(run.ctx)).state).toBe("halted");
    expectBack(run.h, await later(run, resume), UPDATE_EXIT.rolledBack);
  });
});

describe("a rollback by hand of a release that wrote its own bookkeeping", { timeout: 60_000 }, () => {
  for (const [name, command] of Object.entries({ "update rollback": rollbackCommand, "update abort": abort })) {
    it(`needs no answer for ${name} when only instance state and audit entries changed, and names both and the backup`, async () => {
      const run = await deploying([RENDERED, LOGIN_FAILED], { tables: NAMED, verdict: UNVERIFIABLE });
      expect((await deploy(run.ctx)).state).toBe("halted");
      const outcome = await later(run, command);
      expectBack(run.h, outcome, UPDATE_EXIT.done);
      expect(outcome.message).toContain(
        `; it discarded nothing but login sessions and audit_entries (2 added), render_status (1 added), and the pre-restore backup ${(await safetyBackup(run.h)).id} holds the stopped state`,
      );
    });

    it(`names the rows once update resume finishes a rollback that ${name} broke off`, async () => {
      const run = await deploying([RENDERED, LOGIN_FAILED], { tables: NAMED, verdict: UNVERIFIABLE });
      expect((await deploy(run.ctx)).state).toBe("halted");
      const broken = await later(run, (ctx, read) => {
        const record = ctx.journal.record.bind(ctx.journal);
        ctx.journal.record = async (step, state, data) =>
          step === "re-promote" && state === "done"
            ? Promise.reject(new Error("the store answered 500"))
            : record(step, state, data);
        return command(ctx, read);
      });
      expect(broken, broken.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
      expect(broken.message).not.toContain("discarded");
      const outcome = await later(run, resume);
      expectBack(run.h, outcome, UPDATE_EXIT.done);
      expect(outcome.message).toContain(
        `; it discarded nothing but login sessions and audit_entries (2 added), render_status (1 added), and the pre-restore backup ${(await safetyBackup(run.h)).id} holds the stopped state`,
      );
    });

    it(`asks for ${name} when a page changed as well, and keeps it without the answer`, async () => {
      const run = await deploying([RENDERED, PAGE], { tables: NAMED, verdict: UNVERIFIABLE });
      expect((await deploy(run.ctx)).state).toBe("halted");
      const outcome = await later(run, command);
      expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.refused);
      expect(outcome.message).toContain("rollback-accepted");
      expect(JSON.stringify(run.h.target.app?.rows("pages"))).toContain("Saved by an editor");
    });

    it(`asks for ${name} when the host names no table`, async () => {
      const run = await deploying([RENDERED], { verdict: UNVERIFIABLE });
      expect((await deploy(run.ctx)).state).toBe("halted");
      expect((await later(run, command)).message).toContain("rollback-accepted");
    });
  }

  it("asks before it goes back again over a previous release that runs since, whose own bookkeeping no journal names", async () => {
    const run = await deploying([], { tables: NAMED, verdict: UNVERIFIABLE, previousReady: "forbidden" });
    expect((await deploy(run.ctx)).state).toBe("halted");
    expect((await later(run, rollbackCommand)).state).toBe("rolling-back");
    expect(run.h.target.release.runtime).toBe("6.0.0");
    run.h.target.app?.run(RENDERED);
    await run.h.target.app?.sync();
    const again = await later(run, rollbackCommand, { "unsealed-stop": "accept" });
    expect(again.message).toContain("rollback-accepted");
  });

  it("asks after accept even when only instance state changed", async () => {
    const run = await deploying([RENDERED], { tables: NAMED, verdict: UNVERIFIABLE });
    expect((await deploy(run.ctx)).state).toBe("halted");
    await run.ctx.journal.record("accept", "done", { phase: "accept" });
    expect((await later(run, rollbackCommand)).message).toContain("rollback-accepted");
  });
});
