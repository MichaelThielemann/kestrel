import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { boot, defineModule, definePipeline } from "@michaelthielemann/kestrel";
import {
  eventDeliveryStepTests,
  type EventDeliveryFixture,
} from "@michaelthielemann/kestrel-contracts/events.steps.contract.test";
import { EVENTS, type EventData, type Events } from "@michaelthielemann/kestrel-contracts/events";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, ContextInput, StepResult } from "@michaelthielemann/kestrel/context";
import { failure, type CoreCode, type KestrelError } from "@michaelthielemann/kestrel/errors";
import type { RunResult, Runner } from "@michaelthielemann/kestrel/runner";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok as success } from "@michaelthielemann/kestrel/result";
import busModule from "@michaelthielemann/kestrel-events-inmemory";
import { createEventsInmemory } from "@michaelthielemann/kestrel-events-inmemory/impl";
import module from "./module.ts";
import { createDeadDeliveries, createRelayReports, holdEvents, startEventTriggers } from "./impl.ts";

function fakeCtx(overrides: Partial<Context> = {}): Context {
  return {
    runId: "test",
    trigger: { kind: "http", name: "t" },
    payload: {},
    body: {},
    query: {},
    params: {},
    headers: {},
    files: [],
    fail(codeOrError: CoreCode | KestrelError, message?: string, details?: Record<string, unknown>) {
      if (typeof codeOrError !== "string") return err(codeOrError);
      return err(failure(codeOrError, message ?? "", details === undefined ? {} : { details }));
    },
    done: () => {
      throw new Error("done called");
    },
    ...overrides,
  };
}

function jsonCopy(value: unknown): EventData {
  return boundaryCast<EventData>(JSON.parse(JSON.stringify(value)), "json");
}

function eventDeliveryFixture(): EventDeliveryFixture {
  const bus = createEventsInmemory();
  const delivered: EventData[] = [];
  const spyBus: Events = {
    on: (name, handler) => bus.on(name, handler),
    async emit(name, data) {
      delivered.push(jsonCopy(data));
      await bus.emit(name, data);
    },
  };
  const run: Runner = async (_pipeline, input) => {
    delivered.push(jsonCopy(input.payload));
    return { runId: "r", status: 200 };
  };
  const instance = { bus: spyBus, reports: createRelayReports(), dead: createDeadDeliveries(0), logger: silentLogger };
  startEventTriggers(
    bus,
    [
      { event: "x.happened", pipeline: "onX1" },
      { event: "x.happened", pipeline: "onX2" },
    ],
    run,
    silentLogger,
    instance.reports,
    instance.dead,
  );
  return {
    steps: module.steps!(instance),
    describe: module.describe!(instance),
    async raise(event, data) {
      await bus.emit(event, data);
    },
    async delivered() {
      return delivered;
    },
  };
}

eventDeliveryStepTests(async () => eventDeliveryFixture());

describe("events/direct relay step", () => {
  it("throws a wiring error when the result is neither an object nor undefined", async () => {
    const logger: Logger = { step() {}, info() {}, error() {}, warn() {} };
    const reports = createRelayReports();
    const instance = { bus: createEventsInmemory(), reports, logger };
    const relay = boundaryCast<(ctx: Context) => Promise<StepResult>>(module.steps!(instance).relay, "host");
    await expect(relay(fakeCtx({ runId: "run-1", result: [1, 2, 3] }))).rejects.toThrow(
      "events/direct: cannot add _events to a non-object result",
    );
  });
});

describe("events/direct emit step", () => {
  it("answers fail(INTERNAL) with cause when a subscribed handler throws", async () => {
    const bus = createEventsInmemory();
    bus.on("boom", async () => {
      throw new Error("handler failed");
    });

    const steps = module.steps!({ bus, reports: createRelayReports(), logger: silentLogger });
    const emit = boundaryCast<(name: string) => (ctx: Context) => Promise<StepResult>>(steps.emit, "host")("boom");
    const result = await emit(fakeCtx());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INTERNAL");
      expect(result.error.status).toBe(500);
      expect(result.error.retryable).toBe(false);
      expect(result.error.cause).toBeInstanceOf(AggregateError);
      expect(result.error.message).toBe('events.emit: a handler of "boom" failed; the server log has the error');
    }
  });
});

describe("events/direct event trigger hook", () => {
  const noLogger: Logger = { step() {}, info() {}, error() {} };
  const ok: RunResult = { runId: "r1", status: 200 };

  it("runs the configured pipeline on a matching event and stops unsubscribing", async () => {
    const events = createEventsInmemory();
    const runs: Array<{ pipeline: string; input: unknown }> = [];
    const run: Runner = async (pipeline, input) => {
      runs.push({ pipeline, input });
      return ok;
    };

    const stop = startEventTriggers(events, [{ event: "page.created", pipeline: "invalidateCache" }], run, noLogger);
    await events.emit("page.created", { id: "p1" });
    await events.emit("page.deleted", { id: "p1" });

    expect(runs).toHaveLength(1);
    expect(runs[0]?.pipeline).toBe("invalidateCache");

    stop();
    await events.emit("page.created", { id: "p2" });
    expect(runs).toHaveLength(1);
  });

  it("passes the request of the emitting run on, and runs an event that names none", async () => {
    const events = createEventsInmemory();
    const inputs: ContextInput[] = [];
    const run: Runner = async (_pipeline, input) => {
      inputs.push(input);
      return ok;
    };

    const stop = startEventTriggers(events, [{ event: "page.created", pipeline: "invalidateCache" }], run, noLogger);
    await events.emit("page.created", { id: "p1", runId: "run-a", requestId: "req-7" });
    await events.emit("page.created", { id: "p2", runId: "run-b" });
    stop();

    expect(inputs.map((input) => [input.parentRunId, input.requestId])).toEqual([
      ["run-a", "req-7"],
      ["run-b", undefined],
    ]);
    expect("requestId" in inputs[1]!).toBe(false);
  });

  it("passes the emitting runId to the handler pipeline as parentRunId", async () => {
    const events = createEventsInmemory();
    const inputs: unknown[] = [];
    const run: Runner = async (_pipeline, input) => {
      inputs.push(input);
      return ok;
    };

    const stop = startEventTriggers(events, [{ event: "page.created", pipeline: "invalidateCache" }], run, noLogger);
    await events.emit("page.created", { id: "p1", runId: "run-a" });
    await events.emit("page.created", { id: "p2" });
    stop();

    expect(inputs).toMatchObject([
      { trigger: { kind: "event", name: "page.created" }, parentRunId: "run-a" },
      { trigger: { kind: "event", name: "page.created" } },
    ]);
  });

  it("logs a refused pipeline run without rejecting the emit, and leaves a run that failed to the line of the run itself", async () => {
    const errors: unknown[] = [];
    const logger: Logger = {
      step() {},
      info() {},
      error(message, meta) {
        errors.push({ message, meta });
      },
    };
    const events = createEventsInmemory();
    const run: Runner = async (pipeline) =>
      pipeline === "refused"
        ? {
            runId: "r1",
            status: 404,
            error: "pages/p1 not found",
            code: "NOT_FOUND",
            retryable: false,
            step: "content.get",
            details: { reason: "deleted" },
          }
        : { runId: "r2", status: 503, error: "boom", code: "TRANSIENT", retryable: true };

    const stop = startEventTriggers(
      events,
      [
        { event: "page.created", pipeline: "refused" },
        { event: "page.created", pipeline: "failed" },
      ],
      run,
      logger,
    );
    await events.emit("page.created", { runId: "run-a", requestId: "req-7" });
    await events.emit("page.created", {});
    stop();

    const refused = { runId: "r1", pipeline: "refused", step: "content.get", code: "NOT_FOUND", reason: "deleted" };
    expect(errors).toEqual([
      {
        message: 'event "page.created" pipeline "refused" ended with 404',
        meta: { parentRunId: "run-a", requestId: "req-7", ...refused },
      },
      { message: 'event "page.created" pipeline "refused" ended with 404', meta: refused },
    ]);
  });

  it("cuts the name of a thrown error in the line and in the report", async () => {
    const lines: string[] = [];
    const logger: Logger = { ...noLogger, error: (message) => void lines.push(message) };
    const events = createEventsInmemory();
    const reports = createRelayReports();
    const run: Runner = () => Promise.reject(Object.assign(new Error("boom"), { name: "x".repeat(100_000) }));
    const stop = startEventTriggers(events, [{ event: "page.created", pipeline: "first" }], run, logger, reports);
    await expect(events.emit("page.created", { runId: "run-a" })).rejects.toThrow();
    stop();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.length).toBeLessThan(400);
    expect(String(reports.take("run-a")?.[0]?.error).length).toBeLessThan(400);
  });

  it("isolates a throwing pipeline from the other pipeline subscribed to the same event", async () => {
    const errors: unknown[] = [];
    const logger: Logger = {
      step() {},
      info() {},
      error(message, meta) {
        errors.push({ message, meta });
      },
    };
    const events = createEventsInmemory();
    const ran: string[] = [];
    const run: Runner = async (pipeline) => {
      ran.push(pipeline);
      if (pipeline === "first") throw new TypeError("no such column", { cause: new Error("disk") });
      return ok;
    };

    const stop = startEventTriggers(
      events,
      [
        { event: "page.created", pipeline: "first" },
        { event: "page.created", pipeline: "second" },
      ],
      run,
      logger,
    );
    const reports = createRelayReports();
    const stopReported = startEventTriggers(
      events,
      [{ event: "page.moved", pipeline: "first" }],
      run,
      noLogger,
      reports,
    );
    await expect(events.emit("page.created", { runId: "run-a", requestId: "req-7" })).rejects.toThrow();
    await expect(events.emit("page.moved", { runId: "run-b" })).rejects.toThrow();
    stop();
    stopReported();

    expect(ran).toEqual(["first", "second", "first"]);
    expect(errors).toEqual([
      {
        message: 'event "page.created" pipeline "first" threw TypeError',
        meta: {
          parentRunId: "run-a",
          requestId: "req-7",
          pipeline: "first",
          error: "no such column",
          cause: "disk",
          stack: expect.stringContaining("TypeError: no such column") as unknown,
        },
      },
    ]);
    expect(reports.take("run-b")).toEqual([
      {
        event: "page.moved",
        pipeline: "first",
        status: "error",
        attempts: 1,
        dead: true,
        error: "first: unexpected TypeError",
      },
    ]);
  });

  it("runs the pipelines subscribed to one event one at a time, in registration order", async () => {
    const events = createEventsInmemory();
    const order: string[] = [];
    const run: Runner = async (pipeline) => {
      order.push(`${pipeline}:start`);
      if (pipeline === "first") await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`${pipeline}:end`);
      return ok;
    };

    const stop = startEventTriggers(
      events,
      [
        { event: "page.created", pipeline: "first" },
        { event: "page.created", pipeline: "second" },
      ],
      run,
      noLogger,
    );
    await events.emit("page.created", {});
    stop();

    expect(order).toEqual(["first:start", "first:end", "second:start", "second:end"]);
  });

  it("counts a delivery that answered 404 and one that threw, once each", async () => {
    const events = createEventsInmemory();
    const dead = createDeadDeliveries(0);
    const run: Runner = async (pipeline) =>
      pipeline === "notFound"
        ? { runId: "r", status: 404, error: "gone", code: "NOT_FOUND" }
        : Promise.reject(new Error("boom"));

    const stop = startEventTriggers(
      events,
      [
        { event: "page.created", pipeline: "notFound" },
        { event: "page.created", pipeline: "throws" },
      ],
      run,
      noLogger,
      undefined,
      dead,
    );
    await expect(events.emit("page.created", {})).rejects.toThrow();
    stop();

    expect(dead.status()).toMatchObject({ dead: 2 });
  });

  it("does not count a delivery that answered 200", async () => {
    const events = createEventsInmemory();
    const dead = createDeadDeliveries(0);

    const stop = startEventTriggers(
      events,
      [{ event: "page.created", pipeline: "ok" }],
      async () => ok,
      noLogger,
      undefined,
      dead,
    );
    await events.emit("page.created", {});
    stop();

    expect(dead.status()).toMatchObject({ dead: 0 });
  });

  it("counts a failed delivery of an event raised outside a run", async () => {
    const events = createEventsInmemory();
    const dead = createDeadDeliveries(0);
    const run: Runner = async () => ({ runId: "r", status: 500, error: "boom", code: "INTERNAL", retryable: false });

    const stop = startEventTriggers(
      events,
      [{ event: "migrations.applied", pipeline: "onMigrated" }],
      run,
      noLogger,
      undefined,
      dead,
    );
    await events.emit("migrations.applied", { migrations: ["1"] });
    stop();

    expect(dead.status()).toMatchObject({ dead: 1 });
  });
});

describe("events/direct in a booted instance", () => {
  it("a failed inline delivery leaves the instance healthy", async () => {
    const probe = defineModule({
      name: "probe/fail",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {};
      },
      steps: () => ({ boom: async (ctx: Context) => ctx.fail("NOT_FOUND", "gone") }),
      describe: () => ({ boom: { summary: "fails on purpose", reads: [], writes: [] } }),
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
          { use: "@michaelthielemann/kestrel-events-direct", config: {} },
          { use: "./probe.ts", config: {} },
        ],
        triggers: [
          { http: "POST /raise", pipeline: "raise" },
          { event: "thing.happened", pipeline: "onThing" },
        ],
        http: null,
      },
      modules: {
        "@michaelthielemann/kestrel-events-inmemory": busModule,
        "@michaelthielemann/kestrel-events-direct": module,
        "./probe.ts": probe,
      },
      pipelines: [
        definePipeline({ name: "raise", steps: ["events.emit:thing.happened", "events.relay"] }),
        definePipeline({ name: "onThing", steps: ["probe.boom"] }),
        definePipeline({ name: "status", steps: ["events.readDeliveryStatus"] }),
      ],
      logger: silentLogger,
    });
    await kestrel.start();
    const raised = await kestrel.run("raise", { trigger: { kind: "http", name: "POST /raise" } });
    expect(raised.status).toBe(200);

    const status = await kestrel.run("status", { trigger: { kind: "http", name: "GET /status" } });
    expect(status.result).toMatchObject({ dead: 1 });
    expect(kestrel.health()).toEqual({ ok: true, restartRequired: false, modules: [] });

    await kestrel.stop();
  });
});

describe("events/direct events raised before start", () => {
  const trigger = (event: string) => ({ event, pipeline: "onThing" });

  async function bootEmitting(raise: ReadonlyArray<{ event: string; data: EventData }>, localStart = false) {
    const seen: Array<{ event: unknown; n: unknown }> = [];
    const warnings: string[] = [];
    const emitter = defineModule({
      name: "probe/emit",
      provides: [],
      requires: [EVENTS],
      emits: ["thing.happened", "other.happened"],
      configSchema: z.object({}).strict(),
      async setup(_config, deps) {
        for (const { event, data } of raise) await deps.get(EVENTS).emit(event, data);
        return {};
      },
    });
    const record = defineModule({
      name: "probe/record",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {};
      },
      steps: () => ({
        see: async (ctx: Context) => {
          seen.push({ event: ctx.payload.event, n: ctx.payload.n });
          return success(ctx);
        },
      }),
      describe: () => ({ see: { summary: "records the event", reads: [], writes: [] } }),
    });
    const kestrel = await boot({
      config: {
        modules: [
          { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
          { use: "@michaelthielemann/kestrel-events-direct", config: {} },
          { use: "./emit.ts", config: {} },
          { use: "./record.ts", config: {} },
        ],
        triggers: [trigger("thing.happened"), trigger("other.happened")],
        http: null,
      },
      modules: {
        "@michaelthielemann/kestrel-events-inmemory": busModule,
        "@michaelthielemann/kestrel-events-direct": module,
        "./emit.ts": emitter,
        "./record.ts": record,
      },
      pipelines: [definePipeline({ name: "onThing", steps: ["probe.see"] })],
      logger: { ...silentLogger, warn: (message) => void warnings.push(message) },
      localStart,
    });
    return { kestrel, seen, warnings };
  }

  const raised = [
    { event: "thing.happened", data: { n: 1, secretValue: "not for a log" } },
    { event: "other.happened", data: { n: 2 } },
    { event: "thing.happened", data: { n: 3 } },
  ];

  it("runs the pipelines once, in the order raised, when start() hands over the runner", async () => {
    const { kestrel, seen, warnings } = await bootEmitting(raised);
    expect(seen).toEqual([]);

    await kestrel.start();
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    await kestrel.stop();

    expect(seen).toEqual([
      { event: "thing.happened", n: 1 },
      { event: "other.happened", n: 2 },
      { event: "thing.happened", n: 3 },
    ]);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["without a start", false],
    ["after a local start", true],
  ])("names the events it drops on stop, %s", async (_name, localStart) => {
    const { kestrel, seen, warnings } = await bootEmitting(raised, localStart);
    if (localStart) await kestrel.start();
    await kestrel.stop();

    expect(seen).toEqual([]);
    expect(warnings.filter((message) => message.startsWith("events/direct"))).toEqual([
      "events/direct: stopped before start(), dropped 3 event(s) that were never delivered: thing.happened (2), other.happened (1)",
    ]);
    expect(warnings.join()).not.toContain("not for a log");
  });

  it("names the events of a local start that no pipeline gets, and none of a start that delivers them", async () => {
    const local = await bootEmitting(raised, true);
    expect(local.kestrel.undelivered).toEqual(["thing.happened", "other.happened"]);
    await local.kestrel.stop();
    const live = await bootEmitting(raised, false);
    expect(live.kestrel.undelivered).toEqual([]);
    await live.kestrel.stop();
  });

  it("holds a limited number of events and says so once", async () => {
    const many = Array.from({ length: 1002 }, (_, n) => ({ event: "thing.happened", data: { n } }));
    const { kestrel, seen, warnings } = await bootEmitting(many);

    await kestrel.start();
    await vi.waitFor(() => expect(seen).toHaveLength(1000));
    await kestrel.stop();

    expect(warnings).toEqual([
      'events/direct: holds 1000 events raised before start(), further ones are dropped, the first one "thing.happened"',
      "events/direct: dropped 2 event(s) raised before start() beyond the 1000 held: thing.happened (2)",
    ]);
  });

  it("counts what was held and what was not when it stops before start()", async () => {
    const many = [
      ...Array.from({ length: 1000 }, (_, n) => ({ event: "thing.happened", data: { n } })),
      { event: "other.happened", data: { n: 1000 } },
      { event: "thing.happened", data: { n: 1001 } },
    ];
    const { kestrel, warnings } = await bootEmitting(many);

    await kestrel.stop();

    expect(warnings.at(-1)).toBe(
      "events/direct: stopped before start(), dropped 1002 event(s) that were never delivered: thing.happened (1001), other.happened (1)",
    );
  });
});

describe("events/direct events beyond the limit", () => {
  it("keeps one counter per event name", async () => {
    const events = createEventsInmemory();
    const held = holdEvents(events, ["page.created", "page.deleted"], silentLogger);

    for (let n = 0; n < 1000; n++) await events.emit("page.created", {});
    for (let n = 0; n < 3; n++) await events.emit("page.deleted", {});
    await events.emit("page.created", {});

    expect(held.overflowed()).toEqual(
      new Map([
        ["page.deleted", 3],
        ["page.created", 1],
      ]),
    );
  });
});

describe("events/direct held events that are being delivered", () => {
  const held = [
    { name: "page.created", data: { n: 1 } },
    { name: "page.created", data: { n: 2 } },
    { name: "page.created", data: { n: 3 } },
  ];

  it("goes on with the next event when a pipeline throws", async () => {
    const seen: unknown[] = [];
    const run: Runner = async (_pipeline, input) => {
      seen.push(input.payload?.n);
      throw new Error("boom");
    };

    const stop = startEventTriggers(
      createEventsInmemory(),
      [{ event: "page.created", pipeline: "p" }],
      run,
      silentLogger,
      undefined,
      undefined,
      held,
    );
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3]));
    stop();
  });

  it("names what is left when it is stopped midway", async () => {
    const seen: unknown[] = [];
    const warnings: string[] = [];
    let finish = (): void => {};
    const run: Runner = async (_pipeline, input) => {
      seen.push(input.payload?.n);
      await new Promise<void>((resolve) => (finish = resolve));
      return { runId: "r", status: 200 };
    };

    const stop = startEventTriggers(
      createEventsInmemory(),
      [{ event: "page.created", pipeline: "p" }],
      run,
      { ...silentLogger, warn: (message) => void warnings.push(message) },
      undefined,
      undefined,
      held,
    );
    stop();
    finish();

    await vi.waitFor(() =>
      expect(warnings).toEqual(["events/direct: stopped, dropped 2 event(s) raised before start(): page.created (2)"]),
    );
    expect(seen).toEqual([1]);
  });
});
