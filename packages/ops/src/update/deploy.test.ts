import { appendFileSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { listBackups, readManifest } from "../backup.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { Interrupted } from "../interrupt.ts";
import { jsonBytes, keys, parseJsonOrNull, stamp } from "../layout.ts";
import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import { listGenerations } from "../replica.ts";
import { sha256File } from "../sqlite.ts";
import type * as Sqlite from "../sqlite.ts";
import type { ObjectStore } from "../store.ts";
import { abort } from "./abort.ts";
import { accept } from "./accept.ts";
import { continueDeploy, deploy } from "./deploy.ts";
import { fakeRelease } from "./fakeUpdateTarget.fixture.ts";
import {
  createUpdateHarness,
  passTime,
  useVirtualTime,
  type UpdateHarness,
  type UpdateHarnessOptions,
} from "./harness.fixture.ts";
import { latestDeployRun, readUpdateRun } from "./journal.ts";
import { resume } from "./resume.ts";
import { rollback, rollbackCommand } from "./rollback.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { startsAfterNewest, STORE_CLOCKS, storeAhead } from "./scenario.fixture.ts";
import { renderStatus, updateStatus } from "./status.ts";
import {
  UPDATE_EXIT,
  type MigrateInput,
  type MigrateResult,
  type RollbackReason,
  type RollbackResult,
  type UpdateContext,
  type UpdatePlan,
  type UpdateReceipt,
  type UpdateRun,
  type UpdateSteps,
} from "./types.ts";
import type * as Storages from "./storages.ts";

const storages = vi.hoisted(() => ({ list: [] as ModuleStorage[], reads: 0 }));
vi.mock("./storages.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Storages>()),
  releaseStorages: async () => {
    storages.reads += 1;
    return storages.list;
  },
}));

const vacuums = vi.hoisted(() => ({ sources: [] as string[] }));
vi.mock("../sqlite.ts", async (importOriginal) => {
  const real = await importOriginal<typeof Sqlite>();
  return {
    ...real,
    vacuumInto: (source: string, target: string): void => {
      vacuums.sources.push(source);
      real.vacuumInto(source, target);
    },
  };
});

useVirtualTime();

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  storages.list = [];
  storages.reads = 0;
  vacuums.sources = [];
  for (const h of harnesses.splice(0)) await h.dispose();
});

const ANSWERS = { "unsealed-stop": "accept" };

interface Fakes {
  rollback: ReturnType<typeof vi.fn<UpdateSteps["rollback"]>>;
  retire: ReturnType<typeof vi.fn<UpdateSteps["retire"]>>;
  migrateCopy: ReturnType<typeof vi.fn<UpdateSteps["migrateCopy"]>>;
  retiredStates: string[];
}

function fakes(): Fakes {
  const retiredStates: string[] = [];
  return {
    retiredStates,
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
    retire: vi.fn(async (_ctx: UpdateContext, run: UpdateRun) => {
      retiredStates.push(run.state);
      return { droplets: [], revisions: [], savedDroplet: null, kept: [], leftovers: [] };
    }),
    migrateCopy: vi.fn(async (ctx: UpdateContext, input: MigrateInput): Promise<MigrateResult> => {
      const data = await ctx.backups.get(LOCATION + keys.db(input.cutoverBackup));
      if (data === null) throw new Error("no cutover database");
      writeFileSync(input.outFile, data);
      if (input.plan.storage.length > 0) await input.checkStorageCopy(input.outFile);
      return { sha256: sha256File(input.outFile), storage: [], content: [], changedTables: [] };
    }),
  };
}

interface Scenario {
  h: UpdateHarness;
  ctx: UpdateContext;
  steps: Fakes;
}

async function receiptFor(ctx: UpdateContext, storage: UpdatePlan["storage"] = []): Promise<void> {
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
    rehearsal: {
      ok: true,
      checks: [{ name: "database-check", ok: true, detail: "no problem found", accepted: [] }],
      timings: {},
      peakRssBytes: null,
      fullMedia: false,
    },
  };
  await ctx.backups.put(LOCATION + updateKeys.receipt("prod", hash, "prep01"), jsonBytes(receipt));
}

async function scenario(options: UpdateHarnessOptions = {}, receipt = true): Promise<Scenario> {
  const h = createUpdateHarness(options);
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  const steps = fakes();
  const ctx = await h.context({
    answers: ANSWERS,
    steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
  });
  if (receipt) await receiptFor(ctx);
  return { h, ctx, steps };
}

const deployRecords = (run: UpdateRun): string[] =>
  run.records.filter((r) => r.phase === "deploy").map((r) => `${r.step}:${r.state}`);
const afterStop = (s: Scenario): string[] => s.h.target.actions.slice(s.h.target.actions.indexOf("stop") + 1);

describe("deploying 6.0 to 7.0 on the stand-in target", { timeout: 30_000 }, () => {
  it.each(STORE_CLOCKS)(
    "starts the release only once this machine and the store are a second past the name of the promoted generation, when the store's clock %s",
    async (_what, ahead) => {
      const s = await scenario({ store: storeAhead(ahead) });
      const after = startsAfterNewest(s.h, ahead);
      const outcome = await deploy(s.ctx);
      expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "verified" });
      expect(after).toHaveLength(1);
      expect(after[0]).toBeGreaterThanOrEqual(1000);
      expect(after[0]).toBeLessThan(1500);
    },
  );

  it("stages before the stop, swaps and starts right after the promotion, verifies, retires and reports the downtime per step", async () => {
    const s = await scenario();
    const before = s.h.target.current;
    const outcome = await deploy(s.ctx);
    expect(outcome.message).toContain("verified");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.state).toBe("verified");
    const staged = s.h.target.current;
    expect(staged).not.toBe(before);
    expect(s.h.target.actions).toEqual([
      "start",
      "stage",
      "stop",
      `set-droplet ${staged}`,
      "apply-release-configuration",
      "start",
    ]);
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    const records = deployRecords(run);
    const promoted = records.indexOf("promote:done");
    expect(records.slice(promoted + 1, promoted + 4)).toEqual(["swap:started", "swap:done", "start:started"]);
    const done = run.records
      .filter((r) => r.phase === "deploy" && r.state === "done" && r.step !== "backup" && r.step !== "run-done")
      .map((r) => r.step);
    expect(done).toEqual([
      "gate",
      "stage",
      "configuration",
      "precopy",
      "stop",
      "seal",
      "cutover-backup",
      "database-check",
      "migrate",
      "promote",
      "swap",
      "start",
      "verify",
      "retire",
    ]);
    expect(run.records.find((r) => r.step === "gate" && r.state === "done")?.data.receipt).toMatch(
      /^[0-9a-f]{64}\/prep01$/,
    );
    expect(s.steps.retire).toHaveBeenCalledTimes(1);
    expect(s.steps.retiredStates).toEqual(["verified"]);
    expect(s.steps.rollback).not.toHaveBeenCalled();
    expect(await s.h.store.head(LOCATION + updateKeys.configuration("prod", s.ctx.run.id))).not.toBeNull();
    expect(await s.h.store.head(LOCATION + updateKeys.pin(run.cutoverBackup ?? "", s.ctx.run.id))).not.toBeNull();
    const byStep = new Map(outcome.report.steps.map((t) => [t.step, t]));
    expect(byStep.get("stage")?.appDown).toBe(false);
    expect(byStep.get("cutover-backup")?.appDown).toBe(true);
    expect(byStep.get("promote")?.ms).toEqual(expect.any(Number));
    expect(outcome.report.downtimeMs).toEqual(expect.any(Number));
  });

  it("ends with exit 1 before anything changed when staging fails, and never stops the app", async () => {
    const s = await scenario();
    const before = s.h.target.current;
    s.h.target.failStaging = "buildpack error";
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.state).toBe("untouched");
    expect(s.h.target.actions).toEqual(["start", "stage"]);
    expect(s.h.target.actions).not.toContain("stop");
    expect((await s.h.target.status()).state).toBe("started");
    expect(s.h.target.current).toBe(before);
  });

  it("refuses a replica marker without a readable siteId before the stop and records no stop", async () => {
    const s = await scenario();
    await s.h.store.put(`${PREFIXES.replica}replica.json`, new TextEncoder().encode("{not json"));
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(s.h.target.actions).not.toContain("stop");
    expect((await s.h.target.status()).state).toBe("started");
    expect(
      await readUpdateRun(s.ctx, s.ctx.run.id).then((run) =>
        run.records.some((r) => r.step === "stop" && r.state === "done"),
      ),
    ).toBe(false);
  });

  it("refuses a version change without a receipt before staging", async () => {
    const s = await scenario({}, false);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.state).toBe("untouched");
    expect(s.h.target.actions).toEqual(["start"]);
  });

  it.each([
    ["crashes at boot", { crashes: true }],
    ["answers 503", { ready: "not-ready" as const }],
  ])("rolls back automatically with exit 3 when the new release %s", async (_name, to) => {
    const s = await scenario({ update: { syncWindowSeconds: 30 }, to });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(3);
    expect(s.steps.rollback).toHaveBeenCalledTimes(1);
    expect(s.steps.rollback.mock.calls[0]?.[2]).toMatchObject({ kind: "automatic" });
    expect(s.steps.retire).not.toHaveBeenCalled();
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.records.find((r) => r.step === "verify" && r.state === "done")?.data.verdict).toBe("failed");
  });

  it("rolls back and retires nothing when the new release crashes while verification waits for its sync and render", async () => {
    const s = await scenario();
    const probe = s.h.target.probeReady.bind(s.h.target);
    let crashed = false;
    s.h.target.probeReady = async () => {
      if (!crashed && s.h.target.release.runtime === "7.0.0") {
        crashed = true;
        s.h.target.crashes.push({
          at: Date.now(),
          type: "audit.app.process.crash",
          reason: "APP/PROC/WEB: Exited with status 137 (out of memory)",
        });
      }
      return probe();
    };
    const outcome = await deploy(s.ctx);
    expect(crashed).toBe(true);
    expect(s.steps.rollback).toHaveBeenCalledTimes(1);
    expect(s.steps.retire).not.toHaveBeenCalled();
    expect(s.h.target.droplets.size).toBe(2);
    const verify = (await readUpdateRun(s.ctx, s.ctx.run.id)).records.find(
      (r) => r.step === "verify" && r.state === "done",
    );
    expect(verify?.data.verdict).toBe("failed");
    expect(outcome.message).toContain("crashes: ");
  });

  it("ends with exit 1, says the app stays stopped and names a deploy of the previous release when the automatic rollback could start no previous droplet", async () => {
    const s = await scenario({ update: { syncWindowSeconds: 30 }, to: { ready: "not-ready" } });
    s.steps.rollback.mockImplementation(async (ctx: UpdateContext): Promise<RollbackResult> => {
      await ctx.journal.record("rollback", "started", { phase: "rollback", reason: "automatic" });
      await ctx.journal.record("rollback", "done", { phase: "rollback", ended: "stopped" });
      return {
        ended: "stopped",
        generation: "",
        seal: "sealed",
        delivery: { written: [], removed: [], relisted: 0 },
        originalsRestored: [],
        configuration: { set: [], removed: [], unrestorable: [] },
        derived: { added: [], changed: [], missing: [] },
      };
    });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.state).toBe("rolled-back");
    expect(outcome.message).toContain("stays stopped");
    expect(outcome.message).not.toContain("rolled back to the cutover state");
    expect(outcome.message).not.toContain(".kestrel-ops");
    expect(outcome.message).toContain("the way it was deployed before the update");
    expect((await updateStatus(s.ctx, s.ctx.run.id)).run?.next).toBe(
      "deploy the previous release of prod again the way it was deployed before the update; it brings no kestrel-ops",
    );
  });

  it("names a deploy of the previous release through its bundle when that release brings kestrel-ops", async () => {
    const s = await scenario({
      from: {
        runtime: "6.0.0",
        versions: { "@michaelthielemann/kestrel": "6.0.0", "@michaelthielemann/kestrel-ops": "6.0.0" },
      },
      to: { runtime: "6.0.1", ready: "not-ready" },
      update: { syncWindowSeconds: 30 },
    });
    s.steps.rollback.mockImplementation(async (ctx: UpdateContext): Promise<RollbackResult> => {
      await ctx.journal.record("rollback", "started", { phase: "rollback", reason: "automatic" });
      await ctx.journal.record("rollback", "done", { phase: "rollback", ended: "stopped" });
      return {
        ended: "stopped",
        generation: "",
        seal: "sealed",
        delivery: { written: [], removed: [], relisted: 0 },
        originalsRestored: [],
        configuration: { set: [], removed: [], unrestorable: [] },
        derived: { added: [], changed: [], missing: [] },
      };
    });
    await receiptFor(s.ctx);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(1);
    expect(outcome.message).toContain("node .kestrel-ops/run.mjs deploy --env prod");
    expect((await updateStatus(s.ctx, s.ctx.run.id)).run?.next).toBe("node .kestrel-ops/run.mjs deploy --env prod");
  });

  it.each(["rollback", "abort", "resume"] as const)(
    "names a deploy of the previous release when update %s leaves the app stopped",
    async (command) => {
      const s = await scenario({ to: { ready: "forbidden" } });
      s.steps.rollback.mockImplementation(
        async (ctx: UpdateContext, _run: UpdateRun, reason: RollbackReason): Promise<RollbackResult> => {
          await ctx.journal.record("rollback", "started", { phase: "rollback", reason: reason.kind });
          await ctx.journal.record("rollback", "done", { phase: "rollback", ended: "stopped" });
          return {
            ended: "stopped",
            generation: "",
            seal: "sealed",
            delivery: { written: [], removed: [], relisted: 0 },
            originalsRestored: [],
            configuration: { set: [], removed: [], unrestorable: [] },
            derived: { added: [], changed: [], missing: [] },
          };
        },
      );
      expect((await deploy(s.ctx)).state).toBe("halted");
      const ctx = await s.h.context({
        run: await readUpdateRun(s.ctx, s.ctx.run.id),
        answers: { ...ANSWERS, "stale-replica": "accept" },
        steps: { rollback: s.steps.rollback, retire: s.steps.retire, migrateCopy: s.steps.migrateCopy },
      });
      if (command === "resume")
        await ctx.journal.record("rollback", "started", { phase: "rollback", reason: "requested" });
      const run = await readUpdateRun(ctx, s.ctx.run.id);
      const outcome =
        command === "rollback"
          ? await rollbackCommand(ctx, run)
          : command === "abort"
            ? await abort(ctx, run)
            : await resume(ctx, run);
      expect(outcome.exitCode, outcome.message).toBe(1);
      expect(outcome.message).toContain("stays stopped");
      expect(outcome.message).toContain(
        "deploy the previous release of prod again the way it was deployed before the update",
      );
    },
  );

  function failSwapOnce(s: Scenario): void {
    const setDroplet = s.h.target.setDroplet.bind(s.h.target);
    s.h.target.setDroplet = async () => {
      s.h.target.setDroplet = setDroplet;
      throw new Error("cf curl /v3/deployments answered no JSON");
    };
  }

  it("names the previous release the automatic rollback started, instead of a stopped app, when its verification fails", async () => {
    const s = await scenario();
    failSwapOnce(s);
    s.steps.rollback.mockImplementation(async (ctx: UpdateContext): Promise<RollbackResult> => {
      await ctx.journal.record("rollback", "started", { phase: "rollback", reason: "automatic" });
      await ctx.journal.record("re-promote", "done", { generation: "0000000002", nonce: "n2", marker: "m2" });
      await ctx.journal.record("start", "started", { generation: "0000000002" });
      await ctx.journal.record("start", "done", { ready: true });
      await ctx.journal.record("rollback-verify", "failed", { message: "not ready" });
      throw new Error("the previous release started but its readiness answers not-ready (503)");
    });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.message).toContain(
      "the automatic rollback did not finish: the previous release started but its readiness answers not-ready (503)",
    );
    expect(outcome.message).toContain("the rollback started the previous release, which runs unverified");
    expect(outcome.message).toContain(
      `update resume --env prod --run ${s.ctx.run.id} verifies it again; once that release is stopped by hand, it runs the whole rollback again, which discards what was saved since, after a question`,
    );
    expect(outcome.message).not.toContain("stays stopped");
  });

  it("says the app may run or be stopped when the start of the previous release in the automatic rollback failed", async () => {
    const s = await scenario();
    failSwapOnce(s);
    s.steps.rollback.mockImplementation(async (ctx: UpdateContext): Promise<RollbackResult> => {
      await ctx.journal.record("rollback", "started", { phase: "rollback", reason: "automatic" });
      await ctx.journal.record("re-promote", "done", { generation: "0000000002", nonce: "n2", marker: "m2" });
      await ctx.journal.record("start", "started", { generation: "0000000002" });
      throw new Error("starting site-api failed: cf curl /v3/apps/app-guid/actions/start exited with 1");
    });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.message).toContain("it was starting the previous release, so the app may run or be stopped");
    expect(outcome.message).toContain(`update resume --env prod --run ${s.ctx.run.id} continues the rollback`);
    expect(outcome.message).not.toContain("runs unverified");
    expect(outcome.message).not.toContain("stays stopped");
  });

  it("says the app stays stopped when the automatic rollback fails before it starts the previous release", async () => {
    const s = await scenario();
    failSwapOnce(s);
    s.steps.rollback.mockImplementation(async (ctx: UpdateContext): Promise<RollbackResult> => {
      await ctx.journal.record("rollback", "started", { phase: "rollback", reason: "automatic" });
      throw new Error("cf curl /v3/apps/app-guid/processes/web answered no JSON");
    });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.message).toContain(
      "the automatic rollback did not finish: cf curl /v3/apps/app-guid/processes/web answered no JSON",
    );
    expect(outcome.message).toContain(
      "the app stays stopped, and once the run goes on, it asks before it discards what the app saves after a start by hand",
    );
    expect(outcome.message).toContain("runs the rollback again");
  });

  it("ends with exit 1 and says the app stays stopped when the rollback after a failed step could start no previous droplet", async () => {
    const s = await scenario();
    s.steps.rollback.mockImplementation(async (ctx: UpdateContext): Promise<RollbackResult> => {
      await ctx.journal.record("rollback", "started", { phase: "rollback", reason: "automatic" });
      await ctx.journal.record("rollback", "done", { phase: "rollback", ended: "stopped" });
      return {
        ended: "stopped",
        generation: "",
        seal: "sealed",
        delivery: { written: [], removed: [], relisted: 0 },
        originalsRestored: [],
        configuration: { set: [], removed: [], unrestorable: [] },
        derived: { added: [], changed: [], missing: [] },
      };
    });
    const setDroplet = s.h.target.setDroplet.bind(s.h.target);
    s.h.target.setDroplet = async () => {
      s.h.target.setDroplet = setDroplet;
      throw new Error("platform error");
    };
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.message).toContain("stays stopped");
  });

  it.each(["forbidden", "unreachable"] as const)(
    "halts with exit 1 and leaves the new release running when readiness is %s",
    async (ready) => {
      const s = await scenario({ to: { ready } });
      const outcome = await deploy(s.ctx);
      expect(outcome.exitCode).toBe(1);
      expect(outcome.state).toBe("halted");
      expect(s.steps.rollback).not.toHaveBeenCalled();
      expect(s.steps.retire).not.toHaveBeenCalled();
      expect((await s.h.target.status()).state).toBe("started");
      expect(s.h.target.release.ready).toBe(ready);
    },
  );

  function stopThenFail(s: Scenario): void {
    const stop = s.h.target.stop.bind(s.h.target);
    s.h.target.stop = async () => {
      s.h.target.stop = stop;
      await stop();
      throw new Error("the app was stopped, and 120 s later its state could not be read; it stays stopped");
    };
  }

  it("starts the previous release again when the stop fails after it stopped the app", async () => {
    const s = await scenario();
    stopThenFail(s);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.state).toBe("untouched");
    expect(outcome.message).toContain("the previous release runs");
    expect(outcome.message).not.toContain("production is unchanged");
    expect(s.h.target.actions).toEqual(["start", "stage", "stop", "start"]);
    expect((await s.h.target.status()).state).toBe("started");
  });

  it("leaves a run that abort ends when the stop fails after it stopped the app and the app does not start again", async () => {
    const s = await scenario();
    stopThenFail(s);
    const start = s.h.target.start.bind(s.h.target);
    s.h.target.start = async () => {
      throw new Error("start refused");
    };
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.state).toBe("down");
    expect(outcome.message).toContain(`update abort --env prod --run ${s.ctx.run.id}`);
    expect(outcome.message).not.toContain("production is unchanged");
    expect((await s.h.target.status()).state).toBe("stopped");
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect((await updateStatus(s.ctx, s.ctx.run.id)).run?.next).toBe(
      `kestrel update abort --env prod --run ${s.ctx.run.id}`,
    );
    const resumed = await continueDeploy(await s.h.context({ run, answers: ANSWERS }), run);
    expect(resumed.exitCode).toBe(1);
    expect(resumed.message).toContain("update abort");
    s.h.target.start = start;
    const latest = await readUpdateRun(s.ctx, s.ctx.run.id);
    const aborted = await abort(await s.h.context({ run: latest, answers: ANSWERS }), latest);
    expect(aborted.exitCode).toBe(0);
    expect(aborted.state).toBe("aborted");
    expect((await s.h.target.status()).state).toBe("started");
  });

  it("halts with exit 1 and keeps the new release running when the store cannot be read during verification", async () => {
    const s = await scenario();
    const store = s.ctx.app;
    let armed = false;
    s.ctx.app = {
      ...store,
      list: async (prefix) => {
        if (armed && prefix.startsWith(PREFIXES.replica)) {
          armed = false;
          throw new Error("connect ETIMEDOUT");
        }
        return store.list(prefix);
      },
    };
    const steps = s.ctx.steps;
    s.ctx.steps = {
      ...steps,
      verify: async (ctx, input) => {
        armed = true;
        return steps.verify(ctx, input);
      },
    };
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(1);
    expect(outcome.state).toBe("halted");
    expect(outcome.message).toContain("connect ETIMEDOUT");
    expect(s.steps.rollback).not.toHaveBeenCalled();
    expect(s.steps.retire).not.toHaveBeenCalled();
    expect((await s.h.target.status()).state).toBe("started");
    expect(s.h.target.release.runtime).toBe("7.0.0");
  });

  it("refuses every later deploy while a halted run is open, also after the gate refused one", async () => {
    const s = await scenario({ to: { ready: "forbidden" } });
    const halted = await deploy(s.ctx);
    expect(halted.state).toBe("halted");
    s.h.target.release.ready = "ready";
    for (const attempt of [1, 2]) {
      const ctx = await s.h.context({
        answers: ANSWERS,
        steps: { rollback: s.steps.rollback, retire: s.steps.retire, migrateCopy: s.steps.migrateCopy },
      });
      const outcome = await deploy(ctx);
      expect(outcome.exitCode, `attempt ${attempt}`).toBe(1);
      expect(outcome.message).toContain(`update run ${s.ctx.run.id} is halted`);
    }
    expect(s.steps.retire).not.toHaveBeenCalled();
    expect((await readUpdateRun(s.ctx, s.ctx.run.id)).state).toBe("halted");
    expect(s.h.target.actions.filter((a) => a === "stop")).toHaveLength(1);
  });
});

describe("a running app whose readiness check cannot be made from the deploy machine", { timeout: 30_000 }, () => {
  it("ends with exit 1 before the stop when update.refuseUnreachableReadiness is set", async () => {
    const s = await scenario({ from: { ready: "forbidden" }, update: { refuseUnreachableReadiness: true } });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.state).toBe("untouched");
    expect(outcome.message).toContain("stopped at gate");
    expect(outcome.message).toContain("403");
    expect(s.h.target.actions).toEqual(["start"]);
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.records.some((r) => r.step === "stop")).toBe(false);
    expect(run.records.find((r) => r.step === "gate" && r.state === "failed")).toBeDefined();
  });

  it("warns and deploys as before without the option", async () => {
    const s = await scenario({ from: { ready: "forbidden" } });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(0);
    expect(s.h.target.actions).toContain("stop");
    expect(s.h.output.warn.some((line) => line.includes("readiness"))).toBe(true);
  });
});

describe("the versions the cutover backup records", { timeout: 30_000 }, () => {
  const media: ModuleStorage = {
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
  };

  async function cutoverManifest(s: Scenario): Promise<Record<string, unknown>> {
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    const data = await s.h.store.get(LOCATION + keys.manifest(run.cutoverBackup ?? ""));
    const value: unknown = data === null ? null : parseJsonOrNull(data);
    if (typeof value !== "object" || value === null) throw new Error("no cutover manifest");
    return Object.fromEntries(Object.entries(value));
  }

  it("records the running versions, whatever the target reports once the cutover backup is taken", async () => {
    const s = await scenario();
    const describe = s.h.target.describe.bind(s.h.target);
    let calls = 0;
    s.h.target.describe = async () => {
      calls += 1;
      const facts = await describe();
      return calls === 1
        ? facts
        : {
            ...facts,
            packages: {
              "@michaelthielemann/kestrel": "7.0.0",
              "@michaelthielemann/kestrel-replication-sqlite": "7.0.0",
            },
          };
    };
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect((await cutoverManifest(s)).versions).toMatchObject({ "@michaelthielemann/kestrel": "6.0.0" });
  });

  it("refuses at the gate, before the stop, running versions that name a release before 6, and names the 6.x CLI", async () => {
    const s = await scenario({ from: { runtime: "5.8.1" } });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode).toBe(UPDATE_EXIT.refused);
    expect(outcome.message).toContain("the app runs 5.8.1, a release before 6");
    expect(outcome.message).toContain("npx @michaelthielemann/kestrel-cli@6");
    expect(s.h.target.actions).not.toContain("stop");
    const records = deployRecords(await readUpdateRun(s.ctx, s.ctx.run.id));
    expect(records).toContain("gate:failed");
    expect(records.filter((r) => r.startsWith("stop:"))).toEqual([]);
  });

  it("reads no package list of the checkout for the seal and the cutover backup when the running versions are unknown", async () => {
    storages.list = [media];
    const s = await scenario({ from: { kestrelVersion: null } }, false);
    await receiptFor(s.ctx, [
      {
        module: "media/default",
        id: "media-default:key-layout",
        kind: "auto",
        blobWrites: true,
        pending: 2,
        introducedIn: "6.0.0",
        stored: null,
      },
    ]);
    const describe = s.h.target.describe.bind(s.h.target);
    s.h.target.describe = async () => ({ ...(await describe()), packages: {} });
    const scope = join(s.h.releaseDir, "node_modules", "@michaelthielemann");
    mkdirSync(scope, { recursive: true });
    symlinkSync(
      resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "persistence-sqlite"),
      join(scope, "kestrel-persistence-sqlite"),
    );
    const stop = s.h.target.stop.bind(s.h.target);
    let readsAtStop = -1;
    s.h.target.stop = async () => {
      readsAtStop = storages.reads;
      return stop();
    };
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect(readsAtStop).toBeGreaterThanOrEqual(0);
    expect(storages.reads).toBe(readsAtStop);
    const manifest = await cutoverManifest(s);
    expect(manifest.versions).toEqual({});
    expect(manifest.major).toBe(6);
  });

  async function killedBeforeCutoverBackup(): Promise<{ s: Scenario; run: UpdateRun }> {
    const s = await scenario({ from: { kestrelVersion: null } }, false);
    await receiptFor(s.ctx);
    const describe = s.h.target.describe.bind(s.h.target);
    s.h.target.describe = async () => ({ ...(await describe()), packages: {} });
    const steps = s.ctx.steps;
    s.ctx.steps = {
      ...steps,
      waitForSeal: async () => {
        throw new Interrupted("SIGTERM");
      },
    };
    await expect(deploy(s.ctx)).rejects.toBeInstanceOf(Interrupted);
    s.ctx.steps = steps;
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.lastDone).toEqual({ phase: "deploy", step: "stop" });
    expect(run.state).toBe("down");
    return { s, run };
  }

  async function resumedSeal(s: Scenario, run: UpdateRun): Promise<{ state: unknown; major: unknown }> {
    const ctx = await s.h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire, migrateCopy: s.steps.migrateCopy },
    });
    const outcome = await continueDeploy(ctx, run);
    expect(outcome.exitCode, outcome.message).toBe(0);
    const seal = (await readUpdateRun(s.ctx, s.ctx.run.id)).records.filter(
      (r) => r.phase === "deploy" && r.step === "seal" && r.state === "done",
    );
    return { state: seal.at(-1)?.data.state, major: (await cutoverManifest(s)).major };
  }

  it("takes the major from the seal when a deploy with unknown running versions is resumed between the stop and the cutover backup", async () => {
    const { s, run } = await killedBeforeCutoverBackup();
    const resumed = await resumedSeal(s, run);
    expect(resumed).toEqual({ state: "sealed", major: 6 });
    expect(s.h.output.warn.join("\n")).not.toContain("the cutover backup records neither");
  });

  it("records no major and warns when the running versions are unknown and the stopped replica carries no seal", async () => {
    vi.useRealTimers();
    const s = await scenario({ update: { sealTimeoutSeconds: 1 } }, false);
    await receiptFor(s.ctx);
    const describe = s.h.target.describe.bind(s.h.target);
    s.h.target.describe = async () => ({ ...(await describe()), packages: {} });
    s.h.target.sealDelayMs = 4000;
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect((await sealRecords(s)).state).toBe("unsealed");
    const manifest = await cutoverManifest(s);
    expect(manifest.versions).toEqual({});
    expect(manifest.major).toBeUndefined();
    expect(s.h.output.warn.join("\n")).toContain("the cutover backup records neither");
  });

  const later: ModuleStorage = {
    module: "media/default",
    version: "6.1.0",
    convertsFrom: "5.0.0",
    migrations: [
      {
        id: "media-default:later-layout",
        introducedIn: "6.1.0",
        kind: "auto",
        blobWrites: false,
        summary: "rewrites rows",
        detect: async () => ok({ pending: 2, sample: [] }),
        plan: async () => ok({ counts: {}, notes: [] }),
        apply: async () => ok({ counts: {}, notes: [] }),
      },
    ],
  };

  async function runningSixWithUnknownVersions(
    stored: string | null,
    kestrelVersion: string | null = null,
  ): Promise<Scenario> {
    vi.useRealTimers();
    storages.list = [later];
    const s = await scenario({ from: { runtime: "6.0.0", kestrelVersion }, update: { sealTimeoutSeconds: 10 } }, false);
    if (stored !== null) {
      s.h.target.app?.run(
        `CREATE TABLE kestrel_storage_versions ("id" TEXT PRIMARY KEY, "module" TEXT, "version" TEXT, "migrations" TEXT, "updatedAt" REAL)`,
      );
      s.h.target.app?.run(`INSERT INTO kestrel_storage_versions VALUES ('v1', 'media/default', ?, '[]', 1)`, stored);
      await s.h.target.app?.sync();
    }
    await receiptFor(s.ctx, [
      {
        module: "media/default",
        id: "media-default:later-layout",
        kind: "auto",
        blobWrites: false,
        pending: 2,
        introducedIn: "6.1.0",
        stored,
      },
    ]);
    const describe = s.h.target.describe.bind(s.h.target);
    s.h.target.describe = async () => ({ ...(await describe()), packages: {} });
    const scope = join(s.h.releaseDir, "node_modules", "@michaelthielemann");
    mkdirSync(scope, { recursive: true });
    symlinkSync(
      resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "persistence-sqlite"),
      join(scope, "kestrel-persistence-sqlite"),
    );
    s.h.target.sealDelayMs = 1500;
    return s;
  }

  async function sealRecords(s: Scenario): Promise<{ state: unknown; ms: number }> {
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    const seal = run.records.filter((r) => r.phase === "deploy" && r.step === "seal");
    return { state: seal[1]?.data.state, ms: (seal[1]?.at ?? 0) - (seal[0]?.at ?? 0) };
  }

  it("waits for the seal of a stopped 6.x runtime with unknown running versions and records the major of the Kestrel version it names", async () => {
    const s = await runningSixWithUnknownVersions("6.0.0");
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    const seal = await sealRecords(s);
    expect(seal.state).toBe("sealed");
    expect(seal.ms).toBeGreaterThanOrEqual(1_000);
    expect(s.h.output.warn.join("\n")).not.toContain("seal unsupported");
    expect((await cutoverManifest(s)).major).toBe(6);
  });

  for (const resumed of [false, true]) {
    it(`asks unsealed-stop${resumed ? " when it is resumed after the stop" : ""} when the running release shipped nothing since the seal of an earlier stop`, async () => {
      const s = await scenario({ from: { runtime: "6.2.0" }, update: { sealTimeoutSeconds: 1 } });
      await s.h.target.stop();
      Object.assign(s.h.target.release, { syncs: 0, seals: false });
      await s.h.target.start();
      s.h.target.app?.run("INSERT INTO pages VALUES ('news', 'News', 'saved after the start')");
      s.ctx.answers = { answers: { "update-stop": "accept" }, yes: false };
      const { steps } = s.ctx;
      if (resumed) {
        s.ctx.steps = { ...steps, waitForSeal: () => Promise.reject(new Interrupted("SIGTERM")) };
        await expect(deploy(s.ctx)).rejects.toBeInstanceOf(Interrupted);
        s.ctx.steps = steps;
      }
      const outcome = await (resumed ? continueDeploy(s.ctx, await readUpdateRun(s.ctx, s.ctx.run.id)) : deploy(s.ctx));
      expect(outcome).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack });
      expect(outcome.message).toContain('"unsealed-stop" needs an answer');
      expect((await readUpdateRun(s.ctx, s.ctx.run.id)).cutoverBackup).toBeNull();
    });
  }

  it("waits for the seal and records major 6 for a seal that names no Kestrel version, whatever the stored data and its pending migrations tell", async () => {
    const s = await runningSixWithUnknownVersions(null);
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    const seal = await sealRecords(s);
    expect(seal.state).toBe("sealed");
    expect(seal.ms).toBeGreaterThanOrEqual(1_000);
    expect((await cutoverManifest(s)).major).toBe(6);
    expect(s.h.output.warn.join("\n")).not.toContain("the cutover backup records neither");
  });

  it("records the major of the Kestrel version the seal names when the running versions are unknown and the stored data has no version row", async () => {
    const s = await runningSixWithUnknownVersions(null, "6.2.0");
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect((await sealRecords(s)).state).toBe("sealed");
    const manifest = await cutoverManifest(s);
    expect(manifest.versions).toEqual({});
    expect(manifest.major).toBe(6);
    expect(s.h.output.warn.join("\n")).not.toContain("the cutover backup records neither");
  });

  it("records the major of the Kestrel version the seal names over the one of the stored version row", async () => {
    const s = await runningSixWithUnknownVersions("6.0.0", "7.0.0");
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect((await cutoverManifest(s)).major).toBe(7);
  });

  it("records the running versions and no major from the seal when the run knows them", async () => {
    const s = await runningSixWithUnknownVersions(null, "6.2.0");
    s.h.target.describe = async () => ({
      kind: "fake-update",
      packages: { "@michaelthielemann/kestrel": "6.0.0", "@michaelthielemann/kestrel-replication-sqlite": "6.0.0" },
    });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    const manifest = await cutoverManifest(s);
    expect(manifest.versions).toMatchObject({ "@michaelthielemann/kestrel": "6.0.0" });
    expect(manifest.major).toBeUndefined();
  });
});

describe("continuing an interrupted deploy", { timeout: 30_000 }, () => {
  async function killedAfterPromote(): Promise<{ s: Scenario; run: UpdateRun }> {
    const s = await scenario();
    const setDroplet = s.h.target.setDroplet.bind(s.h.target);
    s.h.target.setDroplet = async () => {
      s.h.target.setDroplet = setDroplet;
      throw new Interrupted("SIGTERM");
    };
    await expect(deploy(s.ctx)).rejects.toBeInstanceOf(Interrupted);
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.lastDone).toEqual({ phase: "deploy", step: "promote" });
    expect(run.state).toBe("down");
    return { s, run };
  }

  it("swaps, starts and verifies a run killed after the promotion", async () => {
    const { s, run } = await killedAfterPromote();
    const ctx = await s.h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire },
    });
    const outcome = await continueDeploy(ctx, run);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.state).toBe("verified");
    expect(afterStop(s)).toEqual([`set-droplet ${run.stagedDroplet ?? ""}`, "apply-release-configuration", "start"]);
    expect(s.steps.retire).toHaveBeenCalledTimes(1);
  });

  it("keeps the recorded start time of a run killed while it waited for readiness, so the render of that start counts and the release is verified", async () => {
    const s = await scenario();
    const waitReady = s.h.target.waitReady.bind(s.h.target);
    s.h.target.waitReady = async () => {
      s.h.target.waitReady = waitReady;
      throw new Interrupted("SIGTERM");
    };
    await expect(deploy(s.ctx)).rejects.toBeInstanceOf(Interrupted);
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.state).toBe("verifying");
    expect((await s.h.target.status()).state).toBe("started");
    await passTime(1500);
    const ctx = await s.h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire },
    });
    const outcome = await continueDeploy(ctx, run);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect(outcome.state).toBe("verified");
    expect(s.steps.rollback).not.toHaveBeenCalled();
    const starts = (await readUpdateRun(ctx, run.runId)).records
      .filter((r) => r.phase === "deploy" && r.step === "start")
      .map((r) => r.data.startedAt);
    expect(new Set(starts).size).toBe(1);
  });

  it("refuses when the promoted generation is not the newest any more", async () => {
    const { s, run } = await killedAfterPromote();
    const promoted = run.promoted?.generation ?? "";
    const snapshot = await s.h.store.get(`${PREFIXES.replica}gen/${promoted}/snapshot.db`);
    if (snapshot === null) throw new Error("no promoted snapshot");
    await s.h.store.put(`${PREFIXES.replica}gen/${stamp(Date.now() + 5000)}/snapshot.db`, snapshot);
    expect((await listGenerations(s.h.store, PREFIXES.replica)).at(-1)?.name).not.toBe(promoted);
    const ctx = await s.h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire },
    });
    const outcome = await continueDeploy(ctx, run);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.message).toContain("not the newest");
    expect(afterStop(s)).toEqual([]);
  });

  it("starts a migration killed in the middle again from the cutover backup", async () => {
    const pending: UpdatePlan["storage"] = [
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
    const h = createUpdateHarness();
    harnesses.push(h);
    const scope = join(h.releaseDir, "node_modules", "@michaelthielemann");
    mkdirSync(scope, { recursive: true });
    symlinkSync(
      resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "persistence-sqlite"),
      join(scope, "kestrel-persistence-sqlite"),
    );
    await h.target.start();
    await h.target.app?.seed();
    const steps = fakes();
    const real = steps.migrateCopy.getMockImplementation();
    steps.migrateCopy.mockImplementationOnce(async () => {
      throw new Interrupted("SIGTERM");
    });
    const ctx = await h.context({
      answers: ANSWERS,
      steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
    });
    await receiptFor(ctx, pending);
    await expect(deploy(ctx)).rejects.toBeInstanceOf(Interrupted);
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(run.lastDone).toEqual({ phase: "deploy", step: "cutover-backup" });
    if (real !== undefined) steps.migrateCopy.mockImplementation(real);
    const resumed = await h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
    });
    const outcome = await continueDeploy(resumed, run);
    expect(outcome.exitCode).toBe(0);
    expect(steps.migrateCopy).toHaveBeenCalledTimes(2);
    expect(steps.migrateCopy.mock.calls.map((call) => call[1].cutoverBackup)).toEqual([
      run.cutoverBackup,
      run.cutoverBackup,
    ]);
  });
});

describe("continuing a deploy from another process than the one that started it", { timeout: 30_000 }, () => {
  async function killedInMigration(
    options: UpdateHarnessOptions,
  ): Promise<{ h: UpdateHarness; steps: Fakes; run: UpdateRun }> {
    const h = createUpdateHarness(options);
    harnesses.push(h);
    await h.target.start();
    await h.target.app?.seed();
    const steps = fakes();
    const real = steps.migrateCopy.getMockImplementation();
    steps.migrateCopy.mockImplementationOnce(async () => {
      throw new Interrupted("SIGTERM");
    });
    const ctx = await h.context({
      answers: ANSWERS,
      steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
    });
    ctx.host = { contentMigrations: ["count-hits"] };
    await expect(deploy(ctx)).rejects.toBeInstanceOf(Interrupted);
    if (real !== undefined) steps.migrateCopy.mockImplementation(real);
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(run.lastDone).toEqual({ phase: "deploy", step: "database-check" });
    return { h, steps, run };
  }

  it("refuses with exit 2 to continue an ordinary run without the content migrations the gate planned, so the unmigrated copy is never promoted, and continues it with them", async () => {
    const { h, steps, run } = await killedInMigration({
      from: { runtime: "6.0.0" },
      to: { runtime: "6.0.0" },
      update: {
        localBoot: { command: ["node", "server.mjs"], dir: ".", env: {}, readyPath: "/ready", timeoutSeconds: 60 },
      },
    });
    expect(run.receipt).toBeNull();
    const bare = await h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
    });
    const refused = await continueDeploy(bare, run);
    expect(refused.exitCode, refused.message).toBe(2);
    expect(refused.state).toBe("down");
    expect(refused.message).toContain("count-hits");
    expect(refused.message).toContain("node .kestrel-ops/run.mjs update resume");
    expect(steps.migrateCopy).toHaveBeenCalledTimes(1);
    expect(steps.retire).not.toHaveBeenCalled();
    const withFacts = await h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
    });
    withFacts.host = { contentMigrations: ["count-hits"] };
    const outcome = await continueDeploy(withFacts, run);
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect(steps.migrateCopy).toHaveBeenCalledTimes(2);
    expect(steps.migrateCopy.mock.calls[1]?.[1].plan.content).toEqual(["count-hits"]);
  });

  it("refuses with exit 2 to continue a promoted run from a process whose release has other versions, before it swaps", async () => {
    const s = await scenario();
    const setDroplet = s.h.target.setDroplet.bind(s.h.target);
    s.h.target.setDroplet = async () => {
      s.h.target.setDroplet = setDroplet;
      throw new Interrupted("SIGTERM");
    };
    await expect(deploy(s.ctx)).rejects.toBeInstanceOf(Interrupted);
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.lastDone).toEqual({ phase: "deploy", step: "promote" });
    const other = await s.h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire },
    });
    other.release = {
      ...other.release,
      versions: { "@michaelthielemann/kestrel": "5.8.1", "@michaelthielemann/kestrel-replication-sqlite": "5.8.1" },
    };
    const refused = await continueDeploy(other, run);
    expect(refused.exitCode, refused.message).toBe(2);
    expect(refused.message).toContain("5.8.1");
    expect(afterStop(s)).toEqual([]);
    expect(s.steps.retire).not.toHaveBeenCalled();
  });

  it("refuses with exit 2 to swap in a promoted run from a process whose release brings another configuration", async () => {
    const s = await scenario();
    const setDroplet = s.h.target.setDroplet.bind(s.h.target);
    s.h.target.setDroplet = async () => {
      s.h.target.setDroplet = setDroplet;
      throw new Interrupted("SIGTERM");
    };
    await expect(deploy(s.ctx)).rejects.toBeInstanceOf(Interrupted);
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    const otherDir = join(s.h.root, "other-release");
    mkdirSync(otherDir, { recursive: true });
    s.h.target.releases.set(otherDir, {
      ...(s.h.target.releases.get(s.h.releaseDir) ?? fakeRelease()),
      env: { KESTREL_MIGRATIONS: "apply", OLD_ONLY: "1" },
    });
    const other = await s.h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire },
    });
    other.release = { ...other.release, dir: otherDir };
    const refused = await continueDeploy(other, run);
    expect(refused.exitCode, refused.message).toBe(2);
    expect(refused.message).toContain("configuration");
    expect(afterStop(s)).toEqual([]);
    expect(s.h.target.configuration.env.OLD_ONLY).toBeUndefined();
    const same = await s.h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire },
    });
    expect((await continueDeploy(same, run)).exitCode).toBe(0);
  });
});

describe("the next command a failed deploy names", { timeout: 30_000 }, () => {
  it("releases the update pin of a cutover backup that failed to be written when it rolls back", async () => {
    const s = await scenario();
    s.steps.rollback.mockImplementation(rollback);
    const store = s.ctx.backups;
    s.ctx.backups = {
      ...store,
      put: async (key, data, options) => {
        if (key.includes("-cutover-") && key.endsWith("blobs.jsonl")) throw new Error("the store answered 500");
        return store.put(key, data, options);
      },
    };
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(3);
    const partial = (await listBackups(s.ctx)).filter((b) => b.kind === "cutover");
    expect(partial.map((b) => [b.complete, b.pinnedBy])).toEqual([[false, []]]);
  });

  it("names the cleanup of a run it accepts implicitly whose cutover backup stays pinned", async () => {
    const s = await scenario();
    const first = await deploy(s.ctx);
    expect(first.exitCode, first.message).toBe(0);
    const next = await s.h.context({
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire, migrateCopy: s.steps.migrateCopy },
    });
    const again = await deploy(next);
    expect(again.exitCode, again.message).toBe(0);
    expect(s.h.output.info.join("\n")).toContain(
      `update run ${s.ctx.run.id} is accepted by this deploy; its cutover backup`,
    );
    expect(s.h.output.info.join("\n")).toContain(
      `stays pinned until kestrel update cleanup --env prod --run ${s.ctx.run.id}`,
    );
  });

  it("names update resume when the automatic rollback before the cutover backup does not finish, and resume finishes it", async () => {
    const s = await scenario();
    const ctx = s.ctx;
    ctx.steps = {
      ...ctx.steps,
      rollback,
      waitForSeal: async () => {
        throw new Error("seal timeout");
      },
    };
    const start = s.h.target.start.bind(s.h.target);
    s.h.target.start = async () => {
      s.h.target.start = start;
      throw new Error("start refused");
    };
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(1);
    expect(outcome.state, outcome.message).toBe("rolling-back");
    expect(outcome.message).toContain(`; update resume --env prod --run ${ctx.run.id} continues the rollback`);
    expect(outcome.message).not.toContain("update rollback");
    expect((await updateStatus(ctx, ctx.run.id)).run?.next).toBe(
      `kestrel update resume --env prod --run ${ctx.run.id}`,
    );
    const run = await readUpdateRun(ctx, ctx.run.id);
    const resumed = await resume(await s.h.context({ run, answers: ANSWERS }), run);
    expect(resumed).toMatchObject({ exitCode: 3, state: "rolled-back" });
    expect((await s.h.target.status()).state).toBe("started");
  });

  it("names update abort, without claiming nothing changed, for a run that began its stop and was cut off", async () => {
    const s = await scenario();
    await s.ctx.journal.record("gate", "done", { phase: "deploy" });
    await s.ctx.journal.record("stage", "done", { phase: "deploy", droplet: "staged-droplet" });
    await s.ctx.journal.record("stop", "started", { phase: "deploy" });
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.state).toBe("deploying");
    expect((await updateStatus(s.ctx, run.runId)).run?.next).toBe(`kestrel update abort --env prod --run ${run.runId}`);
    const outcome = await continueDeploy(await s.h.context({ run, answers: ANSWERS }), run);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.message).toContain(`update abort --env prod --run ${run.runId}`);
    expect(outcome.message).not.toContain("nothing changed yet");
  });
});

describe("the automatic rollback of a deploy whose journal listing lags", { timeout: 30_000 }, () => {
  function laggingJournal(store: ObjectStore): ObjectStore {
    const hidden = new Set<string>();
    let lagging = false;
    return {
      ...store,
      id: store.id,
      locate: (key) => store.locate(key),
      head: (key) => store.head(key),
      get: (key) => store.get(key),
      read: (key, options) => store.read(key, options),
      copy: (source, key, options) => store.copy(source, key, options),
      delete: (key) => store.delete(key),
      put: async (key, data, options) => {
        if (key.startsWith(`${LOCATION}runs/`) && key.endsWith("-cutover-backup-done.json")) lagging = true;
        if (lagging && key.startsWith(`${LOCATION}runs/`)) hidden.add(key);
        await store.put(key, data, options);
      },
      list: async (prefix) => (await store.list(prefix)).filter((info) => !hidden.has(info.key)),
    };
  }

  it("rolls a failed swap back to the cutover state it knows, so the previous release never starts on the promoted generation", async () => {
    const h = createUpdateHarness({ store: laggingJournal(memoryStore(new MemoryBucket("kestrel-test"))) });
    harnesses.push(h);
    await h.target.start();
    await h.target.app?.seed();
    const steps = fakes();
    steps.migrateCopy.mockImplementation(async (ctx, input) => {
      const data = await ctx.backups.get(LOCATION + keys.db(input.cutoverBackup));
      if (data === null) throw new Error("no cutover database");
      writeFileSync(input.outFile, data);
      const db = new DatabaseSync(input.outFile);
      db.exec(`CREATE TABLE "converted_shape" ("version" INTEGER)`);
      db.close();
      return { sha256: sha256File(input.outFile), storage: [], content: [], changedTables: ["converted_shape"] };
    });
    const ctx = await h.context({ answers: ANSWERS, steps: { retire: steps.retire, migrateCopy: steps.migrateCopy } });
    await receiptFor(ctx);
    const setDroplet = h.target.setDroplet.bind(h.target);
    h.target.setDroplet = async () => {
      h.target.setDroplet = setDroplet;
      throw new Error("platform error");
    };
    const violations: string[] = [];
    const start = h.target.start.bind(h.target);
    h.target.start = async () => {
      const newest = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
      const origin =
        newest === undefined ? null : await h.store.get(`${PREFIXES.replica}gen/${newest.name}/origin.json`);
      const value: unknown = origin === null ? null : parseJsonOrNull(origin);
      if (
        h.target.release.runtime.startsWith("5.") &&
        typeof value === "object" &&
        value !== null &&
        Reflect.get(value, "kind") === "upgrade"
      )
        violations.push(`runtime ${h.target.release.runtime} started on ${newest?.name ?? ""}`);
      return start();
    };
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(3);
    expect(outcome.message).toContain("rolled back to the cutover state");
    expect(violations).toEqual([]);
    expect(() => h.target.app?.rows("converted_shape")).toThrow("no such table");
  });
});

describe("a deploy whose journal write fails once after the promotion", { timeout: 30_000 }, () => {
  it("rolls back automatically, starts the previous release on the cutover state and leaves the run readable for status and the next deploy", async () => {
    const plain = memoryStore(new MemoryBucket("kestrel-test"));
    let refused = 0;
    const store: ObjectStore = {
      ...plain,
      put: async (key, data, options) => {
        if (refused === 0 && key.startsWith(`${LOCATION}runs/`) && key.endsWith("-promote-done.json")) {
          refused += 1;
          throw new Error("socket hang up");
        }
        await plain.put(key, data, options);
      },
    };
    const h = createUpdateHarness({ store });
    harnesses.push(h);
    await h.target.start();
    await h.target.app?.seed();
    const steps = fakes();
    const ctx = await h.context({ answers: ANSWERS, steps: { retire: steps.retire, migrateCopy: steps.migrateCopy } });
    await receiptFor(ctx);
    const outcome = await deploy(ctx);
    expect(refused).toBe(1);
    expect(outcome.exitCode, outcome.message).toBe(3);
    expect(outcome.state).toBe("rolled-back");
    expect((await h.target.status()).state).toBe("started");
    expect(h.target.release.runtime).toBe("6.0.0");
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(run.records.map((r) => r.seq)).toEqual(run.records.map((_, i) => i + 1));
    expect(run.records.find((r) => r.step === "promote" && r.state === "failed")?.data.error).toBe("socket hang up");
    const report = await updateStatus(ctx, ctx.run.id);
    expect(report.run?.state).toBe("rolled-back");
    expect(report.open).toEqual([]);
    const next = await h.context({ answers: ANSWERS, steps: { retire: steps.retire, migrateCopy: steps.migrateCopy } });
    const again = await deploy(next);
    expect(again.exitCode, again.message).toBe(0);
  });
});

describe("the configuration a deploy records", { timeout: 30_000 }, () => {
  const SHARED = "shared-bucket-secret-7f2a";

  it("keeps a plain variable whose value holds a secret of the tool only as a fingerprint, so the rollback leaves its value as it is", async () => {
    const h = createUpdateHarness({ update: { syncWindowSeconds: 30 }, to: { ready: "not-ready" } });
    harnesses.push(h);
    Object.assign(h.target.configuration.env, {
      STORAGE_SECRET: SHARED,
      STORAGE_URL: `https://user:${SHARED}@store.example.net`,
      SITE_NAME: "Studio",
    });
    await h.target.start();
    await h.target.app?.seed();
    const steps = fakes();
    const ctx = await h.context({ answers: ANSWERS, steps: { retire: steps.retire, migrateCopy: steps.migrateCopy } });
    ctx.redactor.add(SHARED);
    await receiptFor(ctx);
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(3);
    const text = new TextDecoder().decode(
      (await h.store.get(LOCATION + updateKeys.configuration("prod", ctx.run.id))) ?? new Uint8Array(),
    );
    expect(text).not.toContain("[redacted]");
    expect(text).not.toContain(SHARED);
    const recorded: unknown = JSON.parse(text);
    const env: unknown = typeof recorded === "object" && recorded !== null ? Reflect.get(recorded, "env") : null;
    for (const name of ["STORAGE_SECRET", "STORAGE_URL"])
      expect(JSON.stringify(env)).toMatch(new RegExp(`"${name}":\\{"fingerprint":"[0-9a-f]{64}"\\}`));
    expect(env).toMatchObject({ SITE_NAME: { value: "Studio" } });
    expect(h.target.configuration.env).toMatchObject({
      STORAGE_SECRET: SHARED,
      STORAGE_URL: `https://user:${SHARED}@store.example.net`,
      SITE_NAME: "Studio",
    });
  });

  async function recordedEnv(
    prepare: (ctx: UpdateContext) => void,
    env: Record<string, string>,
  ): Promise<{ env: unknown; text: string; harness: ReturnType<typeof createUpdateHarness> }> {
    const h = createUpdateHarness({ update: { syncWindowSeconds: 30 }, to: { ready: "not-ready" } });
    harnesses.push(h);
    Object.assign(h.target.configuration.env, env);
    await h.target.start();
    await h.target.app?.seed();
    const steps = fakes();
    const ctx = await h.context({ answers: ANSWERS, steps: { retire: steps.retire, migrateCopy: steps.migrateCopy } });
    prepare(ctx);
    await receiptFor(ctx);
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(3);
    const text = new TextDecoder().decode(
      (await h.store.get(LOCATION + updateKeys.configuration("prod", ctx.run.id))) ?? new Uint8Array(),
    );
    const recorded: unknown = JSON.parse(text);
    return {
      env: typeof recorded === "object" && recorded !== null ? Reflect.get(recorded, "env") : null,
      text,
      harness: h,
    };
  }

  it("keeps a variable whose name contains SECRET, TOKEN, PASSWORD, KEY or HASH in any case only as a fingerprint and every other one verbatim, so the rollback leaves the secrets as they are", async () => {
    const secrets = {
      API_TOKEN: "tok-91c2-live",
      DB_password: "pw-7731-live",
      MAIL_PASSWORD: "mail-5512-live",
      SESSION_KEY: "key-4410-live",
      ADMIN_PASSWORD_HASH: "hash-3302-live",
      CLIENT_SECRET: "sec-2209-live",
    };
    const { env, text, harness } = await recordedEnv(() => undefined, {
      ...secrets,
      SITE_NAME: "Studio",
      KESTREL_MIGRATIONS: "off",
    });
    for (const [name, value] of Object.entries(secrets)) {
      expect(JSON.stringify(env), name).toMatch(new RegExp(`"${name}":\\{"fingerprint":"[0-9a-f]{64}"\\}`));
      expect(text, name).not.toContain(value);
    }
    expect(env).toMatchObject({ SITE_NAME: { value: "Studio" }, KESTREL_MIGRATIONS: { value: "off" } });
    expect(harness.target.configuration.env).toMatchObject(secrets);
  });

  it("keeps the names the host lists and update.secretEnvNames lists only as a fingerprint, both passed to the target", async () => {
    let asked: ReadonlySet<string> = new Set();
    const { env, text, harness } = await recordedEnv(
      (ctx) => {
        ctx.host = { secretEnvNames: ["SMTP_USER"] };
        ctx.update = { ...ctx.update, secretEnvNames: ["ANALYTICS_ID"] };
        const read = ctx.target.readConfiguration.bind(ctx.target);
        ctx.target.readConfiguration = async (names) => {
          asked = names;
          return read(names);
        };
      },
      { SMTP_USER: "mailer-user-77", ANALYTICS_ID: "ua-1234-live", SITE_NAME: "Studio" },
    );
    expect([...asked].sort()).toEqual(["ANALYTICS_ID", "SMTP_USER"]);
    for (const name of ["SMTP_USER", "ANALYTICS_ID"])
      expect(JSON.stringify(env), name).toMatch(new RegExp(`"${name}":\\{"fingerprint":"[0-9a-f]{64}"\\}`));
    expect(text).not.toContain("mailer-user-77");
    expect(text).not.toContain("ua-1234-live");
    expect(env).toMatchObject({ SITE_NAME: { value: "Studio" } });
    expect(harness.target.configuration.env).toMatchObject({
      SMTP_USER: "mailer-user-77",
      ANALYTICS_ID: "ua-1234-live",
    });
  });

  it("records a plain value that only contains a short credential of the tool verbatim, so the automatic rollback restores it", async () => {
    const h = createUpdateHarness({
      update: { syncWindowSeconds: 30 },
      to: { ready: "not-ready", env: { S3_BUCKET: "kestrel-media-next" } },
    });
    harnesses.push(h);
    Object.assign(h.target.configuration.env, { S3_BUCKET: "kestrel-media", STORAGE_KEY_ID: "kestrel" });
    await h.target.start();
    await h.target.app?.seed();
    const steps = fakes();
    const ctx = await h.context({ answers: ANSWERS, steps: { retire: steps.retire, migrateCopy: steps.migrateCopy } });
    ctx.redactor.add("kestrel");
    await receiptFor(ctx);
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(3);
    expect(outcome.message).toContain("rolled back to the cutover state");
    const recorded: unknown = JSON.parse(
      new TextDecoder().decode(
        (await h.store.get(LOCATION + updateKeys.configuration("prod", ctx.run.id))) ?? new Uint8Array(),
      ),
    );
    const env: unknown = typeof recorded === "object" && recorded !== null ? Reflect.get(recorded, "env") : null;
    expect(env).toMatchObject({ S3_BUCKET: { value: "kestrel-media" } });
    expect(JSON.stringify(env)).toMatch(/"STORAGE_KEY_ID":\{"fingerprint":"[0-9a-f]{64}"\}/);
    expect(h.target.configuration.env).toMatchObject({ S3_BUCKET: "kestrel-media", STORAGE_KEY_ID: "kestrel" });
    expect(h.output.warn.join("\n")).not.toContain("S3_BUCKET");
  });

  it("keeps a plain value in which a short credential of the tool stands as a token of its own only as a fingerprint", async () => {
    const h = createUpdateHarness({ update: { syncWindowSeconds: 30 }, to: { ready: "not-ready" } });
    harnesses.push(h);
    const plain = {
      DB_DSN: "kestrel:Sh0rtPass!@db.example.net:5432/app",
      S3_JSON: `{"accessKeyId":"kestrel","secretAccessKey":"Sh0rtPass!"}`,
      AUTH_HEADER: "Bearer Sh0rtPass!",
      S3_CREDENTIALS: "minio:minioadmin",
      S3_ARGS: "--password minioadmin",
    };
    Object.assign(h.target.configuration.env, plain, { S3_BUCKET: "kestrel-media" });
    await h.target.start();
    await h.target.app?.seed();
    const steps = fakes();
    const ctx = await h.context({ answers: ANSWERS, steps: { retire: steps.retire, migrateCopy: steps.migrateCopy } });
    for (const secret of ["kestrel", "Sh0rtPass!", "minioadmin"]) ctx.redactor.add(secret);
    await receiptFor(ctx);
    await deploy(ctx);
    const text = new TextDecoder().decode(
      (await h.store.get(LOCATION + updateKeys.configuration("prod", ctx.run.id))) ?? new Uint8Array(),
    );
    expect(text).not.toContain("Sh0rtPass!");
    expect(text).not.toContain("minioadmin");
    const recorded: unknown = JSON.parse(text);
    const env: unknown = typeof recorded === "object" && recorded !== null ? Reflect.get(recorded, "env") : null;
    for (const name of Object.keys(plain))
      expect(JSON.stringify(env)).toMatch(new RegExp(`"${name}":\\{"fingerprint":"[0-9a-f]{64}"\\}`));
    expect(env).toMatchObject({ S3_BUCKET: { value: "kestrel-media" } });
  });

  it.each([
    {
      field: "start command",
      configuration: { command: `AWS_SECRET_ACCESS_KEY=${SHARED} node .output/server/index.mjs` },
      secret: SHARED,
    },
    {
      field: "health check endpoint",
      configuration: {
        healthCheck: {
          type: "http",
          endpoint: "/ready?token=minioadmin",
          timeoutSeconds: 180,
          invocationTimeoutSeconds: null,
        },
      },
      secret: "minioadmin",
    },
  ])(
    "refuses with exit 2 before the stop to record a $field that holds a credential of the tool, since a rollback restores it verbatim",
    async ({ field, configuration, secret }) => {
      const s = await scenario();
      Object.assign(s.h.target.configuration, configuration);
      s.ctx.redactor.add(secret);
      const outcome = await deploy(s.ctx);
      expect(outcome.exitCode, outcome.message).toBe(2);
      expect(outcome.message).toContain(
        "the deploy stopped at configuration before the app was stopped; production is unchanged",
      );
      expect(outcome.message).toContain(`the ${field} of the app holds a credential of the tool`);
      expect(outcome.message).not.toContain(secret);
      expect(s.h.target.actions).not.toContain("stop");
      expect((await s.h.target.status()).state).toBe("started");
      expect(await s.h.store.head(LOCATION + updateKeys.configuration("prod", s.ctx.run.id))).toBeNull();
      const run = await readUpdateRun(s.ctx, s.ctx.run.id);
      expect(deployRecords(run)).toContain("configuration:failed");
    },
  );

  it("records a start command and a health check endpoint verbatim in which a short credential is only part of a name or a path", async () => {
    const s = await scenario();
    Object.assign(s.h.target.configuration, {
      command: "node kestrel/server.mjs --name kestrel-media",
      healthCheck: { type: "http", endpoint: "/kestrel/ready", timeoutSeconds: 180, invocationTimeoutSeconds: null },
    });
    s.ctx.redactor.add("kestrel");
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(0);
    const recorded: unknown = JSON.parse(
      new TextDecoder().decode(
        (await s.h.store.get(LOCATION + updateKeys.configuration("prod", s.ctx.run.id))) ?? new Uint8Array(),
      ),
    );
    expect(recorded).toMatchObject({
      command: "node kestrel/server.mjs --name kestrel-media",
      healthCheck: { endpoint: "/kestrel/ready" },
    });
  });
});

describe("a verified deploy whose retire of the previous releases does not finish", { timeout: 30_000 }, () => {
  it("ends with exit 1, says the old releases can still start, names update resume, and resume retires them", async () => {
    const s = await scenario();
    s.steps.retire.mockImplementationOnce(async () => {
      throw new Error("cf curl -X DELETE /v3/droplets/old exited with 1");
    });
    const outcome = await deploy(s.ctx);
    expect(outcome.exitCode, outcome.message).toBe(1);
    expect(outcome.state).toBe("verified");
    expect(outcome.message).toContain("can still be started");
    expect(outcome.message).toContain(`update resume --env prod --run ${s.ctx.run.id}`);
    expect((await updateStatus(s.ctx, s.ctx.run.id)).run?.next).toBe(
      `kestrel update resume --env prod --run ${s.ctx.run.id}`,
    );
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    const resumed = await resume(await s.h.context({ run, answers: ANSWERS, steps: { retire: s.steps.retire } }), run);
    expect(resumed.exitCode, resumed.message).toBe(0);
    expect(resumed.state).toBe("verified");
    expect(s.steps.retire).toHaveBeenCalledTimes(2);
    const after = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(after.records.filter((r) => r.step === "retire").map((r) => r.state)).toEqual([
      "started",
      "failed",
      "started",
      "done",
    ]);
    expect((await updateStatus(s.ctx, s.ctx.run.id)).run?.next).toBe(
      `kestrel update accept --env prod --run ${s.ctx.run.id}`,
    );
  });

  it("records the retire as failed and keeps it pending when a signal cuts it off", async () => {
    const s = await scenario();
    s.steps.retire.mockImplementationOnce(async () => {
      throw new Interrupted("SIGTERM");
    });
    await expect(deploy(s.ctx)).rejects.toThrow("update resume");
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    expect(run.state).toBe("verified");
    expect(run.records.filter((r) => r.step === "retire").map((r) => r.state)).toEqual(["started", "failed"]);
    expect((await updateStatus(s.ctx, run.runId)).run?.next).toBe(
      `kestrel update resume --env prod --run ${run.runId}`,
    );
  });

  it("retires them before update accept records the accept, and refuses the accept while they cannot be retired", async () => {
    const s = await scenario();
    s.steps.retire.mockImplementationOnce(async () => {
      throw new Error("cf api 502");
    });
    expect((await deploy(s.ctx)).exitCode).toBe(1);
    s.steps.retire.mockImplementationOnce(async () => {
      throw new Error("cf api 502 again");
    });
    const run = await readUpdateRun(s.ctx, s.ctx.run.id);
    const refused = await accept(await s.h.context({ run, answers: ANSWERS, steps: { retire: s.steps.retire } }), run);
    expect(refused.exitCode).toBe(1);
    expect(refused.state).toBe("verified");
    expect(refused.message).toContain("cf api 502 again");
    const again = await readUpdateRun(s.ctx, s.ctx.run.id);
    const accepted = await accept(
      await s.h.context({ run: again, answers: ANSWERS, steps: { retire: s.steps.retire } }),
      again,
    );
    expect(accepted.exitCode, accepted.message).toBe(0);
    expect(accepted.state).toBe("accepted");
    expect(s.steps.retire).toHaveBeenCalledTimes(3);
  });
});

describe("the deploy run a command without --run picks", { timeout: 30_000 }, () => {
  it("skips a later deploy the gate refused, so status, accept and rollback find the verified run", async () => {
    const s = await scenario();
    const verified = await deploy(s.ctx);
    expect(verified.exitCode).toBe(0);
    const refusedCtx = await s.h.context({
      answers: ANSWERS,
      steps: { rollback: s.steps.rollback, retire: s.steps.retire, migrateCopy: s.steps.migrateCopy },
    });
    refusedCtx.release = {
      ...refusedCtx.release,
      versions: { "@michaelthielemann/kestrel": "6.0.2", "@michaelthielemann/kestrel-replication-sqlite": "6.0.2" },
    };
    const refused = await deploy(refusedCtx);
    expect(refused.exitCode).toBe(1);
    expect((await readUpdateRun(s.ctx, refusedCtx.run.id)).state).toBe("untouched");
    expect((await latestDeployRun(s.ctx, "prod"))?.runId).toBe(s.ctx.run.id);
    const status = await updateStatus(s.ctx, null);
    expect(status.run).toMatchObject({
      runId: s.ctx.run.id,
      state: "verified",
      next: `kestrel update accept --env prod --run ${s.ctx.run.id}`,
    });
    expect(status.latestAttempt).toMatchObject({ runId: refusedCtx.run.id, state: "untouched" });
    expect(renderStatus(status).join("\n")).toContain(`newest attempt ${refusedCtx.run.id}`);
  });
});

describe("the cutover database a deploy without a migration promotes", { timeout: 30_000 }, () => {
  const CUTOVER_DB = /backups\/[^/]+-cutover-[^/]+\/db\.sqlite$/;

  interface Counted {
    h: UpdateHarness;
    gets: () => number;
    beforePut: { hook: ((key: string) => void) | null };
  }

  function counted(): Counted {
    const inner = memoryStore(new MemoryBucket("kestrel-test"));
    let gets = 0;
    const beforePut: Counted["beforePut"] = { hook: null };
    const store: ObjectStore = {
      ...inner,
      get: async (key) => {
        if (CUTOVER_DB.test(key)) gets += 1;
        return inner.get(key);
      },
      put: async (key, data, options) => {
        beforePut.hook?.(key);
        return inner.put(key, data, options);
      },
    };
    const h = createUpdateHarness({ store });
    harnesses.push(h);
    return { h, gets: () => gets, beforePut };
  }

  function storageModule(h: UpdateHarness, pending: number): void {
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
            detect: async () => ok({ pending, sample: [] }),
            plan: async () => ok({ counts: {}, notes: [] }),
            apply: async () => ok({ counts: {}, notes: [] }),
          },
        ],
      },
    ];
    const scope = join(h.releaseDir, "node_modules", "@michaelthielemann");
    mkdirSync(scope, { recursive: true });
    symlinkSync(
      resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "persistence-sqlite"),
      join(scope, "kestrel-persistence-sqlite"),
    );
  }

  async function started(
    c: Counted,
    storage: UpdatePlan["storage"] = [],
  ): Promise<{ ctx: UpdateContext; steps: Fakes }> {
    await c.h.target.start();
    await c.h.target.app?.seed();
    const steps = fakes();
    const ctx = await c.h.context({
      answers: ANSWERS,
      steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
    });
    await receiptFor(ctx, storage);
    return { ctx, steps };
  }

  async function promotedAsBackedUp(ctx: UpdateContext, runId: string): Promise<boolean> {
    const run = await readUpdateRun(ctx, runId);
    const manifest = await readManifest(ctx, run.cutoverBackup ?? "");
    const promoted = run.records.filter((r) => r.step === "promote" && r.state === "done").at(-1);
    return manifest?.db?.sha256 !== undefined && promoted?.data.sha256 === manifest.db.sha256;
  }

  const promoteVacuums = (): string[] => vacuums.sources.filter((source) => !source.endsWith(".source.db"));

  async function killedBeforeMigrate(c: Counted, ctx: UpdateContext): Promise<UpdateRun> {
    c.beforePut.hook = (key) => {
      if (!key.endsWith("-migrate-started.json")) return;
      c.beforePut.hook = null;
      throw new Interrupted("SIGTERM");
    };
    await expect(deploy(ctx)).rejects.toBeInstanceOf(Interrupted);
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(run.lastDone).toEqual({ phase: "deploy", step: "database-check" });
    return run;
  }

  it("downloads the database of the cutover backup only to verify it and promotes it as it is, without VACUUM INTO", async () => {
    const c = counted();
    storageModule(c.h, 0);
    const { ctx } = await started(c);
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: 0, state: "verified" });
    expect(c.gets()).toBe(1);
    expect(promoteVacuums()).toEqual([]);
    expect(await promotedAsBackedUp(ctx, ctx.run.id)).toBe(true);
  });

  it("downloads it again once the local copy of the cutover backup no longer matches its manifest, and still promotes it as it is", async () => {
    const c = counted();
    const { ctx } = await started(c);
    c.beforePut.hook = (key) => {
      if (!key.endsWith("-cutover-backup-done.json")) return;
      c.beforePut.hook = null;
      const local = readdirSync(ctx.workspace.dir).find((name) => /-cutover-[0-9a-f]+\.db$/.test(name));
      if (local !== undefined) appendFileSync(ctx.workspace.path(local), "changed");
    };
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: 0, state: "verified" });
    expect(c.gets()).toBe(2);
    expect(promoteVacuums()).toEqual([]);
    expect(await promotedAsBackedUp(ctx, ctx.run.id)).toBe(true);
  });

  it("refuses to promote the database of the cutover backup once it changed on disk after it was taken, and rolls back", async () => {
    const c = counted();
    const { ctx, steps } = await started(c);
    c.beforePut.hook = (key) => {
      if (!key.endsWith("-promote-started.json")) return;
      c.beforePut.hook = null;
      const [cutover = ""] = readdirSync(ctx.workspace.dir).filter(
        (name) => name.endsWith(".db") && name.includes("-cutover-"),
      );
      appendFileSync(ctx.workspace.path(cutover), "changed");
    };
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(3);
    expect(steps.rollback).toHaveBeenCalledTimes(1);
    const reason = steps.rollback.mock.calls[0]?.[2];
    expect(reason?.kind === "automatic" ? reason.failure : null).toContain("changed on disk");
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(deployRecords(run)).toContain("promote:failed");
    expect(deployRecords(run)).not.toContain("promote:done");
    expect(promoteVacuums()).toEqual([]);
  });

  it("downloads it only to verify it and for the migration of the copy when a storage migration is pending", async () => {
    const c = counted();
    storageModule(c.h, 2);
    const pending: UpdatePlan["storage"] = [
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
    const { ctx, steps } = await started(c, pending);
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: 0, state: "verified" });
    expect(steps.migrateCopy).toHaveBeenCalledTimes(1);
    expect(c.gets()).toBe(2);
    expect(promoteVacuums()).toEqual([ctx.workspace.path("migrated.db")]);
  });

  it("reuses the local copy when the same process continues the run, and promotes it as it is", async () => {
    const c = counted();
    const { ctx } = await started(c);
    const run = await killedBeforeMigrate(c, ctx);
    const before = c.gets();
    const outcome = await continueDeploy(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: 0, state: "verified" });
    expect(c.gets()).toBe(before);
    expect(promoteVacuums()).toEqual([]);
    expect(await promotedAsBackedUp(ctx, run.runId)).toBe(true);
  });

  it("downloads it once in a new process that resumes the run, plans on a copy of its own and promotes the download as it is", async () => {
    const c = counted();
    storageModule(c.h, 0);
    const { ctx, steps } = await started(c);
    const run = await killedBeforeMigrate(c, ctx);
    const before = c.gets();
    const resumed = await c.h.context({
      run,
      answers: ANSWERS,
      steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
    });
    const outcome = await resume(resumed, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: 0, state: "verified" });
    expect(c.gets() - before).toBe(1);
    expect(promoteVacuums()).toEqual([]);
    expect(await promotedAsBackedUp(resumed, run.runId)).toBe(true);
  });

  it("plans on a copy of its own, so the database it promotes stays as backed up, when the gate of the resumed run recorded no plan", async () => {
    const c = counted();
    storageModule(c.h, 0);
    const { ctx, steps } = await started(c);
    const run = await killedBeforeMigrate(c, ctx);
    const gate = run.records.find((r) => r.phase === "deploy" && r.step === "gate" && r.state === "done");
    if (gate === undefined) throw new Error("no gate record");
    const key = LOCATION + keys.journal(run.runId, gate.seq, "gate", "done");
    const entry: unknown = parseJsonOrNull((await c.h.store.get(key)) ?? new Uint8Array());
    const data: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "data") : null;
    if (typeof entry !== "object" || entry === null || typeof data !== "object" || data === null)
      throw new Error("unreadable gate record");
    await c.h.store.put(key, jsonBytes({ ...entry, data: { ...data, receipt: null, planHash: null } }));
    const unplanned = await readUpdateRun(ctx, run.runId);
    const resumed = await c.h.context({
      run: unplanned,
      answers: ANSWERS,
      steps: { rollback: steps.rollback, retire: steps.retire, migrateCopy: steps.migrateCopy },
    });
    const outcome = await resume(resumed, unplanned);
    expect(outcome, outcome.message).toMatchObject({ exitCode: 0, state: "verified" });
    expect(promoteVacuums()).toEqual([]);
    expect(await promotedAsBackedUp(resumed, run.runId)).toBe(true);
  });
});
