import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { OpsError } from "../errors.ts";
import { LOCATION } from "../harness.fixture.ts";
import { jsonBytes, keys } from "../layout.ts";
import { sha256File } from "../sqlite.ts";
import { deploy } from "./deploy.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { prepare } from "./prepare.ts";
import { problemKey } from "./databaseCheck.ts";
import { UPDATE_EXIT, type DatabaseCheck, type DatabaseCheckResult, type DatabaseProblem, type MigrateInput, type MigrateResult, type RollbackReason, type RollbackResult, type UpdateContext, type UpdatePlan, type UpdateReceipt, type UpdateRun, type UpdateSteps } from "./types.ts";
import type * as Storages from "./storages.ts";

const storages = vi.hoisted(() => ({ list: [] as ModuleStorage[] }));
vi.mock("./storages.ts", async (importOriginal) => ({ ...(await importOriginal<typeof Storages>()), releaseStorages: async () => storages.list }));

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

const PROBLEM: DatabaseProblem = { module: "probe/module", check: "probe-check", message: "a stored thing is not declared any more" };
const FOUND: DatabaseCheckResult = { problems: [PROBLEM], refusal: null };
const CLEAN: DatabaseCheckResult = { problems: [], refusal: null };

interface Fakes {
  rollback: ReturnType<typeof vi.fn<UpdateSteps["rollback"]>>;
  migrateCopy: ReturnType<typeof vi.fn<UpdateSteps["migrateCopy"]>>;
}

function fakes(): Fakes {
  return {
    rollback: vi.fn(async (ctx: UpdateContext, _run: UpdateRun, reason: RollbackReason): Promise<RollbackResult> => {
      await ctx.journal.record("rollback", "started", { phase: "rollback", reason: reason.kind });
      await ctx.journal.record("rollback", "done", { phase: "rollback", ended: "previous-release" });
      return { ended: "previous-release", generation: "", seal: "sealed", delivery: { written: [], removed: [], relisted: 0 }, originalsRestored: [], configuration: { set: [], removed: [], unrestorable: [] }, derived: { added: [], changed: [], missing: [] } };
    }),
    migrateCopy: vi.fn(async (ctx: UpdateContext, input: MigrateInput): Promise<MigrateResult> => {
      const data = await ctx.backups.get(LOCATION + keys.db(input.cutoverBackup));
      if (data === null) throw new Error("no cutover database");
      writeFileSync(input.outFile, data);
      return { sha256: sha256File(input.outFile), storage: [], content: [], changedTables: [] };
    }),
  };
}

async function scenario(checkDatabase: DatabaseCheck | undefined, answers: Record<string, string> = {}) {
  const h = createUpdateHarness();
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  const steps = fakes();
  const retire = vi.fn(async () => ({ droplets: [], revisions: [], savedDroplet: null, kept: [], leftovers: [] }));
  const ctx = await h.context({ answers: { "unsealed-stop": "accept", ...answers }, steps: { rollback: steps.rollback, migrateCopy: steps.migrateCopy, retire }, ...(checkDatabase === undefined ? {} : { checkDatabase }) });
  const plan: UpdatePlan = { versions: { from: null, to: versionSet(ctx.release.versions) }, storage: [], content: [], questions: [] };
  const hash = planHash(plan);
  const receipt: UpdateReceipt = { schema: "kestrel-ops/update-receipt@1", env: "prod", runId: "prep01", createdAt: 1, tool: ctx.tool, versions: plan.versions, planHash: hash, plan, rehearsal: { ok: true, checks: [], timings: {}, peakRssBytes: null, fullMedia: false } };
  await ctx.backups.put(LOCATION + updateKeys.receipt("prod", hash, "prep01"), jsonBytes(receipt));
  return { h, ctx, steps };
}

describe("the check of the stored data at the gate and after the stop", { timeout: 30_000 }, () => {
  it("ends the run before the stop when the check finds a problem and the question is not answered, although --yes is given", async () => {
    const check = vi.fn<DatabaseCheck>(async () => FOUND);
    const s = await scenario(check);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.state).toBe("untouched");
    expect(outcome.message).toContain("database-check");
    expect(s.h.target.actions).toEqual(["start"]);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("goes on when the question is answered, records what was accepted and checks the cutover copy again", async () => {
    const check = vi.fn<DatabaseCheck>(async () => FOUND);
    const s = await scenario(check, { "database-check": "accept" });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(0);
    expect(check).toHaveBeenCalledTimes(2);
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.records.find((r) => r.step === "gate" && r.state === "done")?.data.databaseCheck).toMatchObject({ checked: true, accepted: [problemKey(PROBLEM)] });
    expect(run.records.find((r) => r.step === "database-check" && r.state === "done")?.data).toMatchObject({ checked: true, accepted: [problemKey(PROBLEM)] });
  });

  it("rolls back automatically when the cutover copy shows a problem the gate did not accept", async () => {
    let calls = 0;
    const check = vi.fn<DatabaseCheck>(async () => (++calls === 1 ? CLEAN : FOUND));
    const s = await scenario(check);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(UPDATE_EXIT.rolledBack);
    expect(outcome.message).toContain("database-check");
    expect(s.steps.rollback).toHaveBeenCalledTimes(1);
    expect(s.steps.rollback.mock.calls[0]?.[2]).toMatchObject({ kind: "automatic" });
    expect(s.steps.migrateCopy).not.toHaveBeenCalled();
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.records.some((r) => r.step === "database-check" && r.state === "failed")).toBe(true);
  });

  it("ends the run at the gate when the release refuses to start on the copy", async () => {
    const s = await scenario(async () => ({ problems: [], refusal: "a module refused its setup" }));
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.message).toContain("a module refused its setup");
    expect(s.h.target.actions).toEqual(["start"]);
  });

  it("warns and deploys as before without a check of a database copy", async () => {
    const s = await scenario(undefined);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(0);
    expect(s.h.output.warn.join("\n")).toContain("kestrel check --db");
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.records.find((r) => r.step === "database-check" && r.state === "done")?.data).toMatchObject({ checked: false });
  });
});

describe("the check of the stored data in prepare", { timeout: 30_000 }, () => {
  async function prepared(checkDatabase: DatabaseCheck, answers: Record<string, string> = {}) {
    const h = createUpdateHarness();
    harnesses.push(h);
    await h.target.start();
    await h.target.app?.seed();
    const ctx = await h.context({ command: "update prepare", answers, checkDatabase });
    return { h, ctx };
  }
  const receipts = (h: UpdateHarness) => h.store.list(`${LOCATION}updates/prod/receipts/`);

  it("writes no receipt while the question stays unanswered", async () => {
    const { h, ctx } = await prepared(async () => FOUND);
    const error = await prepare(ctx, { fullMedia: false }).then(() => null, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(OpsError);
    expect(error instanceof Error ? error.message : "").toContain("database-check");
    expect(await receipts(h)).toEqual([]);
  });

  it("writes the receipt with the accepted problem once the question is answered", async () => {
    const { h, ctx } = await prepared(async () => FOUND, { "database-check": "accept" });
    const { receipt } = await prepare(ctx, { fullMedia: false });
    expect(receipt.rehearsal.checks.find((c) => c.name === "database-check")).toMatchObject({ ok: true });
    expect((await receipts(h)).length).toBe(1);
  });

  it("writes no receipt when the release refuses to start on the rehearsal copy", async () => {
    const { h, ctx } = await prepared(async () => ({ problems: [], refusal: "refused" }));
    const error = await prepare(ctx, { fullMedia: false }).then(() => null, (cause: unknown) => cause);
    expect(error instanceof Error ? error.message : "").toContain("database-check: the release refuses to start");
    expect(await receipts(h)).toEqual([]);
  });
});
