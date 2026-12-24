import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boot, defineModule, silentLogger, type Introspection, type ModuleUsage, type ModuleWaits } from "@michaelthielemann/kestrel";
import type { LoadSample } from "@michaelthielemann/kestrel-contracts/insights2";
import { z } from "zod";
import { createInsights } from "./impl.ts";
import { LoadHistory, memoryLimit, processReadings, SAMPLE_MS, type ProcessReadings } from "./load.ts";

const MINUTE = 60_000;

function sample(over: Partial<LoadSample> = {}): LoadSample {
  return { at: 0, ms: MINUTE, rssBytes: 100, heapUsedBytes: 50, externalBytes: 10, cpuShare: 0, loopShare: 0, loopDelayP99Ms: 0, loopDelayMaxMs: 0, groupShare: 0, busyShare: 0, ...over };
}

describe("the history of the load", () => {
  it("holds every sample of the first 360 minutes and the newest 60 of them, oldest first", () => {
    const history = new LoadHistory();
    for (let i = 1; i <= 360; i++) history.add(sample({ at: i * MINUTE }));
    expect(history.sinceStart().map((s) => s.at)).toEqual(Array.from({ length: 360 }, (_, i) => (i + 1) * MINUTE));
    expect(history.recent().map((s) => s.at)).toEqual(Array.from({ length: 60 }, (_, i) => (301 + i) * MINUTE));
  });

  it("halves the series since the start with the 361st sample and keeps every peak", () => {
    const history = new LoadHistory();
    for (let i = 1; i <= 361; i++) {
      const peak = i === 100;
      history.add(sample({ at: i * MINUTE, rssBytes: peak ? 900 : 100, heapUsedBytes: peak ? 800 : 50, externalBytes: peak ? 700 : 10, loopDelayP99Ms: peak ? 60 : 1, loopDelayMaxMs: peak ? 400 : 2, cpuShare: peak ? 0.9 : 0.1, groupShare: peak ? 0.6 : 0.2 }));
    }
    const series = history.sinceStart();
    expect(series).toHaveLength(181);
    expect(series[0]).toMatchObject({ at: 2 * MINUTE, ms: 2 * MINUTE });
    expect(series[49]).toEqual({ at: 100 * MINUTE, ms: 2 * MINUTE, rssBytes: 900, heapUsedBytes: 800, externalBytes: 700, loopDelayP99Ms: 60, loopDelayMaxMs: 400, cpuShare: 0.5, loopShare: 0, groupShare: 0.4, busyShare: 0 });
    expect(series[180]).toMatchObject({ at: 361 * MINUTE, ms: MINUTE });
    expect(history.recent()).toHaveLength(60);
    expect(history.recent().every((s) => s.ms === MINUTE)).toBe(true);
  });

  it("weighs the shares of merged samples by their length", () => {
    const history = new LoadHistory();
    for (let i = 0; i < 361; i++) history.add(i === 0 ? sample({ ms: 3 * MINUTE, cpuShare: 0.8, busyShare: 0.4 }) : sample());
    expect(history.sinceStart()[0]).toMatchObject({ ms: 4 * MINUTE, cpuShare: 0.6, busyShare: 0.3 });
  });

  it("covers the whole time since the start without a gap, in the same 36,960 bytes after 10,000 samples", () => {
    const history = new LoadHistory();
    expect(history.bytes).toBe(36_960);
    for (let i = 1; i <= 10_000; i++) history.add(sample({ at: i * MINUTE, loopDelayMaxMs: i === 1234 ? 5000 : 1 }));
    const series = history.sinceStart();
    expect(history.bytes).toBe(36_960);
    expect(series.length).toBeGreaterThan(180);
    expect(series.length).toBeLessThanOrEqual(360);
    expect(series.reduce((sum, s) => sum + s.ms, 0)).toBe(10_000 * MINUTE);
    expect(series.at(-1)?.at).toBe(10_000 * MINUTE);
    expect(series.filter((s) => s.loopDelayMaxMs === 5000)).toHaveLength(1);
    expect(history.recent().map((s) => s.at)).toEqual(Array.from({ length: 60 }, (_, i) => (9941 + i) * MINUTE));
  });
});

describe("the memory limit of the process", () => {
  it("is none when the system knows none, or none below its whole memory", () => {
    expect(memoryLimit(undefined, 8e9)).toBeNull();
    expect(memoryLimit(0, 8e9)).toBeNull();
    expect(memoryLimit(8e9, 8e9)).toBeNull();
    expect(memoryLimit(2 ** 64, 8e9)).toBeNull();
    expect(memoryLimit(2e9, 8e9)).toBe(2e9);
  });
});

describe("the readings of the process", () => {
  it("answers finite numbers, and a delay of 0 before the first one is measured", async () => {
    const watch = processReadings.watchLoopDelay();
    expect(watch.read()).toEqual({ p99Ms: 0, maxMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const until = performance.now() + 120;
    while (performance.now() < until);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const { p99Ms, maxMs } = watch.read();
    expect(maxMs).toBeGreaterThan(80);
    expect(p99Ms).toBeGreaterThan(0);
    watch.stop();
    expect(processReadings.memory().rss).toBeGreaterThan(0);
    expect(processReadings.cpuMs()).toBeGreaterThan(0);
    expect(processReadings.loopActiveMs()).toBeGreaterThan(0);
  });
});

const NO_WAITS: ModuleWaits = { count: 0, over10Ms: 0, timedOut: 0, totalMs: 0, maxMs: 0 };

function fakeProcess() {
  const at = { now: 0, rss: 100, cpuMs: 0, loopActiveMs: 0, p99Ms: 0, maxMs: 0, watching: 0 };
  const readings: ProcessReadings = {
    now: () => at.now,
    memory: () => ({ rss: at.rss, heapUsed: 50, external: 10 }),
    cpuMs: () => at.cpuMs,
    loopActiveMs: () => at.loopActiveMs,
    limitBytes: () => 1000,
    watchLoopDelay: () => {
      at.watching += 1;
      return { read: () => ({ p99Ms: at.p99Ms, maxMs: at.maxMs }), stop: () => void (at.watching -= 1) };
    },
  };
  return { at, readings };
}

function attached(usage?: (now: number) => Array<{ module: string } & ModuleUsage>) {
  const { at, readings } = fakeProcess();
  const insights = createInsights({ now: () => at.now, processStartedAt: 0, readings });
  const kestrel: Introspection = { describe: () => MANIFEST, observe: () => () => {}, health: () => ({ ok: true, restartRequired: false, modules: [] }), ...(usage === undefined ? {} : { usage: () => usage(at.now) }) };
  const detach = insights.attach(kestrel);
  const pass = (ms: number) => {
    at.now += ms;
    vi.advanceTimersByTime(SAMPLE_MS);
  };
  const group = (holdMs: number) => insights.observer.groupEnd!({ pipeline: "save", group: 1, at: 0, waitMs: 0, holdMs, verdict: "commit" });
  return { at, insights, detach, pass, group };
}

const MANIFEST: ReturnType<Introspection["describe"]> = { core: { version: "0.0.0" }, contracts: [], modules: [], steps: [], pipelines: [], triggers: { http: [], events: [], crons: [] }, warnings: [] };

describe("the samples of the load", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("runs exactly one timer from attach to detach, and one measurement of the event loop", () => {
    expect(vi.getTimerCount()).toBe(0);
    const { at, insights, detach, pass } = attached();
    expect([vi.getTimerCount(), at.watching]).toEqual([1, 1]);
    pass(MINUTE);
    expect([vi.getTimerCount(), at.watching]).toEqual([1, 1]);
    detach();
    expect([vi.getTimerCount(), at.watching]).toEqual([0, 0]);
    vi.advanceTimersByTime(10 * SAMPLE_MS);
    expect(insights.load().recent).toHaveLength(1);
  });

  it("divides by the measured length of a sample, also when the timer came late", () => {
    const { at, insights, pass, group } = attached((now) => [{ module: "store/memory", busyMs: 7000 + now / 10, waits: NO_WAITS }]);
    Object.assign(at, { cpuMs: 45_000, loopActiveMs: 30_000, p99Ms: 12, maxMs: 300, rss: 400 });
    group(20_000);
    group(10_000);
    pass(120_000);
    expect(insights.load().recent).toEqual([{ at: 120_000, ms: 120_000, rssBytes: 400, heapUsedBytes: 50, externalBytes: 10, cpuShare: 0.375, loopShare: 0.25, loopDelayP99Ms: 12, loopDelayMaxMs: 300, groupShare: 0.25, busyShare: 0.1 }]);
    pass(MINUTE);
    expect(insights.load().recent[1]).toMatchObject({ cpuShare: 0, loopShare: 0, groupShare: 0, busyShare: 0.1 });
  });

  it("adds up what every module reports, keeps the longest wait and names none of them", () => {
    const { insights, pass } = attached((now) => [
      { module: "store/memory", busyMs: now / 10, waits: { count: 10, over10Ms: 2, timedOut: 1, totalMs: 90, maxMs: 40 } },
      { module: "queue/memory", busyMs: (now * 3) / 20, waits: { count: 5, over10Ms: 1, timedOut: 0, totalMs: 30, maxMs: 25 } },
    ]);
    pass(MINUTE);
    const load = insights.load();
    expect(load.waits).toEqual({ count: 15, over10Ms: 3, timedOut: 1, totalMs: 120, maxMs: 40 });
    expect(load.recent[0]?.busyShare).toBe(0.25);
    expect(JSON.stringify(load)).not.toMatch(/memory\/|store|queue/);
  });

  it("has shares and waits of zero when no module reports its usage, or the view has none", () => {
    for (const { insights, pass } of [attached(() => []), attached()]) {
      pass(MINUTE);
      expect(insights.load()).toMatchObject({ waits: NO_WAITS, recent: [{ busyShare: 0 }] });
    }
  });

  it("does not count the time of a module again that failed to report it once", () => {
    let busyMs = 0;
    let fails = false;
    const { insights, pass } = attached(() => (fails ? [] : [{ module: "store/memory", busyMs, waits: NO_WAITS }]));
    busyMs = 6000;
    pass(MINUTE);
    fails = true;
    pass(MINUTE);
    fails = false;
    busyMs = 12_000;
    pass(MINUTE);
    expect(insights.load().recent.map((s) => s.busyShare)).toEqual([0.1, 0, 0.1]);
  });

  it("counts since the start how many samples had a group share over a half, also after they were merged", () => {
    const { insights, pass, group } = attached();
    for (let i = 0; i < 400; i++) {
      group(i < 3 ? 31_000 : 30_000);
      pass(MINUTE);
    }
    const load = insights.load();
    expect(load.groupShareOver50).toBe(3);
    expect(load.recent.some((s) => s.groupShare > 0.5)).toBe(false);
  });

  it("keeps the highest memory since the start, and the limit it started with", () => {
    const { at, insights, pass } = attached();
    expect(insights.load()).toMatchObject({ peakRssBytes: 100, limitBytes: 1000 });
    at.rss = 700;
    pass(MINUTE);
    at.rss = 200;
    pass(MINUTE);
    expect(insights.load()).toMatchObject({ peakRssBytes: 700, recent: [{ rssBytes: 700 }, { rssBytes: 200 }] });
  });

  it("keeps the waits it read last once it is detached", () => {
    let count = 1;
    const { insights, detach } = attached(() => [{ module: "store/memory", busyMs: 0, waits: { ...NO_WAITS, count } }]);
    count = 7;
    detach();
    count = 9;
    expect(insights.load().waits.count).toBe(7);
  });

  it("reads the counters of the modules of a booted instance", async () => {
    vi.useRealTimers();
    const store = defineModule({ name: "store/memory", provides: [], requires: [], configSchema: z.object({}).strict(), setup: async () => ({}), usage: () => ({ busyMs: 5, waits: { ...NO_WAITS, count: 3 } }) });
    const insights = createInsights();
    const watcher = defineModule({ name: "watcher/memory", provides: [], requires: [], configSchema: z.object({}).strict(), setup: async () => insights, attach: (instance, kestrel) => instance.attach(kestrel) });
    const kestrel = await boot({ config: { modules: [{ use: "watcher", config: {} }, { use: "store", config: {} }], triggers: [], http: null }, modules: { watcher, store }, pipelines: [], logger: silentLogger });
    expect(insights.load().waits.count).toBe(3);
    await kestrel.stop();
  });
});
