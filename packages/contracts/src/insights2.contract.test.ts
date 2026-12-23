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
}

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
      expect(stats.ratelimit).toEqual([]);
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
      for (const s of stats.steps) expect(s.p95Ms).toBeGreaterThanOrEqual(s.p50Ms);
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
