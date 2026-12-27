import { afterEach, describe, expect, it } from "vitest";
import { listBackups, readManifest } from "../backup.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { Interrupt } from "../interrupt.ts";
import { jsonBytes, keys } from "../layout.ts";
import { passTime, useVirtualTime, type UpdateHarnessOptions } from "./harness.fixture.ts";
import { ROLLBACK_GUARD_STEP } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { listGenerations } from "../replica.ts";
import type { ObjectStore } from "../store.ts";
import { abort } from "./abort.ts";
import { accept } from "./accept.ts";
import { resume } from "./resume.ts";
import { rollbackCommand } from "./rollback.ts";
import { continueRun, createScenario, deployUntil, runOf, type Scenario } from "./scenario.fixture.ts";
import { nextCommand } from "./status.ts";
import {
  UPDATE_EXIT,
  type UpdateContext,
  type UpdateOutcome,
  type UpdateRecord,
  type UpdateRun,
  type VerifyResult,
} from "./types.ts";
import { verifyCommand } from "./verify.ts";

useVirtualTime();

const scenarios: Scenario[] = [];
afterEach(async () => {
  for (const s of scenarios.splice(0)) await s.h.dispose();
});

const NO_FRAMES = new TextEncoder().encode("neither a database nor frames");
const NEW_SNAPSHOT = "take a new snapshot of the running app with replication.snapshot";
const failedVerify = async (): Promise<VerifyResult> => ({
  verdict: "failed",
  checks: [{ name: "ready", ok: false, hard: true, detail: "answers 503" }],
  ready: { outcome: "not-ready", status: 503 },
  ownGeneration: null,
});

async function newest(s: Scenario): Promise<{ name: string; snapshot: string; segments: string[] }> {
  const found = (await listGenerations(s.h.store, PREFIXES.replica)).at(-1);
  if (found?.snapshot == null) throw new Error("a generation expected");
  return { name: found.name, snapshot: found.snapshot.key, segments: found.segments.map((info) => info.key) };
}

const safety = async (s: Scenario): Promise<string[]> =>
  (await listBackups({ envName: "prod", backups: s.h.store, location: LOCATION }))
    .filter((b) => b.kind === "pre-restore")
    .map((b) => b.id);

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

async function started(command: Command, options: UpdateHarnessOptions = {}): Promise<Started> {
  const s = await createScenario({ from: { renders: false }, update: { syncWindowSeconds: 30 }, ...options });
  scenarios.push(s);
  const deployed = await deployUntil(s, "start");
  if (command === "update resume")
    await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "failed" });
  if (command === "update verify")
    await deployed.ctx.journal.record("verify", "done", { phase: "deploy", verdict: "unverifiable" });
  return {
    s,
    runId: deployed.runId,
    begin: async (answers = {}, change = (ctx) => ctx) => {
      const { ctx, run } = await continueRun(
        s,
        deployed.runId,
        command === "update deploy" || command === "update verify" ? "update resume" : command,
        { answers: { "unsealed-stop": "accept", ...answers }, yes: false, steps: { verify: failedVerify } },
      );
      const changed = change(ctx);
      const commands: Record<Command, (ctx: UpdateContext, run: UpdateRun) => Promise<UpdateOutcome>> = {
        "update rollback": rollbackCommand,
        "update abort": abort,
        "update resume": resume,
        "update verify": verifyCommand,
        "update deploy": resume,
      };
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

const failing = (ctx: UpdateContext): UpdateContext => ({
  ...ctx,
  steps: { ...ctx.steps, rollback: async () => Promise.reject(new Error("the store answered 500")) },
});
const skewed = (ctx: UpdateContext): UpdateContext => ({ ...ctx, clock: () => Date.now() + 60_000 });

function writesAtStop(s: Scenario, id: string): void {
  const { target } = s.h;
  const stop = target.stop.bind(target);
  target.stop = async () => {
    target.stop = stop;
    await writeRow(s, id, false);
    return stop();
  };
}

async function damageCutover({ s, runId }: Started): Promise<void> {
  s.h.bucket?.tamper(LOCATION + keys.db((await runOf(s, runId)).cutoverBackup ?? ""), NO_FRAMES);
}

const parts: Record<
  string,
  (run: Started) => Promise<{ key: string; change: (run: Started, key: string) => void; problem: RegExp }>
> = {
  "no list of the originals": async (run) => ({
    key: LOCATION + keys.blobs((await runOf(run.s, run.runId)).cutoverBackup ?? ""),
    change: (r, key) => void r.s.h.bucket?.objects.delete(key),
    problem: /blobs\.jsonl of the cutover backup \S+ is missing/,
  }),
  "a damaged list of the originals": async (run) => ({
    key: LOCATION + keys.blobs((await runOf(run.s, run.runId)).cutoverBackup ?? ""),
    change: (r, key) => r.s.h.bucket?.tamper(key, NO_FRAMES),
    problem: /blobs\.jsonl of the cutover backup \S+ is damaged: /,
  }),
  "a shorter list of the delivery keys": async (run) => ({
    key: LOCATION + keys.site((await runOf(run.s, run.runId)).cutoverBackup ?? ""),
    change: (r, key) => r.s.h.bucket?.tamper(key, new Uint8Array()),
    problem: /site\.jsonl of the cutover backup \S+ is damaged: /,
  }),
  "no list of the derived keys": async (run) => ({
    key: LOCATION + keys.derived((await runOf(run.s, run.runId)).cutoverBackup ?? ""),
    change: (r, key) => void r.s.h.bucket?.objects.delete(key),
    problem: /derived\.jsonl of the cutover backup \S+ is missing/,
  }),
  "no list of the other stored files": async (run) => ({
    key: LOCATION + keys.stored((await runOf(run.s, run.runId)).cutoverBackup ?? ""),
    change: (r, key) => void r.s.h.bucket?.objects.delete(key),
    problem: /stored\.jsonl of the cutover backup \S+ is missing/,
  }),
  "a damaged recorded configuration": async (run) => ({
    key: LOCATION + updateKeys.configuration("prod", run.runId),
    change: (r, key) => r.s.h.bucket?.tamper(key, NO_FRAMES),
    problem: /the recorded configuration of run \S+ cannot be read: it is no valid JSON/,
  }),
};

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

    for (const [what, part] of Object.entries(parts)) {
      it(`stops nothing when ${command} meets ${what} in the cutover backup, and names the object to bring back`, async () => {
        const run = await started(command);
        const { key, change, problem } = await part(run);
        change(run, key);
        const before = stops(run.s);
        const { state } = await runOf(run.s, run.runId);
        const refused = await run.begin({ "rollback-accepted": "prod" });
        expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
        expect(refused.message).toMatch(problem);
        expect(refused.message).toContain("; nothing was stopped or changed");
        expect(refused.notes?.hint).toContain(`bring the object ${key} back`);
        expect((await runOf(run.s, run.runId)).state).toBe(state);
        await expectRunning(run.s, before);
      });
    }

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
      expect(run.s.h.output.info.join("\n")).toContain(
        "what the rollback discards cannot be listed, and neither can the access changes",
      );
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
    const refused = await run.begin({ "rollback-accepted": "prod" }, (ctx) => ({
      ...ctx,
      interrupt,
      app: watched(ctx.app),
    }));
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
    expect(run.s.h.output.warn.join("\n")).toMatch(
      /the replica could not be read again after the stop, so the loss report and the pre-restore backup hold the state rebuilt before it, which ends at \d{4}-\S+Z; what the app saved after that can be neither listed nor backed up: /,
    );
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

  it("goes on with the state rebuilt before the stop when the seal cannot be read after it", async () => {
    const run = await started("update rollback");
    await writeRow(run.s, "early");
    const { bucket, target } = run.s.h;
    const stop = target.stop.bind(target);
    target.stop = async () => {
      target.stop = stop;
      const stopped = await stop();
      bucket?.tamper(`${PREFIXES.replica}gen/${(await newest(run.s)).name}/sealed.json`, NO_FRAMES);
      return stopped;
    };
    const outcome = await run.begin({ "rollback-accepted": "prod" });
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    const ctx = { envName: "prod", backups: run.s.h.store, location: LOCATION };
    const [backup = ""] = await safety(run.s);
    expect((await readManifest(ctx, backup))?.db).not.toBeNull();
    expect(outcome.message).toMatch(
      new RegExp(
        `; the pre-restore backup ${backup} holds what the replica shows up to \\d{4}-\\S+Z; the replica could not be read again after the stop, so what the release saved after that is not known and in no backup$`,
      ),
    );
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
    const outcome = await run.begin({ "rollback-accepted": "prod" }, (ctx) => ({
      ...ctx,
      app: counting(ctx.app),
      backups: counting(ctx.backups),
    }));
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.done);
    expect(
      (await listGenerations(run.s.h.store, PREFIXES.replica))
        .find((g) => g.snapshot?.key === snapshot)
        ?.segments.map((info) => info.key),
    ).toEqual(segments);
    expect([cutover, snapshot, ...segments].map((key) => reads.get(key))).toEqual(
      [cutover, snapshot, ...segments].map(() => 1),
    );
  });
});

describe("update resume of a rollback that ended before it stopped the release", { timeout: 60_000 }, () => {
  async function ended(): Promise<Started> {
    const run = await started("update resume");
    const key = LOCATION + keys.db((await runOf(run.s, run.runId)).cutoverBackup ?? "");
    const sound = run.s.h.bucket?.objects.get(key);
    if (sound === undefined) throw new Error("a cutover database expected");
    await damageCutover(run);
    const { ctx, run: read } = await continueRun(run.s, run.runId, "update resume");
    await expect(ctx.steps.rollback(ctx, read, { kind: "automatic", failure: "verification failed" })).rejects.toThrow(
      "is damaged",
    );
    expect((await run.s.h.target.status()).state).toBe("started");
    run.s.h.bucket?.objects.set(key, sound);
    return run;
  }

  it("asks before it discards what the running release wrote meanwhile, and keeps it without the answer", async () => {
    const run = await ended();
    await writeRow(run.s, "meanwhile");
    const refused = await run.begin();
    expect(refused, refused.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect(refused.message).toContain('"rollback-accepted" needs the environment\'s name');
    expect(run.s.h.output.info.join("\n")).toContain("pages: 1 newer row(s) dropped");
    expect((await run.s.h.target.status()).state).toBe("started");
    expect(JSON.stringify(run.s.h.target.app?.rows("pages"))).toContain("meanwhile");

    const outcome = await run.begin({ "rollback-accepted": "prod" });
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(run.s.h.target.release.runtime).toBe("6.0.0");
    const safety = (await listBackups({ envName: "prod", backups: run.s.h.store, location: LOCATION })).filter(
      (b) => b.kind === "pre-restore",
    );
    expect(safety).toHaveLength(1);
  });

  it("rolls back without a question, and with a backup, when the release wrote nothing", async () => {
    const run = await ended();
    const outcome = await run.begin();
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    const safety = (await listBackups({ envName: "prod", backups: run.s.h.store, location: LOCATION })).filter(
      (b) => b.kind === "pre-restore",
    );
    expect(safety).toHaveLength(1);
  });

  it("treats an app whose state cannot be read as running", async () => {
    const run = await ended();
    const before = stops(run.s);
    const { target } = run.s.h;
    const status = target.status.bind(target);
    target.status = async () => {
      throw new Error("the platform answered 502");
    };
    const refused = await run.begin();
    target.status = status;
    expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
    expect(refused.message).toMatch(/the platform answered 502.*; nothing was stopped or changed/);
    expect(stops(run.s)).toBe(before);
  });
});

const PAGE_AND_SESSIONS = "login sessions and pages (1 added)";
const ONLY_SESSIONS = "nothing but login sessions";
const unknownSince = (backup: string | undefined, until: string): string =>
  `the pre-restore backup ${backup} holds what the replica shows up to ${until}; the stop left no seal, so what the release saved after that is not known and in no backup`;

describe("a rollback by hand of a release whose replica is not current", { timeout: 60_000 }, () => {
  const COMMANDS = ["update rollback", "update abort", "update resume"] as const;
  const STALE = [
    [
      "never synced",
      0,
      /the running release has not acknowledged generation \S+ yet, so the replica shows nothing of what it saved/,
    ],
    [
      "synced once and then stood still",
      1,
      /the last complete sync of the running release that the replica shows is from \d{4}-\S+Z, more than 1 s ago \(update\.syncWindowSeconds\)/,
    ],
  ] as const;

  async function stale(command: Command, syncs: number): Promise<Started> {
    const run = await started(command, { to: { syncs, seals: false }, update: { syncWindowSeconds: 1 } });
    await writeRow(run.s, "unsynced");
    await passTime(1200);
    return run;
  }

  const shownUntil = async (s: Scenario): Promise<string> =>
    new Date((await listGenerations(s.h.store, PREFIXES.replica)).at(-1)?.lastFrameAt ?? 0).toISOString();

  for (const command of COMMANDS) {
    for (const [what, syncs, cause] of STALE) {
      it(`asks before the stop when ${command} meets a release that ${what} and leaves no seal, and keeps the page without an answer`, async () => {
        const run = await stale(command, syncs);
        const before = stops(run.s);
        const { state } = await runOf(run.s, run.runId);
        const began = Date.now();
        const refused = await run.begin({ "rollback-accepted": "prod" });
        expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
        expect(Date.now() - began).toBeLessThan(500);
        expect(refused.message).toContain('"stale-replica" needs an answer');
        expect(refused.message).toMatch(cause);
        expect(refused.message).toContain("; nothing was stopped or changed");
        expect(refused.notes?.hint).toContain("replication.snapshot");
        expect((await runOf(run.s, run.runId)).state).toBe(state);
        await expectRunning(run.s, before);
        expect(JSON.stringify(run.s.h.target.app?.rows("pages"))).toContain("unsynced");
      });
    }

    for (const [what, syncs] of STALE) {
      it(`says since when nothing is known once ${command} went back over a release that ${what} and left no seal`, async () => {
        const run = await stale(command, syncs);
        const until = await shownUntil(run.s);
        const outcome = await run.begin({ "stale-replica": "accept" });
        expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
        expect(run.s.h.target.release.runtime).toBe("6.0.0");
        const [backup, ...others] = await safety(run.s);
        expect(others).toEqual([]);
        expect(
          outcome.message.endsWith(
            `; of what the replica shows up to ${until} it discarded nothing but login sessions, and the pre-restore backup ${backup} holds that state; the stop left no seal, so what the release saved after that is not known and in no backup`,
          ),
          outcome.message,
        ).toBe(true);
      });
    }

    it(`says so too when ${command} asked before it discarded a page that the replica shows`, async () => {
      const run = await started(command, { to: { seals: false }, update: { syncWindowSeconds: 1 } });
      await writeRow(run.s, "synced");
      const { app } = run.s.h.target;
      if (app === null) throw new Error("no release runs");
      app.options.syncs = 0;
      await writeRow(run.s, "unsynced");
      await passTime(1200);
      const until = await shownUntil(run.s);
      const outcome = await run.begin({ "stale-replica": "accept", "rollback-accepted": "prod" });
      expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
      const [backup] = await safety(run.s);
      expect(
        outcome.message.endsWith(
          `; the pre-restore backup ${backup} holds what the replica shows up to ${until}; the stop left no seal, so what the release saved after that is not known and in no backup`,
        ),
        outcome.message,
      ).toBe(true);
    });

    it(`names the backup and the unknown part, and nothing as discarded, when the rollback of ${command} fails before it changed the store`, async () => {
      const run = await stale(command, 1);
      const until = await shownUntil(run.s);
      const outcome = await run.begin({ "stale-replica": "accept" }, failing);
      expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
      expect(outcome.message).toContain("the store answered 500");
      expect(outcome.message).toMatch(/runs it again; the pre-restore backup /);
      expect(outcome.message.endsWith(`; ${unknownSince((await safety(run.s))[0], until)}`), outcome.message).toBe(
        true,
      );
      expect(outcome.message).not.toContain("discarded");
    });

    it(`names only the backup when the rollback of ${command} fails after a stop that left a seal`, async () => {
      const run = await started(command);
      const outcome = await run.begin({}, failing);
      expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
      expect(
        outcome.message.endsWith(
          `runs it again; the pre-restore backup ${(await safety(run.s))[0]} holds the stopped state`,
        ),
        outcome.message,
      ).toBe(true);
      expect(outcome.message).not.toContain("discarded");
    });
  }

  it("names no unknown part when the stop left a seal after all", async () => {
    const run = await started("update rollback", { to: { syncs: 1 }, update: { syncWindowSeconds: 1 } });
    await passTime(1200);
    const outcome = await run.begin({ "stale-replica": "accept" });
    expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
    expect(outcome.message).toContain(
      `; it discarded nothing but login sessions, and the pre-restore backup ${(await safety(run.s))[0]} holds the stopped state`,
    );
    expect(outcome.message).not.toContain("not known");
  });

  it("asks nothing about the replica once the running app has synced again", async () => {
    const run = await stale("update rollback", 1);
    const { app } = run.s.h.target;
    if (app === null) throw new Error("no release runs");
    app.options.syncs = Number.POSITIVE_INFINITY;
    await app.sync();
    const refused = await run.begin();
    expect(refused.message).toContain('"rollback-accepted" needs the environment\'s name');
    expect(refused.message).not.toContain("stale-replica");
    expect(run.s.h.output.info.join("\n")).toMatch(/pages: 1 newer row\(s\) dropped/);
  });

  it("asks before the stop of an accepted release, which has nothing to acknowledge", async () => {
    const run = await started("update verify", { update: { syncWindowSeconds: 1 } });
    const passed = async (): Promise<VerifyResult> => ({
      verdict: "passed",
      checks: [],
      ready: { outcome: "ready", status: 200 },
      ownGeneration: null,
    });
    const verified = await continueRun(run.s, run.runId, "update resume", { steps: { verify: passed } });
    await resume(verified.ctx, verified.run);
    const last = await continueRun(run.s, run.runId, "update accept");
    expect(await accept(last.ctx, last.run)).toMatchObject({ state: "accepted" });
    const promoted = (await runOf(run.s, run.runId)).promoted?.generation ?? "";
    run.s.h.bucket?.objects.delete(`${PREFIXES.replica}gen/${promoted}/applied.json`);
    await passTime(1200);
    const before = stops(run.s);
    const back = await continueRun(run.s, run.runId, "update rollback", { answers: { "rollback-accepted": "prod" } });
    const refused = await rollbackCommand(back.ctx, back.run);
    expect(refused.message).toMatch(
      /"stale-replica" needs an answer.*the last complete sync of the running release that the replica shows is from /s,
    );
    await expectRunning(run.s, before);
  });
});

describe("update resume of a rollback that ended after it stopped the release", { timeout: 60_000 }, () => {
  async function broken(
    step: "stop" | "re-promote" | "restore-originals",
    options: { to?: UpdateHarnessOptions["to"]; killed?: boolean; page?: string } = {},
  ): Promise<Started> {
    const run = await started("update rollback", options.to === undefined ? {} : { to: options.to });
    if (options.page !== undefined) await writeRow(run.s, options.page);
    const { ctx, run: read } = await continueRun(run.s, run.runId, "update rollback", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
    });
    const record = ctx.journal.record.bind(ctx.journal);
    let killed = false;
    ctx.journal.record = async (name, state, data) => {
      if (killed || (name === step && state === (step === "stop" ? "skipped" : "done"))) {
        killed = options.killed === true;
        throw new Error("the store answered 500");
      }
      return record(name, state, data);
    };
    const ended = await rollbackCommand(ctx, read);
    expect(ended, ended.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect((await run.s.h.target.status()).state).toBe("stopped");
    return {
      ...run,
      begin: async (answers = {}) => {
        const next = await continueRun(run.s, run.runId, "update resume", {
          answers: { "unsealed-stop": "accept", ...answers },
          yes: false,
        });
        return resume(next.ctx, next.run);
      },
    };
  }

  async function rollBackOnceMore(
    { s, runId }: Started,
    answers: Record<string, string>,
    change = (ctx: UpdateContext) => ctx,
  ): Promise<UpdateOutcome> {
    const next = await continueRun(s, runId, "update rollback", { answers, yes: false });
    return rollbackCommand(change(next.ctx), next.run);
  }

  const heldBefore = (backup: string | undefined, discarded: string): string =>
    `of the state at the stop of an earlier attempt it discarded ${discarded}, and the pre-restore backup ${backup} holds that state`;
  const heldNow = (backup: string | undefined, discarded: string): string =>
    `of the stopped state it discarded ${discarded}, and the pre-restore backup ${backup} holds that state`;
  const placedAgain = async ({ s }: Started): Promise<string> =>
    new Date((await listGenerations(s.h.store, PREFIXES.replica)).at(-1)?.lastFrameAt ?? 0).toISOString();
  const placedNow = (backup: string | undefined, until: string): string =>
    `of what the replica shows up to ${until} it discarded nothing but login sessions, and the pre-restore backup ${backup} holds that state; the stop left no seal, so what the release saved after that is not known and in no backup`;

  it("names the backup with the discarded page, and takes no other, when another update rollback was refused in between", async () => {
    const run = await broken("re-promote", { page: "during" });
    const backups = await safety(run.s);
    const refused = await rollBackOnceMore(run, {});
    expect(refused, refused.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect(refused.message).toContain("needs an answer");
    const outcome = await run.begin();
    expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
    expect(await safety(run.s)).toEqual(backups);
    expect(
      outcome.message.endsWith(
        `; it discarded ${PAGE_AND_SESSIONS}, and the pre-restore backup ${backups[0]} holds the stopped state`,
      ),
      outcome.message,
    ).toBe(true);
  });

  it("names the backup with the discarded page, and takes no other, when another update rollback was killed in between", async () => {
    const run = await broken("re-promote", { page: "during" });
    const backups = await safety(run.s);
    await rollBackOnceMore(run, { "unsealed-stop": "accept" }, (ctx) => {
      const record = ctx.journal.record.bind(ctx.journal);
      ctx.journal.record = async (name, state, data) =>
        name === ROLLBACK_GUARD_STEP && state !== "started"
          ? Promise.reject(new Error("the process was killed"))
          : record(name, state, data);
      ctx.steps = { ...ctx.steps, waitForSeal: async () => Promise.reject(new Error("the process was killed")) };
      return ctx;
    });
    expect((await runOf(run.s, run.runId)).records.filter((r) => r.step === ROLLBACK_GUARD_STEP).at(-1)?.state).toBe(
      "started",
    );
    const outcome = await run.begin();
    expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
    expect(await safety(run.s)).toEqual(backups);
    expect(
      outcome.message.endsWith(
        `; it discarded ${PAGE_AND_SESSIONS}, and the pre-restore backup ${backups[0]} holds the stopped state`,
      ),
      outcome.message,
    ).toBe(true);
  });

  it("asks unsealed-stop each time when an app started by hand shipped nothing, so that only the seal of the first stop shows", async () => {
    const run = await broken("stop");
    const { target } = run.s.h;
    Object.assign(target.release, { syncs: 0, seals: false });
    await target.start();
    await writeRow(run.s, "unsynced", false);
    const refused = await rollBackOnceMore(run, {});
    expect(refused.message).toContain('"unsealed-stop" needs an answer');
    expect(refused.message).toContain("the app was started again");
    await writeRow(run.s, "unsynced-again", false);
    const start = target.start.bind(target);
    target.start = () => Promise.reject(new Error("the platform answered 500"));
    const down = await rollBackOnceMore(run, {});
    expect(down.message).toContain('"unsealed-stop" needs an answer');
    expect(down.message).toContain("the app may be down");
    target.start = start;
    Object.assign(target.release, { syncs: Number.POSITIVE_INFINITY, seals: true });
    expect((await rollBackOnceMore(run, {})).message).toContain('"unsealed-stop" needs an answer');
    const outcome = await rollBackOnceMore(run, { "unsealed-stop": "accept" });
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect(outcome.message).toContain(
      "; the stop left no seal, so what the release saved after that is not known and in no backup",
    );
  });

  for (const [end, change] of [
    ["was refused and could not start the app again", (ctx: UpdateContext) => ctx],
    [
      "was killed after its stop",
      (ctx: UpdateContext) => {
        const record = ctx.journal.record.bind(ctx.journal);
        ctx.journal.record = async (name, state, data) =>
          name === ROLLBACK_GUARD_STEP && state !== "started"
            ? Promise.reject(new Error("the process was killed"))
            : record(name, state, data);
        return ctx;
      },
    ],
  ] as const) {
    it(`asks update resume about an app started by hand on the placed cutover state, when another update rollback ${end}`, async () => {
      const run = await broken("re-promote");
      const backups = await safety(run.s);
      const { target } = run.s.h;
      Object.assign(target.release, { syncs: 0, seals: false });
      await target.start();
      await writeRow(run.s, "unsynced", false);
      const start = target.start.bind(target);
      target.start = () => Promise.reject(new Error("the platform answered 500"));
      const down = await rollBackOnceMore(run, {}, change);
      expect(down.message).toContain('"unsealed-stop" needs an answer');
      expect(down.message).toContain("the app may be down");
      target.start = start;
      Object.assign(target.release, { syncs: Number.POSITIVE_INFINITY, seals: true });
      const next = await continueRun(run.s, run.runId, "update resume", { answers: {}, yes: false });
      const asked = await resume(next.ctx, next.run);
      expect(asked, asked.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
      expect(asked.message).toContain('"unsealed-stop" needs an answer');
      expect(await safety(run.s)).toEqual(backups);
    });
  }

  for (const [end, dies] of [
    ["and broke after its stop", "re-promote"],
    ["and was killed inside its stop", "stop"],
  ] as const)
    it(`asks update resume about an app that the rollback itself found running after its guard, ${end}`, async () => {
      const run = await broken("re-promote");
      const { target } = run.s.h;
      await rollBackOnceMore(run, { "unsealed-stop": "accept" }, (ctx) => {
        const { steps } = ctx;
        ctx.steps = {
          ...steps,
          rollback: async (...input) => {
            const { release } = target;
            Object.assign(release, { syncs: 0, seals: false });
            await target.start();
            await writeRow(run.s, "unsynced", false);
            const record = ctx.journal.record.bind(ctx.journal);
            let dead = false;
            ctx.journal.record = async (name, state, data) => {
              dead ||= name === dies && (dies !== "stop" || state === "done");
              return dead ? Promise.reject(new Error("the process was killed")) : record(name, state, data);
            };
            const start = target.start.bind(target);
            target.start = () => Promise.reject(new Error("the process was killed"));
            return steps
              .rollback(...input)
              .finally(() => {
                target.start = start;
              })
              .finally(() => Object.assign(release, { syncs: Number.POSITIVE_INFINITY, seals: true }));
          },
        };
        return ctx;
      });
      const next = await continueRun(run.s, run.runId, "update resume", { answers: {}, yes: false });
      const asked = await resume(next.ctx, next.run);
      expect(asked, asked.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
      expect(asked.message).toContain('"unsealed-stop" needs an answer');
    });

  it("names the backup of a first attempt whose journal holds no rollback-guard step", async () => {
    const run = await broken("re-promote", { page: "during" });
    const { records } = await runOf(run.s, run.runId);
    const key = (r: UpdateRecord): string => LOCATION + keys.journal(run.runId, r.seq, r.step, r.state);
    for (const r of records) await run.s.h.store.delete(key(r));
    const kept = records
      .filter((r) => r.step !== ROLLBACK_GUARD_STEP)
      .map((r, i) => ({ ...r, runId: run.runId, seq: i + 1 }));
    for (const r of kept) await run.s.h.store.put(key(r), jsonBytes(r));
    const [first] = await safety(run.s);
    const outcome = await run.begin();
    expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
    const second = (await safety(run.s)).find((id) => id !== first);
    expect(outcome.message).toContain(`; the pre-restore backup of an earlier attempt is ${first}; of `);
    expect(outcome.message).toContain(`the pre-restore backup ${second} holds that state`);
  });

  it("asks nothing about the cutover state an earlier attempt placed, and names the backup of every attempt, when another update rollback finishes itself", async () => {
    const run = await broken("re-promote", { page: "during" });
    const until = await placedAgain(run);
    const outcome = await rollBackOnceMore(run, { "unsealed-stop": "accept" });
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    const [first, second, ...others] = (await safety(run.s)).sort();
    expect(others).toEqual([]);
    expect(
      outcome.message.endsWith(`; ${heldBefore(first, PAGE_AND_SESSIONS)}; ${placedNow(second, until)}`),
      outcome.message,
    ).toBe(true);
  });

  it("names the backup of every attempt, and nothing as discarded, when another update rollback does not finish either", async () => {
    const run = await broken("re-promote", { page: "during" });
    const until = await placedAgain(run);
    const outcome = await rollBackOnceMore(run, { "unsealed-stop": "accept" }, failing);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    const [first, second] = (await safety(run.s)).sort();
    expect(
      outcome.message.endsWith(
        `; the pre-restore backup ${first} of an earlier attempt holds the state at its stop; ${unknownSince(second, until)}`,
      ),
      outcome.message,
    ).toBe(true);
    const finished = await run.begin();
    expect(finished, finished.message).toMatchObject({ state: "rolled-back" });
    expect(
      finished.message.endsWith(`; ${heldBefore(first, PAGE_AND_SESSIONS)}; ${placedNow(second, until)}`),
      finished.message,
    ).toBe(true);
  });

  it("says up to when the backup of an earlier attempt goes whose stop left no seal", async () => {
    const run = await broken("re-promote", { to: { seals: false }, page: "during" });
    const guard = (await runOf(run.s, run.runId)).records.filter((r) => r.step === ROLLBACK_GUARD_STEP).at(-1);
    const stopped = (await listGenerations(run.s.h.store, PREFIXES.replica)).find(
      (g) => g.name === guard?.data.generation,
    );
    const until = new Date(stopped?.lastFrameAt ?? 0).toISOString();
    const answers = { "unsealed-stop": "accept" };
    const unfinished = await rollBackOnceMore(run, answers, failing);
    const [first] = (await safety(run.s)).sort();
    expect(unfinished.message).toContain(
      `; the pre-restore backup ${first} of an earlier attempt holds what the replica showed up to ${until}; that stop left no seal, so this backup lacks what the release saved between that time and the stop; the pre-restore backup `,
    );
    const outcome = await rollBackOnceMore(run, answers);
    expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
    expect(outcome.message).toContain(
      `; of what the replica showed up to ${until}, before the stop of an earlier attempt, it discarded ${PAGE_AND_SESSIONS}, and the pre-restore backup ${first} holds that state; that stop left no seal, so this backup lacks what the release saved between that time and the stop; of `,
    );
  });

  for (const step of ["re-promote", "restore-originals"] as const) {
    it(`asks about what the app saved after a start by hand and a stop by hand, and backs it up, when the rollback ended at ${step}`, async () => {
      const run = await broken(step);
      const backups = await safety(run.s);
      await run.s.h.target.start();
      await writeRow(run.s, "by-hand");
      await run.s.h.target.stop();
      const refused = await run.begin();
      expect(refused, refused.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
      expect(refused.message).toContain('"rollback-accepted" needs the environment\'s name');
      expect(run.s.h.output.info.join("\n")).toMatch(/pages: 1 newer row\(s\) dropped/);
      expect(await safety(run.s)).toEqual(backups);

      const outcome = await run.begin({ "rollback-accepted": "prod" });
      expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
      expect(run.s.h.target.release.runtime).toBe("6.0.0");
      const added = (await safety(run.s)).filter((id) => !backups.includes(id));
      expect(added).toHaveLength(1);
      const data = await run.s.h.store.get(LOCATION + keys.db(added[0] ?? ""));
      expect(Buffer.from(data ?? new Uint8Array()).toString("latin1")).toContain("by-hand");
      expect(
        outcome.message.endsWith(`; ${heldBefore(backups[0], ONLY_SESSIONS)}; ${heldNow(added[0], PAGE_AND_SESSIONS)}`),
        outcome.message,
      ).toBe(true);
    });

    it(`goes on without a question when nothing started since the rollback ended at ${step}`, async () => {
      const run = await broken(step);
      const backups = await safety(run.s);
      const outcome = await run.begin();
      expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
      expect(await safety(run.s)).toEqual(backups);
      expect(outcome.message).toMatch(
        new RegExp(
          `the previous release runs on generation \\S+; it discarded nothing but login sessions, and the pre-restore backup ${backups[0]} holds the stopped state$`,
        ),
      );
    });
  }

  for (const [how, killed] of [
    ["failed", false],
    ["was killed", true],
  ] as const) {
    it(`says since when nothing is known at the end of a rollback whose first process ${how} after a stop without a seal`, async () => {
      const run = await broken("re-promote", { to: { seals: false }, killed });
      const guard = (await runOf(run.s, run.runId)).records.filter((r) => r.step === ROLLBACK_GUARD_STEP).at(-1);
      const stopped = (await listGenerations(run.s.h.store, PREFIXES.replica)).find(
        (g) => g.name === guard?.data.generation,
      );
      const backups = await safety(run.s);
      const outcome = await run.begin();
      expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
      expect(await safety(run.s)).toEqual(backups);
      expect(
        outcome.message.endsWith(
          `; of what the replica shows up to ${new Date(stopped?.lastFrameAt ?? 0).toISOString()} it discarded nothing but login sessions, and the pre-restore backup ${backups[0]} holds that state; the stop left no seal, so what the release saved after that is not known and in no backup`,
        ),
        outcome.message,
      ).toBe(true);
    });
  }

  it("says that the backup holds no database at the end of a rollback over a replica that could not be read", async () => {
    const run = await started("update rollback");
    await damageReplica(run);
    const failed = await run.begin({ "unreadable-current": "accept", "rollback-accepted": "prod" }, (ctx) => {
      const record = ctx.journal.record.bind(ctx.journal);
      ctx.journal.record = async (name, state, data) =>
        name === "re-promote" && state === "done"
          ? Promise.reject(new Error("the store answered 500"))
          : record(name, state, data);
      return ctx;
    });
    const end = `; the pre-restore backup ${(await safety(run.s))[0]} holds the originals and delivery keys but no database, since the replica could not be read`;
    expect(failed.message.endsWith(end), failed.message).toBe(true);
    const next = await continueRun(run.s, run.runId, "update resume", { yes: false });
    const outcome = await resume(next.ctx, next.run);
    expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
    expect(outcome.message.endsWith(end), outcome.message).toBe(true);
  });

  it.each<[string, (data: Record<string, unknown>) => Record<string, unknown>, (backup: string) => string]>([
    [
      "does not say what the backup holds",
      ({ backupId, generation }) => ({ backupId, generation }),
      (backup) => `; the pre-restore backup of the stopped app is ${backup}`,
    ],
    [
      "says it in a way that cannot be read",
      (data) => ({ ...data, holds: { state: "until", since: "yesterday", cause: "unsealed" } }),
      (backup) => `; the pre-restore backup of the stopped app is ${backup}`,
    ],
    [
      "names no rows",
      ({ backupId, generation, holds }) => ({ backupId, generation, holds }),
      (backup) => `; the pre-restore backup ${backup} holds the stopped state`,
    ],
    [
      "names rows that cannot be read",
      (data) => ({ ...data, rows: { content: { pages: "many" }, bookkeeping: {} } }),
      (backup) => `; the pre-restore backup ${backup} holds the stopped state`,
    ],
    [
      "names no content",
      (data) => ({ ...data, rows: { bookkeeping: {} } }),
      (backup) => `; the pre-restore backup ${backup} holds the stopped state`,
    ],
    [
      "names no backup in the step",
      ({ generation }) => ({ generation }),
      (backup) => `; the pre-restore backup of the stopped app is ${backup}`,
    ],
  ])("claims nothing about the stopped state when the journal %s", async (_what, change, end) => {
    const run = await broken("re-promote");
    const { records } = await runOf(run.s, run.runId);
    const guard = records.filter((r) => r.step === ROLLBACK_GUARD_STEP && r.state === "done").at(-1);
    if (guard === undefined) throw new Error("a finished guard expected");
    run.s.h.bucket?.tamper(
      LOCATION + keys.journal(run.runId, guard.seq, guard.step, guard.state),
      jsonBytes({ ...guard, runId: run.runId, data: { phase: "rollback", ...change(guard.data) } }),
    );
    const [backup = ""] = await safety(run.s);
    const outcome = await run.begin();
    expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
    expect(await safety(run.s)).toEqual([backup]);
    expect(outcome.message).toMatch(new RegExp(`the previous release runs on generation [^\\s;]+${end(backup)}$`));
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
      expect(held.message).toMatch(
        /^verification failed \(ready: answers 503\), and what the new release wrote since its start could not be read: .+; nothing was rolled back automatically: the release was not stopped and nothing was changed; /s,
      );
      expect(held.message).not.toContain("but the new release wrote");
      const scope = `--env prod --run ${run.runId}`;
      expect(held.message.indexOf(`update resume ${scope}`)).toBeGreaterThan(0);
      expect(held.message.indexOf(`update rollback ${scope}`)).toBeGreaterThan(
        held.message.indexOf(`update resume ${scope}`),
      );
      expect(held.message).toContain(
        `; after a new snapshot of the running app with replication.snapshot, update resume ${scope} verifies the release again, and once that passes, update accept ${scope} keeps what it wrote; update rollback ${scope} asks before it goes back; `,
      );
      expect(held.message).toMatch(
        /while the replica cannot be read, it cannot list what is lost, and its safety backup holds no database$/,
      );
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
      expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).toBe(
        `kestrel update rollback --env prod --run ${run.runId}`,
      );
      await expectRunning(run.s, before);
    });

    it(`holds ${continued} without a stop when the clock refuses, and update resume verifies it again`, async () => {
      const run = await started(command);
      const before = stops(run.s);
      const off = await run.begin({}, skewed);
      expect(off, off.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
      expect(off.message).toMatch(
        /60 s off the store's.*; nothing was stopped or changed; once the cause is gone, update resume/s,
      );
      expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).toBe(
        `kestrel update resume --env prod --run ${run.runId}`,
      );
      await expectRunning(run.s, before);
    });

    it(`holds ${continued} without a stop when the cutover database is damaged, names the object to bring back, and accepts a release that recovered`, async () => {
      const run = await started(command);
      const before = stops(run.s);
      const key = LOCATION + keys.db((await runOf(run.s, run.runId)).cutoverBackup ?? "");
      await damageCutover(run);
      const held = await run.begin();
      expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
      expect(held.message).toContain(
        "is damaged: it differs from its manifest; nothing was stopped or changed; once the cause is gone, update resume",
      );
      expect(held.notes?.hint).toContain(`bring the object ${key} back`);
      expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).toBe(
        `kestrel update resume --env prod --run ${run.runId}`,
      );
      await expectRunning(run.s, before);

      const passed = async (): Promise<VerifyResult> => ({
        verdict: "passed",
        checks: [],
        ready: { outcome: "ready", status: 200 },
        ownGeneration: null,
      });
      const again = await continueRun(run.s, run.runId, "update resume", { steps: { verify: passed } });
      const recovered = await resume(again.ctx, again.run);
      expect(recovered, recovered.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "verified" });
      const last = await continueRun(run.s, run.runId, "update accept");
      const accepted = await accept(last.ctx, last.run);
      expect(accepted, accepted.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "accepted" });
    });

    for (const [what, part] of Object.entries(parts)) {
      it(`holds ${continued} without a stop when the cutover backup has ${what}`, async () => {
        const run = await started(command);
        const { key, change, problem } = await part(run);
        change(run, key);
        const before = stops(run.s);
        const held = await run.begin();
        expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
        expect(held.message).toMatch(problem);
        expect(held.notes?.hint).toContain(`bring the object ${key} back`);
        expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).toBe(
          `kestrel update resume --env prod --run ${run.runId}`,
        );
        await expectRunning(run.s, before);
      });
    }

    it(`starts the release of ${continued} again and holds the run when it wrote between the check and the stop`, async () => {
      const run = await started(command);
      writesAtStop(run.s, "late");
      const held = await run.begin();
      expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
      expect(held.message).toContain(
        "the new release wrote between the check and the stop: pages (1 added); the app was started again; update resume --env prod",
      );
      expect((await run.s.h.target.status()).state).toBe("started");
      expect(run.s.h.target.release.runtime).toBe("7.0.0");
      expect(JSON.stringify(run.s.h.target.app?.rows("pages"))).toContain("late");
      expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).toBe(
        `kestrel update resume --env prod --run ${run.runId}`,
      );
    });
  }

  it("names the loss and the backup when the release that wrote right before the stop does not start again", async () => {
    const run = await started("update verify");
    writesAtStop(run.s, "late");
    run.s.h.target.start = async () => {
      throw new Error("the platform refused the start");
    };
    const held = await run.begin();
    expect(held.exitCode, held.message).toBe(UPDATE_EXIT.refused);
    const ctx = { envName: "prod", backups: run.s.h.store, location: LOCATION };
    const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
    expect(safety).toHaveLength(1);
    expect(held.message).toContain(`: pages (1 added); the pre-restore backup ${safety[0]?.id ?? ""} holds it; `);
    expect(held.message).toContain(
      "starting the app again failed: the platform refused the start; the app may be down",
    );
    expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).not.toBeNull();
  });

  it("names a new snapshot in the result itself, which --json prints", async () => {
    const run = await started("update verify");
    await damageReplica(run);
    const { notes, ...document } = await run.begin();
    expect(document.message).toContain(
      "after a new snapshot of the running app with replication.snapshot, update resume",
    );
    expect(notes?.hint ?? "").not.toContain("replication.snapshot");
  });

  for (const failures of [1, Number.POSITIVE_INFINITY]) {
    it(`names both ways out when the state of the app cannot be read ${failures === 1 ? "once" : "at all"}`, async () => {
      const run = await started("update verify");
      await damageReplica(run);
      const { target } = run.s.h;
      const status = target.status.bind(target);
      let left = failures;
      target.status = async () => {
        if (left-- > 0) throw new Error("the platform answered 502");
        return status();
      };
      const held = await run.begin();
      target.status = status;
      expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
      expect(held.message).toMatch(/could not be read: .*the platform answered 502/);
      expect(held.message).toContain(`update resume --env prod --run ${run.runId}`);
      expect(held.message).toContain(`update rollback --env prod --run ${run.runId}`);
      expect(nextCommand(await runOf(run.s, run.runId), "update deploy")).toBe(
        `kestrel update resume --env prod --run ${run.runId}`,
      );
    });
  }

  it("names what the new release wrote as the cause only when it was read", async () => {
    const run = await started("update verify");
    await writeRow(run.s, "early");
    const before = stops(run.s);
    const held = await run.begin();
    expect(held, held.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(held.message).toContain(
      "verification failed (ready: answers 503), but the new release wrote since its start: pages (1 added); nothing was rolled back automatically: the release was not stopped and nothing was changed; update resume",
    );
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
    expect(held.message).toContain(
      `; update resume --env prod --run ${run.runId} verifies the release again, and once that passes, update accept --env prod --run ${run.runId} keeps what it wrote; update rollback `,
    );
    expect(held.message).not.toContain("replication.snapshot");
    expect(held.notes?.hint ?? "").not.toContain("replication.snapshot");
    await expectRunning(run.s, before);
  });
});
