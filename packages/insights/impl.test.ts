import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  boot,
  defineModule,
  definePipeline,
  failure,
  silentLogger,
  type GroupEndEvent,
  type Kestrel,
} from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { ok } from "@michaelthielemann/kestrel/result";
import { insightsContractTests } from "@michaelthielemann/kestrel-contracts/insights2.contract.test";
import { createInsights, percentile } from "./impl.ts";
import { SAMPLE_MS } from "./load.ts";
import module from "./module.ts";

let gate: Promise<void> = Promise.resolve();
let scopeFailure: "begin" | "timeout" | undefined;
let timedOutCalls = 0;

const probe = defineModule({
  name: "probe/test",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  atomicScope: async (_instance, _info, body) => {
    const phase = scopeFailure;
    if (phase === undefined) return { kind: "settled", verdict: await body() };
    if (phase === "timeout") await body();
    return { kind: "failed", phase, error: failure("TRANSIENT", "the store is busy") };
  },
  usage: () => ({
    busyMs: 0,
    waits: { count: timedOutCalls, over10Ms: timedOutCalls, timedOut: timedOutCalls, totalMs: 0, maxMs: 0 },
  }),
  steps: () => ({
    keep: async (ctx: Context) => (ctx.query.refuse === "yes" ? ctx.fail("CONFLICT", "no") : ok(ctx)),
    pass: async (ctx: Context) => ok({ ...ctx, result: "ok" }),
    deny: async (ctx: Context) => ctx.fail("FORBIDDEN", "no"),
    identify: async (ctx: Context) => ok({ ...ctx, identity: { id: "probe-secret", claims: {} } }),
    full: async (ctx: Context) =>
      ctx.fail(
        failure("TRANSIENT", "not stored", {
          cause: new Error("probe-secret"),
          details: { reason: ctx.query.reason ?? "probe-reason", path: "probe-secret" },
          hint: "probe-secret",
        }),
      ),
    numbered: async (ctx: Context) =>
      ctx.fail({ ...failure("TRANSIENT", "not stored", { details: { reason: 7 } }), code: "no code at all" }),
    boom: async () => {
      throw new Error("bug");
    },
    hold: async (ctx: Context) => {
      await gate;
      return ok({ ...ctx, result: "ok" });
    },
  }),
  describe: () => ({
    keep: { summary: "write inside a group", reads: [], writes: [], atomicSafe: true },
    pass: { summary: "pass", reads: [], writes: ["result"], output: { type: "string" } },
    deny: { summary: "deny", reads: [], writes: [] },
    identify: { summary: "sign a caller in", reads: [], writes: ["identity"] },
    full: { summary: "fail with everything a failure carries", reads: [], writes: [] },
    numbered: { summary: "fail with a reason and a code that are none", reads: [], writes: [] },
    boom: { summary: "boom", reads: [], writes: [] },
    hold: { summary: "wait for the test gate", reads: [], writes: ["result"], output: { type: "string" } },
  }),
});

async function booted(): Promise<Kestrel> {
  return boot({
    config: {
      modules: [
        { use: "./probe.ts", config: {} },
        { use: "@michaelthielemann/kestrel-insights", config: {} },
      ],
      triggers: [{ http: "GET /pass", pipeline: "pass" }],
      http: null,
    },
    modules: { "./probe.ts": probe, "@michaelthielemann/kestrel-insights": module },
    pipelines: [
      definePipeline({ name: "pass", steps: ["probe.pass"] }),
      definePipeline({ name: "deny", steps: ["probe.deny"] }),
      definePipeline({ name: "full", steps: ["probe.identify", "probe.full"] }),
      definePipeline({ name: "grouped", steps: ["probe.identify", { atomic: ["probe.keep"] }] }),
      definePipeline({ name: "numbered", steps: ["probe.numbered"] }),
      definePipeline({ name: "boom", steps: ["probe.boom"] }),
      definePipeline({ name: "hold", steps: ["probe.hold"] }),
    ],
    logger: silentLogger,
  });
}

const http = { kind: "http" as const, name: "GET /pass" };

beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }));
afterEach(() => void vi.useRealTimers());

insightsContractTests(async () => {
  timedOutCalls = 0;
  const kestrel = await booted();
  return {
    insights: boundaryCast<ReturnType<typeof createInsights>>(kestrel.contracts.get(module.provides[0]!), "host"),
    run: async () => void (await kestrel.run("pass", { trigger: http })),
    pipeline: "pass",
    fail: async (requestId, reason) =>
      void (await kestrel.run("full", {
        trigger: http,
        query: reason === undefined ? {} : { reason },
        ...(requestId === undefined ? {} : { headers: { "x-request-id": requestId } }),
      })),
    group: async (end) => {
      scopeFailure = end === "begin" || end === "timeout" ? end : undefined;
      await kestrel.run("grouped", {
        trigger: http,
        query: end === "rollback" ? { refuse: "yes" } : {},
        headers: { "x-request-id": "probe-secret" },
      });
      scopeFailure = undefined;
    },
    groupPipeline: "grouped",
    timeOutCall: () => void (timedOutCalls += 1),
    endSample: () => void vi.advanceTimersByTime(SAMPLE_MS),
  };
});

describe("percentile", () => {
  it("uses the nearest rank", () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4], 0.95)).toBe(4);
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(hundred, 0.5)).toBe(50);
    expect(percentile(hundred, 0.95)).toBe(95);
  });
});

describe("insights aggregation", () => {
  it("counts ok, failed and errored runs per pipeline and per step", async () => {
    const kestrel = await booted();
    const insights = boundaryCast<ReturnType<typeof createInsights>>(
      kestrel.contracts.get(module.provides[0]!),
      "host",
    );
    for (let i = 0; i < 3; i++) await kestrel.run("pass", { trigger: http });
    await kestrel.run("deny", { trigger: http });
    await kestrel.run("boom", { trigger: http });
    const stats = insights.stats();
    expect(stats.runs).toEqual({ active: 0, total: 5, failed: 2, errors: 1 });
    expect(stats.pipelines.map((p) => [p.name, p.count, p.failed, p.errors])).toEqual([
      ["boom", 1, 1, 1],
      ["deny", 1, 1, 0],
      ["pass", 3, 0, 0],
    ]);
    expect(stats.steps.map((s) => [s.pipeline, s.step, s.count, s.failed, s.errors])).toEqual([
      ["boom", "probe.boom", 1, 1, 1],
      ["deny", "probe.deny", 1, 1, 0],
      ["pass", "probe.pass", 3, 0, 0],
    ]);
    await kestrel.stop();
  });

  it("counts active runs while a pipeline is in flight", async () => {
    let clock = 1000;
    const insights = createInsights({ now: () => clock, processStartedAt: 0 });
    insights.observer.runStart!({ runId: "r", pipeline: "p", trigger: http, at: 1000 });
    expect(insights.stats().runs.active).toBe(1);
    clock = 1005;
    insights.observer.runEnd!({
      runId: "r",
      pipeline: "p",
      trigger: http,
      at: 1000,
      ms: 5,
      status: 200,
      outcome: "ok",
    });
    expect(insights.stats().runs).toEqual({ active: 0, total: 1, failed: 0, errors: 0 });
    expect(insights.stats().pipelines[0]).toEqual({
      name: "p",
      count: 1,
      failed: 0,
      errors: 0,
      p50Ms: 5,
      p95Ms: 5,
      maxMs: 5,
      lastAt: 1005,
    });
  });

  it("counts event-triggered runs per event name", async () => {
    const kestrel = await booted();
    const insights = boundaryCast<ReturnType<typeof createInsights>>(
      kestrel.contracts.get(module.provides[0]!),
      "host",
    );
    await kestrel.run("pass", { trigger: { kind: "event", name: "thing.done" } });
    await kestrel.run("pass", { trigger: { kind: "event", name: "thing.done" } });
    await kestrel.run("pass", { trigger: http });
    const events = insights.stats().events;
    expect(events).toMatchObject([{ name: "thing.done", count: 2 }]);
    expect(typeof events[0]?.lastAt).toBe("number");
    await kestrel.stop();
  });

  it("stamps a run's end with its clock, never later than the clock, when a whole-millisecond start and a fractional duration add up past it", () => {
    const insights = createInsights({ now: () => 1000, processStartedAt: 0 });
    insights.observer.runEnd!({
      runId: "r",
      pipeline: "p",
      trigger: http,
      at: 999,
      ms: 1.19,
      status: 500,
      outcome: "error",
      code: "INTERNAL",
    });
    expect(insights.stats().pipelines[0]?.lastAt).toBe(1000);
    expect(insights.stats().recentFailures[0]?.at).toBe(1000);
    expect(insights.stats().recentFailures[0]?.ms).toBe(1.19);
  });

  it("keeps only the last sampleSize durations for the percentiles but every count", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, sampleSize: 4 });
    for (const ms of [100, 100, 100, 1, 2, 3, 4])
      insights.observer.runEnd!({ runId: "r", pipeline: "p", trigger: http, at: 0, ms, status: 200, outcome: "ok" });
    expect(insights.stats().pipelines[0]).toMatchObject({ count: 7, p50Ms: 2, p95Ms: 4 });
  });

  it("keeps the longest duration of a pipeline and of a step after the samples of the percentiles have moved on", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, sampleSize: 2 });
    for (const ms of [3, 900, 1, 2]) {
      insights.observer.runEnd!({ runId: "r", pipeline: "p", trigger: http, at: 0, ms, status: 200, outcome: "ok" });
      insights.observer.stepEnd!({
        runId: "r",
        pipeline: "p",
        step: "s",
        at: 0,
        ms: ms / 2,
        status: 200,
        outcome: "ok",
      });
    }
    expect(insights.stats().pipelines[0]).toMatchObject({ p95Ms: 2, maxMs: 900 });
    expect(insights.stats().steps[0]).toMatchObject({ p95Ms: 1, maxMs: 450 });
  });

  it("counts the ends of a group per pipeline and number, by verdict and by the phase the store failed in", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, sampleSize: 3 });
    const end = (event: Partial<GroupEndEvent>) =>
      insights.observer.groupEnd!({ pipeline: "save", group: 1, waitMs: 1, ...event });
    end({ holdMs: 500, verdict: "commit" });
    end({ holdMs: 10, waitMs: 70, verdict: "commit" });
    end({ holdMs: 20, verdict: "rollback" });
    end({ holdMs: 30, failed: "commit" });
    end({ waitMs: 15000, failed: "begin" });
    end({ group: 2, holdMs: 5000, failed: "timeout" });
    end({ group: 2, holdMs: 7, failed: "rollback" });
    end({ group: 2, holdMs: 8 });
    end({ pipeline: "import", holdMs: 4, verdict: "commit" });
    expect(insights.stats().groups).toEqual([
      {
        pipeline: "import",
        group: 1,
        count: 1,
        rollbacks: 0,
        failed: { begin: 0, commit: 0, rollback: 0, timeout: 0 },
        holdP50Ms: 4,
        holdP95Ms: 4,
        holdMaxMs: 4,
        waitMaxMs: 1,
      },
      {
        pipeline: "save",
        group: 1,
        count: 5,
        rollbacks: 1,
        failed: { begin: 1, commit: 1, rollback: 0, timeout: 0 },
        holdP50Ms: 20,
        holdP95Ms: 30,
        holdMaxMs: 500,
        waitMaxMs: 15000,
      },
      {
        pipeline: "save",
        group: 2,
        count: 3,
        rollbacks: 0,
        failed: { begin: 0, commit: 0, rollback: 1, timeout: 1 },
        holdP50Ms: 8,
        holdP95Ms: 5000,
        holdMaxMs: 5000,
        waitMaxMs: 1,
      },
    ]);
  });

  it("has times of zero for a group that never began", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0 });
    insights.observer.groupEnd!({ pipeline: "save", group: 1, waitMs: 15000, failed: "begin" });
    expect(insights.stats().groups).toMatchObject([
      { count: 1, holdP50Ms: 0, holdP95Ms: 0, holdMaxMs: 0, waitMaxMs: 15000 },
    ]);
  });

  it("keeps the newest failed runs with code, step and message and no stack", async () => {
    const kestrel = await booted();
    const insights = boundaryCast<ReturnType<typeof createInsights>>(
      kestrel.contracts.get(module.provides[0]!),
      "host",
    );
    await kestrel.run("pass", { trigger: http });
    await kestrel.run("deny", { trigger: http });
    await kestrel.run("boom", { trigger: http });
    const failures = insights.stats().recentFailures;
    expect(failures.map((f) => [f.pipeline, f.status, f.code, f.step, f.message])).toEqual([
      ["boom", 500, "INTERNAL", "probe.boom", "boom/probe.boom: unexpected Error"],
      ["deny", 403, "FORBIDDEN", "probe.deny", "no"],
    ]);
    expect(failures[0]?.trigger).toEqual(http);
    expect(typeof failures[0]?.runId).toBe("string");
    expect(failures[0]?.at).toBeLessThan(Date.now() + 1);
    expect(failures[0]?.ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(failures)).not.toContain("impl.test.ts");
    await kestrel.stop();
  });

  it("leaves out a reason that is no text and a code that is a sentence", async () => {
    const kestrel = await booted();
    const insights = boundaryCast<ReturnType<typeof createInsights>>(
      kestrel.contracts.get(module.provides[0]!),
      "host",
    );
    await kestrel.run("numbered", { trigger: http });
    expect(insights.stats().recentFailures).toMatchObject([{ status: 503, message: "not stored" }]);
    expect(
      Object.keys(insights.stats().recentFailures[0]!).filter((key) => key === "code" || key === "reason"),
    ).toEqual([]);
    await kestrel.stop();
  });

  it("drops the oldest failures once the ring buffer is full", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, recentFailureSize: 2 });
    for (const code of ["A", "B", "C"])
      insights.observer.runEnd!({
        runId: code,
        pipeline: "p",
        trigger: http,
        at: 0,
        ms: 1,
        status: 500,
        outcome: "error",
        code,
      });
    expect(insights.stats().recentFailures.map((f) => f.code)).toEqual(["C", "B"]);
  });

  it("keeps a server-side failure of a cron run when later client errors would fill a single ring", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, recentFailureSize: 2 });
    const cron = { kind: "cron" as const, name: "nightly" };
    insights.observer.runEnd!({
      runId: "c",
      pipeline: "n",
      trigger: cron,
      at: 0,
      ms: 1,
      status: 500,
      outcome: "error",
      code: "CRON",
    });
    for (const code of ["U1", "U2", "U3"])
      insights.observer.runEnd!({
        runId: code,
        pipeline: "p",
        trigger: http,
        at: 0,
        ms: 1,
        status: 401,
        outcome: "fail",
        code,
      });
    expect(insights.stats().recentFailures.map((f) => f.code)).toEqual(["U3", "U2", "CRON"]);
  });

  it("orders the merged list by run end even with a constant clock", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, recentFailureSize: 5 });
    const cron = { kind: "cron" as const, name: "nightly" };
    insights.observer.runEnd!({
      runId: "a",
      pipeline: "p",
      trigger: http,
      at: 0,
      ms: 1,
      status: 401,
      outcome: "fail",
      code: "A",
    });
    insights.observer.runEnd!({
      runId: "b",
      pipeline: "n",
      trigger: cron,
      at: 0,
      ms: 1,
      status: 500,
      outcome: "error",
      code: "B",
    });
    insights.observer.runEnd!({
      runId: "c",
      pipeline: "p",
      trigger: http,
      at: 0,
      ms: 1,
      status: 401,
      outcome: "fail",
      code: "C",
    });
    expect(insights.stats().recentFailures.map((f) => f.code)).toEqual(["C", "B", "A"]);
  });

  it("routes a non-HTTP run with a 404 into the server-side ring", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, recentFailureSize: 1 });
    const cron = { kind: "cron" as const, name: "nightly" };
    insights.observer.runEnd!({
      runId: "c",
      pipeline: "n",
      trigger: cron,
      at: 0,
      ms: 1,
      status: 404,
      outcome: "fail",
      code: "CRON",
    });
    for (const code of ["U1", "U2"])
      insights.observer.runEnd!({
        runId: code,
        pipeline: "p",
        trigger: http,
        at: 0,
        ms: 1,
        status: 401,
        outcome: "fail",
        code,
      });
    expect(insights.stats().recentFailures.map((f) => f.code)).toEqual(["U2", "CRON"]);
  });

  it("keeps no failures from either ring when the buffer is turned off", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, recentFailureSize: 0 });
    insights.observer.runEnd!({ runId: "u", pipeline: "p", trigger: http, at: 0, ms: 1, status: 401, outcome: "fail" });
    insights.observer.runEnd!({
      runId: "c",
      pipeline: "n",
      trigger: { kind: "cron", name: "nightly" },
      at: 0,
      ms: 1,
      status: 500,
      outcome: "error",
    });
    expect(insights.stats().recentFailures).toEqual([]);
  });

  it("keeps no failures at all when the buffer is turned off", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0, recentFailureSize: 0 });
    insights.observer.runEnd!({
      runId: "r",
      pipeline: "p",
      trigger: http,
      at: 0,
      ms: 1,
      status: 500,
      outcome: "error",
    });
    expect(insights.stats().recentFailures).toEqual([]);
  });

  it("reports process facts and uptime", () => {
    const insights = createInsights({ now: () => 5000, processStartedAt: 2000 });
    const stats = insights.stats();
    expect(stats.process).toEqual({ pid: process.pid, startedAt: 2000, uptimeMs: 3000 });
    expect(stats.generatedAt).toBe(5000);
  });

  it("throws for manifest() before attach and stops observing after detach", async () => {
    const insights = createInsights();
    expect(() => insights.manifest()).toThrow("not attached");
    const kestrel = await booted();
    const attached = boundaryCast<ReturnType<typeof createInsights>>(
      kestrel.contracts.get(module.provides[0]!),
      "host",
    );
    expect(attached.manifest().modules.map((m) => m.name)).toEqual(["probe/test", "insights/default"]);
    let release = () => {};
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = kestrel.run("hold", { trigger: http });
    expect(await kestrel.stop({ timeoutMs: 20 })).toEqual({ drained: false });
    release();
    expect((await running).status).toBe(200);
    expect(attached.stats().runs.total).toBe(0);
    expect(await kestrel.run("pass", { trigger: http })).toMatchObject({ status: 503, code: "TRANSIENT" });
    expect(attached.stats().runs.total).toBe(0);
  });
});
