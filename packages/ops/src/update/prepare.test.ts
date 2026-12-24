import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { err, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { storageMigrationFailed, type ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { OpsError } from "../errors.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { Interrupt, Interrupted } from "../interrupt.ts";
import { checkGate } from "./gate.ts";
import { createUpdateHarness, type UpdateHarness, type UpdateHarnessOptions } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { prepare } from "./prepare.ts";
import type { ReadyProbe } from "./target.ts";
import type * as Storages from "./storages.ts";

const storages = vi.hoisted(() => ({ list: [] as ModuleStorage[] }));
vi.mock("./storages.ts", async (importOriginal) => ({ ...(await importOriginal<typeof Storages>()), releaseStorages: async () => storages.list }));

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  storages.list = [];
  for (const h of harnesses.splice(0)) await h.dispose();
});

async function seeded(options: UpdateHarnessOptions = {}): Promise<{ h: UpdateHarness; mark: number }> {
  const h = createUpdateHarness(options);
  harnesses.push(h);
  const scope = join(h.releaseDir, "node_modules", "@michaelthielemann");
  mkdirSync(scope, { recursive: true });
  symlinkSync(resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..", "persistence-sqlite"), join(scope, "kestrel-persistence-sqlite"));
  await h.target.start();
  await h.target.app?.seed();
  return { h, mark: h.bucket?.writes.length ?? 0 };
}

function movingOriginals(failing: boolean): ModuleStorage {
  let moved = false;
  return {
    module: "media/default",
    version: "6.0.0",
    convertsFrom: "5.0.0",
    migrations: [
      {
        id: "media-default:key-layout",
        introducedIn: "6.0.0",
        kind: "auto",
        blobWrites: true,
        summary: "copies an original to its new key",
        detect: async () => ok({ pending: moved ? 0 : 1, sample: [] }),
        plan: async () => ok({ counts: { originals: 1 }, notes: [] }),
        apply: async (ctx) => {
          if (failing) return err(storageMigrationFailed("an original cannot be read"));
          const copied = await ctx.blobOps.copy(`${PREFIXES.media}m1/harbour.jpg`, `${PREFIXES.media}m1/original`);
          if (!copied.ok) return copied;
          moved = true;
          return ok({ counts: { originals: 1 }, notes: [] });
        },
      },
    ],
  };
}

const appWrites = (h: UpdateHarness, mark: number): string[] => (h.bucket?.writes.slice(mark) ?? []).map((w) => w.key).filter((key) => !key.startsWith(LOCATION));

describe("preparing an update", { timeout: 30_000 }, () => {
  it("writes one receipt with the version change and the plan hash, which the gate of the deploy matches", async () => {
    const { h, mark } = await seeded();
    const ctx = await h.context({ command: "update prepare" });
    const { receipt, outcome } = await prepare(ctx, { fullMedia: false });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.state).toBe("prepared");
    expect(receipt.versions.to).toEqual(versionSet(ctx.release.versions));
    expect(receipt.versions.from?.["@michaelthielemann/kestrel"]).toBe("6.0.0");
    expect(receipt.planHash).toBe(planHash(receipt.plan));
    expect(receipt.rehearsal.ok).toBe(true);
    const listed = await h.store.list(LOCATION + updateKeys.receipts("prod", receipt.planHash));
    expect(listed.map((i) => i.key)).toEqual([LOCATION + updateKeys.receipt("prod", receipt.planHash, ctx.run.id)]);
    expect(h.target.actions).toEqual(["start"]);
    expect(appWrites(h, mark)).toEqual([]);
    const deploying = await h.context();
    expect((await checkGate(deploying, receipt.plan, [])).receipt?.runId).toBe(ctx.run.id);
  });

  it("rehearses a migration that writes blobs without writing into the app's store", async () => {
    const { h, mark } = await seeded();
    storages.list = [movingOriginals(false)];
    const ctx = await h.context({ command: "update prepare" });
    const { receipt } = await prepare(ctx, { fullMedia: true });
    expect(receipt.plan.storage.map((m) => m.id)).toEqual(["media-default:key-layout"]);
    expect(receipt.rehearsal.checks.find((c) => c.name === "storage-migrations")).toMatchObject({ ok: true });
    expect(await h.store.head(`${PREFIXES.media}m1/original`)).toBeNull();
    expect(appWrites(h, mark)).toEqual([]);
    expect(h.target.actions).toEqual(["start"]);
  });

  it("writes no receipt and ends with exit 2 when the target does not check the readiness of the release", async () => {
    const { h } = await seeded();
    const preflight = h.target.preflight.bind(h.target);
    h.target.preflight = async () => ({ ...(await preflight()), readinessChecked: false });
    const ctx = await h.context({ command: "update prepare" });
    const error = await prepare(ctx, { fullMedia: false }).then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(OpsError);
    expect(error instanceof OpsError ? error.exitCode : null).toBe(2);
    expect(error instanceof Error ? error.message : "").toContain("readiness");
    expect(await h.store.list(`${LOCATION}updates/prod/receipts/`)).toEqual([]);
  });

  it("writes no receipt and ends with exit 2 when the host names a table with stored content as instance state", async () => {
    const { h } = await seeded();
    const ctx = await h.context({ command: "update prepare" });
    ctx.host = { instanceStateTables: ["render_status", "media_items"] };
    const error = await prepare(ctx, { fullMedia: false }).then(
      () => null,
      (cause: unknown) => cause,
    );
    if (!(error instanceof OpsError)) throw new Error("a refusal expected");
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain("instanceStateTables of the ops hook names media_items (the media library): ");
    expect(await h.store.list(`${LOCATION}updates/prod/receipts/`)).toEqual([]);
  });

  it("writes no receipt and ends with exit 1 when the rehearsal fails", async () => {
    const { h, mark } = await seeded();
    storages.list = [movingOriginals(true)];
    const ctx = await h.context({ command: "update prepare" });
    const error = await prepare(ctx, { fullMedia: false }).then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(OpsError);
    expect(error instanceof OpsError ? error.exitCode : null).toBe(1);
    expect(await h.store.list(`${LOCATION}updates/prod/receipts/`)).toEqual([]);
    expect(h.target.actions).toEqual(["start"]);
    expect(appWrites(h, mark)).toEqual([]);
    const run = await readUpdateRun(ctx, ctx.run.id);
    expect(run.state).toBe("untouched");
    expect(run.records.find((r) => r.step === "rehearsal" && r.state === "failed")).toBeDefined();
  });
});

describe("the readiness check of the running app in prepare", { timeout: 30_000 }, () => {
  const failures: Array<[string, ReadyProbe]> = [
    ["403", { outcome: "unverifiable", status: 403, reason: "the readiness check is not allowed from here" }],
    ["404", { outcome: "unverifiable", status: 404, reason: "the readiness check answered 404" }],
    ["a timeout", { outcome: "unverifiable", status: null, reason: "no answer within 5000 ms", unanswered: true }],
    ["no connection", { outcome: "unverifiable", status: null, reason: "no connection", unanswered: true }],
  ];

  it.each(failures)("warns, writes the receipt and ends with exit 0 when the check answers %s, with and without update.refuseUnreachableReadiness", async (_name, probe) => {
    for (const refuse of [undefined, true]) {
      const { h } = await seeded(refuse === undefined ? {} : { update: { refuseUnreachableReadiness: refuse } });
      h.target.probeReady = async () => probe;
      const { outcome } = await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
      expect(outcome.exitCode, outcome.message).toBe(0);
      expect(h.output.warn.filter((line) => line.includes("readiness"))).toHaveLength(1);
      expect(h.output.warn.join("\n")).toContain(probe.outcome === "unverifiable" ? probe.reason : "");
      expect((await h.store.list(`${LOCATION}updates/prod/receipts/`)).length).toBeGreaterThan(0);
    }
  });

  it("ends the rehearsal when a signal ends one of its checks", async () => {
    const { h, mark } = await seeded();
    const ctx = await h.context({ command: "update prepare", checkDatabase: () => Promise.reject(new Interrupted("SIGINT")) });
    await expect(prepare(ctx, { fullMedia: false })).rejects.toMatchObject({ exitCode: 1, message: "rehearsal: interrupted by SIGINT" });
    expect(appWrites(h, mark)).toEqual([]);
  });

  it("names the signal as the cause when it ended the check of the release's configuration", async () => {
    const { h } = await seeded();
    const interrupt = new Interrupt();
    h.target.checkReleaseConfiguration = async () => {
      interrupt.receive("SIGINT");
      throw new Error("the program of a credential source ended");
    };
    await expect(prepare({ ...(await h.context({ command: "update prepare" })), interrupt }, { fullMedia: false })).rejects.toMatchObject({ exitCode: 1, message: "preflight: the configuration of the release: interrupted by SIGINT" });
  });

  it("gives no warning when the check answers ready or the app does not run", async () => {
    const { h } = await seeded();
    await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
    expect(h.output.warn.join("\n")).not.toContain("readiness");
    const stopped = createUpdateHarness();
    harnesses.push(stopped);
    stopped.target.probeReady = async () => ({ outcome: "unverifiable", status: 403, reason: "forbidden" });
    const ctx = await stopped.context({ command: "update prepare" });
    await prepare(ctx, { fullMedia: false }).catch(() => undefined);
    expect(stopped.output.warn.join("\n")).not.toContain("readiness");
  });
});

describe("the running release prepare checks", { timeout: 30_000 }, () => {
  const warned = (h: UpdateHarness): string => h.output.warn.join("\n");

  it("warns when the running versions are unknown and names how to make them known", async () => {
    const { h } = await seeded();
    h.target.reported = {};
    const { outcome } = await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
    expect(outcome.exitCode, outcome.message).toBe(0);
    expect(warned(h)).toContain("the running versions are unknown");
    expect(h.output.hints).toContain("point the target's dir at an installation of the running release and run update prepare again");
  });

  it("gives no warning when the target names the running versions", async () => {
    const { h } = await seeded();
    await prepare(await h.context({ command: "update prepare" }), { fullMedia: false });
    expect(warned(h)).not.toContain("running versions are unknown");
  });

  it("refuses a running release before 6 with exit 1, writes no receipt and names the 6.x CLI", async () => {
    const { h } = await seeded({ from: { runtime: "5.8.1" } });
    const error: unknown = await prepare(await h.context({ command: "update prepare" }), { fullMedia: false }).then(() => null, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(OpsError);
    expect(error instanceof OpsError ? error.exitCode : null).toBe(1);
    expect(String(error)).toContain("the app runs 5.8.1, a release before 6");
    expect(String(error)).toContain("npx @michaelthielemann/kestrel-cli@6");
    expect(await h.store.list(`${LOCATION}updates/prod/receipts/`)).toEqual([]);
  });
});
