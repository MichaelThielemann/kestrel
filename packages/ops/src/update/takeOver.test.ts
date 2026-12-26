import type * as Fs from "node:fs";
import { copyFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { jsonBytes, keys } from "../layout.ts";
import { deploy } from "./deploy.ts";
import { COPIES_AFTER_THE_GATE } from "./diskSpace.ts";
import { createUpdateHarness, useVirtualTime, type ContextOptions, type UpdateHarness } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { changedTables } from "./migrate.ts";
import { planHash, versionSet } from "./plan.ts";
import { prepare } from "./prepare.ts";
import { resume } from "./resume.ts";
import { rollbackCommand } from "./rollback.ts";
import { newestOrigin } from "./scenario.fixture.ts";
import { UPDATE_EXIT, type DatabaseCheck, type UpdateContext, type UpdatePlan, type UpdateReceipt, type UpdateRun, type UpdateSteps, type VerifyResult } from "./types.ts";

const disk = vi.hoisted(() => ({ free: Number.MAX_SAFE_INTEGER }));
vi.mock("node:fs", async (original) => ({ ...(await original<typeof Fs>()), statfsSync: () => ({ bavail: disk.free, bsize: 1 }) }));

useVirtualTime();

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  disk.free = Number.MAX_SAFE_INTEGER;
  for (const h of harnesses.splice(0)) await h.dispose();
});

const PASSED: VerifyResult = { verdict: "passed", checks: [], ready: { outcome: "ready", status: 200 }, ownGeneration: null };
const FAILED: VerifyResult = { verdict: "failed", checks: [{ name: "ready", ok: false, hard: true, detail: "answers 503" }], ready: { outcome: "not-ready", status: 503 }, ownGeneration: null };
const COUNTERS = [`CREATE TABLE counters ("id" TEXT PRIMARY KEY, "n" INTEGER)`, `INSERT INTO counters VALUES ('hits', 0)`];

const atStart: DatabaseCheck = async (database) => {
  const file = `${database}.started`;
  copyFileSync(database, file);
  const db = new DatabaseSync(file);
  db.exec(`UPDATE counters SET "n" = "n" + 1; INSERT INTO render_status VALUES ('/of-the-copy', 'site/of-the-copy.html', 'abc')`);
  db.close();
  return { problems: [], refusal: null, started: { file, named: [{ module: "counters/default", instanceState: ["render_status"], settled: ["counters"] }], bootMs: 1 } };
};

interface Case {
  h: UpdateHarness;
  ctx: UpdateContext;
  rendered: unknown;
  context: (options?: ContextOptions) => Promise<UpdateContext>;
}

async function running(verdict: VerifyResult): Promise<Case> {
  const h = createUpdateHarness({ from: { renders: false }, to: { renders: false }, update: { syncWindowSeconds: 30 } });
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  for (const sql of COUNTERS) h.target.app?.run(sql);
  await h.target.app?.sync();
  const steps: Partial<UpdateSteps> = { verify: async () => verdict, retire: async () => ({ droplets: [], revisions: [], savedDroplet: null, kept: [], leftovers: [] }) };
  const context = (options: ContextOptions = {}): Promise<UpdateContext> => h.context({ steps, checkDatabase: atStart, ...options });
  const ctx = await context();
  const plan: UpdatePlan = { versions: { from: null, to: versionSet(ctx.release.versions) }, storage: [], content: [], questions: [] };
  const hash = planHash(plan);
  const receipt: UpdateReceipt = { schema: "kestrel-ops/update-receipt@1", env: "prod", runId: "prep01", createdAt: 1, tool: ctx.tool, versions: plan.versions, planHash: hash, plan, rehearsal: { ok: true, checks: [{ name: "database-check", ok: true, detail: "no problem found", accepted: [] }], timings: {}, peakRssBytes: null, fullMedia: false } };
  await ctx.backups.put(LOCATION + updateKeys.receipt("prod", hash, "prep01"), jsonBytes(receipt));
  return { h, ctx, rendered: h.target.app?.rows("render_status"), context };
}

function diesAfter(ctx: UpdateContext, step: string, state: string): UpdateContext {
  let dead = false;
  const record = ctx.journal.record.bind(ctx.journal);
  ctx.journal.record = async (...args) => {
    if (dead) throw new Error("the process was killed");
    await record(...args);
    if (args[0] === step && args[1] === state) {
      dead = true;
      throw new Error("the process was killed");
    }
  };
  ctx.steps = { ...ctx.steps, rollback: async () => Promise.reject(new Error("the process was killed")) };
  return ctx;
}

const runOf = (ctx: UpdateContext): Promise<UpdateRun> => readUpdateRun(ctx, ctx.run.id);

describe("taking over what the release did to a copy at its start", () => {
  it("promotes the work of its modules once as one new generation, beside the state every other table had at the cutover", async () => {
    const { h, ctx, rendered } = await running(PASSED);
    expect(await deploy(ctx)).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "verified" });
    expect(h.target.app?.rows("counters")).toEqual([{ id: "hits", n: 1 }]);
    expect(h.target.app?.rows("render_status")).toEqual(rendered);
    const run = await runOf(ctx);
    expect(await newestOrigin(h.store)).toMatchObject({ kind: "upgrade", source: run.cutoverBackup });
    const files = await h.store.list(`${PREFIXES.replica}gen/${run.promoted?.generation ?? ""}/`);
    const fetched = async (name: string, key: string): Promise<string> => {
      writeFileSync(join(h.root, name), (await h.store.get(key)) ?? "");
      return join(h.root, name);
    };
    const [snapshot, ...others] = files.map(({ key }) => key).filter((key) => key.endsWith(".db"));
    expect(others).toEqual([]);
    const cutover = await fetched("cutover.db", LOCATION + keys.db(run.cutoverBackup ?? ""));
    expect(changedTables(cutover, await fetched("promoted.db", snapshot ?? ""))).toEqual(["counters", "kestrel_storage_versions"]);
  });

  it("goes back to the backup of the cutover, never to the copy of the check, on its own and when asked", async () => {
    const failing = await running(FAILED);
    expect(await deploy(failing.ctx)).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(failing.h.target.app?.rows("counters")).toEqual([{ id: "hits", n: 0 }]);
    expect(failing.h.target.app?.rows("render_status")).toEqual(failing.rendered);

    const { h, ctx, rendered, context } = await running(PASSED);
    await deploy(ctx);
    const next = await context({ run: await runOf(ctx), answers: { "update-rollback": "prod" } });
    const back = await rollbackCommand(next, await runOf(next));
    expect(back, back.message).toMatchObject({ state: "rolled-back" });
    expect(h.target.app?.rows("counters")).toEqual([{ id: "hits", n: 0 }]);
    expect(h.target.app?.rows("render_status")).toEqual(rendered);
  });

  it.each([
    ["database-check", "started"],
    ["database-check", "done"],
    ["copy", "started"],
    ["copy", "done"],
    ["storage-migrations", "started"],
    ["storage-migrations", "done"],
    ["content-migrations", "started"],
    ["content-migrations", "done"],
    ["take-over", "started"],
    ["take-over", "done"],
    ["migrate-check", "started"],
    ["migrate-check", "done"],
    ["migrate", "done"],
    ["promote", "started"],
  ])("stands in the journal when the process dies with %s %s, and update resume does it again from the backup of the cutover", async (step, state) => {
    const { h, ctx, rendered, context } = await running(PASSED);
    await deploy(diesAfter(ctx, step, state)).catch(() => undefined);
    expect((await runOf(ctx)).records.at(-1)).toMatchObject({ step, state });
    expect(h.target.release.runtime).toBe("6.0.0");
    expect((await h.target.status()).state).toBe("stopped");

    const next = await context({ run: await runOf(ctx) });
    const outcome = await resume(next, await runOf(next));
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "verified" });
    expect(h.target.app?.rows("counters")).toEqual([{ id: "hits", n: 1 }]);
    expect(h.target.app?.rows("render_status")).toEqual(rendered);
    expect((await runOf(next)).records.filter((r) => r.step === "promote" && r.state === "done")).toHaveLength(1);
  });

  it("starts the previous release on the state of the cutover when the disk is full, and names the cause and the fix", async () => {
    const { h, ctx, rendered } = await running(PASSED);
    const exec = boundaryCast<(this: DatabaseSync, sql: string) => void>(Reflect.get(DatabaseSync.prototype, "exec"), "host");
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith(`INSERT INTO main."counters"`)) throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
      return exec.call(this, sql);
    });
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(outcome.message).toContain("counters of the copy the release was started on could not be taken over: no space left");
    expect(h.output.hints).toContain("free space on this machine, or raise its quota");
    expect(h.target.release.runtime).toBe("6.0.0");
    expect(h.target.app?.rows("counters")).toEqual([{ id: "hits", n: 0 }]);
    expect(h.target.app?.rows("render_status")).toEqual(rendered);
  });

  it("is rehearsed by update prepare, which names the tables, or says what a deploy will not take over and what that means", async () => {
    const { h, context } = await running(PASSED);
    const { receipt } = await prepare(await context({ command: "update prepare" }), { fullMedia: false });
    expect(receipt.rehearsal.checks).toContainEqual({ name: "take-over", ok: true, detail: "counters of the started copy" });
    expect(h.output.warn).toEqual([]);

    const unnamed: DatabaseCheck = async (database) => {
      const result = await atStart(database);
      return result.started === undefined ? result : { ...result, started: { ...result.started, named: [{ module: "counters/default", instanceState: ["render_status"], settled: [] }] } };
    };
    const second = await prepare(await context({ command: "update prepare", checkDatabase: unnamed }), { fullMedia: false });
    expect(second.receipt.rehearsal.checks).toContainEqual({ name: "take-over", ok: true, detail: "nothing, since no module names counters" });
    expect(h.output.warn).toEqual(["the release changes counters at its start, and no module of it names that as the result of its own work, so the deploy takes over nothing of what the start on the copy did: the started release does the work again, and when its verification fails, the run is held instead of going back on its own"]);
    expect(h.output.hints).toEqual(["let the module that writes it answer its tables in settled, or name a table that holds only instance state in its instanceState or in instanceStateTables of the ops hook"]);
  });

  it("ends before the stop when the disk cannot hold the copies of the database, which update prepare says as well", async () => {
    const { h, ctx, context } = await running(PASSED);
    disk.free = 100_000;
    const refused = await deploy(ctx);
    expect(refused).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "untouched" });
    expect(refused.message).toMatch(/^the deploy stopped at gate before the app was stopped; production is unchanged: the disk of .* has 1 MB free, and a deploy needs about \d+ MB there, 10 times the size of the database, for the copies it works on while the app is stopped$/);
    expect(refused.notes?.hint).toBe("free space on this machine, or let XDG_STATE_HOME name a directory on a larger disk");
    expect(h.target.actions).not.toContain("stop");
    await prepare(await context({ command: "update prepare" }), { fullMedia: false });
    expect(h.output.warn.join("\n")).toMatch(/has 1 MB free, and a deploy needs about \d+ MB there, .*; a deploy from this machine ends before the stop/);
  });

  it("makes no more copies of the database after the gate than the check of the disk counts", async () => {
    const { h, ctx } = await running(PASSED);
    h.target.app?.run(`CREATE TABLE ballast ("id" TEXT PRIMARY KEY, "text" TEXT)`);
    h.target.app?.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO ballast SELECT i, hex(randomblob(500)) FROM n`);
    await h.target.app?.sync();
    const used = (): number => readdirSync(ctx.workspace.dir, { recursive: true, encoding: "utf8" }).reduce((sum, name) => sum + statSync(join(ctx.workspace.dir, name)).size, 0);
    const at: Record<string, number> = {};
    const record = ctx.journal.record.bind(ctx.journal);
    ctx.journal.record = async (...args) => {
      await record(...args);
      at[`${args[0]} ${args[1]}`] = used();
    };
    await deploy(ctx);
    const copies = (Math.max(...Object.values(at)) - (at["gate done"] ?? 0)) / statSync(ctx.workspace.path("plan.db")).size;
    expect(copies).toBeGreaterThan(6);
    expect(copies).toBeLessThan(COPIES_AFTER_THE_GATE - 1);
  });
});
