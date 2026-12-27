import { afterEach, describe, expect, it } from "vitest";
import { listBackups } from "../backup.ts";
import { abort } from "./abort.ts";
import { ROLLBACK_GUARD_STEP } from "./journal.ts";
import { resume } from "./resume.ts";
import { rollbackCommand } from "./rollback.ts";
import { waitForSeal } from "./seal.ts";
import { useVirtualTime, type UpdateHarnessOptions } from "./harness.fixture.ts";
import {
  continueRun,
  createScenario,
  deployUntil,
  guardStarts,
  rowsOf,
  runOf,
  scenarioContinue,
  type Scenario,
} from "./scenario.fixture.ts";
import { nextCommand } from "./status.ts";
import { UPDATE_EXIT, type DeployStep, type VerifyResult, type VerifyVerdict } from "./types.ts";

useVirtualTime();

const scenarios: Scenario[] = [];
afterEach(async () => {
  for (const s of scenarios.splice(0)) await s.h.dispose();
});

async function scenario(options: UpdateHarnessOptions = {}): Promise<Scenario> {
  const s = await createScenario({ from: { renders: false }, ...options });
  scenarios.push(s);
  return s;
}

async function writeRow(s: Scenario, id: string): Promise<void> {
  const app = s.h.target.app;
  if (app === null) throw new Error("the new release does not run");
  app.run(`INSERT INTO pages VALUES ('${id}', 'Written by the new release', 'Kept')`);
  await app.export();
  await app.sync();
}

const verdict =
  (value: VerifyVerdict): (() => Promise<VerifyResult>) =>
  async () => ({
    verdict: value,
    checks: [],
    ready:
      value === "unverifiable"
        ? { outcome: "unverifiable", status: 403, reason: "forbidden" }
        : { outcome: value === "passed" ? "ready" : "not-ready", status: value === "passed" ? 200 : 503 },
    ownGeneration: null,
  });

async function previousReleaseStarted(): Promise<{ s: Scenario; runId: string }> {
  const s = await createScenario({ from: { renders: false, ready: "forbidden" } });
  scenarios.push(s);
  const deployed = await deployUntil(s, "start");
  const first = await continueRun(s, deployed.runId, "update rollback");
  const failed = await rollbackCommand(first.ctx, first.run);
  expect(failed, failed.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
  expect(s.h.target.release.runtime).toBe("6.0.0");
  expect((await s.h.target.status()).state).toBe("started");
  expect(s.h.output.error.join("\n")).toContain(
    `update resume --env prod --run ${deployed.runId} verifies the started previous release again`,
  );
  const app = s.h.target.app;
  if (app === null) throw new Error("the previous release does not run");
  app.run(`INSERT INTO pages VALUES ('editor', 'Written on the previous release', 'Kept')`);
  await app.export();
  await app.sync();
  return { s, runId: deployed.runId };
}

describe("update resume", () => {
  for (const step of [
    "gate",
    "stage",
    "configuration",
    "precopy",
    "stop",
    "seal",
    "cutover-backup",
    "migrate",
    "promote",
    "swap",
    "start",
  ] as const satisfies readonly DeployStep[]) {
    it(`continues a deploy interrupted after ${step} through the rest of its steps`, async () => {
      const s = await scenario();
      const violations = guardStarts(s);
      const deployed = await deployUntil(s, step);
      expect(deployed.end.failure).toBeNull();
      const { ctx, run } = await continueRun(s, deployed.runId, "update resume", {
        steps: { continueDeploy: scenarioContinue(s) },
      });
      const outcome = await resume(ctx, run);
      expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "verified" });
      expect(s.h.target.release.runtime).toBe("7.0.0");
      expect(violations).toEqual([]);
      const records = (await runOf(s, deployed.runId)).records;
      const resumed = records.findIndex((r) => r.step === "resume");
      expect(records[resumed]).toMatchObject({ state: "started", phase: "resume" });
      expect(records.filter((r) => r.step === "promote" && r.state === "done")).toHaveLength(1);
    });
  }

  it("releases the update pin of a cutover backup a killed deploy left incomplete once it takes the cutover backup again", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "cutover-backup", {}, (step, ctx) => {
      if (step !== "cutover-backup") return;
      const store = ctx.backups;
      ctx.backups = {
        ...store,
        put: async (key, data, options) => {
          if (key.endsWith("blobs.jsonl")) throw new Error("killed while it wrote the cutover backup");
          return store.put(key, data, options);
        },
      };
    });
    expect(deployed.end.failure?.message).toContain("killed");
    const partial = (await listBackups(deployed.ctx)).filter((b) => b.kind === "cutover");
    expect(partial).toHaveLength(1);
    expect(partial[0]?.complete).toBe(false);
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", {
      steps: { verify: verdict("passed") },
    });
    expect(run.cutoverBackup).toBeNull();
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "verified" });
    const cutovers = await listBackups(ctx);
    const cutover = (await runOf(s, deployed.runId)).cutoverBackup;
    expect(cutovers.find((b) => b.id === partial[0]?.id)?.pinnedBy).toEqual([]);
    expect(cutovers.find((b) => b.id === cutover)?.pinnedBy).toEqual([`update-${deployed.runId}`]);
  });

  it("verifies a halted run again and retires the previous droplet once it passes", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "unverifiable" });
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", {
      steps: { verify: verdict("passed") },
    });
    expect(run.state).toBe("halted");
    const outcome = await resume(ctx, run);
    expect(outcome).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "verified" });
    expect(s.h.target.droplets.has(s.previousDroplet)).toBe(false);
    const steps = (await runOf(s, deployed.runId)).records.map((r) => `${r.step} ${r.state} ${r.phase}`);
    expect(steps.slice(-3)).toEqual(["verify done verify", "retire started deploy", "retire done deploy"]);
  });

  it("stays halted while verification still cannot tell, and rolls back when it fails", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "unverifiable" });
    const again = await continueRun(s, deployed.runId, "update resume", { steps: { verify: verdict("unverifiable") } });
    expect(await resume(again.ctx, again.run)).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(s.h.target.release.runtime).toBe("7.0.0");
    const failed = await continueRun(s, deployed.runId, "update resume", { steps: { verify: verdict("failed") } });
    expect(await resume(failed.ctx, failed.run)).toMatchObject({
      exitCode: UPDATE_EXIT.rolledBack,
      state: "rolled-back",
    });
    expect(s.h.target.release.runtime).toBe("6.0.0");
    expect(s.h.target.droplets.has(s.previousDroplet)).toBe(true);
  });

  it("holds a halted run whose new release wrote since its start when verification fails again, keeps the release running and names update resume before update rollback", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "unverifiable" });
    const app = s.h.target.app;
    if (app === null) throw new Error("the new release does not run");
    app.run(`INSERT INTO pages VALUES ('halted', 'Written while halted', 'Kept')`);
    await app.export();
    await app.sync();
    const failed = await continueRun(s, deployed.runId, "update resume", { steps: { verify: verdict("failed") } });
    const outcome = await resume(failed.ctx, failed.run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(outcome.message).toMatch(
      /; update resume --env prod --run \S+ verifies the release again, and once that passes, update accept --env prod --run \S+ keeps what it wrote; update rollback --env prod --run \S+ reports/,
    );
    expect(s.h.target.release.runtime).toBe("7.0.0");
    expect((await s.h.target.status()).state).toBe("started");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written while halted");
    expect(nextCommand(await runOf(s, deployed.runId), "update deploy")).toBe(
      `kestrel update resume --env prod --run ${deployed.runId}`,
    );
  });

  it("holds a verifying run whose new release wrote since its start when the resumed verification fails, keeps the release running and names update resume before update rollback", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    await writeRow(s, "resumed");
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", {
      steps: { verify: verdict("failed") },
    });
    expect(run.state).toBe("verifying");
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(outcome.message).toMatch(
      /; update resume --env prod --run \S+ verifies the release again, and once that passes, update accept --env prod --run \S+ keeps what it wrote; update rollback --env prod --run \S+ reports/,
    );
    expect(s.h.target.release.runtime).toBe("7.0.0");
    expect((await s.h.target.status()).state).toBe("started");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written by the new release");
    expect((await listBackups(ctx)).filter((b) => b.kind === "pre-restore")).toEqual([]);
    expect(nextCommand(await runOf(s, deployed.runId), "update deploy")).toBe(
      `kestrel update resume --env prod --run ${deployed.runId}`,
    );
  });

  it("holds a verifying run whose new release wrote since its start when the resumed verification throws", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    await writeRow(s, "resumed");
    const throwing = async (): Promise<VerifyResult> => {
      throw new Error("the probe crashed");
    };
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", { steps: { verify: throwing } });
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(s.h.target.release.runtime).toBe("7.0.0");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written by the new release");
  });

  it("stops a verifying run whose release wrote nothing and takes a safety backup before it rolls back a failed resumed verification", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", {
      steps: { verify: verdict("failed") },
    });
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(s.h.target.release.runtime).toBe("6.0.0");
    expect((await listBackups(ctx)).filter((b) => b.kind === "pre-restore" && b.verified)).toHaveLength(1);
  });

  it("asks before it rolls back a run whose failed verification was recorded and whose release wrote since, and keeps what it wrote without the answer", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "failed" });
    await writeRow(s, "after-failure");
    const first = await continueRun(s, deployed.runId, "update resume");
    expect(first.run.state).toBe("rolling-back");
    const refused = await resume(first.ctx, first.run);
    expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
    expect(refused.message).toContain("rollback-accepted");
    expect(s.h.target.release.runtime).toBe("7.0.0");
    expect((await s.h.target.status()).state).toBe("started");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written by the new release");
    expect((await listBackups(first.ctx)).filter((b) => b.kind === "pre-restore")).toEqual([]);

    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
    });
    expect(await resume(ctx, run)).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(s.h.target.release.runtime).toBe("6.0.0");
    expect((await listBackups(ctx)).filter((b) => b.kind === "pre-restore" && b.verified)).toHaveLength(1);
  });

  it("keeps what the release wrote after a failed re-verification whose safety stop failed, when update status names the next command", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "unverifiable" });
    let failures = 1;
    const flaky: typeof waitForSeal = async (ctx, at) => {
      if (failures-- > 0) throw new Error("the store answered 500");
      return waitForSeal(ctx, at);
    };
    const first = await continueRun(s, deployed.runId, "update resume", {
      steps: { verify: verdict("failed"), waitForSeal: flaky },
    });
    const stopped = await resume(first.ctx, first.run);
    expect(stopped.exitCode, stopped.message).toBe(UPDATE_EXIT.refused);
    expect((await s.h.target.status()).state).toBe("started");
    await writeRow(s, "after-guard");
    const resumeCommand = `update resume --env prod --run ${deployed.runId}`;
    expect(stopped.message).toContain(resumeCommand);
    expect(nextCommand(await runOf(s, deployed.runId), "update deploy")).toBe(`kestrel ${resumeCommand}`);
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", {
      steps: { verify: verdict("failed") },
    });
    const again = await resume(ctx, run);
    expect(again, again.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(s.h.target.release.runtime).toBe("7.0.0");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written by the new release");
    expect((await listBackups(ctx)).filter((b) => b.kind === "pre-restore")).toEqual([]);
  });

  it("rolls back a run whose verification failed before its rollback began", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "start");
    await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "failed" });
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume");
    expect(run.state).toBe("rolling-back");
    expect(await resume(ctx, run)).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(s.h.target.release.runtime).toBe("6.0.0");
  });

  it("rolls back a deploy whose step after the stop failed and whose automatic rollback was cut off before it began, as its message says", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "promote");
    await deployed.ctx.journal.record("swap", "failed", { phase: "deploy", error: "cf exited 1" });
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", {
      steps: { verify: verdict("passed") },
    });
    expect(run.state).toBe("down");
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(s.h.target.release.runtime).toBe("6.0.0");
    expect(
      (await runOf(s, deployed.runId)).records.find((r) => r.step === "rollback" && r.state === "started")?.data,
    ).toMatchObject({ reason: "automatic" });
  });

  it("runs an interrupted rollback again from its first step", async () => {
    const s = await scenario({ update: { syncWindowSeconds: 30 } });
    const violations = guardStarts(s);
    const deployed = await deployUntil(s, "start");
    const target = s.h.target;
    const restore = target.restoreConfiguration.bind(target);
    let failures = 1;
    target.restoreConfiguration = async (recorded) => {
      if (failures-- > 0) throw new Error("connection reset");
      return restore(recorded);
    };
    const first = await continueRun(s, deployed.runId, "update resume", { steps: { verify: verdict("failed") } });
    const ended = await resume(first.ctx, first.run);
    expect(ended, ended.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect(ended.message).toContain("connection reset");
    expect((await target.status()).state).toBe("stopped");
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume");
    expect(run.state).toBe("rolling-back");
    expect(await resume(ctx, run)).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(target.release.runtime).toBe("6.0.0");
    expect(violations).toEqual([]);
    const steps = (await runOf(s, deployed.runId)).records.map((r) => `${r.step} ${r.state}`);
    expect(steps.filter((x) => x === "re-promote done")).toHaveLength(2);
  });

  it("verifies the previous release again instead of promoting once more when the rollback already started it, and keeps what it wrote", async () => {
    const { s, runId } = await previousReleaseStarted();
    s.h.target.release.ready = "ready";
    const { ctx, run } = await continueRun(s, runId, "update resume");
    const backups = (await listBackups(ctx)).length;
    expect(run.state).toBe("rolling-back");
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect(s.h.target.release.runtime).toBe("6.0.0");
    expect((await s.h.target.status()).state).toBe("started");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written on the previous release");
    const records = (await runOf(s, runId)).records.map((r) => `${r.step} ${r.state}`);
    expect(records.filter((x) => x === "re-promote done")).toHaveLength(1);
    expect(records.slice(-3)).toEqual(["rollback-verify done", "unpin done", "rollback done"]);
    expect(await listBackups(ctx)).toHaveLength(backups);
    const safety = (await listBackups(ctx)).find((b) => b.kind === "pre-restore")?.id;
    expect(outcome.message).toMatch(
      new RegExp(
        `the previous release runs verified on generation \\S+; it discarded nothing but login sessions, and the pre-restore backup ${safety} holds the stopped state$`,
      ),
    );
    expect(nextCommand(await runOf(s, runId), "update deploy")).toBeNull();
  });

  it("still names the backup of the rollback when another one was refused in between", async () => {
    const { s, runId } = await previousReleaseStarted();
    s.h.target.release.ready = "ready";
    const again = await continueRun(s, runId, "update rollback", { answers: { "unsealed-stop": "accept" } });
    const refused = await rollbackCommand(again.ctx, again.run);
    expect(refused, refused.message).toMatchObject({ exitCode: UPDATE_EXIT.refused });
    expect((await runOf(s, runId)).records.filter((r) => r.step === ROLLBACK_GUARD_STEP).at(-1)?.state).toBe("skipped");
    const { ctx, run } = await continueRun(s, runId, "update resume");
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    const safety = (await listBackups(ctx)).find((b) => b.kind === "pre-restore")?.id;
    expect(outcome.message).toContain(
      `; it discarded nothing but login sessions, and the pre-restore backup ${safety} holds the stopped state`,
    );
  });

  it("does not say that it discarded what the previous release wrote when the next rollback ended before it began", async () => {
    const { s, runId } = await previousReleaseStarted();
    const first = (await listBackups((await continueRun(s, runId, "update resume")).ctx)).find(
      (b) => b.kind === "pre-restore",
    )?.id;
    s.h.target.release.ready = "ready";
    const again = await continueRun(s, runId, "update rollback", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
    });
    again.ctx.steps = { ...again.ctx.steps, rollback: async () => Promise.reject(new Error("the process was killed")) };
    const failed = await rollbackCommand(again.ctx, again.run);
    expect(failed, failed.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    await s.h.target.start();
    const { ctx, run } = await continueRun(s, runId, "update resume");
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect(outcome.message).toContain("the previous release runs verified on generation ");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written on the previous release");
    expect(outcome.message).toContain(
      `; it discarded nothing but login sessions, and the pre-restore backup ${first} holds the stopped state`,
    );
    expect(outcome.message).not.toContain("pages (");
  });

  it("runs the abort that ended after its safety backup, without the question it had already answered", async () => {
    const { s, runId } = await previousReleaseStarted();
    const again = await continueRun(s, runId, "update abort", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
      steps: { rollback: async () => Promise.reject(new Error("the process was killed")) },
    });
    const failed = await abort(again.ctx, again.run);
    expect(failed, failed.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    s.h.target.release.ready = "ready";
    const { ctx, run } = await continueRun(s, runId, "update resume", { answers: {} });
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    const { records } = await runOf(s, runId);
    expect(records.filter((r) => r.step === "rollback" && r.state === "started").map((r) => r.data.reason)).toEqual([
      "requested",
      "abort",
    ]);
    expect(records.at(-1)).toMatchObject({ step: "abort", state: "done" });
  });

  it("asks before it rolls back again over a previous release that ended before its first sync", async () => {
    const s = await createScenario({ from: { renders: false, ready: "forbidden" } });
    scenarios.push(s);
    const previous = s.h.target.release;
    const deployed = await deployUntil(s, "start");
    previous.syncs = 0;
    const first = await continueRun(s, deployed.runId, "update rollback");
    expect(await rollbackCommand(first.ctx, first.run)).toMatchObject({
      exitCode: UPDATE_EXIT.refused,
      state: "rolling-back",
    });
    expect(s.h.target.release).toBe(previous);
    s.h.target.kill();
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume", { answers: {} });
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect(outcome.message).toContain('"unsealed-stop" needs an answer');
  });

  it("keeps the previous release running and refuses when a resumed rollback still cannot verify it", async () => {
    const { s, runId } = await previousReleaseStarted();
    const { ctx, run } = await continueRun(s, runId, "update resume");
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect(outcome.message).toContain(`update rollback --env prod --run ${runId}`);
    expect(outcome.message).toContain(
      `; the pre-restore backup ${(await listBackups(ctx)).find((b) => b.kind === "pre-restore")?.id} holds `,
    );
    expect((await s.h.target.status()).state).toBe("started");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written on the previous release");
    expect((await runOf(s, runId)).records.filter((r) => r.step === "re-promote" && r.state === "done")).toHaveLength(
      1,
    );
  });

  it("asks before a resumed rollback promotes the cutover state again over what the previous release wrote once the app is stopped", async () => {
    const { s, runId } = await previousReleaseStarted();
    await s.h.target.stop();
    await s.h.target.idle();
    s.h.target.release.ready = "ready";
    const first = await continueRun(s, runId, "update resume");
    const refused = await resume(first.ctx, first.run);
    expect(refused, refused.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect(refused.message).toContain("rollback-accepted");
    expect(s.h.output.info.join("\n")).toContain("the previous release has run since");
    expect((await runOf(s, runId)).records.filter((r) => r.step === "re-promote" && r.state === "done")).toHaveLength(
      1,
    );
    const pre = (await listBackups(first.ctx)).filter((b) => b.kind === "pre-restore").length;

    const { ctx, run } = await continueRun(s, runId, "update resume", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
    });
    const outcome = await resume(ctx, run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).not.toContain("Written on the previous release");
    expect((await listBackups(ctx)).filter((b) => b.kind === "pre-restore" && b.verified)).toHaveLength(pre + 1);
  });

  it("does not roll back a run whose rollback after accept was refused", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "retire");
    const { ctx } = await continueRun(s, deployed.runId, "update accept");
    await ctx.journal.record("accept", "done", { phase: "accept" });
    await continueRun(s, deployed.runId, "update rollback");
    const resumed = await continueRun(s, deployed.runId, "update resume");
    expect(await resume(resumed.ctx, resumed.run)).toMatchObject({ exitCode: UPDATE_EXIT.refused });
    expect(s.h.target.release.runtime).toBe("7.0.0");
  });

  it("refuses a run that needs nothing", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "retire");
    const { ctx, run } = await continueRun(s, deployed.runId, "update resume");
    expect(await resume(ctx, run)).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "verified" });
  });
});

describe("a rollback that already started the previous release, entered again", () => {
  it("reports what the previous release wrote since the rollback started it when update rollback runs it again", async () => {
    const { s, runId } = await previousReleaseStarted();
    s.h.target.release.ready = "ready";
    const { ctx, run } = await continueRun(s, runId, "update rollback");
    const refused = await rollbackCommand(ctx, run);
    expect(refused, refused.message).toMatchObject({ exitCode: UPDATE_EXIT.refused });
    expect(refused.message).toContain("rollback-accepted");
    const report = s.h.output.info.join("\n");
    expect(report).toContain("the previous release has run since");
    expect(report).toMatch(/pages: 1 newer row\(s\) dropped/);
    expect((await s.h.target.status()).state).toBe("started");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written on the previous release");
  });

  it("reports what the previous release wrote since the rollback started it when update abort rolls back again", async () => {
    const { s, runId } = await previousReleaseStarted();
    s.h.target.release.ready = "ready";
    const { ctx, run } = await continueRun(s, runId, "update abort");
    const refused = await abort(ctx, run);
    expect(refused, refused.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect(refused.message).toContain("rollback-accepted");
    const report = s.h.output.info.join("\n");
    expect(report).toContain("the previous release has run since");
    expect(report).toMatch(/pages: 1 newer row\(s\) dropped/);
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("Written on the previous release");
  });
});
