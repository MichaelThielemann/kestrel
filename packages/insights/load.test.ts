import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  boot,
  defineModule,
  silentLogger,
  type GroupEndEvent,
  type Introspection,
  type Logger,
  type ModuleUsage,
  type ModuleWaits,
} from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { LoadSample } from "@michaelthielemann/kestrel-contracts/insights2";
import { z } from "zod";
import { createInsights } from "./impl.ts";
import { LOOP_TIMER_MS, LoadHistory, memoryLimit, processReadings, SAMPLE_MS, type ProcessReadings } from "./load.ts";

const MINUTE = 60_000;

function sample(over: Partial<LoadSample> = {}): LoadSample {
  return {
    at: 0,
    ms: MINUTE,
    rssBytes: 100,
    heapUsedBytes: 50,
    externalBytes: 10,
    cpuShare: 0,
    loopShare: 0,
    loopDelayP99Ms: 0,
    loopDelayMaxMs: 0,
    groupShare: 0,
    busyShare: 0,
    timedOutCalls: 0,
    abortedGroups: 0,
    ...over,
  };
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
      history.add(
        sample({
          at: i * MINUTE,
          rssBytes: peak ? 900 : 100,
          heapUsedBytes: peak ? 800 : 50,
          externalBytes: peak ? 700 : 10,
          loopDelayP99Ms: peak ? 60 : 1,
          loopDelayMaxMs: peak ? 400 : 2,
          cpuShare: peak ? 0.9 : 0.1,
          groupShare: peak ? 0.6 : 0.2,
          timedOutCalls: peak ? 3 : 1,
          abortedGroups: peak ? 2 : 0,
        }),
      );
    }
    const series = history.sinceStart();
    expect(series).toHaveLength(181);
    expect(series[0]).toMatchObject({ at: 2 * MINUTE, ms: 2 * MINUTE });
    expect(series[49]).toEqual({
      at: 100 * MINUTE,
      ms: 2 * MINUTE,
      rssBytes: 900,
      heapUsedBytes: 800,
      externalBytes: 700,
      loopDelayP99Ms: 60,
      loopDelayMaxMs: 400,
      cpuShare: 0.5,
      loopShare: 0,
      groupShare: 0.4,
      busyShare: 0,
      timedOutCalls: 4,
      abortedGroups: 2,
    });
    expect(series[180]).toMatchObject({ at: 361 * MINUTE, ms: MINUTE });
    expect(history.recent()).toHaveLength(60);
    expect(history.recent().every((s) => s.ms === MINUTE)).toBe(true);
  });

  it("keeps the length of a gap inside a merged entry, as the time since the entry before it that `ms` does not cover", () => {
    const history = new LoadHistory();
    for (let i = 1; i <= 361; i++) history.add(sample({ at: (i < 100 ? i : i + 5) * MINUTE }));
    const [before, after] = history.sinceStart().slice(48, 50);
    expect(before).toMatchObject({ at: 98 * MINUTE });
    expect(after).toMatchObject({ at: 105 * MINUTE, ms: 2 * MINUTE });
    expect(after!.at - before!.at - after!.ms).toBe(5 * MINUTE);
  });

  it("weighs the shares of merged samples by their length", () => {
    const history = new LoadHistory();
    for (let i = 0; i < 361; i++)
      history.add(i === 0 ? sample({ ms: 3 * MINUTE, cpuShare: 0.8, busyShare: 0.4 }) : sample());
    expect(history.sinceStart()[0]).toMatchObject({ ms: 4 * MINUTE, cpuShare: 0.6, busyShare: 0.3 });
  });

  it("adds up the counts of merged samples, so none is lost however often they are merged", () => {
    const history = new LoadHistory();
    for (let i = 1; i <= 3000; i++)
      history.add(
        sample({ at: i * MINUTE, timedOutCalls: i % 7 === 0 ? 2 : 0, abortedGroups: i === 11 || i === 2990 ? 1 : 0 }),
      );
    const sum = (key: "timedOutCalls" | "abortedGroups") => history.sinceStart().reduce((all, s) => all + s[key], 0);
    expect([sum("timedOutCalls"), sum("abortedGroups")]).toEqual([856, 2]);
  });

  it("covers the whole time since the start without a gap, in the same 43,680 bytes after 10,000 samples", () => {
    const history = new LoadHistory();
    expect(history.bytes).toBe(43_680);
    for (let i = 1; i <= 10_000; i++) history.add(sample({ at: i * MINUTE, loopDelayMaxMs: i === 1234 ? 5000 : 1 }));
    const series = history.sinceStart();
    expect(history.bytes).toBe(43_680);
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
    const until = performance.now() + 200;
    while (performance.now() < until);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const { p99Ms, maxMs } = watch.read();
    expect(maxMs).toBeGreaterThan(200 - LOOP_TIMER_MS - 5);
    expect(p99Ms).toBeGreaterThan(0);
    watch.stop();
    expect(processReadings.memory().rss).toBeGreaterThan(0);
    expect(processReadings.cpuMs()).toBeGreaterThan(0);
    expect(processReadings.loopActiveMs()).toBeGreaterThan(0);
  });
});

const EMFILE = Object.assign(new Error("EMFILE: too many open files, uv_resident_set_memory"), { code: "EMFILE" });
const NO_WAITS: ModuleWaits = { count: 0, over10Ms: 0, timedOut: 0, totalMs: 0, maxMs: 0 };

function fakeProcess() {
  const at: {
    now: number;
    rss: number | Error;
    cpuMs: number | Error;
    loopActiveMs: number;
    p99Ms: number;
    maxMs: number;
    watching: number;
  } = { now: 0, rss: 100, cpuMs: 0, loopActiveMs: 0, p99Ms: 0, maxMs: 0, watching: 0 };
  const read = (value: number | Error): number => {
    if (value instanceof Error) throw value;
    return value;
  };
  const readings: ProcessReadings = {
    now: () => at.now,
    memory: () => ({ rss: read(at.rss), heapUsed: 50, external: 10 }),
    cpuMs: () => read(at.cpuMs),
    loopActiveMs: () => at.loopActiveMs,
    limitBytes: () => 1000,
    watchLoopDelay: () => {
      at.watching += 1;
      return { read: () => ({ p99Ms: at.p99Ms, maxMs: at.maxMs }), stop: () => void (at.watching -= 1) };
    },
  };
  return { at, readings };
}

function attached(
  usage?: (now: number) => Array<{ module: string } & ModuleUsage>,
  before: Partial<ReturnType<typeof fakeProcess>["at"]> = {},
) {
  const { at, readings } = fakeProcess();
  Object.assign(at, before);
  const lines: Array<{ message: string } & Record<string, unknown>> = [];
  const logger: Logger = { ...silentLogger, warn: (message, data) => void lines.push({ message, ...data }) };
  const insights = createInsights({ now: () => at.now, processStartedAt: 0, readings, logger });
  const kestrel: Introspection = {
    describe: () => MANIFEST,
    observe: () => () => {},
    health: () => ({ ok: true, restartRequired: false, modules: [] }),
    ...(usage === undefined ? {} : { usage: () => usage(at.now) }),
  };
  const detach = insights.attach(kestrel);
  const pass = (ms: number) => {
    at.now += ms;
    vi.advanceTimersByTime(SAMPLE_MS);
  };
  const group = (holdMs: number) =>
    insights.observer.groupEnd!({ pipeline: "save", group: 1, waitMs: 0, holdMs, verdict: "commit" });
  return { at, insights, detach, pass, group, lines };
}

const MANIFEST: ReturnType<Introspection["describe"]> = {
  core: { version: "0.0.0" },
  contracts: [],
  modules: [],
  steps: [],
  pipelines: [],
  triggers: { http: [], events: [], crons: [] },
  warnings: [],
};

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
    const { at, insights, pass, group } = attached((now) => [
      { module: "store/memory", busyMs: 7000 + now / 10, waits: NO_WAITS },
    ]);
    Object.assign(at, { cpuMs: 45_000, loopActiveMs: 30_000, p99Ms: 12, maxMs: 300, rss: 400 });
    group(20_000);
    group(10_000);
    pass(120_000);
    expect(insights.load().recent).toEqual([
      {
        at: 120_000,
        ms: 120_000,
        rssBytes: 400,
        heapUsedBytes: 50,
        externalBytes: 10,
        cpuShare: 0.375,
        loopShare: 0.25,
        loopDelayP99Ms: 12,
        loopDelayMaxMs: 300,
        groupShare: 0.25,
        busyShare: 0.1,
        timedOutCalls: 0,
        abortedGroups: 0,
      },
    ]);
    pass(MINUTE);
    expect(insights.load().recent[1]).toMatchObject({ cpuShare: 0, loopShare: 0, groupShare: 0, busyShare: 0.1 });
  });

  it("adds up what every module reports, keeps the longest wait and names none of them", () => {
    const { insights, pass } = attached((now) => [
      {
        module: "store/memory",
        busyMs: now / 10,
        waits: { count: 10, over10Ms: 2, timedOut: 1, totalMs: 90, maxMs: 40 },
      },
      {
        module: "queue/memory",
        busyMs: (now * 3) / 20,
        waits: { count: 5, over10Ms: 1, timedOut: 0, totalMs: 30, maxMs: 25 },
      },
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

  it("takes up a module that failed to report once with its second report, so no sample holds the time of two", () => {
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
    busyMs = 18_000;
    pass(MINUTE);
    expect(insights.load().recent.map((s) => s.busyShare)).toEqual([0.1, 0, 0, 0.1]);
  });

  it("keeps the share of the other modules and the waits of all when one stops reporting for good", () => {
    let fails = false;
    const big = { module: "big/memory", busyMs: 900_000, waits: { ...NO_WAITS, count: 40, maxMs: 90 } };
    const { insights, pass } = attached((now) => [
      ...(fails ? [] : [big]),
      { module: "small/memory", busyMs: now / 10, waits: { ...NO_WAITS, count: now / MINUTE } },
    ]);
    pass(MINUTE);
    fails = true;
    pass(MINUTE);
    pass(MINUTE);
    expect(insights.load().recent.map((s) => s.busyShare)).toEqual([0.1, 0.1, 0.1]);
    expect(insights.load().waits).toMatchObject({ count: 43, maxMs: 90 });
  });

  it("counts in every sample the calls that gave up during it, over all modules and also between two reads of the load", () => {
    const timedOut = { store: 4, queue: 0 };
    const { insights, pass } = attached(() => [
      { module: "store/memory", busyMs: 0, waits: { ...NO_WAITS, timedOut: timedOut.store } },
      { module: "queue/memory", busyMs: 0, waits: { ...NO_WAITS, timedOut: timedOut.queue } },
    ]);
    pass(MINUTE);
    timedOut.store = 6;
    insights.load();
    timedOut.queue = 1;
    pass(MINUTE);
    pass(MINUTE);
    expect(insights.load().recent.map((s) => s.timedOutCalls)).toEqual([0, 3, 0]);
    expect(insights.load().waits.timedOut).toBe(7);
  });

  it("counts nothing for a counter that goes back, and goes on from where it is", () => {
    let timedOut = 5;
    const { insights, pass } = attached(() => [
      { module: "store/memory", busyMs: 0, waits: { ...NO_WAITS, timedOut } },
    ]);
    for (const next of [2, 2, 3]) {
      timedOut = next;
      pass(MINUTE);
    }
    expect(insights.load().recent.map((s) => s.timedOutCalls)).toEqual([0, 0, 1]);
  });

  it("starts without the calls that gave up before it was attached, as after a restart of the process", () => {
    const usage = () => [{ module: "store/memory", busyMs: 0, waits: { ...NO_WAITS, timedOut: 9 } }];
    for (const { insights, pass } of [attached(usage), attached(usage)]) {
      expect(insights.load()).toMatchObject({ recent: [], sinceStart: [], waits: { timedOut: 9 } });
      pass(MINUTE);
      expect(insights.load().sinceStart).toMatchObject([{ timedOutCalls: 0, abortedGroups: 0 }]);
    }
  });

  it("counts the groups the store did not begin or cut off at the time limit, and none that ended otherwise", () => {
    const { insights, pass } = attached();
    const end = (over: Partial<GroupEndEvent>) =>
      insights.observer.groupEnd!({ pipeline: "save", group: 1, waitMs: 0, holdMs: 10, ...over });
    insights.observer.groupEnd!({ pipeline: "save", group: 1, waitMs: 5000, failed: "begin" });
    end({ failed: "timeout", holdMs: 5000 });
    end({ failed: "commit" });
    end({ failed: "rollback" });
    end({ verdict: "commit" });
    end({ verdict: "rollback" });
    end({});
    pass(MINUTE);
    pass(MINUTE);
    expect(insights.load().recent.map((s) => s.abortedGroups)).toEqual([2, 0]);
  });

  it("keeps the counts of a minute it could not measure for the next sample", () => {
    let timedOut = 0;
    let fails = false;
    const { at, insights, pass } = attached(() =>
      fails ? [] : [{ module: "store/memory", busyMs: 0, waits: { ...NO_WAITS, timedOut } }],
    );
    insights.observer.groupEnd!({ pipeline: "save", group: 1, waitMs: 5000, failed: "begin" });
    timedOut = 2;
    at.rss = EMFILE;
    pass(MINUTE);
    at.cpuMs = EMFILE;
    timedOut = 3;
    pass(MINUTE);
    Object.assign(at, { rss: 100, cpuMs: 0 });
    fails = true;
    pass(MINUTE);
    pass(MINUTE);
    fails = false;
    pass(MINUTE);
    expect(insights.load().recent.map((s) => [s.at, s.timedOutCalls, s.abortedGroups])).toEqual([
      [4 * MINUTE, 2, 1],
      [5 * MINUTE, 1, 0],
    ]);
  });

  it("skips a sample it cannot take, leaves a gap where it was and goes on with the next", () => {
    const { at, insights, pass, group, lines } = attached();
    pass(MINUTE);
    Object.assign(at, { rss: EMFILE, cpuMs: 50_000, maxMs: 700 });
    group(50_000);
    expect(() => pass(MINUTE)).not.toThrow();
    Object.assign(at, { rss: 300, cpuMs: 56_000, maxMs: 3 });
    pass(MINUTE);
    const { recent, sinceStart, groupShareOver50 } = insights.load();
    expect(recent.map((s) => [s.at - s.ms, s.at])).toEqual([
      [0, MINUTE],
      [2 * MINUTE, 3 * MINUTE],
    ]);
    expect(recent[1]).toMatchObject({ rssBytes: 300, cpuShare: 0.1, loopDelayMaxMs: 3, groupShare: 0 });
    expect(sinceStart).toEqual(recent);
    expect(groupShareOver50).toBe(0);
    expect(lines).toEqual([
      {
        message:
          "insights/default: a minute is missing in the load, because the process has no file descriptor left to read its memory with",
        hint: "raise the limit of open files (ulimit -n), or find what keeps so many open; the next minute is measured again, and this line comes once",
        error: EMFILE.message,
        stack: expect.stringContaining("EMFILE") as unknown,
      },
    ]);
  });

  it("starts anew after a counter it could not read, and logs every cause once, however long it lasts", () => {
    const { at, insights, pass, lines } = attached();
    for (const cause of [EMFILE, new Error("no counters"), EMFILE]) {
      at.cpuMs = cause;
      for (let i = 0; i < 5; i++) pass(MINUTE);
    }
    at.cpuMs = 90_000;
    pass(MINUTE);
    at.cpuMs = 96_000;
    pass(MINUTE);
    expect(insights.load().recent).toMatchObject([{ at: 17 * MINUTE, ms: MINUTE, cpuShare: 0.1 }]);
    expect(lines.map((line) => line.error)).toEqual([EMFILE.message, "no counters"]);
    expect(lines[1]).toMatchObject({
      message: "insights/default: a minute is missing in the load, because the process could not be measured",
      hint: "the cause is in error and stack; the next minute is measured again, and this line comes once per cause",
    });
  });

  it("attaches, answers and detaches when nothing can be measured", () => {
    const { insights, detach, lines } = attached(
      () => {
        throw new Error("no usage");
      },
      { rss: EMFILE, cpuMs: EMFILE },
    );
    expect(insights.load()).toMatchObject({ peakRssBytes: 0, waits: NO_WAITS, recent: [], sinceStart: [] });
    expect(() => detach()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    expect(lines.map((line) => line.error)).toEqual([EMFILE.message, "no usage"]);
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

  it("leaves no timer and no measurement behind when a module after it cannot be attached", async () => {
    const { at, readings } = fakeProcess();
    const insights = createInsights({ readings });
    const plain = { provides: [], requires: [], configSchema: z.object({}).strict() };
    const watcher = defineModule({
      ...plain,
      name: "watcher/memory",
      setup: async () => insights,
      attach: (instance, kestrel) => instance.attach(kestrel),
    });
    const refusing = defineModule({
      ...plain,
      name: "refusing/memory",
      setup: async () => ({}),
      attach: () => {
        expect([vi.getTimerCount(), at.watching]).toEqual([1, 1]);
        throw new Error("no view");
      },
    });
    await expect(
      boot({
        config: {
          modules: [
            { use: "watcher", config: {} },
            { use: "refusing", config: {} },
          ],
          triggers: [],
          http: null,
        },
        modules: { watcher, refusing },
        pipelines: [],
        logger: silentLogger,
      }),
    ).rejects.toThrow(/no view/);
    expect([vi.getTimerCount(), at.watching]).toEqual([0, 0]);
  });

  it("keeps the numbers of the other modules of a booted instance when the hook of one answers something else", async () => {
    vi.useRealTimers();
    const plain = { provides: [], requires: [], configSchema: z.object({}).strict(), setup: async () => ({}) };
    const bare = defineModule({
      ...plain,
      name: "bare/memory",
      usage: () => boundaryCast<ModuleUsage>({ busyMs: 5 }, "host"),
    });
    const store = defineModule({
      ...plain,
      name: "store/memory",
      usage: () => ({ busyMs: 5, waits: { ...NO_WAITS, count: 3 } }),
    });
    const insights = createInsights();
    const watcher = defineModule({
      ...plain,
      name: "watcher/memory",
      setup: async () => insights,
      attach: (instance, kestrel) => instance.attach(kestrel),
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "watcher", config: {} },
          { use: "bare", config: {} },
          { use: "store", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: { watcher, bare, store },
      pipelines: [],
      logger: silentLogger,
    });
    expect(insights.load().waits.count).toBe(3);
    await kestrel.stop();
  });

  it("reads the counters of the modules of a booted instance", async () => {
    vi.useRealTimers();
    const store = defineModule({
      name: "store/memory",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      setup: async () => ({}),
      usage: () => ({ busyMs: 5, waits: { ...NO_WAITS, count: 3 } }),
    });
    const insights = createInsights();
    const watcher = defineModule({
      name: "watcher/memory",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      setup: async () => insights,
      attach: (instance, kestrel) => instance.attach(kestrel),
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "watcher", config: {} },
          { use: "store", config: {} },
        ],
        triggers: [],
        http: null,
      },
      modules: { watcher, store },
      pipelines: [],
      logger: silentLogger,
    });
    expect(insights.load().waits.count).toBe(3);
    await kestrel.stop();
  });
});
