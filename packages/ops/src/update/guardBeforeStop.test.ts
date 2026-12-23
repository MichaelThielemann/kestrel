import { afterEach, describe, expect, it } from "vitest";
import { listBackups, readManifest } from "../backup.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { Interrupt } from "../interrupt.ts";
import { keys } from "../layout.ts";
import { listGenerations } from "../replica.ts";
import type { ObjectStore } from "../store.ts";
import { abort } from "./abort.ts";
import { resume } from "./resume.ts";
import { rollbackCommand } from "./rollback.ts";
import { continueRun, createScenario, deployUntil, runOf, type Scenario } from "./scenario.fixture.ts";
import { nextCommand } from "./status.ts";
import { UPDATE_EXIT, type UpdateContext, type UpdateOutcome, type UpdateRun, type VerifyResult } from "./types.ts";
import { verifyCommand } from "./verify.ts";

const scenarios: Scenario[] = [];
afterEach(async () => {
  for (const s of scenarios.splice(0)) await s.h.dispose();
});

const NO_FRAMES = new TextEncoder().encode("neither a database nor frames");
const NEW_SNAPSHOT = "take a new snapshot of the running app with replication.snapshot";
const failedVerify = async (): Promise<VerifyResult> => ({ verdict: "failed", checks: [{ name: "ready", ok: false, hard: true, detail: "answers 503" }], ready: { outcome: "not-ready", status: 503 }, ownGeneration: null });

async function newest(s: Scenario): Promise<{ name: string; snapshot: string; segments: string[] }> {
  const found = (await listGenerations(s.h.store, PREFIXES.replica)).at(-1);
  if (found?.snapshot == null) throw new Error("a generation expected");
  return { name: found.name, snapshot: found.snapshot.key, segments: found.segments.map((info) => info.key) };
}

async function writeRow(s: Scenario, id: string, synced = true): Promise<void> {
  const app = s.h.target.app;
  if (app === null) throw new Error("no release runs");
  app.run(`INSERT INTO pages VALUES ('${id}', 'Written by the new release', 'Kept')`);
  if (synced) await app.sync();
}

const stops = (s: Scenario): number => s.h.target.actions.filter((action) => action === "stop").length;

type Command = "update rollback" | "update abort" | "update resume" | "update verify" | "update deploy";

interface Started {
  s: Scenario;
  runId: string;
  begin(answers?: Record<string, string>, change?: (ctx: UpdateContext) => UpdateContext): Promise<UpdateOutcome>;
}

async function started(command: Command): Promise<Started> {
  const s = await createScenario({ from: { renders: false } });
  scenarios.push(s);
  const deployed = await deployUntil(s, "start");
  if (command === "update resume") await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "failed" });
  if (command === "update verify") await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "unverifiable" });
  return {
    s,
    runId: deployed.runId,
    begin: async (answers = {}, change = (ctx) => ctx) => {
      const { ctx, run } = await continueRun(s, deployed.runId, command === "update deploy" || command === "update verify" ? "update resume" : command, { answers: { "unsealed-stop": "accept", ...answers }, yes: false, steps: { verify: failedVerify } });
      const changed = change(ctx);
      const commands: Record<Command, (ctx: UpdateContext, run: UpdateRun) => Promise<UpdateOutcome>> = { "update rollback": rollbackCommand, "update abort": abort, "update resume": resume, "update verify": verifyCommand, "update deploy": resume };
      return commands[command](changed, run);
    },
  };
}

async function expectRunning(s: Scenario, before: number): Promise<void> {
  expect(stops(s)).toBe(before);
  expect((await s.h.target.status()).state).toBe("started");
  expect(s.h.target.release.runtime).toBe("7.0.0");
  const backups = await listBackups({ envName: "prod", backups: s.h.store, location: LOCATION });
  expect(backups.filter((b) => b.kind === "pre-restore")).toEqual([]);
}

const skewed = (ctx: UpdateContext): UpdateContext => ({ ...ctx, clock: () => Date.now() + 60_000 });

async function damageCutover({ s, runId }: Started): Promise<void> {
  s.h.bucket?.tamper(LOCATION + keys.db((await runOf(s, runId)).cutoverBackup ?? ""), NO_FRAMES);
}

async function damageReplica({ s }: Started): Promise<void> {
  s.h.bucket?.tamper((await newest(s)).snapshot, NO_FRAMES);
}

describe("a rollback by hand of a started release", { timeout: 60_000 }, () => {
  for (const command of ["update rollback", "update abort", "update resume"] as const) {
    it(`stops nothing when ${command} meets a damaged cutover database`, async () => {
      const run = await started(command);
      await damageCutover(run);
      const before = stops(run.s);
      const refused = await run.begin({ "rollback-accepted": "prod", "unreadable-current": "accept" });
      expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
      expect(refused.message).toContain("is damaged: it differs from its manifest; nothing was stopped or changed");
      await expectRunning(run.s, before);
    });

    it(`stops nothing when the clock refuses ${command}`, async () => {
      const run = await started(command);
      const before = stops(run.s);
      const refused = await run.begin({ "rollback-accepted": "prod" }, skewed);
      expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
      expect(refused.message).toMatch(/60 s off the store's.*; nothing was stopped or changed/s);
      await expectRunning(run.s, before);
    });

    it(`asks every question of ${command} before the stop when the newest generation cannot be rebuilt, and stops nothing without one of the answers`, async () => {
      const run = await started(command);
      await damageReplica(run);
      const before = stops(run.s);
      const state = (await runOf(run.s, run.runId)).state;
      const unanswered = await run.begin({ "rollback-accepted": "prod" });
      expect(unanswered.exitCode, unanswered.message).toBe(UPDATE_EXIT.refused);
      expect(unanswered.message).toContain('"unreadable-current" needs an answer');
      expect(unanswered.message).toContain("; nothing was stopped or changed");
      expect(run.s.h.output.warn.join("\n")).toContain("the replica of the running app cannot be read: ");
      expect(run.s.h.output.hints.join("\n")).toContain(NEW_SNAPSHOT);
      await expectRunning(run.s, before);

      const unnamed = await run.begin({ "unreadable-current": "accept" });
      expect(unnamed.exitCode, unnamed.message).toBe(UPDATE_EXIT.refused);
      expect(unnamed.message).toContain('"rollback-accepted" needs the environment\'s name');
      expect(unnamed.message).toContain("; nothing was stopped or changed");
      expect(run.s.h.output.info.join("\n")).toContain("what the rollback discards cannot be listed, and neither can the access changes");
      expect(run.s.h.output.info.join("\n")).toContain("every login session ends; everyone signs in again");
      await expectRunning(run.s, before);
      expect((await runOf(run.s, run.runId)).state).toBe(state);

      const asked: string[] = [];
      const rolledBack = await run.begin({}, (ctx) => ({
        ...ctx,
        answers: {
          answers: {},
          yes: false,
          prompt: async (question) => {
            const id = /\(([a-z-]+)\): $/.exec(question)?.[1] ?? "";
            asked.push(`${stops(run.s) - before} ${id}`);
            return id === "rollback-accepted" ? "prod" : "accept";
          },
        },
      }));
      expect(asked).toEqual(["0 unreadable-current", "0 rollback-accepted"]);
      expect(rolledBack.state, rolledBack.message).toBe("rolled-back");
      expect(run.s.h.target.release.runtime).toBe("6.0.0");
      const ctx = { envName: "prod", backups: run.s.h.store, location: LOCATION };
      const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
      expect(safety).toHaveLength(1);
      expect((await readManifest(ctx, safety[0]?.id ?? ""))?.db).toBeNull();
    });
  }

  it("leaves the app running when a signal arrives right before the stop", async () => {
    const run = await started("update rollback");
    const before = stops(run.s);
    const interrupt = new Interrupt(() => undefined);
    const watched = (store: ObjectStore): ObjectStore => ({
      ...store,
      list: async (prefix) => {
        const listed = await store.list(prefix);
        if (prefix.startsWith(PREFIXES.replica)) interrupt.receive("SIGINT");
        return listed;
      },
    });
    const refused = await run.begin({ "rollback-accepted": "prod" }, (ctx) => ({ ...ctx, interrupt, app: watched(ctx.app) }));
    expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
    expect(refused.message).toBe("interrupted by SIGINT; nothing was stopped or changed");
    await expectRunning(run.s, before);
    expect((await runOf(run.s, run.runId)).state).toBe("verifying");
  });

  it("backs up and reports the state rebuilt before the stop when what the app wrote since cannot be read, and says where it ends", async () => {
    const run = await started("update rollback");
    await writeRow(run.s, "early");
    const kept = (await newest(run.s)).segments.length;
    const { target } = run.s.h;
    const stop = target.stop.bind(target);
    target.stop = async () => {
      target.stop = stop;
      await writeRow(run.s, "late", false);
      const stopped = await stop();
      for (const key of (await newest(run.s)).segments.slice(kept)) run.s.h.bucket?.tamper(key, NO_FRAMES);
      return stopped;
    };
    const outcome = await run.begin({ "rollback-accepted": "prod" });
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect(run.s.h.output.warn.join("\n")).toMatch(/the replica could not be read again after the stop, so the loss report and the pre-restore backup hold the state rebuilt before it, which ends at \d{4}-\S+Z; what the app saved after that can be neither listed nor backed up: /);
    expect(run.s.h.output.info.join("\n")).toContain("pages: 1 newer row(s) dropped");
    const ctx = { envName: "prod", backups: run.s.h.store, location: LOCATION };
    const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
    expect((await readManifest(ctx, safety[0]?.id ?? ""))?.db).not.toBeNull();
  });

  it("backs up the database when a replica that was accepted as unreadable can be read once the app stopped", async () => {
    const run = await started("update rollback");
    await writeRow(run.s, "early");
    await writeRow(run.s, "middle");
    const { bucket, target } = run.s.h;
    const lost = (await newest(run.s)).segments[0] ?? "";
    const held = bucket?.objects.get(lost);
    if (held === undefined) throw new Error("a segment expected");
    bucket?.objects.delete(lost);
    const stop = target.stop.bind(target);
    target.stop = async () => {
      target.stop = stop;
      bucket?.objects.set(lost, held);
      return stop();
    };
    const outcome = await run.begin({ "unreadable-current": "accept", "rollback-accepted": "prod" });
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect(run.s.h.output.info.join("\n")).toContain("pages: 2 newer row(s) dropped");
    const ctx = { envName: "prod", backups: run.s.h.store, location: LOCATION };
    const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
    expect((await readManifest(ctx, safety[0]?.id ?? ""))?.db).not.toBeNull();
  });

  it("reads each object of the replica and the cutover database once until the previous release starts", async () => {
    const run = await started("update rollback");
    await run.s.h.target.app?.export();
    await writeRow(run.s, "early");
    const reads = new Map<string, number>();
    const counting = (store: ObjectStore): ObjectStore => ({
      ...store,
      get: (key) => {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return store.get(key);
      },
    });
    const cutover = LOCATION + keys.db((await runOf(run.s, run.runId)).cutoverBackup ?? "");
    const { segments, snapshot } = await newest(run.s);
    const outcome = await run.begin({ "rollback-accepted": "prod" }, (ctx) => ({ ...ctx, app: counting(ctx.app), backups: counting(ctx.backups) }));
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.done);
    expect((await listGenerations(run.s.h.store, PREFIXES.replica)).find((g) => g.snapshot?.key === snapshot)?.segments.map((info) => info.key)).toEqual(segments);
    expect([cutover, snapshot, ...segments].map((key) => reads.get(key))).toEqual([cutover, snapshot, ...segments].map(() => 1));
  });
});

describe("an automatic rollback after a verification that failed", { timeout: 60_000 }, () => {
  for (const command of ["update verify", "update deploy"] as const) {
    const continued = command === "update deploy" ? "a continued deploy" : "a halted run verified again";

    it(`holds ${continued} without a stop when the replica cannot be read, and names a new snapshot, update resume and update rollback in that order`, async () => {
      const run = await started(command);
      await damageReplica(run);
      const before = stops(run.s);
      const held = await run.begin({ "unreadable-current": "accept", "rollback-accepted": "prod" });
      expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
      expect(held.message).toMatch(/^verification failed \(ready: answers 503\), and what the new release wrote since its start could not be read: .+; nothing was rolled back automatically: the release was not stopped and nothing was changed; /s);
      expect(held.message).not.toContain("but the new release wrote");
      const scope = `--env prod --run ${run.runId}`;
      expect(held.message.indexOf(`update resume ${scope}`)).toBeGreaterThan(0);
      expect(held.message.indexOf(`update rollback ${scope}`)).toBeGreaterThan(held.message.indexOf(`update resume ${scope}`));
      expect(held.notes?.hint).toBe(`${NEW_SNAPSHOT}, then run update resume ${scope}`);
      expect(held.message).toMatch(/while the replica cannot be read, it cannot list what is lost, and its safety backup holds no database$/);
      expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).toBe(`kestrel update resume ${scope}`);
      await expectRunning(run.s, before);
    });

    it(`holds ${continued} without a stop when the replica cannot be read and no instance runs, and names only update rollback`, async () => {
      const run = await started(command);
      await damageReplica(run);
      const before = stops(run.s);
      run.s.h.target.instances = 0;
      const held = await run.begin({ "unreadable-current": "accept", "rollback-accepted": "prod" });
      expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
      expect(held.message).toContain("the release was not stopped and nothing was changed");
      expect(held.message).toContain(`update rollback --env prod --run ${run.runId}`);
      expect(held.message).not.toContain("update resume");
      expect(held.notes?.hint ?? "").not.toContain("replication.snapshot");
      expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).toBe(`kestrel update rollback --env prod --run ${run.runId}`);
      await expectRunning(run.s, before);
    });

    it(`stops nothing in ${continued} when the cutover database is damaged or the clock refuses`, async () => {
      const run = await started(command);
      const before = stops(run.s);
      const off = await run.begin({}, skewed);
      expect(off.exitCode, off.message).toBe(UPDATE_EXIT.refused);
      expect(off.message).toMatch(/60 s off the store's.*; nothing was stopped or changed; update resume/s);
      await expectRunning(run.s, before);
      const other = await started(command);
      await damageCutover(other);
      const refused = await other.begin();
      expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
      expect(refused.message).toContain("is damaged: it differs from its manifest; nothing was stopped or changed; update resume");
      await expectRunning(other.s, before);
    });
  }

  it("names what the new release wrote as the cause only when it was read", async () => {
    const run = await started("update verify");
    await writeRow(run.s, "early");
    const before = stops(run.s);
    const held = await run.begin();
    expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(held.message).toContain("verification failed (ready: answers 503), but the new release wrote since its start; nothing was rolled back automatically: the release was not stopped and nothing was changed; update rollback");
    expect(held.message).not.toContain("could not be read");
    await expectRunning(run.s, before);
  });

  it("names no new snapshot when the promoted generation is what cannot be read", async () => {
    const run = await started("update verify");
    const promoted = (await runOf(run.s, run.runId)).promoted?.generation ?? "";
    run.s.h.bucket?.tamper(`${PREFIXES.replica}gen/${promoted}/snapshot.db`, NO_FRAMES);
    const before = stops(run.s);
    const held = await run.begin();
    expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(held.message).toContain("what the new release wrote since its start could not be read: ");
    expect(held.message).not.toContain("update resume");
    expect(held.notes?.hint ?? "").not.toContain("replication.snapshot");
    await expectRunning(run.s, before);
  });
});
