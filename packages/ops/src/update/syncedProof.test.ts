import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { listBackups } from "../backup.ts";
import { LOCATION } from "../harness.fixture.ts";
import { jsonBytes, keys } from "../layout.ts";
import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import { listGenerations } from "../replica.ts";
import { sha256File } from "../sqlite.ts";
import { deploy } from "./deploy.ts";
import { createUpdateHarness, passTime, useVirtualTime, type UpdateHarness } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import { replicaLag } from "./replicaLag.ts";
import { rollbackCommand } from "./rollback.ts";
import {
  UPDATE_EXIT,
  type MigrateInput,
  type MigrateResult,
  type UpdateContext,
  type UpdatePlan,
  type UpdateReceipt,
  type VerifyResult,
} from "./types.ts";

useVirtualTime();

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

function harness(options: Parameters<typeof createUpdateHarness>[0]): UpdateHarness {
  const h = createUpdateHarness(options);
  harnesses.push(h);
  return h;
}

const NOW = Date.UTC(2026, 0, 2, 12);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const STARTED_ON = { generation: "20260102T100000Z", nonce: "n1" };
const OWN = "20260102T100100Z-0123456789ab0123456789ab0123456789abcdef0123";

describe("whether the replica of a running release is current", () => {
  async function replica(options: { clock?: () => number } = {}) {
    const h = harness({ update: { syncWindowSeconds: 120 } });
    const ctx = await h.context();
    const prefix = ctx.env.app.replicaPrefix;
    let at = NOW;
    const bucket = new MemoryBucket("lag", { clock: () => at });
    const store = memoryStore(bucket);
    h.target.status = async () => ({ state: "started", instances: 1 });
    const place = (key: string, content: string | object, age: number): void => {
      at = NOW - age;
      bucket.write(
        `${prefix}gen/${key}`,
        typeof content === "string" ? new TextEncoder().encode(content) : jsonBytes(content),
        "put",
      );
      at = NOW;
    };
    const segment = (seq: number, age: number, lineage = 1, content = "x".repeat(100)): void =>
      place(
        `${OWN}/wal/${String(lineage).padStart(6, "0")}-${String(seq).padStart(6, "0")}-20260102T100100Z.wal`,
        content,
        age,
      );
    place(`${STARTED_ON.generation}/snapshot.db`, "snapshot", 120 * MINUTE);
    place(`${STARTED_ON.generation}/applied.json`, { ...STARTED_ON, restoredAt: 1 }, 119 * MINUTE);
    place(`${OWN}/snapshot.db`, "snapshot", 119 * MINUTE);
    segment(0, 119 * MINUTE);
    const proof = (counts: object | string, age: number): void =>
      place(
        `${OWN}/synced.json`,
        typeof counts === "string"
          ? counts
          : { lineage: 1, lastFrame: 4, segments: 1, at: NOW - age, durationMs: 200, ...counts },
        age,
      );
    const lag = async (refuseSealed = true): Promise<string | null> =>
      (
        await replicaLag({ ...ctx, app: store, clock: options.clock ?? (() => NOW) }, STARTED_ON, {
          wait: false,
          refuseSealed,
        })
      ).cause?.message ?? null;
    return { bucket, place, segment, proof, lag };
  }

  it("is shown by the record of a sync within the window, though nothing was written for hours", async () => {
    const run = await replica();
    expect(await run.lag()).toMatch(
      /^the newest object of the running release in the replica is from 2026-01-02T10:01:00\.000Z, more than 120 s ago/,
    );
    run.proof({}, 30 * SECOND);
    expect(await run.lag()).toBeNull();
  });

  it("is not shown by a recent generation that an earlier instance sealed, since the running one has shipped nothing yet", async () => {
    const run = await replica();
    run.segment(0, 10 * SECOND);
    run.proof({}, 10 * SECOND);
    expect(await run.lag()).toBeNull();
    run.place(`${OWN}/sealed.json`, { lineage: 1, lastFrame: 4, segments: 1, at: NOW - 5 * SECOND }, 5 * SECOND);
    expect(await run.lag()).toBe(
      `the running release has shipped nothing yet since an instance of it stopped in order and sealed generation ${OWN}, so the replica does not show whether anything was saved since`,
    );
    expect(await run.lag(false)).toBeNull();
  });

  it("is judged by when the store took the record, not by the time the app wrote into it", async () => {
    const run = await replica();
    run.proof({ at: NOW }, 10 * MINUTE);
    expect(await run.lag()).toBe(
      "the last complete sync of the running release that the replica shows is from 2026-01-02T11:49:59.800Z, more than 120 s ago (update.syncWindowSeconds), so the replica does not show whether anything was saved since",
    );
    run.proof({ at: 1 }, 30 * SECOND);
    expect(await run.lag()).toBeNull();
  });

  it("is judged by the store's clock on a machine whose clock runs ahead", async () => {
    const run = await replica({ clock: () => NOW + 20 * SECOND });
    run.proof({}, 110 * SECOND);
    expect(await run.lag()).toBeNull();
    run.proof({}, 130 * SECOND);
    expect(await run.lag()).toContain("the last complete sync of the running release");
  });

  it.each([
    ["cut off", '{"lineage":1,'],
    ["of another kind", { segments: "one" }],
    ["with a count below zero", { segments: -1 }],
    ["with a fraction of a frame", { lastFrame: 0.5 }],
    ["with a negative lineage", { lineage: -1 }],
    ["with more segments than a number can count", { segments: 1e300 }],
    ["without the time the sync took", { durationMs: undefined }],
    ["with a text as the time the sync took", { durationMs: "200" }],
    ["with a negative time the sync took", { durationMs: -1 }],
    ["with a fraction of a millisecond", { durationMs: 0.5 }],
    ["with a longer sync than the time a release writes such records", { durationMs: 24 * 60 * MINUTE + 1 }],
    ["with a time the sync took that is no date before the store's", { durationMs: 9e15 }],
    [
      "with an endless sync",
      JSON.stringify({ lineage: 1, lastFrame: 4, segments: 1, at: NOW, durationMs: 0 }).replace(
        '"durationMs":0',
        '"durationMs":1e999',
      ),
    ],
  ])("is not shown while the record is %s, even next to a recent segment", async (_what, content) => {
    const run = await replica();
    run.segment(0, 10 * SECOND);
    expect(await run.lag()).toBeNull();
    run.proof(content, 10 * SECOND);
    expect(await run.lag()).toBe(
      `gen/${OWN}/synced.json cannot be read as the record of a sync, so the replica does not show whether it holds everything the running release saved`,
    );
  });

  it("is not shown while the listing lacks a segment that the record counts, even next to a recent segment", async () => {
    const run = await replica();
    run.segment(0, 10 * SECOND);
    run.proof({ segments: 3, lastFrame: 9 }, 5 * SECOND);
    expect(await run.lag()).toBe(
      `gen/${OWN}/synced.json counts 3 segment(s), the listing of the replica shows 1 of them, so the replica does not show everything the running release saved`,
    );
  });

  it("is not shown by a damaged record that counts more segments than anything could hold", async () => {
    const run = await replica();
    run.proof({ segments: Number.MAX_SAFE_INTEGER }, 5 * SECOND);
    expect(await run.lag()).toContain(
      `counts ${Number.MAX_SAFE_INTEGER} segment(s), the listing of the replica shows 1 of them`,
    );
  });

  it("is shown when the second listing has the segment that the first one lacked", async () => {
    const run = await replica();
    run.segment(1, 60 * SECOND);
    run.proof({ segments: 2, lastFrame: 9 }, 5 * SECOND);
    const added = [...run.bucket.objects].find(([key]) => key.includes("/wal/000001-000001-"))?.[1];
    if (added === undefined) throw new Error("no second segment");
    added.visibleAfterLists = 1;
    expect(await run.lag()).toBeNull();
  });

  it.each([
    ["is of an older log than a segment it counts", { lineage: 1, segments: 2 }, 2],
    ["counts no frame of a log that a segment holds frames of", { lineage: 1, lastFrame: 0, segments: 2 }, 1],
  ])("is not shown when the record %s", async (_what, counts, lineage) => {
    const run = await replica();
    run.segment(1, 10 * SECOND, lineage);
    run.proof(counts, 10 * SECOND);
    expect(await run.lag()).toBe(
      `gen/${OWN}/synced.json contradicts the segments of its generation, so the replica does not show whether it holds everything the running release saved`,
    );
  });

  it("is judged by the start of the sync, since the record covers nothing that was saved while the sync ran", async () => {
    const run = await replica();
    run.proof({ durationMs: 90 * SECOND }, 25 * SECOND);
    expect(await run.lag()).toBeNull();
    run.proof({ durationMs: 90 * SECOND }, 35 * SECOND);
    expect(await run.lag()).toContain(
      "the last complete sync of the running release that the replica shows is from 2026-01-02T11:57:55.000Z, more than 120 s ago",
    );
  });

  it("is not shown by a snapshot or a segment that a long sync wrote last, when the record counts them", async () => {
    const run = await replica();
    run.place(`${OWN}/snapshot.db`, "snapshot", 6 * SECOND);
    run.segment(0, 5 * SECOND);
    expect(await run.lag()).toBeNull();
    run.proof({ durationMs: 5 * MINUTE }, 5 * SECOND);
    expect(await run.lag()).toContain(
      "the last complete sync of the running release that the replica shows is from 2026-01-02T11:54:55.000Z",
    );
  });

  it("is shown when a segment came after the record, which counts only up to its own time", async () => {
    const run = await replica();
    run.segment(1, 5 * SECOND);
    run.proof({}, 10 * MINUTE);
    expect(await run.lag()).toBeNull();
  });

  it("is not shown by the record of a generation before the newest one", async () => {
    const run = await replica();
    run.proof({}, 10 * SECOND);
    run.place(`${OWN.replace("T100100Z", "T110000Z")}/snapshot.db`, "snapshot", 60 * MINUTE);
    expect(await run.lag()).toContain(
      "the newest object of the running release in the replica is from 2026-01-02T11:00:00.000Z",
    );
  });

  it("is shown by a recent segment alone, as a release before 7 leaves it", async () => {
    const run = await replica();
    run.segment(1, 60 * SECOND);
    expect(await run.lag()).toBeNull();
  });
});

const FAILED: VerifyResult = {
  verdict: "failed",
  checks: [{ name: "ready", ok: false, hard: true, detail: "answers 503" }],
  ready: { outcome: "not-ready", status: 503 },
  ownGeneration: null,
};

describe("an update whose release syncs while nobody saves anything", { timeout: 60_000 }, () => {
  async function deploying(
    verify: (h: UpdateHarness) => Promise<void>,
  ): Promise<{ h: UpdateHarness; ctx: UpdateContext }> {
    const h = harness({ from: { renders: false }, to: { renders: false }, update: { syncWindowSeconds: 1 } });
    await h.target.start();
    await h.target.app?.seed();
    const migrateCopy = async (ctx: UpdateContext, input: MigrateInput): Promise<MigrateResult> => {
      const data = await ctx.backups.get(LOCATION + keys.db(input.cutoverBackup));
      if (data === null) throw new Error("no cutover database");
      writeFileSync(input.outFile, data);
      return { sha256: sha256File(input.outFile), storage: [], content: [], changedTables: [] };
    };
    const ctx = await h.context({
      steps: {
        migrateCopy,
        verify: async () => {
          await h.target.app?.sync();
          await passTime(1200);
          await verify(h);
          return FAILED;
        },
      },
    });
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
    return { h, ctx };
  }

  const objects = async (h: UpdateHarness, ctx: UpdateContext): Promise<string[]> =>
    (await listGenerations(h.store, ctx.env.app.replicaPrefix)).flatMap((g) =>
      g.segments.map((segment) => segment.key),
    );

  it("goes back on its own when the verification fails", async () => {
    let before: string[] = [];
    let after: string[] = [];
    const { h, ctx } = await deploying(async (running) => {
      before = await objects(running, ctx);
      await running.target.app?.sync();
      after = await objects(running, ctx);
    });
    const outcome = await deploy(ctx);
    expect(after).toEqual(before);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    expect(outcome.message).toContain("it discarded nothing but login sessions");
    expect(h.target.release.runtime).toBe("6.0.0");
  });

  it("is held, and asks by hand, once it stopped syncing", async () => {
    let verified = 0;
    const { h, ctx } = await deploying(async () => {
      verified = Date.now();
    });
    const outcome = await deploy(ctx);
    const waited = Date.now() - verified;
    expect(waited).toBeGreaterThanOrEqual(1000);
    expect(waited).toBeLessThan(1500);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(outcome.message).toContain(
      "could not be read: the last complete sync of the running release that the replica shows is from ",
    );
    expect((await h.target.status()).state).toBe("started");
    const run = await readUpdateRun(ctx, ctx.run.id);
    const refused = await rollbackCommand(await h.context({ run, answers: {} }), run);
    expect(refused.message).toContain('"stale-replica" needs an answer');
  });

  it("is held with a page that was committed after the last sync and found once the app is stopped", async () => {
    const { h, ctx } = await deploying(async (running) => {
      const { app } = running.target;
      if (app === null) throw new Error("the new release does not run");
      await app.sync();
      app.run("INSERT INTO pages VALUES ('late', 'Saved after the last sync', 'Kept')");
    });
    const outcome = await deploy(ctx);
    expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
    expect(outcome.message).toContain("pages (1 added)");
    expect((await h.target.status()).state).toBe("started");
    expect(JSON.stringify(h.target.app?.rows("pages"))).toContain("Saved after the last sync");
    expect(
      (await listBackups({ envName: "prod", backups: h.store, location: LOCATION })).filter(
        (b) => b.kind === "pre-restore",
      ),
    ).toEqual([]);
  });
});
