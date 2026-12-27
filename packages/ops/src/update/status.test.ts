import { afterEach, describe, expect, it } from "vitest";
import { LOCATION } from "../harness.fixture.ts";
import { jsonBytes, keys } from "../layout.ts";
import type { ObjectStore } from "../store.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";
import { readUpdateRun, ROLLBACK_GUARD_STEP, RUN_STEP } from "./journal.ts";
import { rollbackCommand } from "./rollback.ts";
import { resumeAction } from "./resumeAction.ts";
import { continueRun, createScenario, deployUntil, runOf, type Scenario } from "./scenario.fixture.ts";
import { nextCommand, renderStatus, updateStatus } from "./status.ts";
import { OPEN_STATES, type UpdateRecord, type UpdateRunState } from "./types.ts";

const harnesses: UpdateHarness[] = [];
const scenarios: Scenario[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
  for (const s of scenarios.splice(0)) await s.h.dispose();
});

const T0 = Date.UTC(2026, 10, 15, 4, 0, 0);
const BACKUP = "prod-20261115T040300Z-cutover-ab12";

interface Entry {
  step: string;
  state: UpdateRecord["state"];
  at: number;
  data?: Record<string, unknown>;
}

async function writeRun(store: ObjectStore, runId: string, entries: readonly Entry[]): Promise<void> {
  let seq = 0;
  for (const entry of entries) {
    seq += 1;
    const record = { runId, seq, step: entry.step, state: entry.state, at: entry.at, data: entry.data ?? {} };
    await store.put(LOCATION + keys.journal(runId, seq, entry.step, entry.state), jsonBytes(record), {
      contentType: "application/json",
    });
  }
}

async function writeLock(store: ObjectStore, runId: string, host: string, at: number): Promise<void> {
  await store.put(
    LOCATION + keys.lock(runId, at, "start"),
    jsonBytes({ runId, command: "update deploy", host, pid: 4242, at }),
    { contentType: "application/json" },
  );
  await store.put(LOCATION + keys.lock(runId, at + 600_000, "released"), jsonBytes({ runId, at: at + 600_000 }), {
    contentType: "application/json",
  });
}

const minutes = (n: number): number => T0 + n * 60_000;

const deployRun: Entry[] = [
  {
    step: RUN_STEP,
    state: "started",
    at: minutes(0),
    data: { command: "update deploy", env: "prod", phase: "deploy", process: "ci0001" },
  },
  {
    step: "gate",
    state: "done",
    at: minutes(0),
    data: {
      receipt: "a91c/prep01",
      versions: { from: { "@michaelthielemann/kestrel": "5.8.1" }, to: { "@michaelthielemann/kestrel": "6.0.0" } },
    },
  },
  { step: "stage", state: "started", at: minutes(0) },
  { step: "stage", state: "done", at: minutes(2), data: { droplet: "new-droplet" } },
  { step: "stop", state: "done", at: minutes(3), data: { stoppedAt: minutes(3) } },
  { step: "cutover-backup", state: "started", at: minutes(3) },
  { step: "cutover-backup", state: "done", at: minutes(5), data: { backupId: BACKUP } },
  { step: "migrate", state: "started", at: minutes(5) },
  { step: "migrate", state: "done", at: minutes(6) },
  { step: "promote", state: "done", at: minutes(7), data: { generation: "20261115T040700Z", nonce: "n1" } },
  { step: "start", state: "started", at: minutes(7) },
  { step: "start", state: "done", at: minutes(9), data: { ready: true } },
  { step: "verify", state: "done", at: minutes(10), data: { verdict: "passed" } },
  { step: "retire", state: "done", at: minutes(10), data: { droplets: ["old-droplet"] } },
];

describe("update status", () => {
  it("shows a deploy run another host wrote, with its state, the next command and the downtime of each step", async () => {
    const h = createUpdateHarness();
    harnesses.push(h);
    await writeRun(h.store, "ci0001", deployRun);
    await writeLock(h.store, "ci0001", "ci-agent", minutes(0));
    const ctx = await h.context({ run: { runId: "laptop", lastSeq: 0 } });
    const report = await updateStatus(ctx, null);
    expect(report.open).toEqual([]);
    expect(report.run).toMatchObject({
      runId: "ci0001",
      command: "update deploy",
      state: "verified",
      hosts: ["ci-agent"],
      cutoverBackup: BACKUP,
      next: "kestrel update accept --env prod --run ci0001",
      versions: { to: { "@michaelthielemann/kestrel": "6.0.0" } },
    });
    const steps = report.run?.report.steps.map((s) => [s.step, s.ms, s.appDown]);
    expect(steps).toEqual([
      ["gate", 0, false],
      ["stage", 120_000, false],
      ["stop", 60_000, true],
      ["cutover-backup", 120_000, true],
      ["migrate", 60_000, true],
      ["promote", 60_000, true],
      ["start", 120_000, true],
      ["verify", 60_000, false],
      ["retire", 0, false],
    ]);
    expect(report.run?.report.downtimeMs).toBe(6 * 60_000);
    const lines = renderStatus(report).join("\n");
    expect(lines).toContain("run ci0001  update deploy  verified");
    expect(lines).toContain("ran on ci-agent");
    expect(lines).toContain("5.8.1 -> 6.0.0");
    expect(lines).toMatch(/deploy cutover-backup +2 min 0 s {2}app down/);
    expect(lines).toContain("downtime 6 min 0 s");
    expect(lines).toContain("next: kestrel update accept --env prod --run ci0001");
  });

  it("lists a run killed after the stop as open with resume next, and names every host its processes ran on", async () => {
    const h = createUpdateHarness();
    harnesses.push(h);
    await writeRun(h.store, "ci0002", [
      ...deployRun.slice(0, 7),
      {
        step: RUN_STEP,
        state: "started",
        at: minutes(30),
        data: { command: "update resume", env: "prod", phase: "resume", process: "lap001" },
      },
    ]);
    await writeLock(h.store, "ci0002", "ci-agent", minutes(0));
    await writeLock(h.store, "lap001", "laptop", minutes(30));
    const ctx = await h.context({ run: { runId: "other", lastSeq: 0 } });
    const report = await updateStatus(ctx, "ci0002");
    expect(report.run).toMatchObject({
      state: "down",
      hosts: ["ci-agent", "laptop"],
      next: "kestrel update resume --env prod --run ci0002",
    });
    expect(report.run?.report.downtimeMs).toBeNull();
    expect(report.open.map((r) => r.runId)).toEqual(["ci0002"]);
    expect(renderStatus(report).join("\n")).toContain("downtime the app is still down");
  });

  it("names update rollback for a run whose rollback command stopped the app and died before its rollback began", async () => {
    const h = createUpdateHarness();
    harnesses.push(h);
    await writeRun(h.store, "ci0003", [
      ...deployRun,
      {
        step: RUN_STEP,
        state: "started",
        at: minutes(40),
        data: { command: "update rollback", env: "prod", phase: "rollback", process: "lap002" },
      },
      { step: "stop", state: "done", at: minutes(41), data: { stoppedAt: minutes(41), wasRunning: true } },
      {
        step: "backup",
        state: "started",
        at: minutes(41),
        data: { backupId: "prod-20261115T044100Z-pre-restore-cd34", kind: "pre-restore", mode: "stopped" },
      },
      {
        step: "backup",
        state: "done",
        at: minutes(43),
        data: { backupId: "prod-20261115T044100Z-pre-restore-cd34", problems: [] },
      },
    ]);
    const ctx = await h.context({ run: { runId: "other", lastSeq: 0 } });
    const report = await updateStatus(ctx, "ci0003");
    expect(report.run).toMatchObject({
      state: "rolling-back",
      next: "kestrel update rollback --env prod --run ci0003",
    });
    expect(report.open.map((r) => r.runId)).toEqual(["ci0003"]);
    expect(renderStatus(report).join("\n")).toContain("next: kestrel update rollback --env prod --run ci0003");
  });

  it("reports no run for an environment without a deploy", async () => {
    const h = createUpdateHarness();
    harnesses.push(h);
    const ctx = await h.context({ run: { runId: "other", lastSeq: 0 } });
    const report = await updateStatus(ctx, null);
    expect(report).toEqual({ env: "prod", run: null, latestAttempt: null, open: [], savedCode: [] });
    expect(renderStatus(report)).toEqual(["prod: no deploy run"]);
  });
});

describe("the next command of a run and update resume", () => {
  const entryOf = (r: UpdateRecord): Entry => ({ step: r.step, state: r.state, at: r.at, data: r.data });
  const failed = (r: UpdateRecord, data: Record<string, unknown> = {}): Entry => ({
    step: r.step,
    state: "failed",
    at: r.at,
    data: { phase: "deploy", error: "socket hang up", ...data },
  });

  async function journals(s: Scenario): Promise<Entry[][]> {
    const deployed = await deployUntil(s, "retire");
    expect(deployed.end).toMatchObject({ last: "retire", failure: null });
    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
    });
    const rolledBack = await rollbackCommand(ctx, run);
    expect(rolledBack.state, rolledBack.message).toBe("rolled-back");
    const records = (await runOf(s, deployed.runId)).records;
    const command = records.findIndex((r) => r.step === RUN_STEP && r.data.command === "update rollback");
    const deploy = records.slice(0, command).map(entryOf);
    const requested = records.slice(command).map(entryOf);
    const automatic = requested.slice(requested.findIndex((e) => e.step === "rollback" && e.state === "started"));
    const verify = deploy.findIndex((e) => e.step === "verify" && e.state === "done");
    const retire = deploy.findIndex((e) => e.step === "retire");
    const accept: Entry = {
      step: "accept",
      state: "done",
      at: (deploy.at(-1)?.at ?? 0) + 1,
      data: { phase: "accept" },
    };
    const out: Entry[][] = [];
    const prefixes = (head: Entry[], tail: Entry[]): void => {
      for (let i = 1; i <= tail.length; i++) out.push([...head, ...tail.slice(0, i)]);
    };
    prefixes([], deploy);
    records.slice(0, command).forEach((r, i) => {
      if (r.phase !== "deploy" || r.step === RUN_STEP || r.step === "backup" || r.state === "failed") return;
      const before = deploy.slice(0, i);
      if (r.step === "stop")
        out.push([...before, failed(r, { appStopped: true })], [...before, failed(r, { appStopped: false })]);
      else out.push([...before, failed(r)]);
    });
    const verdicts: Array<Record<string, unknown>> = [
      { verdict: "failed" },
      { verdict: "unverifiable" },
      { verdict: "failed", held: true },
    ];
    for (const data of verdicts) {
      const verdict: Entry = {
        step: "verify",
        state: "done",
        at: deploy[verify]?.at ?? 0,
        data: { phase: "deploy", ...data },
      };
      out.push([...deploy.slice(0, verify), verdict]);
      if (data.verdict === "failed" && data.held !== true) prefixes([...deploy.slice(0, verify), verdict], automatic);
    }
    out.push([...deploy.slice(0, retire), { step: "retire", state: "started", at: 1, data: { phase: "deploy" } }]);
    out.push([
      ...deploy.slice(0, retire),
      { step: "retire", state: "failed", at: 1, data: { phase: "deploy", error: "socket hang up" } },
    ]);
    out.push([...deploy.slice(0, retire), accept]);
    prefixes(deploy, requested);
    prefixes([...deploy, accept], requested);
    const guardAt = requested.findIndex((e) => e.step === ROLLBACK_GUARD_STEP && e.state === "started");
    const guardStop = requested.findIndex((e, i) => i > guardAt && e.step === "stop" && e.state === "done");
    expect([guardAt, guardStop].every((i) => i > 0)).toBe(true);
    const guardEnd = (state: UpdateRecord["state"], data: Record<string, unknown> = {}): Entry => ({
      step: ROLLBACK_GUARD_STEP,
      state,
      at: (requested[guardStop]?.at ?? 0) + 1,
      data: { phase: "rollback", reason: "stopped", ...data },
    });
    for (const head of [deploy, [...deploy, accept]]) {
      out.push([...head, ...requested.slice(0, guardAt + 1), guardEnd("skipped")]);
      out.push([...head, ...requested.slice(0, guardStop + 1), guardEnd("skipped")]);
      out.push([...head, ...requested.slice(0, guardStop + 1), guardEnd("failed", { appStopped: true })]);
    }
    const failedVerdict: Entry = {
      step: "verify",
      state: "done",
      at: deploy[verify]?.at ?? 0,
      data: { phase: "deploy", verdict: "failed" },
    };
    prefixes([...deploy.slice(0, verify), failedVerdict], requested.slice(guardAt, guardStop + 1));
    out.push([
      ...deploy.slice(0, verify),
      failedVerdict,
      ...requested.slice(guardAt, guardStop + 1),
      guardEnd("skipped"),
    ]);
    return out;
  }

  function guardOf(entries: readonly Entry[]): "open" | "closed" | null {
    const last = entries.map((e) => e.step === ROLLBACK_GUARD_STEP).lastIndexOf(true);
    if (last < 0 || entries.slice(last + 1).some((e) => e.step === "rollback" && e.state === "started")) return null;
    return entries[last]?.state === "skipped" ? "closed" : "open";
  }

  it("names update resume only for a run update resume continues, and a command for every open run", async () => {
    const s = await createScenario({ from: { renders: false } });
    scenarios.push(s);
    const all = await journals(s);
    const seen = new Set<UpdateRunState>();
    let rollbackNamed = 0;
    let guardsOpen = 0;
    let guardsClosed = 0;
    for (const [i, entries] of all.entries()) {
      const runId = `prefix${i}`;
      await writeRun(s.h.store, runId, entries);
      const run = await runOf(s, runId);
      const next = nextCommand(run, "update deploy");
      const action = resumeAction(run);
      const label = `${run.state} after ${entries.map((e) => `${e.step}-${e.state}`).join(", ")}: next ${String(next)}, action ${String(action)}`;
      seen.add(run.state);
      const guard = guardOf(entries);
      if (guard === "open") expect(run.state, label).toBe("rolling-back");
      if (guard === "closed") {
        const opened = entries.findIndex((e) => e.step === ROLLBACK_GUARD_STEP && e.state === "started");
        const withoutGuard = `${runId}-unguarded`;
        await writeRun(s.h.store, withoutGuard, entries.slice(0, opened));
        expect(run.state, label).toBe((await runOf(s, withoutGuard)).state);
        guardsClosed += 1;
      }
      if (guard === "open") guardsOpen += 1;
      if (next?.startsWith("kestrel update resume ") === true) expect(action, label).not.toBeNull();
      if (action === null) expect(next?.startsWith("kestrel update resume ") === true, label).toBe(false);
      if (OPEN_STATES.has(run.state)) expect(next, label).not.toBeNull();
      if (run.state === "rolling-back" && action === null) {
        expect(next, label).toBe(`kestrel update rollback --env prod --run ${runId}`);
        expect(run.cutoverBackup, label).not.toBeNull();
        rollbackNamed += 1;
      }
    }
    expect([...seen].sort()).toEqual([
      "accepted",
      "deploying",
      "down",
      "halted",
      "rolled-back",
      "rolling-back",
      "untouched",
      "verified",
      "verifying",
    ]);
    expect(rollbackNamed).toBeGreaterThan(0);
    expect(guardsOpen).toBeGreaterThan(0);
    expect(guardsClosed).toBeGreaterThan(0);
  });

  it("resumes a rollback whose guard ended before its first step only when the guard recorded the reason", async () => {
    const h = createUpdateHarness();
    harnesses.push(h);
    const guard = (state: UpdateRecord["state"], data: Record<string, unknown> = {}): Entry => ({
      step: ROLLBACK_GUARD_STEP,
      state,
      at: minutes(41),
      data: { phase: "rollback", ...data },
    });
    const command: Entry = {
      step: RUN_STEP,
      state: "started",
      at: minutes(40),
      data: { command: "update rollback", env: "prod", phase: "rollback" },
    };
    for (const [runId, recorded, next] of [
      ["with", { reason: "requested" }, "resume"],
      ["without", {}, "rollback"],
    ] as const) {
      await writeRun(h.store, runId, [
        ...deployRun,
        command,
        guard("started"),
        guard("done", { backupId: BACKUP, ...recorded }),
      ]);
      const run = await readUpdateRun({ backups: h.store, location: LOCATION, poll: h.poll }, runId);
      expect(run.state).toBe("rolling-back");
      expect(nextCommand(run, "update deploy")).toBe(`kestrel update ${next} --env prod --run ${runId}`);
      expect(resumeAction(run)).toBe(next === "resume" ? "rollback" : null);
    }
  });

  it("names update abort for an open run whose previous release update abort began to start, until the deploy went on", async () => {
    const h = createUpdateHarness();
    harnesses.push(h);
    const command = (name: string): Entry => ({
      step: RUN_STEP,
      state: "started",
      at: minutes(8),
      data: { command: `update ${name}`, env: "prod", phase: name },
    });
    const phase = (step: string, name: string): Entry => ({
      step,
      state: "started",
      at: minutes(8),
      data: { phase: name },
    });
    const aborting = [
      ...deployRun.slice(
        0,
        deployRun.findIndex((e) => e.step === "migrate"),
      ),
      command("abort"),
      phase("abort", "abort"),
    ];
    const started = [...aborting, { step: "start", state: "started", at: minutes(8) } satisfies Entry];
    const refused = [...started, command("rollback"), command("resume")];
    const wentOn = [...refused, phase("resume", "resume"), phase("migrate", "deploy")];
    for (const [runId, entries, next] of [
      ["aborting", aborting, "resume"],
      ["started", started, "abort"],
      ["refused", refused, "abort"],
      ["went-on", wentOn, "resume"],
    ] as const) {
      await writeRun(h.store, runId, entries);
      const run = await readUpdateRun({ backups: h.store, location: LOCATION, poll: h.poll }, runId);
      expect(run.state).toBe("down");
      expect(nextCommand(run, "update deploy")).toBe(`kestrel update ${next} --env prod --run ${runId}`);
      expect(resumeAction(run)).toBe(next === "resume" ? "deploy" : null);
    }
    await writeRun(h.store, "ended", [
      ...started,
      { step: "abort", state: "done", at: minutes(9), data: { phase: "abort", promoted: false } },
    ]);
    expect(
      nextCommand(
        await readUpdateRun({ backups: h.store, location: LOCATION, poll: h.poll }, "ended"),
        "update deploy",
      ),
    ).toBeNull();
  });
});
