import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { notesOf, OpsError } from "../errors.ts";
import { LOCATION } from "../harness.fixture.ts";
import { jsonBytes, keys } from "../layout.ts";
import { sha256File } from "../sqlite.ts";
import { deploy } from "./deploy.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { prepare } from "./prepare.ts";
import {
  UPDATE_EXIT,
  type DatabaseCheck,
  type DatabaseCheckResult,
  type DatabaseProblem,
  type MigrateInput,
  type MigrateResult,
  type RollbackReason,
  type RehearsalCheck,
  type RollbackResult,
  type UpdateContext,
  type UpdatePlan,
  type UpdateReceipt,
  type UpdateRun,
  type UpdateSteps,
} from "./types.ts";
import type * as Storages from "./storages.ts";

const storages = vi.hoisted(() => ({ list: [] as ModuleStorage[] }));
vi.mock("./storages.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Storages>()),
  releaseStorages: async () => storages.list,
}));

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

const PROBLEM: DatabaseProblem = {
  module: "probe/module",
  check: "probe-check",
  message: "a stored thing is not declared any more",
};
const FIX = "declare the thing again";
const FOUND: DatabaseCheckResult = { problems: [{ ...PROBLEM, hint: FIX }], refusal: null };
const CLEAN_CHECK: RehearsalCheck = { name: "database-check", ok: true, detail: "no problem found", accepted: [] };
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
      return {
        ended: "previous-release",
        generation: "",
        seal: "sealed",
        delivery: { written: [], removed: [], relisted: 0 },
        originalsRestored: [],
        configuration: { set: [], removed: [], unrestorable: [] },
        derived: { added: [], changed: [], missing: [] },
      };
    }),
    migrateCopy: vi.fn(async (ctx: UpdateContext, input: MigrateInput): Promise<MigrateResult> => {
      const data = await ctx.backups.get(LOCATION + keys.db(input.cutoverBackup));
      if (data === null) throw new Error("no cutover database");
      writeFileSync(input.outFile, data);
      await input.checkStorageCopy?.(input.outFile);
      return { sha256: sha256File(input.outFile), storage: [], content: [], changedTables: [] };
    }),
  };
}

async function scenario(
  checkDatabase: DatabaseCheck,
  answers: Record<string, string> = {},
  receiptChecks: RehearsalCheck[] = [CLEAN_CHECK],
  storage: UpdatePlan["storage"] = [],
) {
  const h = createUpdateHarness();
  harnesses.push(h);
  if (storage.length > 0) {
    const scope = join(h.releaseDir, "node_modules", "@michaelthielemann");
    mkdirSync(scope, { recursive: true });
    symlinkSync(
      resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "persistence-sqlite"),
      join(scope, "kestrel-persistence-sqlite"),
    );
  }
  await h.target.start();
  await h.target.app?.seed();
  const steps = fakes();
  const retire = vi.fn(async () => ({ droplets: [], revisions: [], savedDroplet: null, kept: [], leftovers: [] }));
  const ctx = await h.context({
    answers: { "unsealed-stop": "accept", ...answers },
    steps: { rollback: steps.rollback, migrateCopy: steps.migrateCopy, retire },
    checkDatabase,
  });
  const plan: UpdatePlan = {
    versions: { from: null, to: versionSet(ctx.release.versions) },
    storage,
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
    rehearsal: { ok: true, checks: receiptChecks, timings: {}, peakRssBytes: null, fullMedia: false },
  };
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
    expect(run.records.find((r) => r.step === "gate" && r.state === "done")?.data.databaseCheck).toEqual({
      problems: [PROBLEM],
      accepted: [PROBLEM],
    });
    expect(run.records.find((r) => r.step === "database-check" && r.state === "done")?.data).toMatchObject({
      problems: [PROBLEM],
      accepted: [PROBLEM],
    });
    expect(JSON.stringify(run.records)).not.toContain(FIX);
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
    expect(outcome.message).toContain(
      "the start of the release on a copy of the stored data did not pass: a module refused its setup",
    );
    expect(s.h.target.actions).toEqual(["start"]);
  });

  it("takes the findings the receipt accepted without asking again, and records them as module, check and text", async () => {
    const check = vi.fn<DatabaseCheck>(async () => FOUND);
    const s = await scenario(check, {}, [{ ...CLEAN_CHECK, accepted: [PROBLEM] }]);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.records.find((r) => r.step === "gate" && r.state === "done")?.data.databaseCheck).toEqual({
      problems: [PROBLEM],
      accepted: [PROBLEM],
    });
  });

  it("refuses a receipt that holds no passed database-check before anything changed", async () => {
    const s = await scenario(async () => CLEAN, {}, []);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.message).toContain("database-check");
    expect(s.h.target.actions).toEqual(["start"]);
  });
});

describe("the check of the stored data with storage migrations pending", { timeout: 30_000 }, () => {
  const PENDING: UpdatePlan["storage"] = [
    {
      module: "media/default",
      id: "media-default:key-layout",
      kind: "auto",
      blobWrites: true,
      pending: 2,
      introducedIn: "6.0.0",
      stored: null,
    },
  ];
  beforeEach(() => {
    storages.list = [
      {
        module: "media/default",
        version: "6.0.0",
        convertsFrom: "5.0.0",
        migrations: [
          {
            id: "media-default:key-layout",
            introducedIn: "6.0.0",
            kind: "auto",
            blobWrites: true,
            summary: "moves originals",
            detect: async () => ok({ pending: 2, sample: [] }),
            plan: async () => ok({ counts: {}, notes: [] }),
            apply: async () => ok({ counts: {}, notes: [] }),
          },
        ],
      },
    ];
  });
  afterEach(() => {
    storages.list = [];
  });

  it("checks the storage-migrated copy after the stop as its own step, and not the cutover copy at the gate", async () => {
    const check = vi.fn<DatabaseCheck>(async () => FOUND);
    const s = await scenario(check, {}, [{ ...CLEAN_CHECK, accepted: [PROBLEM] }], PENDING);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]?.[0]).toBe(s.ctx.workspace.path("migrated.db"));
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    const steps = run.records.filter((r) => r.phase === "deploy").map((r) => `${r.step}:${r.state}`);
    expect(steps.slice(steps.indexOf("migrate:started"), steps.indexOf("migrate:done"))).toEqual([
      "migrate:started",
      "database-check:started",
      "database-check:done",
    ]);
  });

  it("rolls back automatically when the storage-migrated copy shows a finding the receipt did not accept", async () => {
    const check = vi.fn<DatabaseCheck>(async () => FOUND);
    const s = await scenario(check, {}, [CLEAN_CHECK], PENDING);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(UPDATE_EXIT.rolledBack);
    expect(outcome.message).toContain("database-check");
    expect(s.steps.rollback.mock.calls[0]?.[2]).toMatchObject({ kind: "automatic" });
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
    const error = await prepare(ctx, { fullMedia: false }).then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(OpsError);
    expect(error instanceof Error ? error.message : "").toContain("database-check");
    expect(error instanceof Error ? error.message : "").not.toContain(FIX);
    expect(notesOf(error).hint).toBe(`probe-check: ${FIX}`);
    expect(await receipts(h)).toEqual([]);
  });

  it("shows the fix below the question at the terminal", async () => {
    const { ctx } = await prepared(async () => FOUND);
    const asked: string[] = [];
    ctx.answers.prompt = async (question) => (asked.push(question), "accept");
    await prepare(ctx, { fullMedia: false });
    expect(asked.find((question) => question.includes(PROBLEM.message))).toContain(
      `${PROBLEM.message}\nhint: probe-check: ${FIX}\n`,
    );
  });

  it("writes the receipt with the accepted problem once the question is answered", async () => {
    const { h, ctx } = await prepared(async () => FOUND, { "database-check": "accept" });
    const { receipt } = await prepare(ctx, { fullMedia: false });
    expect(receipt.rehearsal.checks.find((c) => c.name === "database-check")).toMatchObject({
      ok: true,
      accepted: [PROBLEM],
    });
    expect(JSON.stringify(receipt)).not.toContain(FIX);
    expect((await receipts(h)).length).toBe(1);
  });

  it("writes no receipt when the release refuses to start on the rehearsal copy", async () => {
    const { h, ctx } = await prepared(async () => ({ problems: [], refusal: "refused" }));
    const error = await prepare(ctx, { fullMedia: false }).then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(error instanceof Error ? error.message : "").toContain(
      "database-check: the start of the release on the migrated copy did not pass: refused",
    );
    expect(await receipts(h)).toEqual([]);
  });
});
