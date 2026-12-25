import { describe, it, expect, beforeEach } from "vitest";
import type { Insights } from "./insights2.ts";

export interface InsightsFixture {
  insights: Insights;
  /** Runs one pipeline once so the stats have something to count; the fixture names it. */
  run(): Promise<void>;
  pipeline: string;
  /**
   * Runs a pipeline that fails with status 500 or above, once for the request `requestId` or without one. The failure
   * carries `reason`, `probe-reason` when not given, as `details.reason`, another detail, a cause and a hint, each of
   * these three holding the text `probe-secret`, and the run has an identity of that id.
   */
  fail(requestId?: string, reason?: string): Promise<void>;
  /**
   * Runs the pipeline `groupPipeline` once, for the request `probe-secret` and with an identity of that id. The store ends
   * its only atomic group with the verdict `commit` or `rollback`, does not `begin` it, or aborts it at the time limit.
   */
  group(end: "commit" | "rollback" | "begin" | "timeout"): Promise<void>;
  groupPipeline: string;
  /** Lets one call outside an atomic group give up waiting for its turn, in a module that reports its `usage()`. */
  timeOutCall(): void;
  /** Lets the time of the running load sample pass, so that it ends. */
  endSample(): void;
}

const STATS_KEYS = ["events", "generatedAt", "groups", "pipelines", "process", "recentFailures", "runs", "steps"];
const TIMING_KEYS = ["count", "errors", "failed", "maxMs", "p50Ms", "p95Ms"];
const GROUP_KEYS = ["count", "failed", "group", "holdMaxMs", "holdP50Ms", "holdP95Ms", "pipeline", "rollbacks", "waitMaxMs"];
const LOAD_KEYS = ["groupShareOver50", "limitBytes", "peakRssBytes", "recent", "sinceStart", "waits"];
const WAIT_KEYS = ["count", "maxMs", "over10Ms", "timedOut", "totalMs"];
const SAMPLE_KEYS = ["abortedGroups", "at", "busyShare", "cpuShare", "externalBytes", "groupShare", "heapUsedBytes", "loopDelayMaxMs", "loopDelayP99Ms", "loopShare", "ms", "rssBytes", "timedOutCalls"];
const FAILURE_KEYS = ["at", "code", "message", "ms", "pipeline", "reason", "requestId", "runId", "status", "step", "trigger"];

export function insightsContractTests(make: () => Promise<InsightsFixture>) {
  describe("insights@2", () => {
    let f: InsightsFixture;
    beforeEach(async () => {
      f = await make();
    });

    it("answers a manifest with core version, contracts, modules, steps, pipelines and triggers", () => {
      const manifest = f.insights.manifest();
      expect(typeof manifest.core.version).toBe("string");
      expect(Array.isArray(manifest.contracts)).toBe(true);
      expect(Array.isArray(manifest.modules)).toBe(true);
      expect(Array.isArray(manifest.steps)).toBe(true);
      expect(manifest.pipelines.map((p) => p.name)).toContain(f.pipeline);
      expect(Array.isArray(manifest.triggers.http) && Array.isArray(manifest.triggers.events) && Array.isArray(manifest.triggers.crons)).toBe(true);
    });

    it("answers the same manifest object on every call", () => {
      expect(f.insights.manifest()).toBe(f.insights.manifest());
    });

    it("answers zeroed stats before any run", () => {
      const stats = f.insights.stats();
      expect(stats.runs).toEqual({ active: 0, total: 0, failed: 0, errors: 0 });
      expect(stats.pipelines).toEqual([]);
      expect(stats.steps).toEqual([]);
      expect(stats.events).toEqual([]);
      expect(stats.groups).toEqual([]);
      expect(stats.recentFailures).toEqual([]);
      expect(stats.process.pid).toBe(process.pid);
      expect(stats.process.uptimeMs).toBeGreaterThanOrEqual(0);
      expect(stats.generatedAt).toBeLessThanOrEqual(Date.now());
    });

    it("counts a run per pipeline and per step", async () => {
      await f.run();
      const stats = f.insights.stats();
      expect(stats.runs.total).toBe(1);
      const pipeline = stats.pipelines.find((p) => p.name === f.pipeline);
      expect(pipeline).toMatchObject({ count: 1 });
      expect(pipeline?.lastAt).toBeLessThanOrEqual(Date.now());
      expect(stats.steps.filter((s) => s.pipeline === f.pipeline).length).toBeGreaterThan(0);
      for (const s of [...stats.steps, ...stats.pipelines]) {
        expect(s.p95Ms).toBeGreaterThanOrEqual(s.p50Ms);
        expect(s.maxMs).toBeGreaterThanOrEqual(s.p95Ms);
      }
    });

    it("counts how the atomic groups of a pipeline ended and how long they held the store", async () => {
      await f.group("commit");
      await f.group("commit");
      await f.group("rollback");
      const { groups } = f.insights.stats();
      expect(groups).toHaveLength(1);
      const [group] = groups;
      expect(group).toMatchObject({ pipeline: f.groupPipeline, group: 1, count: 3, rollbacks: 1, failed: { begin: 0, commit: 0, rollback: 0, timeout: 0 } });
      expect(group!.waitMaxMs).toBeGreaterThanOrEqual(0);
      expect(group!.holdP50Ms).toBeGreaterThanOrEqual(0);
      expect(group!.holdP95Ms).toBeGreaterThanOrEqual(group!.holdP50Ms);
      expect(group!.holdMaxMs).toBeGreaterThanOrEqual(group!.holdP95Ms);
    });

    it("names no run, no request and no user beside its counts and times, and has no further member", async () => {
      await f.run();
      await f.group("commit");
      const stats = f.insights.stats();
      expect(Object.keys(stats).sort()).toEqual(STATS_KEYS);
      for (const p of stats.pipelines) expect(Object.keys(p).sort()).toEqual([...TIMING_KEYS, "lastAt", "name"].sort());
      for (const s of stats.steps) expect(Object.keys(s).sort()).toEqual([...TIMING_KEYS, "pipeline", "step"].sort());
      expect(stats.groups).toHaveLength(1);
      expect(Object.keys(stats.groups[0]!).sort()).toEqual(GROUP_KEYS);
      expect(Object.keys(stats.groups[0]!.failed).sort()).toEqual(["begin", "commit", "rollback", "timeout"]);
      expect(JSON.stringify(stats)).not.toContain("probe-secret");
    });

    it("answers the load of the process before the first sample has ended", () => {
      const load = f.insights.load();
      expect(load).toMatchObject({ groupShareOver50: 0, recent: [], sinceStart: [] });
      expect(load.peakRssBytes).toBeGreaterThan(0);
      expect(load.limitBytes === null || load.limitBytes > 0).toBe(true);
    });

    it("adds one sample to both series each time its time has passed, the newest last", () => {
      f.endSample();
      f.endSample();
      const { recent, sinceStart, peakRssBytes } = f.insights.load();
      expect(recent).toHaveLength(2);
      expect(sinceStart).toHaveLength(2);
      expect(recent[1]!.at).toBeGreaterThanOrEqual(recent[0]!.at);
      for (const sample of [...recent, ...sinceStart]) {
        expect(sample.rssBytes).toBeGreaterThan(0);
        expect(sample.rssBytes).toBeLessThanOrEqual(peakRssBytes);
        for (const value of Object.values(sample)) expect(Number.isFinite(value) && value >= 0).toBe(true);
      }
    });

    it("counts no group the store settled as aborted, neither a committed one nor one rolled back", async () => {
      await f.group("commit");
      await f.group("rollback");
      f.endSample();
      expect(f.insights.load().recent).toMatchObject([{ timedOutCalls: 0, abortedGroups: 0 }]);
    });

    it("counts in the sample it happened in the calls that gave up and the groups the store did not begin or aborted", async () => {
      f.endSample();
      f.timeOutCall();
      f.timeOutCall();
      f.timeOutCall();
      await f.group("begin");
      await f.group("commit");
      await f.group("timeout");
      f.endSample();
      f.timeOutCall();
      f.endSample();
      f.endSample();
      const { recent, sinceStart, waits } = f.insights.load();
      const counts = (samples: typeof recent) => samples.map((sample) => [sample.timedOutCalls, sample.abortedGroups]);
      expect(counts(recent)).toEqual([[0, 0], [3, 2], [1, 0], [0, 0]]);
      expect(counts(sinceStart)).toEqual(counts(recent));
      expect(waits.timedOut).toBe(4);
      expect(f.insights.stats().groups).toMatchObject([{ count: 3, failed: { begin: 1, commit: 0, rollback: 0, timeout: 1 } }]);
    });

    it("names no run, no pipeline, no request and no user in the load, and has no further member", async () => {
      await f.run();
      await f.group("commit");
      f.endSample();
      const load = f.insights.load();
      expect(Object.keys(load).sort()).toEqual(LOAD_KEYS);
      expect(Object.keys(load.waits).sort()).toEqual(WAIT_KEYS);
      expect([...load.recent, ...load.sinceStart].map((sample) => Object.keys(sample).sort())).toEqual([SAMPLE_KEYS, SAMPLE_KEYS]);
      const values: unknown[] = [load.limitBytes ?? 0, load.peakRssBytes, load.groupShareOver50, ...Object.values(load.waits), ...[...load.recent, ...load.sinceStart].flatMap((sample): unknown[] => Object.values(sample))];
      expect(values.filter((value) => typeof value !== "number")).toEqual([]);
    });

    it("names the request and the reason of a failed run, and leaves the request out where there is none", async () => {
      await f.fail("req-7");
      await f.fail();
      const [internal, requested] = f.insights.stats().recentFailures;
      expect(requested).toMatchObject({ requestId: "req-7", reason: "probe-reason" });
      expect(requested?.runId).not.toBe("req-7");
      expect(internal).toMatchObject({ reason: "probe-reason" });
      expect("requestId" in internal!).toBe(false);
    });

    it("leaves out a reason that is a sentence or longer than 64 characters", async () => {
      await f.fail("req-7", "probe reason in words");
      await f.fail("req-8", "x".repeat(65));
      const { recentFailures } = f.insights.stats();
      expect(recentFailures.map((failure) => [failure.requestId, "reason" in failure])).toEqual([["req-8", false], ["req-7", false]]);
    });

    it("carries no hint, no cause, no other detail and no user of a failed run", async () => {
      await f.fail("req-7");
      const { recentFailures } = f.insights.stats();
      expect(recentFailures).toHaveLength(1);
      expect(Object.keys(recentFailures[0]!).filter((key) => !FAILURE_KEYS.includes(key))).toEqual([]);
      expect(JSON.stringify(recentFailures)).not.toContain("probe-secret");
    });
  });
}
