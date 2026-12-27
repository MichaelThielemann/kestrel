import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listBackups } from "../backup.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { fromJsonl, keys, type SiteEntry } from "../layout.ts";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { Interrupt, interruptible } from "../interrupt.ts";
import { listGenerations, markerKey } from "../replica.ts";
import { sha256 } from "../sqlite.ts";
import { stableList, type ObjectStore } from "../store.ts";
import { abort } from "./abort.ts";
import { accept } from "./accept.ts";
import { useVirtualTime } from "./harness.fixture.ts";
import { reportOf, ROLLBACK_GUARD_STEP, RUN_STEP } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { resume } from "./resume.ts";
import { resumeAction } from "./resumeAction.ts";
import { previousReleaseStart, rollback, rollbackCommand } from "./rollback.ts";
import { nextCommand } from "./status.ts";
import {
  acceptRun,
  blobsOf,
  continueRun,
  createScenario,
  deployUntil,
  guardStarts,
  newestOrigin,
  rowsOf,
  runOf,
  startsAfterNewest,
  STORE_CLOCKS,
  storeAhead,
  type Scenario,
  type ScenarioOptions,
} from "./scenario.fixture.ts";
import { UPDATE_EXIT, type UpdateRecord } from "./types.ts";

useVirtualTime();

const scenarios: Scenario[] = [];
afterEach(async () => {
  for (const s of scenarios.splice(0)) await s.h.dispose();
});

const OLD_SECRET = "old-token-value-3c8a";
const NEW_SECRET = "rotated-token-value-9e1d";

async function scenario(options: ScenarioOptions = {}): Promise<Scenario> {
  const s = await createScenario({
    from: { renders: false },
    env: { KESTREL_MIGRATIONS: "apply", API_TOKEN: OLD_SECRET, SITE_NAME: "Studio" },
    secretNames: ["API_TOKEN"],
    to: { env: { KESTREL_MIGRATIONS: "check", ADDED_BY_RELEASE: "1" } },
    ...options,
  });
  scenarios.push(s);
  return s;
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

async function writeAfterUpdate(s: Scenario): Promise<void> {
  const app = s.h.target.app;
  if (app === null) throw new Error("the new release does not run");
  app.run(`UPDATE pages SET "title" = 'About us now' WHERE "id" = 'about'`);
  app.run(`INSERT INTO pages VALUES ('news', 'News', 'Written after the update')`);
  app.run(`INSERT INTO authn_sessions VALUES ('s9', 'u1', 9999999999999, 9)`);
  await s.h.store.put(`${PREFIXES.media}m1/harbour.jpg`, encode("bytes the new release wrote over an original"));
  await app.upload("m7", "later.png", encode("uploaded after the update"));
  await app.export();
  await app.sync();
}

async function cutoverRows(s: Scenario, backupId: string): Promise<Record<string, unknown[]>> {
  const file = s.h.target.options.dir + "-cutover.db";
  writeFileSync(file, (await s.h.store.get(LOCATION + keys.db(backupId))) ?? new Uint8Array());
  return rowsOf(file);
}

async function expectCutoverState(s: Scenario, backupId: string): Promise<void> {
  const app = s.h.target.app;
  if (app === null) throw new Error("the previous release does not run");
  const expected = await cutoverRows(s, backupId);
  for (const [table, rows] of Object.entries(expected))
    expect(app.rows(table), table).toEqual(table === "authn_sessions" ? [] : rows);
  for (const entry of await blobsOf(s.h.store, backupId)) {
    const live = await s.h.store.head(entry.key);
    expect([live?.etag, live?.size], entry.key).toEqual([entry.etag, entry.size]);
  }
  const site = boundaryCast<SiteEntry[]>(
    fromJsonl((await s.h.store.get(LOCATION + keys.site(backupId))) ?? new Uint8Array()),
    "json",
  );
  const live = await stableList(s.h.store, PREFIXES.delivery, { delayMs: 5 });
  expect(live.map((i) => i.key).sort()).toEqual(site.map((e) => e.key).sort());
  for (const entry of site)
    expect(sha256((await s.h.store.get(entry.key)) ?? ""), entry.key).toBe(
      sha256((await s.h.store.get(LOCATION + entry.object)) ?? ""),
    );
}

const journalSteps = async (s: Scenario, runId: string): Promise<string[]> =>
  (await runOf(s, runId)).records.map((r) => `${r.step} ${r.state}`);

describe("how far a rollback got with the start of the previous release", () => {
  const records = (...steps: Array<[string, UpdateRecord["state"]]>): { records: UpdateRecord[] } => ({
    records: steps.map(([step, state], i): UpdateRecord => ({
      seq: i + 1,
      step,
      state,
      at: i,
      phase: i < 2 ? "deploy" : "rollback",
      data: {},
    })),
  });

  it("counts a start only after the last rollback began, and a started one only once the readiness wait after it ended", () => {
    expect(previousReleaseStart(records(["start", "started"], ["start", "done"]))).toBe("none");
    expect(
      previousReleaseStart(
        records(["start", "started"], ["start", "done"], ["rollback", "started"], ["re-promote", "done"]),
      ),
    ).toBe("none");
    expect(
      previousReleaseStart(
        records(["start", "started"], ["start", "done"], ["rollback", "started"], ["start", "started"]),
      ),
    ).toBe("starting");
    expect(
      previousReleaseStart(
        records(
          ["start", "started"],
          ["start", "done"],
          ["rollback", "started"],
          ["start", "started"],
          ["start", "done"],
        ),
      ),
    ).toBe("started");
    expect(
      previousReleaseStart(
        records(
          ["start", "started"],
          ["start", "done"],
          ["rollback", "started"],
          ["start", "started"],
          ["start", "failed"],
        ),
      ),
    ).toBe("started");
    expect(
      previousReleaseStart(
        records(["start", "started"], ["start", "done"], ["rollback", "started"], ["start", "skipped"]),
      ),
    ).toBe("none");
  });
});

describe("rolling an update back", () => {
  it("starts the previous release again on the unchanged replica when the run stopped the app but has no cutover backup", async () => {
    const s = await scenario();
    const violations = guardStarts(s);
    const before = s.h.target.app?.rows("pages");
    const deployed = await deployUntil(s, "seal");
    expect(deployed.end).toMatchObject({ last: "seal", failure: null });
    const generations = (await listGenerations(s.h.store, PREFIXES.replica)).map((g) => g.name);
    const run = await runOf(s, deployed.runId);
    expect(run.cutoverBackup).toBeNull();
    const result = await rollback(deployed.ctx, run, { kind: "automatic", failure: "cutover-backup: socket hang up" });
    expect(result).toMatchObject({
      ended: "previous-release",
      originalsRestored: [],
      derived: { added: [], changed: [], missing: [] },
    });
    expect((await runOf(s, deployed.runId)).state).toBe("rolled-back");
    expect(s.h.target.current).toBe(s.previousDroplet);
    expect(s.h.target.app?.rows("pages")).toEqual(before);
    expect(
      (await listGenerations(s.h.store, PREFIXES.replica)).map((g) => g.name).slice(0, generations.length),
    ).toEqual(generations);
    expect(await journalSteps(s, deployed.runId)).toEqual(
      expect.arrayContaining(["rollback started", "start done", "rollback-verify done", "rollback done"]),
    );
    expect(violations).toEqual([]);
  });

  it.each(["promote", "swap"] as const)(
    "refuses to start the previous release for a run whose journal shows no cutover backup while a generation it promoted is in place (after %s)",
    async (until) => {
      const s = await scenario();
      const violations = guardStarts(s);
      const deployed = await deployUntil(s, until);
      expect(deployed.end.failure).toBeNull();
      const run = { ...(await runOf(s, deployed.runId)), cutoverBackup: null, promoted: null };
      await expect(rollback(deployed.ctx, run, { kind: "automatic", failure: "swap: platform error" })).rejects.toThrow(
        "update resume",
      );
      expect(s.h.target.actions.filter((a) => a === "start")).toHaveLength(1);
      expect(violations).toEqual([]);
    },
  );

  it("reports a rotated secret the stored data depends on as an error and one it does not as a warning, and rolls back either way", async () => {
    const s = await scenario({
      env: { KESTREL_MIGRATIONS: "apply", API_TOKEN: OLD_SECRET, SESSION_KEY: OLD_SECRET, SITE_NAME: "Studio" },
      secretNames: ["API_TOKEN", "SESSION_KEY"],
    });
    const deployed = await deployUntil(s, "verify");
    s.h.target.configuration.env.API_TOKEN = NEW_SECRET;
    s.h.target.configuration.env.SESSION_KEY = NEW_SECRET;
    const run = await runOf(s, deployed.runId);
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    ctx.host = { storedDataSecretEnvNames: ["SESSION_KEY"] };
    const result = await rollback(ctx, run, { kind: "requested" });
    expect(result.configuration.unrestorable.sort()).toEqual(["API_TOKEN", "SESSION_KEY"]);
    expect(
      s.h.output.error.filter((line) => line.includes("SESSION_KEY") && line.includes("stored data depends on it")),
    ).toHaveLength(1);
    expect(s.h.output.warn.filter((line) => line.includes("API_TOKEN") && line.includes("another value"))).toHaveLength(
      1,
    );
    expect(s.h.output.error.join("\n")).not.toContain(NEW_SECRET);
  });

  it("brings back the cutover state: every table but the emptied sessions, the originals, the delivery prefix and the recorded configuration verbatim", async () => {
    const s = await scenario();
    const violations = guardStarts(s);
    const deployed = await deployUntil(s, "verify");
    expect(deployed.end).toMatchObject({ last: "verify", failure: null, verdict: "passed" });
    Object.assign(s.h.target.configuration, {
      healthCheck: { type: "process", endpoint: null, timeoutSeconds: null, invocationTimeoutSeconds: null },
      memoryMb: 2048,
      command: "node .output/server/index.mjs",
    });
    s.h.target.configuration.env.API_TOKEN = NEW_SECRET;
    await writeAfterUpdate(s);
    const run = await runOf(s, deployed.runId);
    const backupId = run.cutoverBackup ?? "";

    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    const result = await rollback(ctx, run, { kind: "requested" });

    expect(result).toMatchObject({
      ended: "previous-release",
      configuration: { removed: ["ADDED_BY_RELEASE"], unrestorable: ["API_TOKEN"] },
    });
    expect(result.configuration.set.sort()).toEqual(["KESTREL_MIGRATIONS", "SITE_NAME"]);
    expect(result.originalsRestored).toEqual([`${PREFIXES.media}m1/harbour.jpg`]);
    expect(s.h.target.current).toBe(s.previousDroplet);
    expect(s.h.target.configuration).toMatchObject({
      env: { KESTREL_MIGRATIONS: "apply", SITE_NAME: "Studio", API_TOKEN: NEW_SECRET },
      healthCheck: { type: "http", endpoint: "/ready", timeoutSeconds: 180 },
      memoryMb: 1024,
      command: null,
    });
    expect(s.h.target.configuration.env.ADDED_BY_RELEASE).toBeUndefined();
    await expectCutoverState(s, backupId);
    expect(result.derived).toEqual({
      added: [`${PREFIXES.derived}news/thumb.webp`],
      changed: [`${PREFIXES.derived}about/thumb.webp`],
      missing: [],
    });
    expect(s.h.output.warn.join("\n")).toContain(
      `derived keys differ from the cutover backup ${backupId}: 1 added, 1 changed, 0 missing, such as ${PREFIXES.derived}news/thumb.webp`,
    );
    expect(reportOf(await runOf(s, deployed.runId)).derived).toEqual({
      added: 1,
      changed: 1,
      missing: 0,
      keys: {
        added: [`${PREFIXES.derived}news/thumb.webp`],
        changed: [`${PREFIXES.derived}about/thumb.webp`],
        missing: [],
      },
    });
    expect(violations).toEqual([]);
    const generations = (await listGenerations(s.h.store, PREFIXES.replica)).map((g) => g.name);
    expect(generations.at(-2)).toBe(result.generation);
    expect(
      JSON.parse(
        new TextDecoder().decode(
          (await s.h.store.get(markerKey(PREFIXES.replica, result.generation, "origin"))) ?? encode("{}"),
        ),
      ),
    ).toMatchObject({ kind: "restore", source: backupId });

    const steps = await journalSteps(s, deployed.runId);
    const tail = steps.slice(steps.indexOf("rollback started"));
    expect(tail).toEqual([
      "rollback started",
      "stop started",
      "stop done",
      "seal done",
      "re-promote done",
      "restore-originals done",
      "restore-delivery done",
      "restore-configuration done",
      "restore-droplet done",
      "start started",
      "start done",
      "rollback-verify done",
      "unpin done",
      "rollback done",
    ]);
    expect((await runOf(s, deployed.runId)).state).toBe("rolled-back");
    const verifyRecord = (await runOf(s, deployed.runId)).records.find((r) => r.step === "rollback-verify");
    expect(verifyRecord?.data).toMatchObject({ provenance: "applied" });
    for (const text of [...s.h.output.info, ...s.h.output.warn, ...s.h.output.error])
      expect(text).not.toContain(OLD_SECRET);
  });

  it("refuses before the stop when the replica marker names another site than the cutover backup records", async () => {
    const s = await scenario();
    await s.h.store.put(`${PREFIXES.replica}replica.json`, encode(JSON.stringify({ siteId: "https://a.example" })));
    const deployed = await deployUntil(s, "verify");
    const run = await runOf(s, deployed.runId);
    await s.h.store.put(`${PREFIXES.replica}replica.json`, encode(JSON.stringify({ siteId: "https://b.example" })));
    const before = [...s.h.target.actions];
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    await expect(rollback(ctx, run, { kind: "requested" })).rejects.toThrow(
      /names siteId "https:\/\/b\.example"[^]*https:\/\/a\.example/,
    );
    expect(s.h.target.actions).toEqual(before);
    expect((await journalSteps(s, deployed.runId)).filter((step) => step === "rollback started")).toEqual([]);
  });

  it("waits for the seal of the stopped release before it promotes the cutover backup again", async () => {
    vi.useRealTimers();
    const s = await scenario({
      from: { runtime: "6.0.0", renders: false },
      to: { runtime: "6.1.0" },
      update: { sealTimeoutSeconds: 10 },
    });
    const deployed = await deployUntil(s, "verify");
    expect(deployed.end.verdict).toBe("passed");
    s.h.target.sealDelayMs = 300;
    const run = await runOf(s, deployed.runId);
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    const result = await rollback(ctx, run, { kind: "requested" });
    expect(result.seal).toBe("sealed");
    const records = (await runOf(s, deployed.runId)).records;
    const stop = records.filter((r) => r.step === "stop" && r.state === "done").at(-1);
    const seal = records.filter((r) => r.step === "seal").at(-1);
    const promoted = records.find((r) => r.step === "re-promote");
    expect(seal?.data).toMatchObject({ state: "sealed" });
    expect((seal?.at ?? 0) - (stop?.at ?? 0)).toBeGreaterThanOrEqual(250);
    expect(promoted?.seq).toBeGreaterThan(seal?.seq ?? Infinity);
    const own = (await listGenerations(s.h.store, PREFIXES.replica)).find((g) => g.name === seal?.data.generation);
    expect(own?.files["sealed.json"]?.lastModified ?? Infinity).toBeLessThanOrEqual(promoted?.at ?? 0);
    expect(records.find((r) => r.step === "rollback-verify")?.data).toMatchObject({ provenance: "applied" });
  });

  it.each([
    ["runs", "verify"],
    ["is stopped", "swap"],
  ] as const)(
    "ends when a signal arrives before it reads the seal, and promotes nothing (the app %s)",
    async (_app, until) => {
      const s = await scenario();
      const deployed = await deployUntil(s, until);
      const interrupt = new Interrupt(() => undefined);
      const status = s.h.target.status.bind(s.h.target);
      s.h.target.status = async () => {
        const now = await status();
        if (now.state === "stopped") interrupt.receive("SIGINT");
        return now;
      };
      const ctx = { ...deployed.ctx, interrupt, app: interruptible(s.h.store, interrupt) };
      await expect(rollback(ctx, await runOf(s, deployed.runId), { kind: "requested" })).rejects.toThrow(
        "interrupted by SIGINT",
      );
      const steps = await journalSteps(s, deployed.runId);
      expect(steps).toContain("rollback failed");
      expect(steps).not.toContain("re-promote done");
    },
  );

  it("names the signal and not the call of the target that ended with it when the run has no cutover backup", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "seal");
    const interrupt = new Interrupt();
    s.h.target.start = async () => {
      interrupt.receive("SIGINT");
      throw new Error("the program of the platform ended");
    };
    await expect(
      rollback({ ...deployed.ctx, interrupt }, await runOf(s, deployed.runId), { kind: "abort" }),
    ).rejects.toThrow("interrupted by SIGINT");
    expect(s.h.output.error.at(-1)).toBe(
      `the rollback of run ${deployed.runId} did not finish: interrupted by SIGINT; update resume --env prod --run ${deployed.runId} runs it again from its first step`,
    );
  });

  it("waits for the seal of the started release although the target reports an older installation", async () => {
    vi.useRealTimers();
    const s = await scenario({
      from: { runtime: "6.0.0", renders: false },
      to: { runtime: "6.1.0" },
      update: { sealTimeoutSeconds: 10 },
    });
    const deployed = await deployUntil(s, "verify");
    expect(deployed.end.verdict).toBe("passed");
    s.h.target.sealDelayMs = 300;
    s.h.target.reported = {
      "@michaelthielemann/kestrel": "5.8.1",
      "@michaelthielemann/kestrel-replication-sqlite": "5.8.1",
    };
    s.h.target.packagesFrom = "/srv/site-deployed";
    const run = await runOf(s, deployed.runId);
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    const result = await rollback(ctx, run, { kind: "requested" });
    expect(result.seal).toBe("sealed");
    expect((await runOf(s, deployed.runId)).records.filter((r) => r.step === "seal").at(-1)?.data).toMatchObject({
      state: "sealed",
    });
  });

  it("asks no unsealed-stop question in update rollback when the target reports an older installation than the started release", async () => {
    vi.useRealTimers();
    const s = await scenario({
      from: { runtime: "6.0.0", renders: false },
      to: { runtime: "6.1.0" },
      update: { sealTimeoutSeconds: 10 },
    });
    const deployed = await deployUntil(s, "verify");
    s.h.target.sealDelayMs = 300;
    s.h.target.reported = {
      "@michaelthielemann/kestrel": "5.8.1",
      "@michaelthielemann/kestrel-replication-sqlite": "5.8.1",
    };
    s.h.target.packagesFrom = "/srv/site-deployed";
    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", { yes: false });
    const outcome = await rollbackCommand(ctx, run);
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.done);
    expect(s.h.output.warn.join("\n")).not.toContain("seal unsupported");
    const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
    expect(safety).toHaveLength(1);
    expect(safety[0]?.verified).toBe(true);
  });

  it("lists the delivery prefix again after replacing it and replaces what a late render wrote meanwhile", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    await writeAfterUpdate(s);
    const run = await runOf(s, deployed.runId);
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    const late = { done: false };
    const store = ctx.app;
    const wrapped: ObjectStore = {
      ...store,
      copy: async (source, key, options) => {
        await store.copy(source, key, options);
        if (!late.done && key.startsWith(PREFIXES.delivery)) {
          late.done = true;
          await store.put(`${PREFIXES.delivery}late/index.html`, encode("<h1>rendered late</h1>"));
          await store.put(`${PREFIXES.delivery}about/index.html`, encode("<h1>About, rendered late</h1>"));
        }
      },
    };
    ctx.app = wrapped;
    const result = await rollback(ctx, run, { kind: "requested" });
    expect(late.done).toBe(true);
    expect(result.delivery.relisted).toBeGreaterThanOrEqual(2);
    expect(result.delivery.removed).toContain(`${PREFIXES.delivery}late/index.html`);
    await expectCutoverState(s, run.cutoverBackup ?? "");
  });

  it("proves the provenance of the previous release through the applied.json of the generation it promoted again", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    const run = await runOf(s, deployed.runId);
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    await rollback(ctx, run, { kind: "requested" });
    const records = (await runOf(s, deployed.runId)).records;
    const promoted = records.find((r) => r.step === "re-promote" && r.state === "done");
    expect(records.find((r) => r.step === "rollback-verify")?.data).toMatchObject({
      provenance: "applied",
      generation: promoted?.data.generation,
    });
  });

  it("refuses on the cutover path, before anything stops, a run whose running versions name a release before 6, and names the 6.x CLI", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    const run = await runOf(s, deployed.runId);
    const old = {
      ...run,
      versions: {
        from: { "@michaelthielemann/kestrel": "5.8.1", "@michaelthielemann/kestrel-replication-sqlite": "5.8.1" },
        to: run.versions?.to ?? {},
      },
    };
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    const stops = s.h.target.actions.filter((a) => a === "stop").length;
    await expect(rollback(ctx, old, { kind: "requested" })).rejects.toThrow("npx @michaelthielemann/kestrel-cli@6");
    expect(s.h.target.actions.filter((a) => a === "stop").length).toBe(stops);
  });

  it("uploads the saved bits of a deleted previous droplet, and without bits ends with the app stopped on the cutover state", async () => {
    const withBits = await scenario();
    const a = await deployUntil(withBits, "verify");
    const runA = await runOf(withBits, a.runId);
    const file = withBits.h.target.options.dir + "-droplet.json";
    expect(await withBits.h.target.saveDroplet(withBits.previousDroplet, file)).toBe(true);
    await withBits.h.store.put(
      LOCATION + updateKeys.droplet("prod", a.runId, withBits.previousDroplet),
      new Uint8Array(readFileSync(file)),
    );
    withBits.h.target.droplets.delete(withBits.previousDroplet);
    const ctxA = (await continueRun(withBits, a.runId, "update rollback")).ctx;
    const restored = await rollback(ctxA, runA, { kind: "requested" });
    expect(restored.ended).toBe("previous-release");
    expect(withBits.h.target.actions.some((action) => action.startsWith("restore-droplet "))).toBe(true);
    expect(withBits.h.target.release.runtime).toBe("6.0.0");
    await expectCutoverState(withBits, runA.cutoverBackup ?? "");

    const without = await scenario();
    const b = await deployUntil(without, "verify");
    const runB = await runOf(without, b.runId);
    without.h.target.droplets.delete(without.previousDroplet);
    const startsBefore = without.h.target.actions.filter((x) => x === "start").length;
    const ctxB = (await continueRun(without, b.runId, "update rollback")).ctx;
    const stopped = await rollback(ctxB, runB, { kind: "requested" });
    expect(stopped.ended).toBe("stopped");
    expect((await without.h.target.status()).state).toBe("stopped");
    expect(without.h.target.actions.filter((x) => x === "start").length).toBe(startsBefore);
    expect((await newestOrigin(without.h.store))?.kind).toBe("restore");
    expect((await journalSteps(without, b.runId)).slice(-4)).toEqual([
      "restore-droplet failed",
      "start skipped",
      "unpin done",
      "rollback done",
    ]);
  });
});

describe("update rollback", () => {
  it("waits within the sync window for the first sync of the previous release to prove the cutover state", async () => {
    const s = await scenario({ update: { syncWindowSeconds: 3 } });
    const deployed = await deployUntil(s, "verify");
    const run = await runOf(s, deployed.runId);
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    const inner = ctx.app;
    let hiddenUntil = 0;
    const start = s.h.target.start.bind(s.h.target);
    s.h.target.start = async () => {
      await start();
      hiddenUntil = Date.now() + 600;
    };
    const hidden = (key: string): boolean =>
      Date.now() < hiddenUntil && (key.endsWith("/applied.json") || /\/gen\/\d{8}T\d{6}Z-[0-9a-f]+\//.test(key));
    ctx.app = {
      ...inner,
      get: async (key) => (hidden(key) ? null : inner.get(key)),
      list: async (prefix) => (await inner.list(prefix)).filter((info) => !hidden(info.key)),
    };
    ctx.poll = { ...ctx.poll, attempts: 3 };
    const result = await rollback(ctx, run, { kind: "requested" });
    expect(result.ended).toBe("previous-release");
    expect(hiddenUntil).toBeGreaterThan(0);
  });

  it("fails once the sync window has passed without the previous release proving the cutover state", async () => {
    const s = await scenario({ update: { syncWindowSeconds: 3 } });
    const deployed = await deployUntil(s, "verify");
    const run = await runOf(s, deployed.runId);
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    s.h.target.failNextBoot = true;
    let started = 0;
    const start = s.h.target.start.bind(s.h.target);
    s.h.target.start = async () => {
      await start();
      started = Date.now();
    };
    await expect(rollback(ctx, run, { kind: "requested" })).rejects.toThrow(
      /^the previous release did not acknowledge generation \S+ in applied\.json within 3 s \(update\.syncWindowSeconds\)/,
    );
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(3000);
    expect(waited).toBeLessThan(3500);
  });

  it.each(STORE_CLOCKS)(
    "starts the previous release only once this machine and the store are a second past the name of the placed generation, when the store's clock %s",
    async (_what, ahead) => {
      const s = await scenario({ store: storeAhead(ahead) });
      const deployed = await deployUntil(s, "promote");
      expect(deployed.end.failure).toBeNull();
      const { ctx, run } = await continueRun(s, deployed.runId, "update rollback");
      const after = startsAfterNewest(s.h, ahead);
      const result = await rollback(ctx, run, { kind: "requested" });
      expect(result.ended).toBe("previous-release");
      expect(after).toHaveLength(1);
      expect(after[0]).toBeGreaterThanOrEqual(1000);
      expect(after[0]).toBeLessThan(1500);
    },
  );

  it("restores a recorded plain value verbatim, also one that reads like the redaction mask", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    const key = LOCATION + updateKeys.configuration("prod", deployed.runId);
    const recorded: unknown = JSON.parse(new TextDecoder().decode((await s.h.store.get(key)) ?? encode("{}")));
    const env: unknown = typeof recorded === "object" && recorded !== null ? Reflect.get(recorded, "env") : null;
    if (typeof env !== "object" || env === null) throw new Error("the recorded configuration holds no variables");
    Reflect.set(env, "SITE_NAME", { value: "Studio [redacted]" });
    await s.h.store.put(key, encode(JSON.stringify(recorded)));
    s.h.target.configuration.env.SITE_NAME = "Studio, renamed";
    const run = await runOf(s, deployed.runId);
    const { ctx } = await continueRun(s, deployed.runId, "update rollback");
    const result = await rollback(ctx, run, { kind: "requested" });
    expect(result.configuration.set).toContain("SITE_NAME");
    expect(result.configuration.unrestorable).not.toContain("SITE_NAME");
    expect(s.h.target.configuration.env.SITE_NAME).toBe("Studio [redacted]");
  });

  it("rolls back before accept without a question once the stopped release wrote nothing, takes a safety backup after the stop and exits 0", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", { yes: false });
    const outcome = await rollbackCommand(ctx, run);
    expect(outcome).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
    expect(safety).toHaveLength(1);
    expect(safety[0]?.verified).toBe(true);
    expect((await listBackups(ctx)).find((b) => b.id === run.cutoverBackup)?.pinnedBy).toEqual([]);
  });

  it("before accept stops the release first, so a write it has not synced yet is asked about and kept in the safety backup, and starts it again without an answer", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    const app = s.h.target.app;
    if (app === null) throw new Error("the new release does not run");
    app.run(`INSERT INTO pages VALUES ('unsynced', 'Unsynced', 'Written just before the rollback')`);

    const first = await continueRun(s, deployed.runId, "update rollback", { yes: false });
    const refused = await rollbackCommand(first.ctx, first.run);
    expect(refused.exitCode, refused.message).toBe(UPDATE_EXIT.refused);
    expect(refused.message).toContain("rollback-accepted");
    expect(refused.message).toContain("started again");
    expect(s.h.output.info.join("\n")).toContain("pages: 1 newer row(s) dropped");
    expect((await s.h.target.status()).state).toBe("started");
    expect(s.h.target.release.runtime).toBe("7.0.0");
    expect(JSON.stringify(rowsOf(s.h.target.app?.file ?? ""))).toContain("unsynced");

    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", {
      answers: { "rollback-accepted": "prod" },
      yes: false,
    });
    const outcome = await rollbackCommand(ctx, run);
    expect(outcome).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
    expect(safety.length).toBeGreaterThanOrEqual(1);
    const kept = safety.at(-1)?.id ?? "";
    const file = `${s.h.root}/safety.db`;
    writeFileSync(file, (await s.h.store.get(LOCATION + keys.db(kept))) ?? new Uint8Array());
    expect(JSON.stringify(rowsOf(file))).toContain("unsynced");
  });

  it("before accept asks like after accept once the new release wrote since its start, reports what it wrote and takes a safety backup", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    await writeAfterUpdate(s);

    const first = await continueRun(s, deployed.runId, "update rollback", { yes: false });
    const refused = await rollbackCommand(first.ctx, first.run);
    expect(refused.exitCode).toBe(UPDATE_EXIT.refused);
    expect(refused.message).toContain("rollback-accepted");
    expect(s.h.output.info.join("\n")).toContain("pages: 1 newer row(s) dropped, 1 changed row(s) reverted");
    expect((await s.h.target.status()).state).toBe("started");
    expect(s.h.target.release.runtime).toBe("7.0.0");
    expect((await listBackups(first.ctx)).filter((b) => b.kind === "pre-restore")).toEqual([]);

    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", {
      answers: { "rollback-accepted": "prod" },
      yes: false,
    });
    const outcome = await rollbackCommand(ctx, run);
    expect(outcome).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
    expect(safety).toHaveLength(1);
    expect(safety[0]?.verified).toBe(true);
    await expectCutoverState(s, run.cutoverBackup ?? "");
  });

  it("asks for the environment's name and names the missing table when the new release lost its sessions table, and rolls back once it is answered", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    await writeAfterUpdate(s);
    const app = s.h.target.app;
    if (app === null) throw new Error("the new release does not run");
    app.run(`DROP TABLE authn_sessions`);
    await app.sync();

    const first = await continueRun(s, deployed.runId, "update rollback", { yes: false });
    const refused = await rollbackCommand(first.ctx, first.run);
    expect(refused.exitCode).toBe(UPDATE_EXIT.refused);
    expect(refused.message).toContain("rollback-accepted");
    expect(s.h.output.warn.join("\n")).toContain("no authn_sessions table");
    expect(s.h.output.info.join("\n")).toContain("what the rollback discards cannot be listed");
    expect((await s.h.target.status()).state).toBe("started");

    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", {
      answers: { "rollback-accepted": "prod" },
      yes: false,
    });
    expect(await rollbackCommand(ctx, run)).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
  });

  it("after accept refuses with exit 1 without the environment's name as the answer, also with --yes, and with it reports the loss and takes a safety backup", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    await acceptRun(s, deployed.runId);
    await writeAfterUpdate(s);

    for (const [answers, yes] of [
      [{}, true],
      [{ "rollback-accepted": "accept" }, true],
      [{ "rollback-accepted": "staging" }, false],
    ] as const) {
      const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", { answers, yes });
      const refused = await rollbackCommand(ctx, run);
      expect(refused.exitCode, JSON.stringify(answers)).toBe(UPDATE_EXIT.refused);
      expect((await s.h.target.status()).state).toBe("started");
      expect(s.h.target.release.runtime).toBe("7.0.0");
    }

    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", {
      answers: { "rollback-accepted": "prod" },
      yes: false,
    });
    const outcome = await rollbackCommand(ctx, run);
    expect(outcome).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect(s.h.output.info.join("\n")).toContain("pages: 1 newer row(s) dropped, 1 changed row(s) reverted");
    const safety = (await listBackups(ctx)).filter((b) => b.kind === "pre-restore");
    expect(safety).toHaveLength(1);
    expect(safety[0]?.verified).toBe(true);
    await expectCutoverState(s, run.cutoverBackup ?? "");
  });

  it("rolls an accepted major hop back to the release before it while it holds its pin, also after a later verified deploy, which then reads rolled back", async () => {
    const s = await scenario();
    const first = await deployUntil(s, "retire");
    await acceptRun(s, first.runId);
    const second = await deployUntil(s, "retire");
    expect((await runOf(s, second.runId)).state).toBe("verified");
    const { ctx, run } = await continueRun(s, first.runId, "update rollback", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
    });
    const outcome = await rollbackCommand(ctx, run);
    expect(outcome.exitCode, outcome.message).toBe(UPDATE_EXIT.done);
    expect(s.h.target.release.runtime).toBe("6.0.0");
    expect((await runOf(s, second.runId)).state).toBe("rolled-back");
  });

  async function diedInGuard(
    until: "open" | "stop" | "guard",
    written = false,
  ): Promise<{ s: Scenario; runId: string }> {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    if (written)
      s.h.target.app?.run(`INSERT INTO pages VALUES ('unsynced', 'Unsynced', 'Written just before the rollback')`);
    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", {
      ...(written ? { answers: { "rollback-accepted": "prod" } } : {}),
      yes: false,
      steps: {
        rollback: async () => {
          throw new Error("the process ended");
        },
      },
    });
    await rollbackCommand(ctx, run);
    const records = (await runOf(s, deployed.runId)).records;
    const opened = records.map((r) => r.step === RUN_STEP && r.data.command === "update rollback").lastIndexOf(true);
    const last =
      until === "open"
        ? records.findIndex((r, i) => i > opened && r.step === ROLLBACK_GUARD_STEP && r.state === "started")
        : until === "stop"
          ? records.findIndex((r, i) => i > opened && r.step === "stop" && r.state === "done")
          : records.findIndex((r, i) => i > opened && r.step === ROLLBACK_GUARD_STEP && r.state === "done");
    expect(last, until).toBeGreaterThan(opened);
    for (const r of records.slice(last + 1))
      await s.h.store.delete(LOCATION + keys.journal(deployed.runId, r.seq, r.step, r.state));
    if (until === "open") await s.h.target.start();
    expect((await s.h.target.status()).state).toBe(until === "open" ? "started" : "stopped");
    return { s, runId: deployed.runId };
  }

  it("reads a verified run as rolling back when update rollback ended between its stop and the safety backup, names update rollback and refuses resume and accept", async () => {
    const { s, runId } = await diedInGuard("stop");
    const run = await runOf(s, runId);
    expect(run.state).toBe("rolling-back");
    expect(resumeAction(run)).toBeNull();
    expect(nextCommand(run, "update deploy")).toBe(`kestrel update rollback --env prod --run ${runId}`);
    const resumed = await continueRun(s, runId, "update resume");
    expect(await resume(resumed.ctx, resumed.run)).toMatchObject({
      exitCode: UPDATE_EXIT.refused,
      state: "rolling-back",
    });
    const accepting = await continueRun(s, runId, "update accept");
    const refused = await accept(accepting.ctx, accepting.run);
    expect(refused).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
    expect(refused.message).toContain("only a verified deploy can be accepted");

    const { ctx, run: again } = await continueRun(s, runId, "update rollback", { yes: false });
    const outcome = await rollbackCommand(ctx, again);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect((await s.h.target.status()).state).toBe("started");
    expect(s.h.target.release.runtime).toBe("6.0.0");
  });

  for (const command of ["update resume", "update rollback", "update abort"] as const) {
    it(`reads a verified run as rolling back when update rollback ended between its safety backup and the rollback, names update resume, and ${command} finishes it`, async () => {
      const { s, runId } = await diedInGuard("guard", true);
      const run = await runOf(s, runId);
      expect(run.state).toBe("rolling-back");
      expect(resumeAction(run)).toBe("rollback");
      expect(nextCommand(run, "update deploy")).toBe(`kestrel update resume --env prod --run ${runId}`);
      const accepting = await continueRun(s, runId, "update accept");
      expect(await accept(accepting.ctx, accepting.run)).toMatchObject({
        exitCode: UPDATE_EXIT.refused,
        state: "rolling-back",
      });

      const { ctx, run: again } = await continueRun(s, runId, command, {
        yes: false,
        answers: command === "update resume" ? {} : { "rollback-accepted": "prod" },
      });
      const outcome = await { "update resume": resume, "update rollback": rollbackCommand, "update abort": abort }[
        command
      ](ctx, again);
      expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
      expect((await s.h.target.status()).state).toBe("started");
      expect(s.h.target.release.runtime).toBe("6.0.0");
      const after = await runOf(s, runId);
      expect(
        after.records.filter((r) => r.step === "rollback" && r.state === "started").map((r) => r.data.reason),
      ).toEqual([command === "update abort" ? "abort" : "requested"]);
      if (command === "update resume")
        expect(after.records.filter((r) => r.step === ROLLBACK_GUARD_STEP).map((r) => r.state)).toEqual([
          "started",
          "done",
        ]);
    });
  }

  it("lets a later verified deploy read rolled back when update resume runs the rollback of an accepted run whose safety backup was finished", async () => {
    const s = await scenario();
    const first = await deployUntil(s, "retire");
    await acceptRun(s, first.runId);
    const second = await deployUntil(s, "retire");
    const { ctx, run } = await continueRun(s, first.runId, "update rollback", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
      steps: { rollback: async () => Promise.reject(new Error("the process ended")) },
    });
    await rollbackCommand(ctx, run);
    const superseded = (await runOf(s, second.runId)).records.find((r) => r.step === "superseded");
    expect(superseded).toBeDefined();
    if (superseded !== undefined)
      await s.h.store.delete(LOCATION + keys.journal(second.runId, superseded.seq, superseded.step, superseded.state));
    expect((await runOf(s, second.runId)).state).toBe("verified");

    const resumed = await continueRun(s, first.runId, "update resume", { answers: {} });
    const outcome = await resume(resumed.ctx, resumed.run);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
    expect((await runOf(s, second.runId)).state).toBe("rolled-back");
  });

  it("keeps the run rolling back when a second update rollback is refused after a guard that never closed and the app is still stopped", async () => {
    const { s, runId } = await diedInGuard("stop", true);
    const { ctx, run } = await continueRun(s, runId, "update rollback", { yes: false });
    const refused = await rollbackCommand(ctx, run);
    expect(refused).toMatchObject({ exitCode: UPDATE_EXIT.refused });
    expect(refused.message).toContain("rollback-accepted");
    expect((await s.h.target.status()).state).toBe("stopped");
    const after = await runOf(s, runId);
    expect(after.state).toBe("rolling-back");
    expect(nextCommand(after, "update deploy")).toBe(`kestrel update rollback --env prod --run ${runId}`);
    expect((await s.h.target.status()).state).toBe("stopped");
    expect(after.records.filter((r) => r.step === ROLLBACK_GUARD_STEP).map((r) => r.state)).toEqual([
      "started",
      "started",
      "failed",
    ]);
  });

  it("reads the run as before the first guard when a second update rollback is refused while the app still runs", async () => {
    const { s, runId } = await diedInGuard("open", true);
    expect((await runOf(s, runId)).state).toBe("rolling-back");
    const { ctx, run } = await continueRun(s, runId, "update rollback", { yes: false });
    const refused = await rollbackCommand(ctx, run);
    expect(refused).toMatchObject({ exitCode: UPDATE_EXIT.refused });
    expect((await s.h.target.status()).state).toBe("started");
    const after = await runOf(s, runId);
    expect(after.records.filter((r) => r.step === ROLLBACK_GUARD_STEP).map((r) => r.state)).toEqual([
      "started",
      "started",
      "skipped",
    ]);
    expect(after.state).toBe("verified");
  });

  it("reads the run as before once the guard ends without a rollback and starts the app again", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    s.h.target.app?.run(`INSERT INTO pages VALUES ('unsynced', 'Unsynced', 'Written just before the rollback')`);
    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", { yes: false });
    const refused = await rollbackCommand(ctx, run);
    expect(refused).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "verified" });
    expect((await s.h.target.status()).state).toBe("started");
    const guard = (await runOf(s, deployed.runId)).records
      .filter((r) => r.step === ROLLBACK_GUARD_STEP)
      .map((r) => r.state);
    expect(guard).toEqual(["started", "skipped"]);
    expect(nextCommand(await runOf(s, deployed.runId), "update deploy")).toBe(nextCommand(run, "update deploy"));
  });

  it("keeps the run rolling back when the guard ends without a rollback and the app does not start again", async () => {
    const s = await scenario();
    const deployed = await deployUntil(s, "verify");
    s.h.target.app?.run(`INSERT INTO pages VALUES ('unsynced', 'Unsynced', 'Written just before the rollback')`);
    const start = s.h.target.start.bind(s.h.target);
    s.h.target.start = async () => {
      s.h.target.start = start;
      throw new Error("start refused");
    };
    const { ctx, run } = await continueRun(s, deployed.runId, "update rollback", { yes: false });
    const refused = await rollbackCommand(ctx, run);
    expect(refused.exitCode).toBe(UPDATE_EXIT.refused);
    expect(refused.message).toContain("starting the app again failed: start refused; the app may be down");
    const after = await runOf(s, deployed.runId);
    expect(after.state).toBe("rolling-back");
    expect(nextCommand(after, "update deploy")).toBe(`kestrel update rollback --env prod --run ${deployed.runId}`);
  });

  it("refuses to roll back a run a later verified deploy superseded once the run holds no pin, and names the later run", async () => {
    const s = await scenario();
    const first = await deployUntil(s, "retire");
    await acceptRun(s, first.runId);
    const unpinned = await runOf(s, first.runId);
    const { ctx: releasing } = await continueRun(s, first.runId, "update cleanup");
    const { releaseUpdatePin } = await import("./cleanup.ts");
    await releaseUpdatePin(releasing, unpinned.cutoverBackup ?? "", first.runId);
    const second = await deployUntil(s, "retire");
    const { ctx, run } = await continueRun(s, first.runId, "update rollback", {
      answers: { "unsealed-stop": "accept", "rollback-accepted": "prod" },
    });
    const outcome = await rollbackCommand(ctx, run);
    expect(outcome.exitCode).toBe(UPDATE_EXIT.refused);
    expect(outcome.message).toContain(second.runId);
    expect(s.h.target.release.runtime).toBe("7.0.0");
  });
});
