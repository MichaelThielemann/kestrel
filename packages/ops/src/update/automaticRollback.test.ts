import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { listBackups } from "../backup.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { Interrupted } from "../interrupt.ts";
import { jsonBytes, keys } from "../layout.ts";
import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import { listGenerations, markerKey, type Seal } from "../replica.ts";
import { sha256File } from "../sqlite.ts";
import type { ObjectStore } from "../store.ts";
import { deploy } from "./deploy.ts";
import { createUpdateHarness, type UpdateHarness, type UpdateHarnessOptions } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { rollbackCommand } from "./rollback.ts";
import { nextCommand } from "./status.ts";
import {
  UPDATE_EXIT,
  type MigrateInput,
  type MigrateResult,
  type UpdateContext,
  type UpdateOutcome,
  type UpdatePlan,
  type UpdateReceipt,
  type VerifyResult,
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

const NO_FRAMES = new TextEncoder().encode("neither a database nor frames");
const FAILED: VerifyResult = {
  verdict: "failed",
  checks: [{ name: "ready", ok: false, hard: true, detail: "answers 503" }],
  ready: { outcome: "not-ready", status: 503 },
  ownGeneration: null,
};

async function receiptFor(ctx: UpdateContext): Promise<void> {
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
}

async function migrateCopy(ctx: UpdateContext, input: MigrateInput): Promise<MigrateResult> {
  const data = await ctx.backups.get(LOCATION + keys.db(input.cutoverBackup));
  if (data === null) throw new Error("no cutover database");
  writeFileSync(input.outFile, data);
  return { sha256: sha256File(input.outFile), storage: [], content: [], changedTables: [] };
}

async function deploying(
  verify: (h: UpdateHarness) => Promise<VerifyResult>,
  options: UpdateHarnessOptions = {},
  answers: Record<string, string> = {},
): Promise<{ h: UpdateHarness; ctx: UpdateContext }> {
  const h = createUpdateHarness({
    from: { renders: false },
    update: { syncWindowSeconds: 30 },
    ...options,
    to: { renders: false, ...options.to },
  });
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  const ctx = await h.context({ answers, steps: { migrateCopy, verify: () => verify(h) } });
  await receiptFor(ctx);
  return { h, ctx };
}

async function savePage(h: UpdateHarness, id: string): Promise<void> {
  h.target.app?.run(`INSERT INTO pages VALUES ('${id}', 'Saved while the deploy verified', 'Kept')`);
  await h.target.app?.sync();
}

async function pagesIn(h: UpdateHarness, backupId: string): Promise<string[]> {
  const data = await h.store.get(LOCATION + keys.db(backupId));
  if (data === null) throw new Error("no database in the backup");
  const file = `${h.root}/${backupId}.read.db`;
  writeFileSync(file, data);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT title FROM pages")
      .all()
      .map((row) => String(row.title));
  } finally {
    db.close();
  }
}

async function safetyBackups(h: UpdateHarness): Promise<string[]> {
  return (await listBackups({ envName: "prod", backups: h.store, location: LOCATION }))
    .filter((b) => b.kind === "pre-restore")
    .map((b) => b.id);
}

async function sealTime(h: UpdateHarness, backupId: string | undefined): Promise<string> {
  const generation =
    (await listGenerations(h.store, PREFIXES.replica)).filter((g) => g.files["sealed.json"] !== undefined).at(-1)
      ?.name ?? "";
  const seal = await h.store.get(markerKey(PREFIXES.replica, generation, "sealed"));
  const manifest = await h.store.get(LOCATION + keys.manifest(backupId ?? ""));
  expect(manifest === null ? null : JSON.parse(new TextDecoder().decode(manifest))).toMatchObject({
    source: { generation, seal: "unsealed", sealAt: null },
  });
  return new Date(
    boundaryCast<Seal>(JSON.parse(new TextDecoder().decode(seal ?? new Uint8Array())), "json").at,
  ).toISOString();
}

const stops = (h: UpdateHarness): number => h.target.actions.filter((action) => action === "stop").length;

async function expectHeld(
  h: UpdateHarness,
  ctx: UpdateContext,
  outcome: UpdateOutcome,
  next: "resume" | "rollback" = "resume",
): Promise<void> {
  expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
  expect((await h.target.status()).state).toBe("started");
  expect(h.target.release.runtime).toBe("7.0.0");
  expect(nextCommand(await readUpdateRun(ctx, ctx.run.id), "update deploy")).toBe(
    `kestrel update ${next} --env prod --run ${ctx.run.id}`,
  );
}

describe("the automatic rollback inside the deploy that started the release", { timeout: 60_000 }, () => {
  it("stops nothing and holds the run when a page was saved while the deploy verified", async () => {
    let before = 0;
    const { h, ctx } = await deploying(async (harness) => {
      await savePage(harness, "during");
      before = stops(harness);
      return FAILED;
    });
    const outcome = await deploy(ctx);
    await expectHeld(h, ctx, outcome);
    expect(stops(h)).toBe(before);
    expect(outcome.message).toBe(
      `verification failed (ready: answers 503), but the new release wrote since its start: pages (1 added); nothing was rolled back automatically: the release was not stopped and nothing was changed; update resume --env prod --run ${ctx.run.id} verifies the release again, and once that passes, update accept --env prod --run ${ctx.run.id} keeps what it wrote; update rollback --env prod --run ${ctx.run.id} reports what it discards, asks and takes a safety backup before it rolls back`,
    );
    expect(JSON.stringify(h.target.app?.rows("pages"))).toContain("Saved while the deploy verified");
    expect(await safetyBackups(h)).toEqual([]);
  });

  it("does the same when the verification itself fails", async () => {
    let before = 0;
    const { h, ctx } = await deploying(async (harness) => {
      await savePage(harness, "during");
      before = stops(harness);
      throw new Error("the probe crashed");
    });
    const outcome = await deploy(ctx);
    await expectHeld(h, ctx, outcome);
    expect(stops(h)).toBe(before);
    expect(outcome.message).toMatch(
      /^the deploy failed at verify: .*the probe crashed.*, but the new release wrote since its start: pages \(1 added\); /s,
    );
  });

  it("does the same when the start step fails after an instance ran", async () => {
    let before = 0;
    const { h, ctx } = await deploying(async () => FAILED);
    const waitReady = h.target.waitReady.bind(h.target);
    h.target.waitReady = async () => {
      if (h.target.release.runtime !== "7.0.0") return waitReady();
      h.target.waitReady = waitReady;
      await savePage(h, "early");
      before = stops(h);
      throw new Error("the platform answered 502");
    };
    const outcome = await deploy(ctx);
    await expectHeld(h, ctx, outcome);
    expect(stops(h)).toBe(before);
    expect(outcome.message).toMatch(
      /^the deploy failed at start: .*the platform answered 502.*, but the new release wrote since its start: pages \(1 added\); /s,
    );
  });

  it("finds the page also while the listing of the journal does not show the start yet", async () => {
    const store = memoryStore(new MemoryBucket("kestrel-test"));
    const hidden = new Set<string>();
    let lagging = false;
    const late: ObjectStore = {
      ...store,
      put: async (key, data, options) => {
        if (key.startsWith(`${LOCATION}runs/`) && key.endsWith("-start-started.json")) lagging = true;
        if (lagging && key.startsWith(`${LOCATION}runs/`)) hidden.add(key);
        await store.put(key, data, options);
      },
      list: async (prefix) => (await store.list(prefix)).filter((info) => !hidden.has(info.key)),
    };
    const { h, ctx } = await deploying(
      async (harness) => {
        await savePage(harness, "during");
        return FAILED;
      },
      { store: late },
    );
    const outcome = await deploy(ctx);
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.refused);
    expect(outcome.message).toContain("but the new release wrote since its start: pages (1 added)");
    expect(h.target.release.runtime).toBe("7.0.0");
  });

  it("starts the release again and holds the run when a page shows only once it is stopped", async () => {
    const { h, ctx } = await deploying(async (harness) => {
      const stop = harness.target.stop.bind(harness.target);
      harness.target.stop = async () => {
        harness.target.stop = stop;
        harness.target.app?.run("INSERT INTO pages VALUES ('late', 'Saved right before the stop', 'Kept')");
        return stop();
      };
      return FAILED;
    });
    const outcome = await deploy(ctx);
    await expectHeld(h, ctx, outcome);
    expect(outcome.message).toContain(
      "the new release wrote between the check and the stop: pages (1 added); the app was started again; update resume --env prod",
    );
    expect(JSON.stringify(h.target.app?.rows("pages"))).toContain("Saved right before the stop");
  });

  it("goes back when nothing but login sessions was written, and names what it discarded and the backup", async () => {
    const { h, ctx } = await deploying(async (harness) => {
      harness.target.app?.run("INSERT INTO authn_sessions VALUES ('s9', 'u1', 9999999999999, 1)");
      await harness.target.app?.sync();
      return FAILED;
    });
    const outcome = await deploy(ctx);
    const [safety, ...others] = await safetyBackups(h);
    expect(others).toEqual([]);
    expect(outcome, outcome.message).toMatchObject({
      exitCode: UPDATE_EXIT.rolledBack,
      state: "rolled-back",
      message: `verification failed (ready: answers 503); rolled back to the cutover state; it discarded nothing but login sessions, and the pre-restore backup ${safety} holds the stopped state`,
    });
    expect(h.target.release.runtime).toBe("6.0.0");
  });

  it("goes back from a release that never came up, without a question about its missing seal", async () => {
    const { h, ctx } = await deploying(async () => FAILED, { to: { crashes: true } });
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    const [safety] = await safetyBackups(h);
    expect(outcome.message).toBe(
      `verification failed (ready: answers 503); rolled back to the cutover state; no instance ran and the replica shows no sync of the release since its start: what it saved before its first sync is in no backup, and the pre-restore backup ${safety} holds the state it started on`,
    );
    expect(h.target.release.runtime).toBe("6.0.0");
    expect((await h.target.status()).state).toBe("started");
  });

  for (const [what, to, verdict, cause] of [
    [
      "never synced",
      { syncs: 0 },
      { ...FAILED, checks: [{ name: "provenance", ok: false, hard: true, detail: "no applied.json" }] },
      /^verification failed \(provenance: no applied\.json\), and what the new release wrote since its start could not be read: the running release has not acknowledged generation \S+ within 1 s \(update\.syncWindowSeconds\)/,
    ],
    [
      "never synced and answers 503",
      { syncs: 0 },
      FAILED,
      /could not be read: the running release has not acknowledged generation /,
    ],
    [
      "wrote its first snapshot and then stood still",
      { syncs: 1 },
      FAILED,
      /could not be read: the last complete sync of the running release that the replica shows is from \d{4}-\S+Z, more than 1 s ago \(update\.syncWindowSeconds\)/,
    ],
  ] as const) {
    it(`stops nothing when the replication of a release that leaves no seal ${what}`, async () => {
      let before = 0;
      const { h, ctx } = await deploying(
        async (harness) => {
          await savePage(harness, "unsynced");
          before = stops(harness);
          await new Promise((done) => setTimeout(done, 1200));
          return { ...verdict, checks: [...verdict.checks] };
        },
        { to: { ...to, seals: false }, update: { syncWindowSeconds: 1 } },
      );
      const outcome = await deploy(ctx);
      await expectHeld(h, ctx, outcome);
      expect(outcome.message).toMatch(cause);
      expect(outcome.message).toContain(
        `; after a new snapshot of the running app with replication.snapshot, update resume --env prod --run ${ctx.run.id} verifies the release again, and once that passes, update accept --env prod --run ${ctx.run.id} keeps what it wrote; update rollback --env prod --run ${ctx.run.id} `,
      );
      expect(outcome.message).toMatch(/; what never reached the replica is neither listed nor in the backup$/);
      expect(outcome.message).not.toContain("nothing that was discarded");
      expect(stops(h)).toBe(before);
      expect(JSON.stringify(h.target.app?.rows("pages"))).toContain("Saved while the deploy verified");

      const run = await readUpdateRun(ctx, ctx.run.id);
      const byHand = await h.context({ run, answers: {} });
      const refused = await rollbackCommand(byHand, run);
      expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
      expect(refused.message).toContain('"stale-replica" needs an answer');
      expect(stops(h)).toBe(before);
      expect(JSON.stringify(h.target.app?.rows("pages"))).toContain("Saved while the deploy verified");
    });
  }

  it("waits for the first sync of a release that was verified before it, and goes back when it wrote nothing", async () => {
    const { h, ctx } = await deploying(
      async (harness) => {
        const { app } = harness.target;
        if (app === null) throw new Error("the new release does not run");
        app.options.syncs = Number.POSITIVE_INFINITY;
        setTimeout(() => void app.sync(), 300);
        return FAILED;
      },
      { to: { syncs: 0 } },
    );
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(outcome.message).toContain("it discarded nothing but login sessions");
    expect(
      h.output.info.filter(
        (line) =>
          line ===
          "the replica does not show yet what the running release wrote until now; waiting up to 30 s for its next sync",
      ),
    ).toHaveLength(1);
  });

  it("goes back from a release whose instance ended without a sync, and says that what it saved is in no backup", async () => {
    const { h, ctx } = await deploying(
      async (harness) => {
        harness.target.app?.kill();
        harness.target.app = null;
        harness.target.instances = 0;
        return FAILED;
      },
      { to: { syncs: 0, seals: false } },
    );
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(outcome.message).toContain("what it saved before its first sync is in no backup");
    expect(h.target.release.runtime).toBe("6.0.0");
  });

  it("goes back from a release that stopped in order while the deploy verified, and names the seal and what a later instance can have saved", async () => {
    const { h, ctx } = await deploying(async (harness) => {
      await harness.target.endInstance(true);
      return FAILED;
    });
    const outcome = await deploy(ctx);
    const [safety] = await safetyBackups(h);
    const until = await sealTime(h, safety);
    expect(outcome, outcome.message).toMatchObject({
      exitCode: UPDATE_EXIT.rolledBack,
      state: "rolled-back",
      message: `verification failed (ready: answers 503); rolled back to the cutover state; of what the replica shows up to ${until} it discarded nothing but login sessions, and the pre-restore backup ${safety} holds that state; the release had stopped in order at that time and no instance ran, so what an instance that started after that saved before its first sync is not known and in no backup`,
    });
    expect(h.target.release.runtime).toBe("6.0.0");
  });

  it("waits for the first sync of an instance that started after a stop in order, and goes back once it is there", async () => {
    const { h, ctx } = await deploying(async (harness) => {
      await harness.target.endInstance(true);
      harness.target.release.syncs = 0;
      await harness.target.startInstance();
      const { app } = harness.target;
      if (app === null) throw new Error("the new release does not run");
      app.options.syncs = Number.POSITIVE_INFINITY;
      setTimeout(() => void app.sync(), 400);
      return FAILED;
    });
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(outcome.message).toContain("it discarded nothing but login sessions");
    expect(
      h.output.info.filter(
        (line) =>
          line ===
          "the replica does not show yet what the running release wrote until now; waiting up to 30 s for its next sync",
      ),
    ).toHaveLength(1);
  });

  for (const [what, then, window] of [
    ["goes back once an instance that the platform starts during the last check has synced", "syncs", 30],
    ["goes back once such an instance has crashed before its first sync", "crashes", 30],
    ["stops nothing when such an instance never syncs", "stands still", 1],
  ] as const) {
    it(what, async () => {
      const memory = memoryStore(new MemoryBucket("kestrel-test"));
      let reads: number | null = null;
      let begin = async (): Promise<void> => Promise.reject(new Error("the release did not start yet"));
      const store: ObjectStore = {
        ...memory,
        get: async (key) => {
          if (reads !== null && key.endsWith("/derived.jsonl") && ++reads === 2) await begin();
          return memory.get(key);
        },
      };
      let before = 0;
      const { h, ctx } = await deploying(
        async (harness) => {
          await harness.target.endInstance(true);
          harness.target.release.syncs = 0;
          begin = async () => {
            await harness.target.startInstance();
            const { app } = harness.target;
            if (app === null) throw new Error("the new release does not run");
            if (then === "crashes") setTimeout(() => void harness.target.endInstance(false), 400);
            if (then !== "syncs") return;
            app.options.syncs = Number.POSITIVE_INFINITY;
            setTimeout(() => void app.sync(), 400);
          };
          reads = 0;
          before = stops(harness);
          return FAILED;
        },
        { store, update: { syncWindowSeconds: window } },
      );
      const outcome = await deploy(ctx);
      if (then === "stands still") {
        await expectHeld(h, ctx, outcome);
        expect(outcome.message).toContain(
          "the running release has shipped nothing within 1 s (update.syncWindowSeconds) since an instance of it stopped in order and sealed generation ",
        );
        expect(stops(h)).toBe(before);
      } else {
        expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
        expect(outcome.message).toMatch(
          then === "syncs"
            ? / the pre-restore backup \S+ holds the stopped state$/
            : / so what an instance that started after that saved before its first sync is not known and in no backup$/,
        );
        expect(h.target.release.runtime).toBe("6.0.0");
      }
    });
  }

  it("names what the backup of such a release lacks also when that rollback did not finish, and once another attempt did", async () => {
    const { h, ctx } = await deploying(async (harness) => {
      await harness.target.endInstance(true);
      return FAILED;
    });
    const unfinished = await deploy({
      ...ctx,
      steps: { ...ctx.steps, rollback: async () => Promise.reject(new Error("the store answered 500")) },
    });
    const [safety] = await safetyBackups(h);
    const until = await sealTime(h, safety);
    expect(
      unfinished.message.endsWith(
        `; the pre-restore backup ${safety} holds what the replica shows up to ${until}; the release had stopped in order at that time and no instance ran, so what an instance that started after that saved before its first sync is not known and in no backup`,
      ),
      unfinished.message,
    ).toBe(true);
    const run = await readUpdateRun(ctx, ctx.run.id);
    const refused = await rollbackCommand(await h.context({ run, answers: {} }), run);
    expect(refused.message).toContain('"unsealed-stop" needs an answer');
    const again = await readUpdateRun(ctx, ctx.run.id);
    const finished = await rollbackCommand(
      await h.context({ run: again, answers: { "unsealed-stop": "accept" } }),
      again,
    );
    expect(finished, finished.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect(finished.message).toContain(
      `the pre-restore backup ${safety} holds that state; the release had stopped in order at that time and no instance ran, so this backup lacks what an instance that started after that saved before its first sync; `,
    );
  });

  it("holds the run when a release saved a page and ended, and names the way that keeps the page first", async () => {
    let before = 0;
    const { h, ctx } = await deploying(async (harness) => {
      await savePage(harness, "during");
      harness.target.app?.kill();
      harness.target.app = null;
      harness.target.instances = 0;
      before = stops(harness);
      return FAILED;
    });
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(outcome.message).toContain(
      `pages (1 added); nothing was rolled back automatically: the release was not stopped and nothing was changed; once an instance of the release runs again, update resume --env prod --run ${ctx.run.id} verifies the release again, and once that passes, update accept --env prod --run ${ctx.run.id} keeps what it wrote; update rollback --env prod `,
    );
    expect(nextCommand(await readUpdateRun(ctx, ctx.run.id), "update deploy")).toBe(
      `kestrel update resume --env prod --run ${ctx.run.id}`,
    );
    expect(stops(h)).toBe(before);
  });

  for (const [what, answers] of [
    ["without an answer", {}],
    ["also when the answers of the deploy accept a stop without a seal", { "unsealed-stop": "accept" }],
  ] as const) {
    it(`starts the release again and holds the run when it came up and left no seal, ${what}`, async () => {
      const { h, ctx } = await deploying(
        async (harness) => {
          const stop = harness.target.stop.bind(harness.target);
          harness.target.stop = async () => {
            harness.target.stop = stop;
            harness.target.app?.kill();
            harness.target.app = null;
            return stop();
          };
          return FAILED;
        },
        {},
        answers,
      );
      const outcome = await deploy(ctx);
      await expectHeld(h, ctx, outcome, "rollback");
      expect(outcome.message).toMatch(
        /: the release left no seal when it stopped, so what it saved after its last shipped segment of \d{4}-\S+Z is not known and in no backup; the app was started again; anything saved after that time and before the stop is lost either way; update rollback --env prod /,
      );
      expect(h.output.warn.join("\n")).toContain("stand-in platform: no events");
      expect(await safetyBackups(h)).toEqual([]);
    });
  }

  it("keeps a run held whose release is started again and not ready, and names the backup of what it wrote", async () => {
    const { h, ctx } = await deploying(async (harness) => {
      harness.target.release.ready = "not-ready";
      const stop = harness.target.stop.bind(harness.target);
      harness.target.stop = async () => {
        harness.target.stop = stop;
        harness.target.app?.run("INSERT INTO pages VALUES ('late', 'Saved right before the stop', 'Kept')");
        return stop();
      };
      return FAILED;
    });
    const outcome = await deploy(ctx);
    await expectHeld(h, ctx, outcome);
    const [safety] = await safetyBackups(h);
    expect(await pagesIn(h, safety ?? "")).toContain("Saved right before the stop");
    expect(outcome.message).toContain(
      `the pre-restore backup ${safety} holds it; the app was started again and is not ready: `,
    );
  });

  for (const [step, verify] of [
    ["verification", async () => FAILED],
    [
      "verify step",
      async () => {
        throw new Error("the probe crashed");
      },
    ],
  ] as const) {
    it(`names the command update status names when the release does not start again after a failed ${step}`, async () => {
      const { h, ctx } = await deploying(async (harness) => {
        const stop = harness.target.stop.bind(harness.target);
        harness.target.stop = async () => {
          harness.target.stop = stop;
          harness.target.app?.run("INSERT INTO pages VALUES ('late', 'Saved right before the stop', 'Kept')");
          harness.target.start = async () => {
            throw new Error("the platform refused the start");
          };
          return stop();
        };
        return verify();
      });
      const outcome = await deploy(ctx);
      expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
      const [safety] = await safetyBackups(h);
      expect(outcome.message).toContain(
        `the pre-restore backup ${safety} holds it; starting the app again failed: the platform refused the start; the app may be down; `,
      );
      const next = nextCommand(await readUpdateRun(ctx, ctx.run.id), "update deploy");
      expect(outcome.message).toContain(`; ${String(next).replace("kestrel ", "")} `);
    });
  }

  it("names the backup, and nothing as discarded, when the rollback fails before it changed the store", async () => {
    const { h, ctx } = await deploying(async () => FAILED);
    const failing: UpdateContext = {
      ...ctx,
      steps: { ...ctx.steps, rollback: async () => Promise.reject(new Error("the store answered 500")) },
    };
    const outcome = await deploy(failing);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused });
    expect(outcome.message).toContain("the automatic rollback did not finish: the store answered 500; ");
    expect(
      outcome.message.endsWith(`; the pre-restore backup ${(await safetyBackups(h))[0]} holds the stopped state`),
      outcome.message,
    ).toBe(true);
    expect(outcome.message).not.toContain("discarded nothing");
  });

  it("stops nothing and holds the run when what the release wrote cannot be read", async () => {
    let before = 0;
    const { h, ctx } = await deploying(async (harness) => {
      await savePage(harness, "during");
      const newest = (await listGenerations(harness.store, PREFIXES.replica)).at(-1);
      harness.bucket?.tamper(newest?.snapshot?.key ?? "", NO_FRAMES);
      before = stops(harness);
      return FAILED;
    });
    const outcome = await deploy(ctx);
    await expectHeld(h, ctx, outcome);
    expect(outcome.message).toContain("what the new release wrote since its start could not be read: ");
    expect(stops(h)).toBe(before);
  });

  it("stops nothing on a signal while it reads what the release wrote, and update resume continues the run", async () => {
    const bucket = memoryStore(new MemoryBucket("kestrel-test"));
    let signalled = false;
    let verified = false;
    const store: ObjectStore = {
      ...bucket,
      list: async (prefix) => {
        if (verified && !signalled && prefix.startsWith(PREFIXES.replica)) {
          signalled = true;
          throw new Interrupted("SIGTERM");
        }
        return bucket.list(prefix);
      },
    };
    let before = 0;
    const { h, ctx } = await deploying(
      async (harness) => {
        await savePage(harness, "during");
        before = stops(harness);
        verified = true;
        return FAILED;
      },
      { store },
    );
    await expect(deploy(ctx)).rejects.toThrow(
      `nothing was rolled back yet, and the new release was not stopped; update resume --env prod --run ${ctx.run.id} continues the run`,
    );
    expect(stops(h)).toBe(before);
    expect(nextCommand(await readUpdateRun(ctx, ctx.run.id), "update deploy")).toBe(
      `kestrel update resume --env prod --run ${ctx.run.id}`,
    );
  });

  it("rolls back without the checks of a started release when a step before the start fails", async () => {
    const { h, ctx } = await deploying(async () => FAILED);
    const setDroplet = h.target.setDroplet.bind(h.target);
    h.target.setDroplet = async () => {
      h.target.setDroplet = setDroplet;
      throw new Error("the platform answered 502");
    };
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(outcome.message).toMatch(/^the deploy failed at swap: .*; rolled back to the cutover state$/s);
    expect(await safetyBackups(h)).toEqual([]);
  });
});
