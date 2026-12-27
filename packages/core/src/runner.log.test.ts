import { describe, expect, it } from "vitest";
import type { AtomicOutcome, AtomicScope } from "./atomic.ts";
import { boundaryCast } from "./cast.ts";
import type { Context, ContextInput, Step } from "./context.ts";
import { customFailure, failure, type KestrelError } from "./errors.ts";
import type { Logger, StepLog } from "./logger.ts";
import type { RunObserver } from "./observer.ts";
import type { ResolvedStep } from "./registry.ts";
import { ok } from "./result.ts";
import { runPipeline } from "./runner.ts";
import { responseForRun } from "./triggers/http.ts";

interface Line {
  level: "info" | "warn" | "error";
  message: string;
  data: Record<string, unknown>;
}

function collectingLogger(): { logger: Logger; lines: Line[]; steps: StepLog[] } {
  const lines: Line[] = [];
  const steps: StepLog[] = [];
  const push =
    (level: Line["level"]) =>
    (message: string, data: Record<string, unknown> = {}) =>
      void lines.push({ level, message, data });
  return {
    lines,
    steps,
    logger: { step: (entry) => void steps.push(entry), info: push("info"), warn: push("warn"), error: push("error") },
  };
}

const description = { summary: "test", reads: [], writes: [] };
const fails =
  (error: KestrelError): Step =>
  async (ctx: Context) =>
    ctx.fail(error);
const throws =
  (thrown: unknown): Step =>
  async () => {
    throw thrown;
  };
const passes: Step = async (ctx: Context) => ok(ctx);
const step = (name: string, fn: Step, atomic?: number): ResolvedStep => ({
  name,
  description,
  fn,
  ...(atomic === undefined ? {} : { atomic }),
});
const request: ContextInput = {
  trigger: { kind: "http", name: "PATCH /pages/a" },
  headers: { "x-request-id": "req-1" },
};
const settles: AtomicScope = async (_info, body): Promise<AtomicOutcome> => ({
  kind: "settled",
  verdict: await body(),
});

describe("the log line of a failed step", () => {
  it("names the pipeline, the step and the error type of a throw, and keeps the text and the stack", async () => {
    const { logger, lines } = collectingLogger();
    const boom = new TypeError("boom");
    const res = await runPipeline({ name: "savePage", steps: [step("content.update", throws(boom))] }, request, logger);
    expect(lines).toEqual([
      {
        level: "error",
        message: 'pipeline "savePage" step "content.update" threw TypeError',
        data: {
          runId: res.runId,
          requestId: "req-1",
          pipeline: "savePage",
          step: "content.update",
          error: "boom",
          code: "INTERNAL",
          stack: boom.stack,
        },
      },
    ]);
  });

  it("names a thrown value that is no error", async () => {
    const { logger, lines } = collectingLogger();
    const res = await runPipeline({ name: "p", steps: [step("one", throws("gone"))] }, request, logger);
    expect(res.error).toBe("p/one: unexpected Error");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      message: 'pipeline "p" step "one" threw string',
      data: { error: "gone", code: "INTERNAL" },
    });
  });

  it("keeps the status, the step line and the end event of a run whose error cannot be read", async () => {
    const refuse = () => {
      throw new Error("from the value");
    };
    const refusing = new Proxy({}, { get: refuse, getPrototypeOf: refuse, has: refuse });
    const circle = new AggregateError([], "all failed");
    circle.errors = [circle];
    const unnamed = Object.defineProperty(new Error("x"), "name", { get: refuse });
    const cases: [Step, number][] = [
      [fails(failure("TRANSIENT", "busy", { cause: refusing })), 503],
      [fails(failure("TRANSIENT", "busy", { cause: circle })), 503],
      [throws(refusing), 500],
      [throws(unnamed), 500],
      [throws(Object.create(null)), 500],
    ];
    for (const [fn, status] of cases) {
      const { logger, lines, steps } = collectingLogger();
      const ended: number[] = [];
      const res = await runPipeline({ name: "p", steps: [step("one", fn)] }, request, logger, {
        runEnd: (event) => void ended.push(event.status),
      });
      expect([res.status, res.step, lines.length, steps.length, ended]).toEqual([status, "one", 1, 1, [status]]);
    }
  });

  it("writes one line for every returned failure of status 500 or above, without a cause as well", async () => {
    const { logger, lines } = collectingLogger();
    const full = failure("TRANSIENT", "media/default: a.jpg is not stored: disk full", {
      details: { reason: "storage-full", key: "a.jpg" },
      hint: "free space on the volume",
    });
    const res = await runPipeline({ name: "upload", steps: [step("media.store", fails(full))] }, request, logger);
    expect(res.status).toBe(503);
    expect(lines).toEqual([
      {
        level: "error",
        message: 'pipeline "upload" step "media.store" failed with TRANSIENT',
        data: {
          runId: res.runId,
          requestId: "req-1",
          pipeline: "upload",
          step: "media.store",
          error: "media/default: a.jpg is not stored: disk full",
          code: "TRANSIENT",
          reason: "storage-full",
          hint: "free space on the volume",
        },
      },
    ]);
  });

  it("takes the first hint along the causes, the outer one before the inner one", async () => {
    const { logger, lines } = collectingLogger();
    const inner = failure("TRANSIENT", "store/disk: could not write", {
      cause: new Error("EACCES"),
      hint: "allow writing for the account",
    });
    await runPipeline(
      { name: "p", steps: [step("one", fails(failure("TRANSIENT", "not stored", { cause: inner })))] },
      request,
      logger,
    );
    await runPipeline(
      { name: "p", steps: [step("one", fails(failure("TRANSIENT", "not stored", { cause: inner, hint: "outer" })))] },
      request,
      logger,
    );
    expect(lines.map((line) => line.data.hint)).toEqual(["allow writing for the account", "outer"]);
    expect(lines[0]?.data.cause).toBe("store/disk: could not write: EACCES");
  });

  it("warns about a failure below status 500 that has a cause or a hint, without repeating its text, and stays silent about any other", async () => {
    const { logger, lines } = collectingLogger();
    const run = (error: KestrelError) =>
      runPipeline({ name: "p", steps: [step("one", fails(error))] }, request, logger);
    await run(failure("NOT_FOUND", 'user "alice" not found'));
    expect(lines).toEqual([]);
    await run(
      failure("CONFLICT", 'user "alice" exists', { cause: new Error("unique index"), details: { reason: "exists" } }),
    );
    await run(failure("VALIDATION", 'picture of "alice" is too large', { hint: "raise maxPixels" }));
    expect(lines.map(({ level, message }) => [level, message])).toEqual([
      ["warn", 'pipeline "p" step "one" failed with CONFLICT'],
      ["warn", 'pipeline "p" step "one" failed with VALIDATION'],
    ]);
    expect(lines[0]?.data).toMatchObject({
      requestId: "req-1",
      cause: "unique index",
      code: "CONFLICT",
      reason: "exists",
    });
    expect(lines[1]?.data).toMatchObject({ code: "VALIDATION", hint: "raise maxPixels" });
    expect(JSON.stringify(lines)).not.toContain("alice");
  });
});

describe("the log lines of an atomic group", () => {
  const group = async (first: Step, scope: AtomicScope = settles) => {
    const { logger, lines } = collectingLogger();
    const res = await runPipeline(
      { name: "p", steps: [step("a", first, 1), step("b", passes, 1)] },
      request,
      logger,
      {},
      { atomicScope: scope },
    );
    return { res, lines };
  };

  it("say in the one line of the failed step that its group is rolled back", async () => {
    const returned = await group(fails(failure("TRANSIENT", "database is busy")));
    expect(returned.lines).toEqual([
      {
        level: "error",
        message: 'pipeline "p" step "a" failed with TRANSIENT; its atomic group is to be rolled back',
        data: {
          runId: returned.res.runId,
          requestId: "req-1",
          pipeline: "p",
          step: "a",
          error: "database is busy",
          code: "TRANSIENT",
        },
      },
    ]);
    const thrown = await group(throws(new Error("boom")));
    expect(thrown.lines).toHaveLength(1);
    expect(thrown.lines[0]).toMatchObject({
      level: "error",
      message: 'pipeline "p" step "a" threw Error; its atomic group is to be rolled back',
    });
    const refused = await group(fails(failure("CONFLICT", "stale", { details: { reason: "stale" } })));
    expect(refused.lines).toEqual([
      {
        level: "warn",
        message: 'pipeline "p" step "a" failed with CONFLICT; its atomic group is to be rolled back',
        data: {
          runId: refused.res.runId,
          requestId: "req-1",
          pipeline: "p",
          step: "a",
          code: "CONFLICT",
          reason: "stale",
        },
      },
    ]);
  });

  it("carry the error of the scope when it cannot begin, commit or finish in time", async () => {
    const error = failure("TRANSIENT", "store/disk: the disk is full", {
      cause: new Error("ENOSPC"),
      details: { reason: "storage-full" },
      hint: "free space",
    });
    const expected = {
      requestId: "req-1",
      pipeline: "p",
      error: "store/disk: the disk is full",
      cause: "ENOSPC",
      code: "TRANSIENT",
      reason: "storage-full",
      hint: "free space",
    };
    for (const [phase, level, message, at] of [
      ["begin", "error", "atomic group could not begin", "a"],
      ["timeout", "error", "atomic group timed out", "a"],
      ["commit", "error", "atomic group failed to commit", "b"],
    ] as const) {
      const { res, lines } = await group(passes, async () => ({ kind: "failed", phase, error }));
      expect(res.status).toBe(503);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level, message, data: { ...expected, runId: res.runId, step: at } });
      expect(String(lines[0]?.data.stack)).toContain("ENOSPC");
    }
  });

  it("are a warn without the text when the scope refuses to begin with a status below 500", async () => {
    const { res, lines } = await group(passes, async () => ({
      kind: "failed",
      phase: "begin",
      error: failure("CONFLICT", "another group is open", { details: { reason: "nested" } }),
    }));
    expect(res.status).toBe(409);
    expect(lines).toEqual([
      {
        level: "warn",
        message: "atomic group could not begin",
        data: { runId: res.runId, requestId: "req-1", pipeline: "p", step: "a", code: "CONFLICT", reason: "nested" },
      },
    ]);
  });

  it("carry the error of a failed rollback, and the failure that made it necessary once", async () => {
    const broken = failure("INTERNAL", "rollback failed", { cause: new Error("disk I/O error") });
    const afterStep = await group(fails(failure("TRANSIENT", "database is busy")), async (_info, body) => {
      await body();
      return { kind: "failed", phase: "rollback", error: broken };
    });
    expect(afterStep.res).toMatchObject({ status: 503, error: "database is busy" });
    expect(afterStep.lines.map(({ message, data }) => [message, data.error, data.cause])).toEqual([
      [
        'pipeline "p" step "a" failed with TRANSIENT; its atomic group is to be rolled back',
        "database is busy",
        undefined,
      ],
      ["atomic group failed to roll back", "rollback failed", "disk I/O error"],
    ]);
    const afterCommit = await group(passes, async () => ({
      kind: "failed",
      phase: "rollback",
      error: broken,
      original: failure("INTERNAL", "commit failed"),
    }));
    expect(afterCommit.res).toMatchObject({ status: 500, error: "commit failed" });
    expect(afterCommit.lines.map(({ message, data }) => [message, data.error])).toEqual([
      ["atomic group failed to commit", "commit failed"],
      ["atomic group failed to roll back", "rollback failed"],
    ]);
  });

  it("name a group the scope rolled back on its own", async () => {
    const { res, lines } = await group(passes, async () => ({ kind: "settled", verdict: "rollback" }));
    expect(res).toMatchObject({ status: 500, code: "INTERNAL" });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "error",
      message: "atomic group rolled back",
      data: { runId: res.runId, requestId: "req-1", error: res.error, code: "INTERNAL" },
    });
  });
});

describe("the ids on the lines of a run", () => {
  it("stand on every step line, the request id only for a run that has one", async () => {
    const { logger, steps } = collectingLogger();
    const pipeline = { name: "p", steps: [step("one", passes), step("two", passes)] };
    const res = await runPipeline(pipeline, request, logger);
    const cron = await runPipeline(pipeline, { trigger: { kind: "cron", name: "* * * * *" } }, logger);
    expect(steps.map(({ runId, requestId, step: name }) => [runId, requestId, name])).toEqual([
      [res.runId, "req-1", "one"],
      [res.runId, "req-1", "two"],
      [cron.runId, undefined, "one"],
      [cron.runId, undefined, "two"],
    ]);
    expect(steps[2]).not.toHaveProperty("requestId");
  });

  it("name the request of the run that started an event run, through any number of runs", async () => {
    const { logger, lines, steps } = collectingLogger();
    const started: Array<{ runId: string; requestId: string | undefined }> = [];
    const observer: RunObserver = { runStart: ({ runId, requestId }) => void started.push({ runId, requestId }) };
    const event = (parentRunId: string): ContextInput => ({
      trigger: { kind: "event", name: "page.updated" },
      parentRunId,
    });
    const last = { name: "last", steps: [step("deliver", throws(new Error("offline")))] };
    const middle = {
      name: "middle",
      steps: [
        step("relay", async (ctx) => {
          await runPipeline(last, event(ctx.runId), logger, observer);
          return ok(ctx);
        }),
      ],
    };
    const outer = {
      name: "outer",
      steps: [
        step("emit", async (ctx) => {
          await runPipeline(middle, event(ctx.runId), logger, observer);
          return ok(ctx);
        }),
      ],
    };
    const res = await runPipeline(outer, request, logger, observer);
    expect(started.map((run) => run.requestId)).toEqual(["req-1", "req-1", "req-1"]);
    expect(steps.map((entry) => entry.requestId)).toEqual(["req-1", "req-1", "req-1"]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.data).toMatchObject({
      runId: started[2]?.runId,
      parentRunId: started[1]?.runId,
      requestId: "req-1",
      trigger: "event page.updated",
      pipeline: "last",
    });
    const later = await runPipeline(middle, event(res.runId), logger);
    expect(later).not.toHaveProperty("requestId");
  });

  it("take the request id a trigger hands over, and refuse one that is no request id", async () => {
    const { logger, steps } = collectingLogger();
    const pipeline = { name: "p", steps: [step("one", passes)] };
    const input: ContextInput = { trigger: { kind: "event", name: "page.updated" }, parentRunId: "long-gone" };
    expect((await runPipeline(pipeline, { ...input, requestId: "req-7" }, logger)).requestId).toBe("req-7");
    expect(await runPipeline(pipeline, { ...input, requestId: "a\nb" }, logger)).not.toHaveProperty("requestId");
    expect(
      (await runPipeline(pipeline, { ...input, requestId: "req-7", headers: { "x-request-id": "req-8" } }, logger))
        .requestId,
    ).toBe("req-8");
    expect(steps.map((entry) => entry.requestId)).toEqual(["req-7", undefined, "req-8"]);
  });

  it("do not keep the request id of a run whose scope rejects", async () => {
    const { logger } = collectingLogger();
    let runId = "";
    const rejects: AtomicScope = () => Promise.reject(new Error("provider bug"));
    await expect(
      runPipeline(
        { name: "p", steps: [step("a", passes, 1)] },
        request,
        logger,
        {
          runStart: (event) => {
            runId = event.runId;
          },
        },
        { atomicScope: rejects },
      ),
    ).rejects.toThrow("provider bug");
    expect(
      await runPipeline(
        { name: "p", steps: [step("one", passes)] },
        { trigger: { kind: "event", name: "x" }, parentRunId: runId },
        logger,
      ),
    ).not.toHaveProperty("requestId");
  });
});

describe("a hint", () => {
  const HINT = "raise the quota of volume-9";
  const cases: Record<string, Step> = {
    "of a server failure": fails(
      failure("TRANSIENT", "not stored", {
        hint: HINT,
        details: { reason: "storage-full" },
        cause: failure("TRANSIENT", "store/disk: full", { hint: HINT }),
      }),
    ),
    "of a refusal": fails(customFailure("TOO_WIDE", 400, "too wide", { hint: HINT, details: { width: 9 } })),
    "of the cause of a throw": throws(
      new Error("boom", { cause: failure("TRANSIENT", "store/disk: full", { hint: HINT }) }),
    ),
  };
  for (const [name, fn] of Object.entries(cases)) {
    it(`${name} reaches the log and neither the result, nor the HTTP answer, nor an observer`, async () => {
      for (const atomic of [undefined, 1]) {
        const { logger, lines, steps } = collectingLogger();
        const events: unknown[] = [];
        const observer: RunObserver = {
          runStart: (e) => void events.push(e),
          runEnd: (e) => void events.push(e),
          stepStart: (e) => void events.push(e),
          stepEnd: (e) => void events.push(e),
        };
        const res = await runPipeline({ name: "p", steps: [step("one", fn, atomic)] }, request, logger, observer, {
          atomicScope: settles,
        });
        expect(lines).toHaveLength(1);
        expect(lines[0]?.data.hint).toBe(HINT);
        const answer = responseForRun(res);
        for (const seen of [
          res,
          events,
          steps,
          answer.headers,
          boundaryCast<unknown>(JSON.parse(String(answer.body)), "json"),
        ]) {
          expect(JSON.stringify(seen)).not.toContain("volume-9");
          expect(JSON.stringify(seen)).not.toContain('"hint"');
        }
      }
    });
  }
});
