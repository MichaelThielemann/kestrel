import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, defineModule, definePipeline, failure, silentLogger } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { ok } from "@michaelthielemann/kestrel/result";
import { validateSchema } from "@michaelthielemann/kestrel/schema";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createInsights } from "./impl.ts";
import { processReadings } from "./load.ts";
import module, { configSchema, LOAD_SCHEMA, MANIFEST_SCHEMA, STATS_SCHEMA } from "./module.ts";

const deps: Deps = {
  get<T>(contract: Contract<T>): T {
    throw new Error(`no provider for "${contract.name}"`);
  },
  find: () => undefined,
  logger: silentLogger,
  root: process.cwd(),
  eventTriggers: [],
};

const manifestPipeline = definePipeline({ name: "insightsManifest", steps: ["insights.readManifest"] });
const statsPipeline = definePipeline({ name: "insightsStats", steps: ["insights.readStats"] });

const probe = defineModule({
  name: "probe/test",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({ pass: async (ctx: Context) => ok(ctx) }),
  describe: () => ({ pass: { summary: "pass", reads: [], writes: [] } }),
});

describe("insights/default module steps via runPipeline", () => {
  it("accepts the empty config and a ring buffer size", () => {
    expect(configSchema.parse({})).toEqual({ recentFailures: 50 });
    expect(configSchema.safeParse({ recentFailures: 10 }).success).toBe(true);
    expect(configSchema.safeParse({ recentFailures: -1 }).success).toBe(false);
    expect(configSchema.safeParse({ extra: 1 }).success).toBe(false);
  });

  it("readStats answers the live counters", async () => {
    const instance = await module.setup(configSchema.parse({}), deps);
    const res = await runPipeline(statsPipeline, {}, { modules: [{ module, instance }] });
    expect(res.status).toBe(200);
    expect(res.result).toMatchObject({
      runs: { active: 0, total: 0, failed: 0, errors: 0 },
      pipelines: [],
      steps: [],
      events: [],
      groups: [],
      recentFailures: [],
    });
    expect(Object.keys(boundaryCast<object>(res.result, "json"))).not.toContain("ratelimit");
  });

  it("readLoad answers the load of the process, in its output schema", async () => {
    const instance = await module.setup(configSchema.parse({}), deps);
    const res = await runPipeline(
      definePipeline({ name: "insightsLoad", steps: ["insights.readLoad"] }),
      {},
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
    expect(res.result).toMatchObject({
      groupShareOver50: 0,
      waits: { count: 0, over10Ms: 0, timedOut: 0, totalMs: 0, maxMs: 0 },
      recent: [],
      sinceStart: [],
    });
  });

  it("readManifest outside a booted instance is a wiring error", async () => {
    const instance = await module.setup(configSchema.parse({}), deps);
    const res = await runPipeline(manifestPipeline, {}, { modules: [{ module, instance }] });
    expect(res).toMatchObject({ status: 500, code: "INTERNAL" });
  });

  it("readManifest answers the manifest with generatedAt once booted, readStats sees the runs", async () => {
    const kestrel = await boot({
      config: {
        modules: [
          { use: "./probe.ts", config: {} },
          { use: "@michaelthielemann/kestrel-insights", config: {} },
        ],
        triggers: [{ http: "GET /pass", pipeline: "pass" }],
        http: null,
      },
      modules: { "./probe.ts": probe, "@michaelthielemann/kestrel-insights": module },
      pipelines: [definePipeline({ name: "pass", steps: ["probe.pass"] }), manifestPipeline, statsPipeline],
      logger: silentLogger,
      validateOutput: true,
    });
    const trigger = { kind: "http" as const, name: "GET /x" };
    await kestrel.run("pass", { trigger });
    const manifest = await kestrel.run("insightsManifest", { trigger });
    expect(manifest.status).toBe(200);
    expect(typeof boundaryCast<{ generatedAt: unknown }>(manifest.result, "json").generatedAt).toBe("number");
    expect(manifest.result).toMatchObject({
      modules: [
        { name: "probe/test" },
        {
          name: "insights/default",
          provides: ["insights@2"],
          config: { variables: [{ path: "recentFailures", type: "integer", required: false, default: 50 }] },
        },
      ],
      triggers: { http: [{ method: "GET", path: "/pass", pipeline: "pass" }] },
    });
    const stats = await kestrel.run("insightsStats", { trigger });
    expect(stats.result).toMatchObject({
      runs: { total: 2 },
      pipelines: [
        { name: "insightsManifest", count: 1 },
        { name: "pass", count: 1 },
      ],
    });
    await kestrel.stop();
  });

  it("keeps the hint of a failure out of the recent failures, and the log line carries it", async () => {
    const hint = "raise the quota of volume-9";
    const full = failure("TRANSIENT", "store/disk: could not write: disk full", {
      hint,
      details: { reason: "storage-full" },
    });
    const failing = defineModule({
      ...probe,
      steps: () => ({
        refuse: async (ctx: Context) => ctx.fail(failure("TRANSIENT", "not stored", { hint, cause: full })),
        crash: async () => {
          throw new Error("boom", { cause: full });
        },
      }),
      describe: () => ({
        refuse: { summary: "refuse", reads: [], writes: [] },
        crash: { summary: "crash", reads: [], writes: [] },
      }),
    });
    const lines: unknown[] = [];
    const kestrel = await boot({
      config: {
        modules: [
          { use: "./probe.ts", config: {} },
          { use: "./insights.ts", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: { "./probe.ts": failing, "./insights.ts": module },
      pipelines: [
        definePipeline({ name: "refuse", steps: ["probe.refuse"] }),
        definePipeline({ name: "crash", steps: ["probe.crash"] }),
        statsPipeline,
      ],
      logger: { ...silentLogger, error: (_message, data) => void lines.push(data?.hint) },
      validateOutput: true,
    });
    try {
      for (const name of ["refuse", "crash"]) await kestrel.run(name, { trigger: { kind: "cron", name: "test" } });
      const stats = await kestrel.run("insightsStats", { trigger: { kind: "cron", name: "test" } });
      expect(stats.result).toMatchObject({
        recentFailures: [
          { pipeline: "crash", code: "INTERNAL" },
          { pipeline: "refuse", message: "not stored", reason: "storage-full" },
        ],
      });
      expect(JSON.stringify(stats)).not.toContain("volume-9");
      expect(lines).toEqual([hint, hint]);
    } finally {
      await kestrel.stop();
    }
  });

  it("readManifest's schema accepts a step declaring terminalOutput and atomicSafe", async () => {
    const withTerminal = defineModule({
      name: "withterminal/test",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {};
      },
      steps: () => ({ maybe: async (ctx: Context) => ok(ctx) }),
      describe: () => ({
        maybe: {
          summary: "maybe ends the run",
          reads: [],
          writes: ["result?"],
          terminalOutput: { type: "object", properties: { done: { type: "boolean" } }, required: ["done"] },
          atomicSafe: false,
        },
      }),
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "./withterminal.ts", config: {} },
          { use: "@michaelthielemann/kestrel-insights", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: { "./withterminal.ts": withTerminal, "@michaelthielemann/kestrel-insights": module },
      pipelines: [definePipeline({ name: "maybe", steps: ["withterminal.maybe"] }), manifestPipeline],
      logger: silentLogger,
      validateOutput: true,
    });
    const manifest = await kestrel.run("insightsManifest", { trigger: { kind: "http", name: "GET /x" } });
    expect(manifest.status).toBe(200);
    const result = boundaryCast<{
      pipelines: Array<{ name: string; steps: Array<{ description: Record<string, unknown> }> }>;
    }>(manifest.result, "json");
    const maybePipeline = result.pipelines.find((p) => p.name === "maybe");
    expect(maybePipeline?.steps[0]?.description).toMatchObject({
      terminalOutput: { type: "object", properties: { done: { type: "boolean" } }, required: ["done"] },
      atomicSafe: false,
    });
    await kestrel.stop();
  });

  it('readManifest\'s schema accepts a step declaring anonymous: "required"', async () => {
    const withAnonymous = defineModule({
      name: "withanonymous/test",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {};
      },
      steps: () => ({ serve: async (ctx: Context) => ok(ctx) }),
      describe: () => ({ serve: { summary: "serves a public file", reads: [], writes: [], anonymous: "required" } }),
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "./withanonymous.ts", config: {} },
          { use: "@michaelthielemann/kestrel-insights", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: { "./withanonymous.ts": withAnonymous, "@michaelthielemann/kestrel-insights": module },
      pipelines: [definePipeline({ name: "serveIt", steps: ["withanonymous.serve"] }), manifestPipeline],
      logger: silentLogger,
      validateOutput: true,
    });
    const manifest = await kestrel.run("insightsManifest", { trigger: { kind: "http", name: "GET /x" } });
    expect(manifest.status).toBe(200);
    const result = boundaryCast<{
      pipelines: Array<{ name: string; steps: Array<{ description: Record<string, unknown> }> }>;
    }>(manifest.result, "json");
    const servePipeline = result.pipelines.find((p) => p.name === "serveIt");
    expect(servePipeline?.steps[0]?.description).toMatchObject({ anonymous: "required" });
    await kestrel.stop();
  });

  it("readManifest's schema describes a step declaring narrows", async () => {
    const narrows = { shape: "item", answers: { visitor: ["id"] } } as const;
    const withNarrows = defineModule({
      name: "withnarrows/test",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {};
      },
      steps: () => ({
        produce: async (ctx: Context) => ok({ ...ctx, result: { id: "a", note: "b" } }),
        cut: async (ctx: Context) => ok(ctx),
      }),
      describe: () => ({
        produce: {
          summary: "produces",
          reads: [],
          writes: ["result"],
          output: {
            type: "object",
            properties: { id: { type: "string" }, note: { type: "string" } },
            required: ["id", "note"],
          },
        },
        cut: { summary: "keeps the granted members", reads: ["result"], writes: ["result?"], narrows },
      }),
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "./withnarrows.ts", config: {} },
          { use: "@michaelthielemann/kestrel-insights", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: { "./withnarrows.ts": withNarrows, "@michaelthielemann/kestrel-insights": module },
      pipelines: [
        definePipeline({ name: "readIt", steps: ["withnarrows.produce", "withnarrows.cut"] }),
        manifestPipeline,
      ],
      logger: silentLogger,
      validateOutput: true,
    });
    const manifest = await kestrel.run("insightsManifest", { trigger: { kind: "http", name: "GET /x" } });
    expect(manifest.status).toBe(200);
    const result = boundaryCast<{
      pipelines: Array<{ name: string; steps: Array<{ description: Record<string, unknown> }> }>;
    }>(manifest.result, "json");
    expect(result.pipelines.find((p) => p.name === "readIt")?.steps[1]?.description).toMatchObject({ narrows });
    const tampered = {
      ...result,
      pipelines: result.pipelines.map((p) => ({
        ...p,
        steps: p.steps.map((s) =>
          s.description.narrows === undefined
            ? s
            : { ...s, description: { ...s.description, narrows: { shape: "sideways", answers: { visitor: ["id"] } } } },
        ),
      })),
    };
    expect(validateSchema(MANIFEST_SCHEMA, tampered).map((p) => p.path)).toEqual([
      "$.pipelines[0].steps[1].description.narrows.shape",
    ]);
    await kestrel.stop();
  });

  it("readManifest answers the boot warnings and matches its output schema", async () => {
    const probeOptional = defineModule({
      name: "probe2/test",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {};
      },
      steps: () => ({ pass: async (ctx: Context) => ok(ctx) }),
      describe: () => ({ pass: { summary: "pass", reads: ["typo?"], writes: [] } }),
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "./probe2.ts", config: {} },
          { use: "@michaelthielemann/kestrel-insights", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: { "./probe2.ts": probeOptional, "@michaelthielemann/kestrel-insights": module },
      pipelines: [definePipeline({ name: "pass2", steps: ["probe2.pass"] }), manifestPipeline],
      logger: silentLogger,
      validateOutput: true,
    });
    const manifest = await kestrel.run("insightsManifest", { trigger: { kind: "http", name: "GET /x" } });
    expect(manifest.status).toBe(200);
    expect(manifest.result).toMatchObject({
      warnings: [
        {
          code: "unwritten-optional-read",
          pipeline: "pass2",
          step: "probe2.pass",
          key: "typo",
          hint: "correct the key in the reads of the step, or add the module whose step writes it",
        },
      ],
    });
    expect(validateSchema(MANIFEST_SCHEMA, manifest.result)).toEqual([]);
    await kestrel.stop();
  });
});

function membersOf(schema: unknown): string[] {
  const { properties, required } = boundaryCast<{ properties: Record<string, unknown>; required: string[] }>(
    schema,
    "json",
  );
  expect([...required].sort()).toEqual(Object.keys(properties).sort());
  return Object.keys(properties).sort();
}

const schemaAt = (schema: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((at, key) => boundaryCast<Record<string, unknown>>(at, "json")[key], schema);

describe("insights stats schema", () => {
  it("describes exactly the members stats() has of a pipeline, a step and a group", () => {
    const insights = createInsights({ now: () => 0, processStartedAt: 0 });
    insights.observer.runEnd!({
      runId: "r",
      pipeline: "p",
      trigger: { kind: "cron", name: "nightly" },
      at: 0,
      ms: 1,
      status: 200,
      outcome: "ok",
    });
    insights.observer.stepEnd!({ runId: "r", pipeline: "p", step: "s", at: 0, ms: 1, status: 200, outcome: "ok" });
    insights.observer.groupEnd!({ pipeline: "p", group: 1, waitMs: 1, holdMs: 2, verdict: "commit" });
    const stats = insights.stats();
    expect(membersOf(STATS_SCHEMA)).toEqual(Object.keys(stats).sort());
    for (const list of ["pipelines", "steps", "groups"] as const)
      expect(membersOf(schemaAt(STATS_SCHEMA, "properties", list, "items"))).toEqual(
        Object.keys(stats[list][0]!).sort(),
      );
    expect(membersOf(schemaAt(STATS_SCHEMA, "properties", "groups", "items", "properties", "failed"))).toEqual(
      Object.keys(stats.groups[0]!.failed).sort(),
    );
    expect(validateSchema(STATS_SCHEMA, stats)).toEqual([]);
  });
});

describe("insights load schema", () => {
  it("describes exactly the members load() has, of a process with and without a memory limit", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      for (const limit of [null, 5e8]) {
        const insights = createInsights({ readings: { ...processReadings, limitBytes: () => limit } });
        const detach = insights.attach({
          describe: () => ({ ...BASE_MANIFEST, warnings: [] }),
          observe: () => () => {},
          health: () => ({ ok: true, restartRequired: false, modules: [] }),
        });
        vi.advanceTimersByTime(60_000);
        detach();
        const load = insights.load();
        expect(load.limitBytes).toBe(limit);
        expect(membersOf(LOAD_SCHEMA)).toEqual(Object.keys(load).sort());
        expect(membersOf(schemaAt(LOAD_SCHEMA, "properties", "waits"))).toEqual(Object.keys(load.waits).sort());
        for (const series of ["recent", "sinceStart"] as const)
          expect(membersOf(schemaAt(LOAD_SCHEMA, "properties", series, "items"))).toEqual(
            Object.keys(load[series][0]!).sort(),
          );
        expect(validateSchema(LOAD_SCHEMA, load)).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

const BASE_MANIFEST = {
  generatedAt: 1,
  core: { version: "0.0.0" },
  contracts: [],
  modules: [],
  steps: [],
  pipelines: [],
  triggers: { http: [], events: [], crons: [] },
};

describe("insights manifest schema: warnings", () => {
  it("the manifest schema accepts a warning of an unknown code with its own string fields", () => {
    const manifest = {
      ...BASE_MANIFEST,
      warnings: [{ code: "future-check", message: "something to look at", widget: "gizmo" }],
    };
    expect(validateSchema(MANIFEST_SCHEMA, manifest)).toEqual([]);
  });

  it("the manifest schema describes the fix of a warning, and accepts one that stops a deploy", () => {
    const manifest = {
      ...BASE_MANIFEST,
      warnings: [
        {
          code: "module-warning",
          message: "a field is gone",
          hint: "declare it again",
          module: "content/default",
          check: "model-field-removed",
          stopsDeploy: true,
        },
      ],
    };
    expect(validateSchema(MANIFEST_SCHEMA, manifest)).toEqual([]);
    expect(MANIFEST_SCHEMA).toMatchObject({
      properties: {
        warnings: {
          items: {
            properties: { hint: { type: "string" }, stopsDeploy: { type: "boolean" } },
            required: ["code", "message"],
          },
        },
      },
    });
  });

  it("the manifest schema requires warnings", () => {
    expect(validateSchema(MANIFEST_SCHEMA, BASE_MANIFEST)).not.toEqual([]);
  });
});
