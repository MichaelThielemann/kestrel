import { describe, expect, it, vi } from "vitest";
import type { AtomicOutcome, AtomicScope, AtomicScopeInfo, AtomicVerdict } from "./atomic.ts";
import { boundaryCast } from "./cast.ts";
import type { Context, Step } from "./context.ts";
import type { StepDescription } from "./defineModule.ts";
import { failure } from "./errors.ts";
import { silentLogger, type Logger, type StepLog } from "./logger.ts";
import { createObserverHub, type GroupEndEvent } from "./observer.ts";
import { ok } from "./result.ts";
import type { ResolvedStep } from "./registry.ts";
import { runPipeline } from "./runner.ts";

function collectingLogger() {
  const steps: StepLog[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const logger: Logger = {
    step: (e) => steps.push(e),
    info() {},
    warn: (m) => warnings.push(m),
    error: (m) => errors.push(m),
  };
  return { logger, steps, warnings, errors };
}

const description: StepDescription = { summary: "test", reads: [], writes: [] };
const writesResult: StepDescription = { summary: "test", reads: [], writes: ["result"] };
const input = { trigger: { kind: "http" as const, name: "POST /x" }, payload: {} };

function looseStep(
  name: string,
  atomic: number | undefined,
  fn: (ctx: Context) => Promise<unknown>,
  writes = description,
): ResolvedStep {
  return { name, description: writes, fn: boundaryCast<Step>(fn, "host"), ...(atomic === undefined ? {} : { atomic }) };
}

function realScope(rows: string[]): AtomicScope {
  return async (_info: AtomicScopeInfo, body: () => Promise<AtomicVerdict>): Promise<AtomicOutcome> => {
    const before = [...rows];
    const verdict = await body();
    if (verdict === "rollback") {
      rows.length = 0;
      rows.push(...before);
    }
    return { kind: "settled", verdict };
  };
}

describe("runPipeline: atomic groups", () => {
  it("ctx.done() inside a group commits", async () => {
    const rows: string[] = [];
    const { logger } = collectingLogger();
    const res = await runPipeline(
      {
        name: "p",
        steps: [
          looseStep(
            "a",
            1,
            async (ctx) => {
              rows.push("a");
              return ctx.done("early");
            },
            { ...writesResult, terminalOutput: { type: "string" } },
          ),
          looseStep("b", 1, async (ctx) => {
            rows.push("b");
            return ok(ctx);
          }),
        ],
      },
      input,
      logger,
      {},
      { atomicScope: realScope(rows) },
    );
    expect(res.status).toBe(200);
    expect(res.result).toBe("early");
    expect(rows).toEqual(["a"]);
  });

  it("a throw inside a group rolls back and reports 500 INTERNAL", async () => {
    const rows: string[] = [];
    const { logger, errors } = collectingLogger();
    const res = await runPipeline(
      {
        name: "p",
        steps: [
          looseStep("a", 1, async (ctx) => {
            rows.push("a");
            return ok(ctx);
          }),
          looseStep("b", 1, async () => {
            throw new Error("boom");
          }),
        ],
      },
      input,
      logger,
      {},
      { atomicScope: realScope(rows) },
    );
    expect(res.status).toBe(500);
    expect(res.code).toBe("INTERNAL");
    expect(res.step).toBe("b");
    expect(rows).toEqual([]);
    expect(errors.some((m) => m.includes("threw"))).toBe(true);
  });

  it("an Err inside a group rolls back and reports the step's own error", async () => {
    const rows: string[] = [];
    const { logger, warnings, errors } = collectingLogger();
    const res = await runPipeline(
      {
        name: "p",
        steps: [
          looseStep("a", 1, async (ctx) => {
            rows.push("a");
            return ok(ctx);
          }),
          looseStep("b", 1, async (ctx) => ctx.fail("TRANSIENT", "database is busy")),
        ],
      },
      input,
      logger,
      {},
      { atomicScope: realScope(rows) },
    );
    expect(res.status).toBe(503);
    expect(res.code).toBe("TRANSIENT");
    expect(res.step).toBe("b");
    expect(rows).toEqual([]);
    expect(errors).toEqual(['pipeline "p" step "b" failed with TRANSIENT; its atomic group is to be rolled back']);
    expect(warnings).toEqual([]);
  });

  it("the scope timeout rolls back and answers 503, no rows", async () => {
    const rows: string[] = [];
    const { logger, errors } = collectingLogger();
    const scope: AtomicScope = async () => {
      rows.length = 0;
      return { kind: "failed", phase: "timeout", error: failure("TRANSIENT", "atomic scope timed out") };
    };
    const res = await runPipeline(
      { name: "p", steps: [looseStep("a", 1, async (ctx) => ok(ctx))] },
      input,
      logger,
      {},
      { atomicScope: scope },
    );
    expect(res.status).toBe(503);
    expect(res.retryable).toBe(true);
    expect(rows).toEqual([]);
    expect(errors.some((m) => m.includes("atomic group timed out"))).toBe(true);
  });

  it("a commit failure answers a failed request and stores nothing observable to the caller", async () => {
    const { logger, errors } = collectingLogger();
    const scope: AtomicScope = async () => ({
      kind: "failed",
      phase: "commit",
      error: failure("INTERNAL", "commit failed"),
    });
    const res = await runPipeline(
      { name: "p", steps: [looseStep("a", 1, async (ctx) => ok(ctx)), looseStep("b", 1, async (ctx) => ok(ctx))] },
      input,
      logger,
      {},
      { atomicScope: scope },
    );
    expect(res.status).toBe(500);
    expect(res.code).toBe("INTERNAL");
    expect(res.step).toBe("b");
    expect(errors.some((m) => m.includes("atomic group failed to commit"))).toBe(true);
  });

  it("a failed rollback logs error and returns the ORIGINAL outcome to the client", async () => {
    const { logger, errors } = collectingLogger();
    const scope: AtomicScope = async (_info, body) => {
      await body();
      return {
        kind: "failed",
        phase: "rollback",
        error: failure("INTERNAL", "rollback failed"),
        original: failure("TRANSIENT", "database is busy"),
      };
    };
    const res = await runPipeline(
      { name: "p", steps: [looseStep("a", 1, async (ctx) => ctx.fail("TRANSIENT", "database is busy"))] },
      input,
      logger,
      {},
      { atomicScope: scope },
    );
    expect(res.status).toBe(503);
    expect(res.code).toBe("TRANSIENT");
    expect(errors.some((m) => m.includes("atomic group failed to roll back"))).toBe(true);
  });

  it("a group could not begin -> 503, naming the group's first step", async () => {
    const { logger, errors, warnings } = collectingLogger();
    const scope: AtomicScope = async () => ({
      kind: "failed",
      phase: "begin",
      error: failure("TRANSIENT", "busy", { details: { retryAfterSeconds: 1 } }),
    });
    const res = await runPipeline(
      {
        name: "p",
        steps: [looseStep("first", 1, async (ctx) => ok(ctx)), looseStep("second", 1, async (ctx) => ok(ctx))],
      },
      input,
      logger,
      {},
      { atomicScope: scope },
    );
    expect(res.status).toBe(503);
    expect(res.step).toBe("first");
    expect(errors).toEqual(["atomic group could not begin"]);
    expect(warnings).toEqual([]);
  });

  it("outside a group, nothing changes: no atomicScope is ever called", async () => {
    const { logger } = collectingLogger();
    const scope = vi.fn<AtomicScope>();
    const res = await runPipeline(
      { name: "p", steps: [looseStep("a", undefined, async (ctx) => ok({ ...ctx, result: "x" }), writesResult)] },
      input,
      logger,
      {},
      { atomicScope: scope },
    );
    expect(res.status).toBe(200);
    expect(scope).not.toHaveBeenCalled();
  });

  it("a grouped pipeline run without atomicScope throws (a composition bug, not a client-facing error)", async () => {
    await expect(
      runPipeline({ name: "p", steps: [looseStep("a", 1, async (ctx) => ok(ctx))] }, input, silentLogger),
    ).rejects.toThrow(/atomic group but no atomic scope was provided/);
  });
});

describe("runPipeline: the end of an atomic group for observers", () => {
  const pass = looseStep("a", 1, async (ctx) => ok(ctx));
  const refuse = looseStep("b", 1, async (ctx) => ctx.fail("TRANSIENT", "database is busy"));
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  async function groupEnds(steps: ResolvedStep[], atomicScope: AtomicScope): Promise<GroupEndEvent[]> {
    const seen: GroupEndEvent[] = [];
    await runPipeline(
      { name: "p", steps },
      input,
      silentLogger,
      { groupEnd: (event) => void seen.push(event) },
      { atomicScope },
    ).catch(() => undefined);
    return seen;
  }

  const failing =
    (phase: "begin" | "commit" | "rollback" | "timeout"): AtomicScope =>
    async (_info, body) => {
      if (phase !== "begin") await body();
      return { kind: "failed", phase, error: failure("TRANSIENT", "the store refused") };
    };

  it("reports a commit and a rollback once each, and nothing about the run or its caller", async () => {
    const committed = await groupEnds([pass], realScope([]));
    const rolledBack = await groupEnds([pass, refuse], realScope([]));
    expect(committed).toEqual([
      {
        pipeline: "p",
        group: 1,
        waitMs: expect.any(Number) as unknown,
        holdMs: expect.any(Number) as unknown,
        verdict: "commit",
      },
    ]);
    expect(rolledBack).toMatchObject([{ verdict: "rollback" }]);
    expect(Object.keys(rolledBack[0]!).sort()).toEqual(["group", "holdMs", "pipeline", "verdict", "waitMs"]);
  });

  it("reports the phase a scope failed in, without a hold time when the group never began", async () => {
    for (const phase of ["commit", "rollback", "timeout"] as const) {
      const [event, ...more] = await groupEnds([pass], failing(phase));
      expect(more).toEqual([]);
      expect(Object.keys(event!).sort()).toEqual(["failed", "group", "holdMs", "pipeline", "waitMs"]);
      expect(event!.failed).toBe(phase);
    }
    const [begin, ...more] = await groupEnds([pass], failing("begin"));
    expect(more).toEqual([]);
    expect(Object.keys(begin!).sort()).toEqual(["failed", "group", "pipeline", "waitMs"]);
    expect(begin!.failed).toBe("begin");
  });

  it("reports a scope that throws once, with neither a verdict nor a phase", async () => {
    const seen = await groupEnds([pass], async (_info, body) => {
      await body();
      throw new Error("the provider broke");
    });
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!).sort()).toEqual(["group", "holdMs", "pipeline", "waitMs"]);
  });

  it("splits the wait for the scope from the time the group held it, the commit included", async () => {
    vi.useFakeTimers({ now: 1000 });
    try {
      const slow = looseStep("slow", 1, async (ctx) => {
        await wait(50);
        return ok(ctx);
      });
      const scope: AtomicScope = async (_info, body) => {
        await wait(30);
        const verdict = await body();
        await wait(7);
        return { kind: "settled", verdict };
      };
      const ends = groupEnds([slow], scope);
      await vi.advanceTimersByTimeAsync(200);
      expect(await ends).toEqual([{ pipeline: "p", group: 1, waitMs: 30, holdMs: 57, verdict: "commit" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports every group of a pipeline under its number", async () => {
    const seen = await groupEnds(
      [pass, looseStep("between", undefined, async (ctx) => ok(ctx)), looseStep("c", 2, async (ctx) => ok(ctx))],
      realScope([]),
    );
    expect(seen.map((event) => event.group)).toEqual([1, 2]);
  });

  it("goes on when an observer throws, and logs the group", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const hub = createObserverHub({ ...silentLogger, error: (message, data) => void lines.push({ message, ...data }) });
    hub.observe({
      groupEnd: () => {
        throw new TypeError("no such row");
      },
    });
    const rows: string[] = [];
    const res = await runPipeline(
      {
        name: "p",
        steps: [
          looseStep("a", 1, async (ctx) => {
            rows.push("a");
            return ok(ctx);
          }),
        ],
      },
      input,
      silentLogger,
      hub.observer,
      { atomicScope: realScope(rows) },
    );
    expect(res.status).toBe(200);
    expect(rows).toEqual(["a"]);
    expect(lines).toEqual([
      {
        message: "run observer groupEnd threw TypeError",
        pipeline: "p",
        group: 1,
        error: "no such row",
        stack: expect.stringContaining("TypeError: no such row") as unknown,
      },
    ]);
  });
});
