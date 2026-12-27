import { afterEach, describe, it, expect, vi } from "vitest";
import type { AtomicScope } from "../atomic.ts";
import type { Context } from "../context.ts";
import { failure } from "../errors.ts";
import type { Logger } from "../logger.ts";
import { ok } from "../result.ts";
import { runPipeline, type Runner } from "../runner.ts";
import { createCronEntry, startCron } from "./cron.ts";

function collectingLogger() {
  const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const errors: string[] = [];
  const errorLines: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const logger: Logger = {
    step() {},
    info() {},
    warn: (message, data) => warnings.push({ message, ...(data === undefined ? {} : { data }) }),
    error: (message, data) => {
      errors.push(message);
      errorLines.push({ message, ...(data === undefined ? {} : { data }) });
    },
  };
  return { logger, warnings, errors, errorLines };
}

describe("startCron", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips a tick while the previous run of the same pipeline is still going", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { logger, warnings } = collectingLogger();
    let started = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run: Runner = async () => {
      started++;
      await gate;
      return { runId: `r${started}`, status: 200 };
    };

    const stop = startCron([createCronEntry("* * * * *", "sync")], run, logger);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toBe(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(/pipeline "sync" is still running/);

    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toBe(2);
    expect(warnings).toHaveLength(1);
    stop();
  });

  it("logs a skipped tick as an error with pipeline and run time once the previous run passes the long-run threshold", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { logger, warnings, errorLines } = collectingLogger();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run: Runner = async () => {
      await gate;
      return { runId: "r1", status: 200 };
    };

    const stop = startCron([createCronEntry("* * * * *", "sync")], run, logger, undefined, 180_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warnings).toHaveLength(2);
    expect(errorLines).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(warnings).toHaveLength(2);
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]?.message).toMatch(/pipeline "sync" has been running for 180 s/);
    expect(errorLines[0]?.data).toEqual({ cron: "* * * * *", pipeline: "sync", runningMs: 180_000 });
    release();
    stop();
  });

  it("runs a minute once when the timer fires 1 ms before the next minute boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { logger } = collectingLogger();
    let skewMs = 0;
    const now = () => new Date(Date.now() - skewMs);
    const minutes: string[] = [];
    const run: Runner = async () => {
      minutes.push(now().toISOString().slice(11, 16));
      return { runId: `r${minutes.length}`, status: 200 };
    };

    const stop = startCron([createCronEntry("* * * * *", "sync")], run, logger, now);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(minutes).toEqual(["00:01"]);

    skewMs = 1;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(minutes).toEqual(["00:01"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(minutes).toEqual(["00:01", "00:02"]);
    stop();
  });

  it("does not run the start minute when the first timer fires 1 ms early", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:30.000Z"));
    const { logger } = collectingLogger();
    let skewMs = 0;
    const now = () => new Date(Date.now() - skewMs);
    let started = 0;
    const run: Runner = async () => {
      started++;
      return { runId: `r${started}`, status: 200 };
    };

    const stop = startCron([createCronEntry("* * * * *", "sync")], run, logger, now);
    skewMs = 1;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(started).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toBe(1);
    stop();
  });

  it("warns and evaluates again when the clock steps back", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:10:00.000Z"));
    const { logger, warnings } = collectingLogger();
    let skewMs = 0;
    const now = () => new Date(Date.now() - skewMs);
    const minutes: string[] = [];
    const run: Runner = async () => {
      minutes.push(now().toISOString().slice(11, 16));
      return { runId: `r${minutes.length}`, status: 200 };
    };

    const stop = startCron([createCronEntry("* * * * *", "sync")], run, logger, now);
    await vi.advanceTimersByTimeAsync(60_000);
    skewMs = 600_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(minutes).toEqual(["00:11", "00:02"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(
      /clock stepped back from 2026-01-01T00:11:00.000Z to 2026-01-01T00:02:00.000Z/,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(minutes).toEqual(["00:11", "00:02", "00:03"]);
    expect(warnings).toHaveLength(1);
    stop();
  });

  it("warns about minutes it skipped without making them up", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { logger, warnings } = collectingLogger();
    let skewMs = 0;
    const now = () => new Date(Date.now() - skewMs);
    const minutes: string[] = [];
    const run: Runner = async () => {
      minutes.push(now().toISOString().slice(11, 16));
      return { runId: `r${minutes.length}`, status: 200 };
    };

    const stop = startCron([createCronEntry("* * * * *", "sync")], run, logger, now);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warnings).toHaveLength(0);
    skewMs = -180_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(minutes).toEqual(["00:01", "00:05"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(/skipped 3 minutes from 2026-01-01T00:02:00.000Z to 2026-01-01T00:04:00.000Z/);
    expect(warnings[0]?.data).toEqual({
      skippedMinutes: 3,
      from: "2026-01-01T00:02:00.000Z",
      to: "2026-01-01T00:04:00.000Z",
    });
    stop();
  });

  it("logs a refused run and keeps ticking, and leaves a run that failed to the line of the run itself", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { logger, errors, errorLines } = collectingLogger();
    const run: Runner = async (pipeline) =>
      pipeline === "sync"
        ? {
            runId: "r1",
            status: 400,
            error: "no source",
            code: "VALIDATION",
            step: "sync.read",
            details: { reason: "no-source" },
          }
        : { runId: "r2", status: 503, error: "busy", code: "TRANSIENT" };

    const stop = startCron([createCronEntry("* * * * *", "sync"), createCronEntry("* * * * *", "backup")], run, logger);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toHaveLength(2);
    expect(errorLines[0]).toEqual({
      message: 'cron "* * * * *" pipeline "sync" ended with 400',
      data: {
        runId: "r1",
        pipeline: "sync",
        step: "sync.read",
        error: "no source",
        code: "VALIDATION",
        reason: "no-source",
      },
    });
    stop();
  });

  it("leaves one error line for a run that cannot begin its atomic group", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { logger, warnings, errorLines } = collectingLogger();
    const atomicScope: AtomicScope = async () => ({
      kind: "failed",
      phase: "begin",
      error: failure("TRANSIENT", "no connection within 5 s", { details: { reason: "storage-busy" } }),
    });
    const steps = [
      {
        name: "page.publish",
        description: { summary: "test", reads: [], writes: [] },
        fn: async (ctx: Context) => ok(ctx),
        atomic: 1,
      },
    ];
    const run: Runner = (name, input) => runPipeline({ name, steps }, input, logger, {}, { atomicScope });

    const stop = startCron([createCronEntry("* * * * *", "publishDue")], run, logger);
    await vi.advanceTimersByTimeAsync(60_000);
    stop();
    expect(warnings).toEqual([]);
    expect(errorLines).toEqual([
      {
        message: "atomic group could not begin",
        data: {
          runId: expect.any(String) as unknown,
          pipeline: "publishDue",
          step: "page.publish",
          trigger: "cron * * * * *",
          error: "no connection within 5 s",
          code: "TRANSIENT",
          reason: "storage-busy",
        },
      },
    ]);
  });

  it("logs a rejecting run instead of leaving the rejection unhandled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { logger, errors, errorLines } = collectingLogger();
    const run: Runner = () => Promise.reject(new Error("unknown pipeline"));

    const stop = startCron([createCronEntry("* * * * *", "sync")], run, logger);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors[0]).toMatch(/threw$/);
    expect(errorLines[0]?.data).toEqual({
      pipeline: "sync",
      error: "unknown pipeline",
      stack: expect.stringContaining("Error: unknown pipeline") as unknown,
    });
    stop();
  });
});
