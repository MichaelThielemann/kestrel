import { validateSchema } from "@michaelthielemann/kestrel/schema";
import { DEAD_SCHEMA } from "./module.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Document,
  Filter,
  FindOptions,
  PersistenceError,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import { findManyOf } from "@michaelthielemann/kestrel-contracts/testing/findMany";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, type Result } from "@michaelthielemann/kestrel/result";
import type { RunResult, Runner } from "@michaelthielemann/kestrel/runner";
import {
  createEventsQueue,
  DISCOVERY_INTERVAL_MS,
  QUEUE,
  QueueWriteError,
  retryTarget,
  type Config,
  type QueueRow,
} from "./impl.ts";

const CONFIG: Config = {
  pollMs: 5,
  batch: 2,
  maxAttempts: 3,
  backoffSeconds: [10, 100],
  lockTtlSeconds: 60,
  retentionDays: 1,
  relayMs: 5000,
  relayPipelines: "all",
  lanes: {},
  delayMs: {},
};

async function make(overrides: Partial<Config> = {}) {
  const db = createFakePersistence();
  const clock = { t: 1_000_000 };
  const queue = await createEventsQueue(
    { ...CONFIG, ...overrides },
    { db, logger: silentLogger, now: () => clock.t, instanceId: "test@host" },
  );
  const rows = async () => expectOk(await db.findMany<QueueRow>(QUEUE, {}, { sort: { createdAt: "asc" } })).items;
  return { db, clock, queue, rows };
}

const OK: RunResult = { runId: "r", status: 200 };

describe("events/queue enqueue", () => {
  it("writes one row per pipeline subscribed to the event", async () => {
    const { queue, rows } = await make();
    const run: Runner = async () => OK;
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      run,
    );
    await queue.enqueue("x", { id: "1" });
    expect(await rows()).toMatchObject([
      { name: "x", pipeline: "p1", payload: { id: "1" }, state: "pending", attempts: 0, availableAt: 1_000_000 },
      { name: "x", pipeline: "p2", payload: { id: "1" }, state: "pending", attempts: 0, availableAt: 1_000_000 },
    ]);
  });

  it("writes nothing when delivery is installed but nobody subscribes to the event", async () => {
    const { queue, rows } = await make();
    queue.setDelivery([], async () => OK);
    await queue.enqueue("nobody", {});
    expect(await rows()).toEqual([]);
  });

  it("writes one unfanned row when the delivery table is not installed yet", async () => {
    const { queue, rows } = await make();
    await queue.enqueue("x", { id: "1" });
    expect(await rows()).toMatchObject([{ name: "x", pipeline: null, state: "pending" }]);
  });

  it("rejects with QueueWriteError when the row cannot be written", async () => {
    const { db, queue } = await make();
    db.failNext("TRANSIENT");
    await expect(queue.enqueue("x", {})).rejects.toBeInstanceOf(QueueWriteError);
  });
});

describe("events/queue worker", () => {
  it("delivers a frozen-shape row to its own pipeline via run() and marks it done", async () => {
    const { queue, rows } = await make();
    const seen: unknown[] = [];
    const run: Runner = async (pipeline, input) => {
      seen.push({ pipeline, input });
      return OK;
    };
    queue.setDelivery([{ event: "x", pipeline: "p1" }], run);
    await queue.enqueue("x", { id: "1" });
    expect(await queue.tick()).toBe(1);
    const [row] = await rows();
    expect(seen).toEqual([
      { pipeline: "p1", input: { trigger: { kind: "event", name: "x", deliveryId: row?.id }, payload: { id: "1" } } },
    ]);
    expect(await rows()).toMatchObject([
      { state: "done", attempts: 0, finishedAt: 1_000_000, lockedAt: null, lockedBy: null },
    ]);
  });

  it("two pipelines on one event become two rows with distinct pipeline", async () => {
    const { queue, rows } = await make();
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async () => OK,
    );
    await queue.enqueue("x", {});
    const stored = await rows();
    expect(stored).toHaveLength(2);
    expect(stored.map((r) => r.pipeline).sort()).toEqual(["p1", "p2"]);
  });

  it("retries and dead-letter are counted per pipeline, not per event", async () => {
    const { queue, clock, rows } = await make({ maxAttempts: 2 });
    let goodRuns = 0;
    let badRuns = 0;
    const run: Runner = async (pipeline) => {
      if (pipeline === "good") {
        goodRuns++;
        return OK;
      }
      badRuns++;
      return { runId: "r", status: 500, error: "bad", code: "INTERNAL", retryable: false };
    };
    queue.setDelivery(
      [
        { event: "x", pipeline: "good" },
        { event: "x", pipeline: "bad" },
      ],
      run,
    );
    await queue.enqueue("x", {});
    await queue.tick();
    let stored = await rows();
    expect(stored.find((r) => r.pipeline === "good")).toMatchObject({ state: "done", attempts: 0 });
    expect(stored.find((r) => r.pipeline === "bad")).toMatchObject({ state: "pending", attempts: 1, error: "bad" });
    expect(goodRuns).toBe(1);
    expect(badRuns).toBe(1);

    clock.t += 200_000;
    await queue.tick();
    stored = await rows();
    expect(stored.find((r) => r.pipeline === "good")).toMatchObject({ state: "done", attempts: 0 });
    expect(stored.find((r) => r.pipeline === "bad")).toMatchObject({ state: "dead", attempts: 2, error: "bad" });
    expect(goodRuns).toBe(1);
    expect(badRuns).toBe(2);
  });

  it("a redelivered row carries the same eventId on every attempt", async () => {
    const { queue, clock } = await make();
    const seenIds: unknown[] = [];
    const run: Runner = async (_pipeline, input) => {
      seenIds.push(input.payload?.eventId);
      return seenIds.length === 1 ? { runId: "r", status: 500, error: "fail", code: "INTERNAL", retryable: false } : OK;
    };
    queue.setDelivery([{ event: "x", pipeline: "p1" }], run);
    await queue.enqueue("x", { eventId: "fixed-id" });
    await queue.tick();
    clock.t += 10_000;
    await queue.tick();
    expect(seenIds).toEqual(["fixed-id", "fixed-id"]);
  });

  it("passes the row id as the trigger's deliveryId, the same on every redelivery and distinct per pipeline", async () => {
    const { queue, clock, rows } = await make();
    const seen: { pipeline: string; deliveryId: string | undefined }[] = [];
    let failed = false;
    const run: Runner = async (pipeline, input) => {
      seen.push({ pipeline, deliveryId: input.trigger.deliveryId });
      if (pipeline === "p1" && !failed) {
        failed = true;
        return { runId: "r", status: 500, error: "fail", code: "INTERNAL", retryable: false };
      }
      return OK;
    };
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      run,
    );
    await queue.enqueue("x", {});
    const ids = new Map((await rows()).map((row) => [row.pipeline, row.id]));
    await queue.tick();
    clock.t += 10_000;
    await queue.tick();
    expect(seen).toEqual([
      { pipeline: "p1", deliveryId: ids.get("p1") },
      { pipeline: "p2", deliveryId: ids.get("p2") },
      { pipeline: "p1", deliveryId: ids.get("p1") },
    ]);
    expect(ids.get("p1")).not.toBe(ids.get("p2"));
  });

  it("keeps the deliveryId of a fanned-out row and of a dead row retried by hand", async () => {
    const { queue, clock, rows } = await make({ maxAttempts: 1 });
    const seen: (string | undefined)[] = [];
    const run: Runner = async (_pipeline, input) => {
      seen.push(input.trigger.deliveryId);
      return seen.length === 1 ? { runId: "r", status: 500, error: "fail", code: "INTERNAL", retryable: false } : OK;
    };
    await queue.enqueue("x", {});
    queue.setDelivery([{ event: "x", pipeline: "p1" }], run);
    await queue.tick();
    const [dead] = await rows();
    expect(dead).toMatchObject({ state: "dead", pipeline: "p1" });
    expectOk(await queue.retryDead(dead!.id));
    clock.t += 1;
    await queue.tick();
    expect(seen).toEqual([dead!.id, dead!.id]);
  });

  it("retries with backoff and ends done after a pipeline fails twice", async () => {
    const { queue, clock, rows } = await make();
    let calls = 0;
    const run: Runner = async () => {
      calls++;
      return calls <= 2 ? { runId: "r", status: 500, error: `fail ${calls}`, code: "INTERNAL", retryable: false } : OK;
    };
    queue.setDelivery([{ event: "x", pipeline: "p1" }], run);
    await queue.enqueue("x", {});
    await queue.tick();
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 1, availableAt: 1_010_000, error: "fail 1" }]);
    expect(await queue.tick()).toBe(0);
    clock.t = 1_010_000;
    await queue.tick();
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 2, availableAt: 1_110_000, error: "fail 2" }]);
    clock.t = 1_110_000;
    await queue.tick();
    expect(await rows()).toMatchObject([{ state: "done", attempts: 2, error: null }]);
    expect(calls).toBe(3);
  });

  it("moves a row to dead after maxAttempts failures, keeping the last error", async () => {
    const { queue, clock, rows } = await make();
    const run: Runner = async () => ({ runId: "r", status: 500, error: "always", code: "INTERNAL", retryable: false });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], run);
    await queue.enqueue("x", {});
    for (let i = 0; i < 3; i++) {
      clock.t += 200_000;
      await queue.tick();
    }
    expect(await rows()).toMatchObject([{ state: "dead", attempts: 3, error: "always" }]);
    expect(expectOk(await queue.listDead(10)).items).toMatchObject([
      { name: "x", pipeline: "p1", attempts: 3, error: "always", reason: "failed" },
    ]);
  });

  it("claims at most batch rows per tick, oldest first", async () => {
    const { queue, clock, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    for (const id of ["1", "2", "3"]) {
      await queue.enqueue("x", { id });
      clock.t += 1;
    }
    expect(await queue.tick()).toBe(2);
    expect((await rows()).map((r) => r.state)).toEqual(["done", "done", "pending"]);
    expect(await queue.tick()).toBe(1);
  });

  it("reclaims a running row whose lock expired, as after a process restart", async () => {
    const { db, queue, clock, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", {});
    const [row] = await rows();
    expectOk(
      await db.updateOne<QueueRow>(QUEUE, row!.id, { state: "running", lockedAt: clock.t, lockedBy: "dead@host" }),
    );
    expect(await queue.tick()).toBe(0);
    clock.t += 60_000;
    expect(await queue.tick()).toBe(1);
    expect((await rows())[0]).toMatchObject({ state: "done" });
  });

  it("runs on a timer once started and stops cleanly", async () => {
    const { queue, rows } = await make({ pollMs: 2 });
    let calls = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      calls++;
      return OK;
    });
    queue.startWorker();
    expect(queue.workerRunning()).toBe(true);
    await queue.enqueue("x", {});
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(1);
    await queue.stopWorker();
    expect(queue.workerRunning()).toBe(false);
    await queue.enqueue("x", {});
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    expect((await rows()).map((r) => r.state)).toEqual(["done", "pending"]);
  });

  it("logs and continues when the fan-out query fails, still claiming due rows", async () => {
    const { db, queue } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", {});
    db.failNext("TRANSIENT");
    expect(await queue.tick()).toBe(1);
  });

  it("survives a persistence failure while claiming", async () => {
    const { db, queue } = await make();
    await queue.enqueue("x", {});
    db.failNext("TRANSIENT");
    expect(await queue.tick()).toBe(0);
  });

  it("fans out an unfanned row at the start of a tick, deleting the original", async () => {
    const { db, queue, rows } = await make();
    const created = expectOk(
      await db.createOne<QueueRow>(QUEUE, {
        name: "x",
        payload: { a: 1 },
        pipeline: null,
        state: "pending",
        attempts: 0,
        createdAt: 1_000_000,
        availableAt: 1_000_000,
        lockedAt: null,
        lockedBy: null,
        finishedAt: null,
        error: null,
      }),
    );
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async () => OK,
    );
    expect(await queue.tick()).toBe(2);
    const stored = await rows();
    expect(stored.find((r) => r.id === created.id)).toBeUndefined();
    expect(stored.map((r) => r.pipeline).sort()).toEqual(["p1", "p2"]);
    expect(stored.every((r) => r.state === "done")).toBe(true);
  });

  it("drops an unfanned row nobody subscribes to", async () => {
    const { db, queue, rows } = await make();
    await db.createOne<QueueRow>(QUEUE, {
      name: "orphan",
      payload: {},
      pipeline: null,
      state: "pending",
      attempts: 0,
      createdAt: 1_000_000,
      availableAt: 1_000_000,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
    });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    expect(await queue.tick()).toBe(0);
    expect(await rows()).toEqual([]);
  });

  it("claims no rows at all on a tick before setDelivery is ever called", async () => {
    const { db, queue, rows } = await make();
    await db.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: "p1",
      state: "pending",
      attempts: 0,
      createdAt: 1_000_000,
      availableAt: 1_000_000,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      coalesceKey: null,
      lane: "main",
    });
    expect(await queue.tick()).toBe(0);
    expect((await rows())[0]).toMatchObject({ state: "pending", attempts: 0 });
  });

  it("fans out an unfanned row exactly once when two instances both read it before either writes", async () => {
    const realDb = createFakePersistence();
    let findManyCalls = 0;
    const waiters: Array<() => void> = [];
    const db: typeof realDb = {
      ...realDb,
      findMany: boundaryCast<typeof realDb.findMany>(
        async (collection: string, filter: Record<string, unknown>, options?: Record<string, unknown>) => {
          const result = await realDb.findMany<QueueRow>(collection, filter, options);
          findManyCalls++;
          if (findManyCalls === 1) {
            await new Promise<void>((resolve) => waiters.push(resolve));
          } else {
            for (const release of waiters.splice(0)) release();
          }
          return result;
        },
        "host",
      ),
    };
    const clock = { t: 1_000_000 };
    const queueA = await createEventsQueue(CONFIG, {
      db,
      logger: silentLogger,
      now: () => clock.t,
      instanceId: "a@host",
    });
    const queueB = await createEventsQueue(CONFIG, {
      db,
      logger: silentLogger,
      now: () => clock.t,
      instanceId: "b@host",
    });
    await realDb.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: null,
      state: "pending",
      attempts: 0,
      createdAt: 1_000_000,
      availableAt: 1_000_000,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
    });
    queueA.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async () => OK,
    );
    queueB.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async () => OK,
    );

    await Promise.all([queueA.fanOutUnfanned(), queueB.fanOutUnfanned()]);

    const stored = expectOk(await realDb.findMany<QueueRow>(QUEUE, {}, { sort: { createdAt: "asc" } })).items;
    expect(stored.map((r) => r.pipeline).sort()).toEqual(["p1", "p2"]);
  });

  it("claims a row exactly once when two instances both read it as due before either updates it", async () => {
    const realDb = createFakePersistence();
    let findManyCalls = 0;
    const waiters: Array<() => void> = [];
    function isClaimQuery(filter: Record<string, unknown>): boolean {
      const pipeline = filter.pipeline;
      return !!pipeline && typeof pipeline === "object" && "ne" in pipeline;
    }
    const db: typeof realDb = {
      ...realDb,
      findMany: boundaryCast<typeof realDb.findMany>(
        async (collection: string, filter: Record<string, unknown>, options?: Record<string, unknown>) => {
          const result = await realDb.findMany<QueueRow>(collection, filter, options);
          if (!isClaimQuery(filter)) return result;
          findManyCalls++;
          if (findManyCalls === 1) {
            await new Promise<void>((resolve) => waiters.push(resolve));
          } else {
            for (const release of waiters.splice(0)) release();
          }
          return result;
        },
        "host",
      ),
    };
    const clock = { t: 1_000_000 };
    const runsByInstance: Record<string, number> = { a: 0, b: 0 };
    const queueA = await createEventsQueue(CONFIG, {
      db,
      logger: silentLogger,
      now: () => clock.t,
      instanceId: "a@host",
    });
    const queueB = await createEventsQueue(CONFIG, {
      db,
      logger: silentLogger,
      now: () => clock.t,
      instanceId: "b@host",
    });
    await realDb.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: "p1",
      state: "pending",
      attempts: 0,
      createdAt: 1_000_000,
      availableAt: 1_000_000,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      coalesceKey: null,
      lane: "main",
    });
    queueA.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      runsByInstance.a = (runsByInstance.a ?? 0) + 1;
      return OK;
    });
    queueB.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      runsByInstance.b = (runsByInstance.b ?? 0) + 1;
      return OK;
    });

    const [handledA, handledB] = await Promise.all([queueA.tick(), queueB.tick()]);
    expect(handledA + handledB).toBe(1);
    expect((runsByInstance.a ?? 0) + (runsByInstance.b ?? 0)).toBe(1);
  });

  it("leaves the original row when a fan-out copy fails to write, instead of deleting it", async () => {
    const { db, queue, rows } = await make();
    const created = expectOk(
      await db.createOne<QueueRow>(QUEUE, {
        name: "x",
        payload: {},
        pipeline: null,
        state: "pending",
        attempts: 0,
        createdAt: 1_000_000,
        availableAt: 1_000_000,
        lockedAt: null,
        lockedBy: null,
        finishedAt: null,
        error: null,
      }),
    );
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async () => OK,
    );

    const originalCreateOne = db.createOne.bind(db);
    let calls = 0;
    db.createOne = boundaryCast<typeof db.createOne>(async (collection: string, data: unknown) => {
      calls++;
      if (calls === 2) return err(failure("TRANSIENT", "boom"));
      return originalCreateOne(collection, boundaryCast<Parameters<typeof originalCreateOne>[1]>(data, "host"));
    }, "host");

    expect(await queue.fanOutUnfanned()).toBe(0);
    const stored = await rows();
    expect(stored.find((r) => r.id === created.id)).toMatchObject({ pipeline: null });
  });
});

describe("events/queue crash recovery: a run that started counts an attempt", () => {
  const CRASH = "process ended while the handler ran";
  const never: Runner = () => new Promise<RunResult>(() => {});

  async function processes(overrides: Partial<Config> = {}) {
    const db = createFakePersistence();
    const clock = { t: 1_000_000 };
    const errors: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
    const logger = {
      ...silentLogger,
      error: (message: string, data?: Record<string, unknown>) => void errors.push({ message, data }),
    };
    const boot = async (run: Runner, instanceId = "1@host") => {
      const queue = await createEventsQueue(
        { ...CONFIG, ...overrides },
        { db, logger, now: () => clock.t, instanceId },
      );
      queue.setDelivery(
        [
          { event: "x", pipeline: "p1" },
          { event: "y", pipeline: "render" },
        ],
        run,
      );
      return queue;
    };
    const rows = async () => expectOk(await db.findMany<QueueRow>(QUEUE, {}, { sort: { createdAt: "asc" } })).items;
    const untilStarted = async (count = 1) => {
      const started = async () =>
        (await rows()).filter((r) => r.state === "running" && typeof r.startedAt === "number").length;
      for (let i = 0; i < 200 && (await started()) < count; i++) await new Promise((r) => setTimeout(r, 1));
      expect(await started()).toBe(count);
    };
    return { db, clock, errors, boot, rows, untilStarted };
  }

  function gate() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open: () => open() };
  }

  it("marks the row when its run starts, and the next process counts it as a failed attempt once the lock expires", async () => {
    const { clock, boot, rows, untilStarted } = await processes();
    const crashed = await boot(never);
    await crashed.enqueue("x", {});
    void crashed.tick();
    await untilStarted();
    expect((await rows())[0]).toMatchObject({
      state: "running",
      startedAt: 1_000_000,
      lockedBy: "1@host",
      attempts: 0,
    });

    let runs = 0;
    const next = await boot(async () => {
      runs++;
      return OK;
    });
    clock.t += 60_000;
    expect(await next.tick()).toBe(0);
    expect((await rows())[0]).toMatchObject({
      state: "pending",
      attempts: 1,
      availableAt: clock.t + 10_000,
      error: CRASH,
      lockedAt: null,
      lockedBy: null,
      startedAt: null,
    });
    expect(runs).toBe(0);
    clock.t += 10_000;
    expect(await next.tick()).toBe(1);
    expect((await rows())[0]).toMatchObject({ state: "done", attempts: 1, startedAt: null });
  });

  it("a row whose process ends in every run is dead after maxAttempts reclaims, with its own error and the dead-letter log line", async () => {
    const { clock, errors, boot, rows, untilStarted } = await processes();
    const first = await boot(never);
    await first.enqueue("x", {});
    void first.tick();
    await untilStarted();
    for (let attempt = 1; attempt <= CONFIG.maxAttempts; attempt++) {
      clock.t += 60_000;
      const restarted = await boot(never);
      expect(await restarted.tick()).toBe(0);
      if (attempt === CONFIG.maxAttempts) break;
      expect((await rows())[0]).toMatchObject({ state: "pending", attempts: attempt, error: CRASH, startedAt: null });
      clock.t += 200_000;
      void restarted.tick();
      await untilStarted();
    }
    const [row] = await rows();
    expect(row).toMatchObject({
      state: "dead",
      attempts: CONFIG.maxAttempts,
      error: CRASH,
      finishedAt: clock.t,
      lockedAt: null,
      lockedBy: null,
      startedAt: null,
    });
    expect(errors).toContainEqual({
      message: "events/queue: event moved to dead-letter",
      data: { id: row!.id, event: "x", pipeline: "p1", attempts: CONFIG.maxAttempts, error: CRASH },
    });
    const reader = await boot(async () => OK, "2@host");
    expect(expectOk(await reader.listDead(10)).items).toMatchObject([
      { id: row!.id, attempts: CONFIG.maxAttempts, error: CRASH, reason: "crashed" },
    ]);
    expect(expectOk(await reader.deliveryStatus())).toMatchObject({ dead: 1, lastDeadAt: clock.t });
  });

  it("a crash in the first run of a main-lane batch counts that row alone", async () => {
    const { clock, boot, rows, untilStarted } = await processes();
    const crashed = await boot(never);
    await crashed.enqueue("x", { n: 1 });
    clock.t += 1;
    await crashed.enqueue("x", { n: 2 });
    void crashed.tick();
    await untilStarted();
    expect((await rows()).map((r) => r.state)).toEqual(["running", "running"]);

    clock.t += 60_000;
    const next = await boot(async () => OK);
    expect(await next.tick()).toBe(1);
    expect((await rows()).map((r) => [r.payload.n, r.state, r.attempts, r.error])).toEqual([
      [1, "pending", 1, CRASH],
      [2, "done", 0, null],
    ]);
  });

  it("a row claimed again but not started counts no attempt when its lock expires, even with a start left from an earlier run", async () => {
    const { db, clock, boot, rows, untilStarted } = await processes();
    const crashed = await boot(never);
    const base = {
      name: "x",
      pipeline: "p1",
      state: "pending" as const,
      availableAt: clock.t,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      runId: null,
      coalesceKey: null,
      originKey: null,
      lane: "main",
    };
    await db.createOne<QueueRow>(QUEUE, {
      ...base,
      payload: { n: 1 },
      attempts: 0,
      createdAt: clock.t,
      error: null,
      startedAt: null,
    });
    await db.createOne<QueueRow>(QUEUE, {
      ...base,
      payload: { n: 2 },
      attempts: 1,
      createdAt: clock.t + 1,
      error: CRASH,
      startedAt: 900_000,
    });
    void crashed.tick();
    await untilStarted();
    expect((await rows()).map((r) => [r.payload.n, r.state, r.startedAt])).toEqual([
      [1, "running", 1_000_000],
      [2, "running", null],
    ]);

    clock.t += 60_000;
    const next = await boot(async () => OK);
    expect(await next.tick()).toBe(1);
    expect((await rows()).map((r) => [r.payload.n, r.state, r.attempts])).toEqual([
      [1, "pending", 1],
      [2, "done", 1],
    ]);
  });

  it("a lane run and a relay run mark their start the same way", async () => {
    const lane = await processes({ lanes: { pages: ["render"] } });
    const laneCrashed = await lane.boot(never);
    await laneCrashed.enqueue("y", {});
    void laneCrashed.tickLane("pages");
    await lane.untilStarted();

    const relay = await processes({ relayMs: 1000 });
    const relayCrashed = await relay.boot(never);
    await relayCrashed.enqueue("x", { runId: "run-1" });
    void relayCrashed.relay("run-1");
    await relay.untilStarted();

    for (const { clock, boot, rows } of [lane, relay]) {
      clock.t += 60_000;
      await (await boot(async () => OK)).tick();
      expect((await rows())[0]).toMatchObject({ state: "pending", attempts: 1, error: CRASH });
    }
  });

  it("a row this process is still running is not counted when its lock expires", async () => {
    const { clock, boot, rows, untilStarted } = await processes({ lanes: { pages: ["render"] } });
    const run = gate();
    const queue = await boot(async () => {
      await run.opened;
      return OK;
    });
    await queue.enqueue("y", {});
    const laneTick = queue.tickLane("pages");
    await untilStarted();

    clock.t += 60_000;
    expect(await queue.tick()).toBe(0);
    expect((await rows())[0]).toMatchObject({
      state: "pending",
      attempts: 0,
      error: null,
      lockedAt: null,
      startedAt: null,
    });
    run.open();
    expect(await laneTick).toBe(1);
    expect((await rows())[0]).toMatchObject({ state: "done", attempts: 0 });
  });

  it("a batch row that starts after lockTtlSeconds of waiting behind another run is not taken for a crash while it runs", async () => {
    const { clock, boot, rows, untilStarted } = await processes();
    const first = gate();
    const second = gate();
    const a = await boot(async (_pipeline, input) => {
      await (input.payload?.n === 1 ? first.opened : second.opened);
      return OK;
    }, "a@host");
    await a.enqueue("x", { n: 1 });
    clock.t += 1;
    await a.enqueue("x", { n: 2 });
    const tickA = a.tick();
    await untilStarted();
    clock.t += 60_000;
    first.open();
    for (let i = 0; i < 200 && (await rows())[0]!.state !== "done"; i++) await new Promise((r) => setTimeout(r, 1));
    await untilStarted();
    expect((await rows())[1]).toMatchObject({ state: "running", lockedAt: clock.t, startedAt: clock.t });

    clock.t += 1_000;
    const b = await boot(async () => OK, "b@host");
    expect(await b.tick()).toBe(0);
    expect((await rows())[1]).toMatchObject({ state: "running", attempts: 0, error: null });
    second.open();
    expect(await tickA).toBe(2);
    expect((await rows()).map((r) => [r.state, r.attempts])).toEqual([
      ["done", 0],
      ["done", 0],
    ]);
  });

  it("a run that outlives lockTtlSeconds costs an attempt on another instance and leaves its row dead there at maxAttempts", async () => {
    const { clock, boot, rows, untilStarted } = await processes({ maxAttempts: 1 });
    const run = gate();
    const a = await boot(async () => {
      await run.opened;
      return OK;
    }, "a@host");
    await a.enqueue("x", {});
    const tickA = a.tick();
    await untilStarted();
    clock.t += 60_000;
    await (await boot(async () => OK, "b@host")).tick();
    expect((await rows())[0]).toMatchObject({ state: "dead", attempts: 1, error: CRASH });
    run.open();
    await tickA;
    expect((await rows())[0]).toMatchObject({ state: "dead", attempts: 1, error: CRASH });
  });

  it("a run that outlives lockTtlSeconds and then succeeds marks its row done after another instance counted it back to pending", async () => {
    const { clock, boot, rows, untilStarted } = await processes();
    const run = gate();
    const a = await boot(async () => {
      await run.opened;
      return OK;
    }, "a@host");
    await a.enqueue("x", {});
    const tickA = a.tick();
    await untilStarted();
    clock.t += 60_000;
    expect(await (await boot(async () => OK, "b@host")).tick()).toBe(0);
    expect((await rows())[0]).toMatchObject({ state: "pending", attempts: 1 });
    run.open();
    await tickA;
    expect((await rows())[0]).toMatchObject({ state: "done", error: null, startedAt: null });
  });

  it("one reclaim reads at most batch expired rows, oldest lock first, and the next tick takes the rest", async () => {
    const { db, clock, boot, rows } = await processes();
    const queue = await boot(never);
    for (const n of [1, 2, 3]) {
      await queue.enqueue("x", { n });
      const row = (await rows()).find((r) => r.payload.n === n)!;
      expectOk(
        await db.updateOne<QueueRow>(QUEUE, row.id, {
          state: "running",
          lockedAt: clock.t - n,
          lockedBy: "gone@host",
          startedAt: clock.t - n,
        }),
      );
    }
    clock.t += 60_000;
    const next = await boot(async () => OK);
    await next.tick();
    expect((await rows()).map((r) => [r.payload.n, r.attempts])).toEqual([
      [1, 0],
      [2, 1],
      [3, 1],
    ]);
    await next.tick();
    expect((await rows()).map((r) => r.attempts)).toEqual([1, 1, 1]);
  });

  it.each([
    ["succeeds", OK],
    ["fails", { runId: "r", status: 500, error: "down", code: "INTERNAL", retryable: false } satisfies RunResult],
  ])(
    "a run that outlives lockTtlSeconds and then %s leaves the row alone while another instance runs it",
    async (_label, outcome) => {
      const { clock, boot, rows, untilStarted } = await processes();
      const runA = gate();
      const runB = gate();
      const a = await boot(async () => {
        await runA.opened;
        return outcome;
      }, "a@host");
      await a.enqueue("x", {});
      const tickA = a.tick();
      await untilStarted();
      clock.t += 60_000;
      const b = await boot(async () => {
        await runB.opened;
        return OK;
      }, "b@host");
      expect(await b.tick()).toBe(0);
      clock.t += 10_000;
      const tickB = b.tick();
      await untilStarted();
      const held = (await rows())[0];
      expect(held).toMatchObject({ state: "running", lockedBy: "b@host", attempts: 1 });
      runA.open();
      await tickA;
      expect((await rows())[0]).toEqual(held);
      runB.open();
      expect(await tickB).toBe(1);
      expect((await rows())[0]).toMatchObject({ state: "done", attempts: 1, error: null });
    },
  );

  it("a run that outlives lockTtlSeconds and then fails leaves a row another instance has delivered done", async () => {
    const { clock, boot, rows, untilStarted } = await processes();
    const runA = gate();
    const a = await boot(async () => {
      await runA.opened;
      return { runId: "r", status: 500, error: "down", code: "INTERNAL", retryable: false };
    }, "a@host");
    await a.enqueue("x", {});
    const tickA = a.tick();
    await untilStarted();
    clock.t += 60_000;
    const b = await boot(async () => OK, "b@host");
    expect(await b.tick()).toBe(0);
    clock.t += 10_000;
    expect(await b.tick()).toBe(1);
    const delivered = (await rows())[0];
    expect(delivered).toMatchObject({ state: "done", attempts: 1 });
    runA.open();
    await tickA;
    expect((await rows())[0]).toEqual(delivered);
  });

  it("a claimed row another process took over before its run started is not run", async () => {
    const { clock, boot, rows, untilStarted } = await processes();
    const first = gate();
    const ranByA: unknown[] = [];
    const a = await boot(async (_pipeline, input) => {
      ranByA.push(input.payload?.n);
      await first.opened;
      return OK;
    }, "a@host");
    await a.enqueue("x", { n: 1 });
    clock.t += 1;
    await a.enqueue("x", { n: 2 });
    const tickA = a.tick();
    await untilStarted();

    clock.t += 60_000;
    const ranByB: unknown[] = [];
    const b = await boot(async (_pipeline, input) => {
      ranByB.push(input.payload?.n);
      return OK;
    }, "b@host");
    expect(await b.tick()).toBe(1);
    first.open();
    await tickA;
    expect(ranByA).toEqual([1]);
    expect(ranByB).toEqual([2]);
    expect((await rows()).map((r) => [r.payload.n, r.state])).toEqual([
      [1, "done"],
      [2, "done"],
    ]);
  });
});

describe("events/queue exclusiveStore: the running rows an earlier process left are reclaimed at start", () => {
  const CRASH = "process ended while the handler ran";

  async function leftBehind(rows: Array<Partial<QueueRow>>) {
    const db = createFakePersistence();
    await createEventsQueue(CONFIG, { db, logger: silentLogger, now: () => 1_000_000, instanceId: "1@host" });
    for (const [index, row] of rows.entries()) {
      expectOk(
        await db.createOne<QueueRow>(QUEUE, {
          id: `row-${index}`,
          name: "x",
          payload: {},
          pipeline: "p1",
          state: "running",
          attempts: 0,
          createdAt: 1_000_000,
          availableAt: 1_000_000,
          lockedAt: 1_000_000,
          lockedBy: "1@host",
          startedAt: null,
          finishedAt: null,
          error: null,
          runId: null,
          coalesceKey: null,
          originKey: null,
          lane: "main",
          ...row,
        }),
      );
    }
    const infos: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
    const logger = {
      ...silentLogger,
      info: (message: string, data?: Record<string, unknown>) => void infos.push({ message, data }),
    };
    const all = async () => expectOk(await db.findMany<QueueRow>(QUEUE, {}, { sort: { id: "asc" } })).items;
    return { db, infos, logger, all };
  }

  it("counts a started run as a failed attempt and hands a claimed row back, before the lock expires", async () => {
    const { db, infos, logger, all } = await leftBehind([{ startedAt: 1_000_000 }, { startedAt: null }]);
    await createEventsQueue(
      { ...CONFIG, exclusiveStore: true },
      { db, logger, now: () => 1_005_000, instanceId: "1@host" },
    );
    expect(await all()).toMatchObject([
      {
        id: "row-0",
        state: "pending",
        attempts: 1,
        availableAt: 1_015_000,
        error: CRASH,
        lockedAt: null,
        lockedBy: null,
        startedAt: null,
      },
      {
        id: "row-1",
        state: "pending",
        attempts: 0,
        availableAt: 1_000_000,
        error: null,
        lockedAt: null,
        lockedBy: null,
        startedAt: null,
      },
    ]);
    expect(infos).toContainEqual({
      message: "events/queue: reclaimed the running rows an earlier process left, the store being exclusive",
      data: { released: 1, counted: 1 },
    });
  });

  it("moves a started run at its last attempt to dead", async () => {
    const { db, logger, all } = await leftBehind([{ startedAt: 1_000_000, attempts: CONFIG.maxAttempts - 1 }]);
    await createEventsQueue(
      { ...CONFIG, exclusiveStore: true },
      { db, logger, now: () => 1_005_000, instanceId: "1@host" },
    );
    expect(await all()).toMatchObject([
      { state: "dead", attempts: CONFIG.maxAttempts, error: CRASH, finishedAt: 1_005_000 },
    ]);
  });

  it("reclaims every running row, also more than one batch, of every lane", async () => {
    const { db, logger, all } = await leftBehind([
      { startedAt: 1_000_000 },
      { lane: "render" },
      { startedAt: 1_000_000, lane: "render" },
      {},
      {},
    ]);
    await createEventsQueue(
      { ...CONFIG, exclusiveStore: true },
      { db, logger, now: () => 1_005_000, instanceId: "1@host" },
    );
    expect((await all()).map((row) => row.state)).toEqual(["pending", "pending", "pending", "pending", "pending"]);
  });

  it("leaves the running rows alone until lockTtlSeconds without exclusiveStore", async () => {
    const { db, logger, all } = await leftBehind([{ startedAt: 1_000_000 }, { startedAt: null }]);
    await createEventsQueue(CONFIG, { db, logger, now: () => 1_005_000, instanceId: "1@host" });
    expect((await all()).map((row) => row.state)).toEqual(["running", "running"]);
  });

  it("fails the start when the running rows cannot be read", async () => {
    const { db, logger } = await leftBehind([{ startedAt: 1_000_000 }]);
    const findMany = db.findMany.bind(db);
    const failing = {
      ...db,
      findMany: findManyOf((collection, filter, options) =>
        collection === QUEUE && filter.state === "running"
          ? Promise.resolve(err(failure("TRANSIENT", "store down")))
          : findMany(collection, filter, options),
      ),
    };
    await expect(
      createEventsQueue(
        { ...CONFIG, exclusiveStore: true },
        { db: failing, logger, now: () => 1_005_000, instanceId: "1@host" },
      ),
    ).rejects.toThrow("cannot reclaim the running rows left by an earlier process: store down");
  });
});

describe("events/queue admin", () => {
  it("reports counts, the oldest pending event and the worker state", async () => {
    const { queue, clock } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async (_pipeline, input) =>
      input.payload?.boom === true
        ? { runId: "r", status: 500, error: "boom", code: "INTERNAL", retryable: false }
        : OK,
    );
    await queue.enqueue("x", { boom: true });
    await queue.enqueue("x", {});
    clock.t += 5;
    await queue.enqueue("x", { later: true });
    expect(expectOk(await queue.status())).toEqual({
      pending: 3,
      running: 0,
      dead: 0,
      done24h: 0,
      oldestPendingAt: 1_000_000,
      worker: { running: false, lastTickAt: null, blocked: null },
      lanes: {},
    });
    await queue.tick();
    await queue.tick();
    expect(expectOk(await queue.status())).toMatchObject({
      pending: 1,
      done24h: 2,
      oldestPendingAt: 1_010_005,
      worker: { lastTickAt: 1_000_005 },
    });
  });

  it("retries one or every dead event and purges done rows past retention", async () => {
    const { queue, clock, rows } = await make({ maxAttempts: 1 });
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "y", pipeline: "p1" },
      ],
      async (pipeline, input) =>
        input.trigger.name === "y" ? OK : { runId: "r", status: 500, error: "no", code: "INTERNAL", retryable: false },
    );
    await queue.enqueue("x", { id: "a" });
    await queue.enqueue("x", { id: "b" });
    await queue.enqueue("y", {});
    await queue.tick();
    await queue.tick();
    expect((await rows()).map((r) => r.state)).toEqual(["dead", "dead", "done"]);
    const [a] = await rows();
    expect(expectOk(await queue.retryDead(a!.id))).toEqual({ retried: 1, skipped: 0 });
    expect(expectOk(await queue.retryDead(a!.id))).toEqual({ retried: 0, skipped: 0 });
    expect(expectOk(await queue.retryDead("missing"))).toEqual({ retried: 0, skipped: 0 });
    expect((await rows())[0]).toMatchObject({ state: "pending", attempts: 0, error: null, availableAt: clock.t });
    expect(expectOk(await queue.retryDead("all"))).toEqual({ retried: 1, skipped: 0 });
    expect((await rows()).map((r) => r.state)).toEqual(["pending", "pending", "done"]);
    expect(expectOk(await queue.purgeDone())).toEqual({ removed: 0 });
    clock.t += 2 * 24 * 3600 * 1000;
    expect(expectOk(await queue.purgeDone())).toEqual({ removed: 1 });
    expect((await rows()).map((r) => r.state)).toEqual(["pending", "pending"]);
  });

  it("a row waiting for its retry is not dead; at maxAttempts it is", async () => {
    const { queue, clock } = await make({ maxAttempts: 2 });
    const run: Runner = async () => ({ runId: "r", status: 500, error: "boom", code: "INTERNAL", retryable: false });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], run);
    await queue.enqueue("x", {});

    await queue.tick();
    expect(expectOk(await queue.deliveryStatus())).toEqual({ dead: 0, scope: "store", since: null, lastDeadAt: null });

    clock.t += 200_000;
    await queue.tick();
    expect(expectOk(await queue.deliveryStatus())).toEqual({
      dead: 1,
      scope: "store",
      since: null,
      lastDeadAt: clock.t,
    });
  });

  it("retrying a dead row lowers the dead count", async () => {
    const { queue, rows } = await make({ maxAttempts: 1 });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => ({
      runId: "r",
      status: 500,
      error: "no",
      code: "INTERNAL",
      retryable: false,
    }));
    await queue.enqueue("x", {});
    await queue.tick();
    expect(expectOk(await queue.deliveryStatus())).toMatchObject({ dead: 1 });

    const [row] = await rows();
    expect(expectOk(await queue.retryDead(row!.id))).toEqual({ retried: 1, skipped: 0 });
    expect(expectOk(await queue.deliveryStatus())).toMatchObject({ dead: 0 });
  });

  it("retryTarget accepts all and one only", () => {
    expect(retryTarget("all")).toBe("all");
    expect(retryTarget("one")).toBe("one");
    expect(() => retryTarget("x")).toThrow('"all" or "one"');
  });
});

describe("events/queue abandon and listRunning", () => {
  const ABANDONED = "abandoned by an administrator";
  const FAIL: RunResult = { runId: "r", status: 500, error: "down", code: "INTERNAL", retryable: false };

  function gate() {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open: () => open() };
  }

  async function untilRunning(rows: () => Promise<QueueRow[]>) {
    for (
      let i = 0;
      i < 200 && !(await rows()).some((r) => r.state === "running" && typeof r.startedAt === "number");
      i++
    )
      await new Promise((r) => setTimeout(r, 1));
  }

  it.each([
    ["succeeds", OK],
    ["fails", FAIL],
  ])("a row moved to dead while its run goes on stays dead when the run then %s", async (_label, outcome) => {
    const { queue, rows } = await make();
    const run = gate();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      await run.opened;
      return outcome;
    });
    await queue.enqueue("x", {});
    const ticking = queue.tick();
    await untilRunning(rows);
    const [row] = await rows();
    expect(expectOk(await queue.abandon(row!.id))).toEqual({ abandoned: 1 });
    run.open();
    await ticking;
    expect((await rows())[0]).toMatchObject({
      state: "dead",
      error: ABANDONED,
      attempts: 0,
      finishedAt: 1_000_000,
      lockedAt: null,
      lockedBy: null,
      startedAt: null,
    });
  });

  it("refuses to requeue a dead row while its abandoned run is still going, so the delivery never runs twice at once", async () => {
    const { queue, rows } = await make({ relayMs: 1000 });
    const run = gate();
    let active = 0;
    let peak = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      active++;
      peak = Math.max(peak, active);
      if (active === 1) await run.opened;
      active--;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1" });
    const relaying = queue.relay("run-1");
    await untilRunning(rows);
    const [row] = await rows();
    expectOk(await queue.abandon(row!.id));

    const refused = await queue.retryDead(row!.id);
    await queue.tick();
    expect(peak).toBe(1);
    expect(refused).toMatchObject({ ok: false, error: { code: "RUN_ALIVE", status: 409 } });
    expect((await rows())[0]).toMatchObject({ state: "dead" });

    run.open();
    await relaying;
    expect(expectOk(await queue.retryDead(row!.id))).toEqual({ retried: 1, skipped: 0 });
    expect((await rows())[0]).toMatchObject({ state: "pending" });
  });

  it("retryDead:all leaves a dead row whose abandoned run is still going and requeues the others", async () => {
    const { queue, rows } = await make({ relayMs: 1000 });
    const run = gate();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      await run.opened;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1" });
    const relaying = queue.relay("run-1");
    await untilRunning(rows);
    await queue.enqueue("x", {});
    const [live, idle] = await rows();
    expectOk(await queue.abandon(live!.id));
    expectOk(await queue.abandon(idle!.id));
    expect(expectOk(await queue.retryDead("all"))).toEqual({ retried: 1, skipped: 1 });
    expect((await rows()).map((r) => r.state)).toEqual(["dead", "pending"]);
    run.open();
    await relaying;
    expect(expectOk(await queue.retryDead("all"))).toEqual({ retried: 1, skipped: 0 });
  });

  it("moves a pending row to dead and frees its coalesceKey for the next event", async () => {
    const { queue, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    const [row] = await rows();
    expect(expectOk(await queue.abandon(row!.id))).toEqual({ abandoned: 1 });
    expect((await rows())[0]).toMatchObject({
      state: "dead",
      error: ABANDONED,
      coalesceKey: null,
      finishedAt: 1_000_000,
    });
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    expect((await rows()).map((r) => r.state)).toEqual(["dead", "pending"]);
    expect(await queue.tick()).toBe(1);
  });

  it("abandons nothing for an unknown id or a row that is done or dead already", async () => {
    const { queue, rows } = await make({ maxAttempts: 1 });
    queue.setDelivery(
      [
        { event: "ok", pipeline: "p1" },
        { event: "bad", pipeline: "p2" },
      ],
      async (pipeline) => (pipeline === "p1" ? OK : FAIL),
    );
    await queue.enqueue("ok", {});
    await queue.enqueue("bad", {});
    await queue.tick();
    const stored = await rows();
    expect(stored.map((r) => r.state).sort()).toEqual(["dead", "done"]);
    for (const row of stored) expect(expectOk(await queue.abandon(row.id))).toEqual({ abandoned: 0 });
    expect(expectOk(await queue.abandon("nope"))).toEqual({ abandoned: 0 });
    expect((await rows()).find((r) => r.state === "dead")).toMatchObject({ error: "down" });
  });

  it("listRunning names every running row with its lock, start and attempts, oldest lock first, at most limit", async () => {
    const { db, queue, clock } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1" });
    await queue.enqueue("x", {});
    await queue.enqueue("x", {});
    const stored = expectOk(await db.findMany<QueueRow>(QUEUE, {}, { sort: { createdAt: "asc" } })).items;
    expectOk(
      await db.updateOne<QueueRow>(QUEUE, stored[0]!.id, {
        state: "running",
        lockedAt: clock.t - 5,
        lockedBy: "a@host",
        startedAt: clock.t - 4,
        attempts: 2,
      }),
    );
    expectOk(
      await db.updateOne<QueueRow>(QUEUE, stored[1]!.id, {
        state: "running",
        lockedAt: clock.t - 9,
        lockedBy: "b@host",
        startedAt: null,
      }),
    );
    expect(expectOk(await queue.listRunning(10)).items).toEqual([
      {
        id: stored[1]!.id,
        name: "x",
        pipeline: "p1",
        lane: "main",
        attempts: 0,
        lockedAt: clock.t - 9,
        lockedBy: "b@host",
        startedAt: null,
        createdAt: stored[1]!.createdAt,
        runId: "",
      },
      {
        id: stored[0]!.id,
        name: "x",
        pipeline: "p1",
        lane: "main",
        attempts: 2,
        lockedAt: clock.t - 5,
        lockedBy: "a@host",
        startedAt: clock.t - 4,
        createdAt: stored[0]!.createdAt,
        runId: "run-1",
      },
    ]);
    expect(expectOk(await queue.listRunning(1)).items).toHaveLength(1);
  });
});

describe("events/queue relay: head start", () => {
  it("a row belonging to a run is not claimable by a tick before createdAt + relayMs, but the run's own relay claims it at once", async () => {
    const { queue, clock, rows } = await make({ relayMs: 1000 });
    let calls = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      calls++;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1" });
    expect((await rows())[0]).toMatchObject({ availableAt: clock.t + 1000, runId: "run-1" });

    await queue.tick();
    expect(calls).toBe(0);
    expect((await rows())[0]?.state).toBe("pending");

    const report = await queue.relay("run-1");
    expect(calls).toBe(1);
    expect(report).toEqual({
      status: "done",
      pipelines: [{ event: "x", pipeline: "p1", status: "done", attempts: 0, dead: false, error: null }],
    });
    expect((await rows())[0]?.state).toBe("done");
  });

  it("a row raised through events@1 (no runId) is immediately available to a tick", async () => {
    const { queue, rows, clock } = await make({ relayMs: 1000 });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", {});
    expect((await rows())[0]).toMatchObject({ availableAt: clock.t, runId: null });
    expect(await queue.tick()).toBe(1);
    expect((await rows())[0]?.state).toBe("done");
  });
});

describe("events/queue relay: no double delivery with the worker", () => {
  it("a row a tick already claimed is skipped by the relay, which reports it pending", async () => {
    const { queue, db, rows } = await make({ relayMs: 1000 });
    let calls = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      calls++;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1" });
    const [row] = await rows();
    const won = await db.updateMany(
      QUEUE,
      { id: row!.id, state: "pending" },
      { state: "running", lockedAt: 1, lockedBy: "another-worker" },
    );
    expect(expectOk(won)).toBe(1);

    const report = await queue.relay("run-1");
    expect(calls).toBe(0);
    expect(report).toEqual({
      status: "pending",
      pipelines: [{ event: "x", pipeline: "p1", status: "pending", attempts: 0, dead: false, error: null }],
    });
  });
});

describe("events/queue relay: the budget", () => {
  it("relayMs bounds how many rows the relay delivers; the rest is reported pending and left for the worker", async () => {
    const { queue, clock, rows } = await make({ relayMs: 5 });
    const order: string[] = [];
    queue.setDelivery(
      [
        { event: "x", pipeline: "slow" },
        { event: "x", pipeline: "fast" },
      ],
      async (pipeline) => {
        order.push(pipeline);
        if (pipeline === "slow") clock.t += 10;
        return OK;
      },
    );
    await queue.enqueue("x", { runId: "run-1" });
    const report = await queue.relay("run-1");
    expect(order).toEqual(["slow"]);
    expect(report.status).toBe("pending");
    expect(report.pipelines).toContainEqual({
      event: "x",
      pipeline: "slow",
      status: "done",
      attempts: 0,
      dead: false,
      error: null,
    });
    expect(report.pipelines).toContainEqual({
      event: "x",
      pipeline: "fast",
      status: "pending",
      attempts: 0,
      dead: false,
      error: null,
    });
    expect((await rows()).find((r) => r.pipeline === "fast")?.state).toBe("pending");

    expect(await queue.tick()).toBe(1);
    expect((await rows()).every((r) => r.state === "done")).toBe(true);
  });

  it("relayMs: 0 disables the relay: nothing is claimed and everything stays for the worker", async () => {
    const { queue, rows } = await make({ relayMs: 0 });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1" });
    const report = await queue.relay("run-1");
    expect(report).toEqual({
      status: "pending",
      pipelines: [{ event: "x", pipeline: "p1", status: "pending", attempts: 0, dead: false, error: null }],
    });
    expect((await rows())[0]?.state).toBe("pending");
    expect(await queue.tick()).toBe(1);
    expect((await rows())[0]?.state).toBe("done");
  });
});

describe("events/queue relay: the map does not leak", () => {
  it("a run whose relay never came is swept off the map after lockTtlSeconds, on the next tick", async () => {
    const { queue, clock, rows } = await make({ relayMs: 1000, lockTtlSeconds: 30 });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1" });

    clock.t += 30_000 + 1;
    await queue.tick();
    expect(await queue.relay("run-1")).toEqual({ status: "done", pipelines: [] });
    expect((await rows())[0]?.state).toBe("done");
  });

  it("a run whose relay came leaves nothing behind to sweep", async () => {
    const { queue } = await make({ relayMs: 1000 });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1" });
    await queue.relay("run-1");
    expect(await queue.relay("run-1")).toEqual({ status: "done", pipelines: [] });
  });
});

describe("events/queue relay: zero cost for a run that enqueued nothing", () => {
  it("issues no persistence call when the run's map entry does not exist", async () => {
    const db = createFakePersistence();
    const calls: string[] = [];
    const spied = new Proxy<typeof db>(db, {
      get(target, prop, receiver): unknown {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof prop === "string" && typeof value === "function") calls.push(prop);
        return value;
      },
    });
    const queue = await createEventsQueue(CONFIG, { db: spied, logger: silentLogger, instanceId: "test@host" });
    calls.length = 0;
    expect(await queue.relay("nothing-enqueued")).toEqual({ status: "done", pipelines: [] });
    expect(calls).toEqual([]);
  });
});

describe("events/queue relay: the store is unreachable", () => {
  it("reports pending and never throws or rejects when findMany fails", async () => {
    const { queue, db } = await make({ relayMs: 1000 });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1" });
    db.failNext("TRANSIENT");
    await expect(queue.relay("run-1")).resolves.toEqual({
      status: "pending",
      pipelines: [{ event: "", pipeline: "", status: "pending", attempts: 0, dead: false, error: null }],
    });
  });

  it("reports pending and never rejects when the persistence adapter itself throws", async () => {
    const realDb = createFakePersistence();
    const db: typeof realDb = {
      ...realDb,
      findMany: boundaryCast<typeof realDb.findMany>(async () => {
        throw new Error("adapter exploded");
      }, "host"),
    };
    const clock = { t: 1_000_000 };
    const queue = await createEventsQueue(
      { ...CONFIG, relayMs: 1000 },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "test@host" },
    );
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1" });
    await expect(queue.relay("run-1")).resolves.toEqual({
      status: "pending",
      pipelines: [{ event: "", pipeline: "", status: "pending", attempts: 0, dead: false, error: null }],
    });
  });
});

describe("events/queue relay: a relay that never runs (process death after commit)", () => {
  it("a second instance's worker delivers the row once relayMs has passed, never before", async () => {
    const db = createFakePersistence();
    const clock = { t: 1_000_000 };
    const queueA = await createEventsQueue(
      { ...CONFIG, relayMs: 1000 },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "a@host" },
    );
    const queueB = await createEventsQueue(
      { ...CONFIG, relayMs: 1000 },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "b@host" },
    );
    let delivered = 0;
    queueA.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      delivered++;
      return OK;
    });
    queueB.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      delivered++;
      return OK;
    });

    await queueA.enqueue("x", { runId: "run-a" });

    expect(await queueB.tick()).toBe(0);
    expect(delivered).toBe(0);

    clock.t += 1000;
    expect(await queueB.tick()).toBe(1);
    expect(delivered).toBe(1);
  });
});

describe("events/queue relay: relayPipelines narrows the head start", () => {
  it("gives a head start only to a row whose pipeline is named; the other is available at once", async () => {
    const { queue, rows, clock } = await make({ relayMs: 1000, relayPipelines: ["p1"] });
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async () => OK,
    );
    await queue.enqueue("x", { runId: "run-1" });
    const stored = await rows();
    expect(stored.find((r) => r.pipeline === "p1")).toMatchObject({ availableAt: clock.t + 1000 });
    expect(stored.find((r) => r.pipeline === "p2")).toMatchObject({ availableAt: clock.t });
  });

  it("relays the named pipeline and reports the other queued, without claiming it", async () => {
    const { queue, rows } = await make({ relayMs: 1000, relayPipelines: ["p1"] });
    const order: string[] = [];
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async (pipeline) => {
        order.push(pipeline);
        return OK;
      },
    );
    await queue.enqueue("x", { runId: "run-1" });

    const report = await queue.relay("run-1");
    expect(order).toEqual(["p1"]);
    expect(report.status).toBe("pending");
    expect(report.pipelines).toContainEqual({
      event: "x",
      pipeline: "p1",
      status: "done",
      attempts: 0,
      dead: false,
      error: null,
    });
    expect(report.pipelines).toContainEqual({
      event: "x",
      pipeline: "p2",
      status: "queued",
      attempts: 0,
      dead: false,
      error: null,
    });
    expect((await rows()).find((r) => r.pipeline === "p2")).toMatchObject({ state: "pending" });

    expect(await queue.tick()).toBe(1);
    expect(order).toEqual(["p1", "p2"]);
    expect((await rows()).every((r) => r.state === "done")).toBe(true);
  });

  it("an empty relayPipelines list relays nothing and reports every row queued", async () => {
    const { queue, rows } = await make({ relayMs: 1000, relayPipelines: [] });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1" });
    const report = await queue.relay("run-1");
    expect(report).toEqual({
      status: "pending",
      pipelines: [{ event: "x", pipeline: "p1", status: "queued", attempts: 0, dead: false, error: null }],
    });
    expect((await rows())[0]).toMatchObject({ state: "pending" });
  });

  it('the default "all" still relays every subscribed pipeline', async () => {
    const { queue, rows } = await make({ relayMs: 1000 });
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async () => OK,
    );
    await queue.enqueue("x", { runId: "run-1" });
    const report = await queue.relay("run-1");
    expect(report.status).toBe("done");
    expect(report.pipelines.map((p) => p.pipeline).sort()).toEqual(["p1", "p2"]);
    expect((await rows()).every((r) => r.state === "done")).toBe(true);
  });
});

describe("events/queue relay: a run with two emits relays both", () => {
  it("does not let a second emit's enqueue replace the first's map entry", async () => {
    const { queue, rows } = await make({ relayMs: 1000 });
    let calls = 0;
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "y", pipeline: "p2" },
      ],
      async () => {
        calls++;
        return OK;
      },
    );
    await queue.enqueue("x", { runId: "run-1" });
    await queue.enqueue("y", { runId: "run-1" });
    expect(await rows()).toHaveLength(2);

    const report = await queue.relay("run-1");
    expect(calls).toBe(2);
    expect(report.status).toBe("done");
    expect(report.pipelines).toContainEqual({
      event: "x",
      pipeline: "p1",
      status: "done",
      attempts: 0,
      dead: false,
      error: null,
    });
    expect(report.pipelines).toContainEqual({
      event: "y",
      pipeline: "p2",
      status: "done",
      attempts: 0,
      dead: false,
      error: null,
    });
    expect((await rows()).every((r) => r.state === "done")).toBe(true);
  });
});

describe("events/queue coalescing", () => {
  it("a duplicate coalesceKey while the earlier row is pending writes only one row", async () => {
    const { queue, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ coalesceKey: "p1:doc-1", state: "pending" });
  });

  it("coalescing is per pipeline: the same key for two subscribed pipelines writes one row each", async () => {
    const { queue, rows } = await make();
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async () => OK,
    );
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    const stored = await rows();
    expect(stored.map((r) => r.pipeline).sort()).toEqual(["p1", "p2"]);
  });

  it("an event without a coalesceKey is never coalesced", async () => {
    const { queue, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", {});
    await queue.enqueue("x", {});
    expect(await rows()).toHaveLength(2);
  });

  it("a unique conflict on another column still fails", async () => {
    const { db, queue } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    const originalCreateOne = db.createOne.bind(db);
    let calls = 0;
    db.createOne = boundaryCast<typeof db.createOne>(async (collection: string, data: unknown) => {
      calls++;
      if (calls === 1) return err(failure("CONFLICT", "boom", { details: { collection, field: "id" } }));
      return originalCreateOne(collection, boundaryCast<Parameters<typeof originalCreateOne>[1]>(data, "host"));
    }, "host");
    await expect(queue.enqueue("x", { coalesceKey: "doc-1" })).rejects.toBeInstanceOf(QueueWriteError);
  });

  it("claim clears coalesceKey, so a finished job's key no longer blocks a new one", async () => {
    const { queue, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    expect(await queue.tick()).toBe(1);
    expect((await rows())[0]).toMatchObject({ state: "done", coalesceKey: null });
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    expect(await rows()).toHaveLength(2);
  });

  it("a mark while the job runs enqueues one more row, deterministically at the claim", async () => {
    const { db, queue, rows } = await make();
    let releaseRun: (() => void) | undefined;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let claimSeen: (() => void) | undefined;
    const claimSeenPromise = new Promise<void>((resolve) => {
      claimSeen = resolve;
    });
    const originalUpdateMany = db.updateMany.bind(db);
    let sawClaim = false;
    db.updateMany = boundaryCast<typeof db.updateMany>(
      async (collection: string, filter: Record<string, unknown>, patch: Record<string, unknown>) => {
        const result = await originalUpdateMany(
          collection,
          boundaryCast<Parameters<typeof originalUpdateMany>[1]>(filter, "host"),
          boundaryCast<Parameters<typeof originalUpdateMany>[2]>(patch, "host"),
        );
        if (!sawClaim && patch.state === "running") {
          sawClaim = true;
          claimSeen?.();
        }
        return result;
      },
      "host",
    );
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      await runGate;
      return OK;
    });
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    const tickPromise = queue.tick();
    await claimSeenPromise;
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    expect(await rows()).toHaveLength(2);
    releaseRun?.();
    await tickPromise;
  });

  it("the relay's claim also clears coalesceKey", async () => {
    const { queue, rows } = await make({ relayMs: 1000 });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1", coalesceKey: "doc-1" });
    await queue.relay("run-1");
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    expect(await rows()).toHaveLength(2);
  });

  it("the fan-out carries the coalesceKey: two unfanned events with the same key collapse to one row per pipeline", async () => {
    const { queue, rows } = await make();
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    expect(await rows()).toHaveLength(2);
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    expect(await queue.tick()).toBe(1);
    const stored = await rows();
    expect(stored.filter((r) => r.pipeline === "p1")).toHaveLength(1);
  });

  it("a stale coalesceKey left on a non-pending row is cleared so a later enqueue is not silently swallowed", async () => {
    const { db, queue, rows } = await make();
    await db.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: "p1",
      state: "done",
      attempts: 0,
      createdAt: 1,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: 1,
      error: null,
      runId: null,
      coalesceKey: "p1:doc-1",
      lane: "main",
    });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { coalesceKey: "doc-1" });
    const stored = await rows();
    expect(stored.filter((r) => r.state === "pending" && r.coalesceKey === "p1:doc-1")).toHaveLength(1);
  });
});

describe("events/queue lanes: a mark during a lane job", () => {
  it("a mark while a lane job runs enqueues one more row", async () => {
    const { queue, rows } = await make({ lanes: { pages: ["render"] } });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started: (() => void) | undefined;
    const startedP = new Promise<void>((r) => {
      started = r;
    });
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      started?.();
      await gate;
      return OK;
    });
    await queue.enqueue("x", { coalesceKey: "k" });
    const t = queue.tickLane("pages");
    await startedP;
    expect((await rows()).find((r) => r.state === "running")).toMatchObject({ coalesceKey: null });
    await queue.enqueue("x", { coalesceKey: "k" });
    expect(await rows()).toHaveLength(2);
    release?.();
    await t;
  });

  it("a failed lane row waits out its backoff before retrying; a new mark is written beside it", async () => {
    const { queue, clock, rows } = await make({ backoffSeconds: [100], lanes: { pages: ["render"] } });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      return { runId: "r", status: 500, error: "boom", code: "INTERNAL", retryable: false };
    });
    await queue.enqueue("x", { coalesceKey: "k" });
    expect(await queue.tickLane("pages")).toBe(1);
    await queue.enqueue("x", { coalesceKey: "k" });
    expect((await rows()).map((r) => [r.state, r.attempts, r.coalesceKey])).toEqual([
      ["pending", 1, null],
      ["pending", 0, "render:k"],
    ]);
    expect(await queue.tickLane("pages")).toBe(1);
    expect(await queue.tickLane("pages")).toBe(0);
    clock.t += 100_000;
    expect(await queue.tickLane("pages")).toBe(1);
    expect(runs).toBe(3);
  });
});

describe("events/queue lanes: set at enqueue and fan-out", () => {
  it("a lane pipeline's row carries its lane; an unlisted pipeline's row carries \"main\"", async () => {
    const { queue, rows } = await make({ lanes: { pages: ["render"] } });
    queue.setDelivery(
      [
        { event: "x", pipeline: "render" },
        { event: "y", pipeline: "other" },
      ],
      async () => OK,
    );
    await queue.enqueue("x", {});
    await queue.enqueue("y", {});
    const stored = await rows();
    expect(stored.find((r) => r.pipeline === "render")).toMatchObject({ lane: "pages" });
    expect(stored.find((r) => r.pipeline === "other")).toMatchObject({ lane: "main" });
  });

  it("a row fanned out from an unfanned row carries the lane of its pipeline", async () => {
    const { queue, rows } = await make({ lanes: { pages: ["render"] } });
    await queue.enqueue("x", {});
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => OK);
    expect(await queue.fanOutUnfanned()).toBe(1);
    expect((await rows())[0]).toMatchObject({ pipeline: "render", lane: "pages" });
  });

  it('gives an existing row with no lane "main" at setup', async () => {
    const db = createFakePersistence();
    await db.ensureCollection(QUEUE, {
      name: "string",
      payload: "json",
      pipeline: "string",
      state: "string",
      attempts: "number",
      createdAt: "number",
      availableAt: "number",
      lockedAt: "number",
      lockedBy: "string",
      finishedAt: "number",
      error: "string",
      runId: "string",
    });
    await db.createOne(QUEUE, {
      id: "pre-lanes",
      name: "x",
      payload: {},
      pipeline: "p1",
      state: "pending",
      attempts: 0,
      createdAt: 1,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
    });
    await createEventsQueue(CONFIG, { db, logger: silentLogger, instanceId: "test@host" });
    const row = expectOk(await db.findOne<QueueRow>(QUEUE, { id: "pre-lanes" }));
    expect(row).toMatchObject({ lane: "main" });
  });

  it("a row written without a lane after setup is adopted into main by the periodic sweep", async () => {
    const { db, queue, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await db.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: "p1",
      state: "pending",
      attempts: 0,
      createdAt: 1,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
    });
    expect(await queue.tick()).toBe(0);
    expect((await rows())[0]).toMatchObject({ lane: "main" });
    expect(await queue.tick()).toBe(1);
  });
});

describe("events/queue lanes: status per lane", () => {
  it("readQueueStatus reports pending/running/oldestPendingAt per configured lane; totals still count every lane", async () => {
    const { queue } = await make({ lanes: { pages: ["render"], variants: ["generate"] } });
    queue.setDelivery(
      [
        { event: "x", pipeline: "render" },
        { event: "y", pipeline: "generate" },
        { event: "z", pipeline: "other" },
      ],
      async () => OK,
    );
    await queue.enqueue("x", { id: "1" });
    await queue.enqueue("x", { id: "2" });
    await queue.enqueue("z", {});
    const status = expectOk(await queue.status());
    expect(status.lanes).toEqual({
      pages: { pending: 2, running: 0, oldestPendingAt: 1_000_000, blocked: null },
      variants: { pending: 0, running: 0, oldestPendingAt: null, blocked: null },
    });
    expect(status.pending).toBe(3);
  });

  it("a running lane row is counted in its own lane only", async () => {
    const { queue } = await make({ lanes: { pages: ["render"], variants: ["generate"] } });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      await gate;
      return OK;
    });
    await queue.enqueue("x", {});
    const t = queue.tickLane("pages");
    await new Promise((r) => setTimeout(r, 0));
    const status = expectOk(await queue.status());
    release?.();
    await t;
    expect(status.lanes).toEqual({
      pages: { pending: 0, running: 1, oldestPendingAt: null, blocked: null },
      variants: { pending: 0, running: 0, oldestPendingAt: null, blocked: null },
    });
  });

  it("status lists a discovered lane, not only the configured ones", async () => {
    const { db, queue } = await make({ lanes: {} });
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => OK);
    await db.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: "render",
      state: "pending",
      attempts: 0,
      createdAt: 1,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });

    expect(await queue.tick()).toBe(0);
    const status = expectOk(await queue.status());
    expect(status.lanes).toEqual({ pages: { pending: 1, running: 0, oldestPendingAt: 1, blocked: null } });
  });
});

describe("events/queue lanes: no lane delays another", () => {
  it("N blocked jobs in one lane never delay a job in the main lane or in another lane", async () => {
    const { queue, rows } = await make({ lanes: { pages: ["render"], variants: ["generate"] } });
    let releaseFirst: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started: string[] = [];
    let renderCalls = 0;
    queue.setDelivery(
      [
        { event: "render.due", pipeline: "render" },
        { event: "plan.due", pipeline: "plan" },
        { event: "generate.due", pipeline: "generate" },
      ],
      async (pipeline) => {
        started.push(pipeline);
        if (pipeline === "render") {
          renderCalls++;
          if (renderCalls === 1) await gate;
        }
        return OK;
      },
    );

    for (let i = 0; i < 50; i++) await queue.enqueue("render.due", { id: String(i) });
    const pagesTick = queue.tickLane("pages");
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(["render"]);

    await queue.enqueue("plan.due", {});
    await queue.enqueue("generate.due", {});

    expect(await queue.tick()).toBe(1);
    expect(await queue.tickLane("variants")).toBe(1);

    expect(started).toEqual(["render", "plan", "generate"]);
    const stored = await rows();
    expect(stored.filter((r) => r.pipeline === "render" && r.state === "pending")).toHaveLength(49);

    releaseFirst?.();
    await pagesTick;
  });

  it("control: without lanes, everything shares one loop and blocks behind the render in progress", async () => {
    const { queue } = await make({ lanes: {}, batch: 1 });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    queue.setDelivery(
      [
        { event: "render.due", pipeline: "render" },
        { event: "plan.due", pipeline: "plan" },
        { event: "generate.due", pipeline: "generate" },
      ],
      async (pipeline) => {
        started.push(pipeline);
        if (pipeline === "render") await gate;
        return OK;
      },
    );
    await queue.enqueue("render.due", { id: "0" });
    await queue.enqueue("plan.due", {});
    await queue.enqueue("generate.due", {});
    const tickPromise = queue.tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(["render"]);
    release?.();
    await tickPromise;
  });

  it("control: one shared lane makes generate wait for every render queued before it", async () => {
    const { queue } = await make({ lanes: { pages: ["render", "generate"] } });
    const order: string[] = [];
    queue.setDelivery(
      [
        { event: "render.due", pipeline: "render" },
        { event: "generate.due", pipeline: "generate" },
      ],
      async (pipeline) => {
        order.push(pipeline);
        return OK;
      },
    );
    for (let i = 0; i < 50; i++) await queue.enqueue("render.due", { id: String(i) });
    await queue.enqueue("generate.due", {});
    for (let i = 0; i < 50; i++) {
      expect(await queue.tickLane("pages")).toBe(1);
      expect(order).not.toContain("generate");
    }
    expect(await queue.tickLane("pages")).toBe(1);
    expect(order[order.length - 1]).toBe("generate");
  });
});

describe("events/queue lanes: crash recovery per lane", () => {
  it("the main tick's global sweep releases a lane row's expired lock before that lane ever ticks, which then claims and runs it", async () => {
    const { db, queue, clock, rows } = await make({ lanes: { pages: ["render"] } });
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => OK);
    await queue.enqueue("x", {});
    const [row] = await rows();
    expectOk(
      await db.updateOne<QueueRow>(QUEUE, row!.id, { state: "running", lockedAt: clock.t, lockedBy: "dead@host" }),
    );

    expect(await queue.tickLane("pages")).toBe(0);
    clock.t += 60_000;
    expect(await queue.tick()).toBe(0);
    expect((await rows())[0]).toMatchObject({ state: "pending", lockedAt: null, lockedBy: null });

    expect(await queue.tickLane("pages")).toBe(1);
    expect((await rows())[0]).toMatchObject({ state: "done" });
  });

  it("a lane's own claim reclaims its expired locks without waiting for the main loop", async () => {
    const { db, queue, clock, rows } = await make({ lanes: { pages: ["render"] } });
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => OK);
    await queue.enqueue("x", {});
    const [row] = await rows();
    expectOk(
      await db.updateOne<QueueRow>(QUEUE, row!.id, { state: "running", lockedAt: clock.t, lockedBy: "dead@host" }),
    );

    clock.t += 60_000;
    expect(await queue.tickLane("pages")).toBe(1);
    expect((await rows())[0]).toMatchObject({ state: "done" });
  });
});

describe("events/queue lanes: two processes claiming", () => {
  it("two processes' lane loops claim a row exactly once", async () => {
    const realDb = createFakePersistence();
    let findManyCalls = 0;
    const waiters: Array<() => void> = [];
    function isLaneClaimQuery(filter: Record<string, unknown>): boolean {
      return filter.lane === "pages";
    }
    const db: typeof realDb = {
      ...realDb,
      findMany: boundaryCast<typeof realDb.findMany>(
        async (collection: string, filter: Record<string, unknown>, options?: Record<string, unknown>) => {
          const result = await realDb.findMany<QueueRow>(collection, filter, options);
          if (!isLaneClaimQuery(filter)) return result;
          findManyCalls++;
          if (findManyCalls === 1) {
            await new Promise<void>((resolve) => waiters.push(resolve));
          } else {
            for (const release of waiters.splice(0)) release();
          }
          return result;
        },
        "host",
      ),
    };
    const clock = { t: 1_000_000 };
    const runsByInstance: Record<string, number> = { a: 0, b: 0 };
    const queueA = await createEventsQueue(
      { ...CONFIG, lanes: { pages: ["render"] } },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "a@host" },
    );
    const queueB = await createEventsQueue(
      { ...CONFIG, lanes: { pages: ["render"] } },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "b@host" },
    );
    await realDb.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: "render",
      state: "pending",
      attempts: 0,
      createdAt: 1_000_000,
      availableAt: 1_000_000,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });
    queueA.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runsByInstance.a = (runsByInstance.a ?? 0) + 1;
      return OK;
    });
    queueB.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runsByInstance.b = (runsByInstance.b ?? 0) + 1;
      return OK;
    });

    const [handledA, handledB] = await Promise.all([queueA.tickLane("pages"), queueB.tickLane("pages")]);
    expect(handledA + handledB).toBe(1);
    expect((runsByInstance.a ?? 0) + (runsByInstance.b ?? 0)).toBe(1);
  });
});

describe("events/queue lanes: the relay never claims a lane row", () => {
  it("gives no head start and reports queued, whatever relayPipelines says", async () => {
    const { queue, rows } = await make({ relayMs: 1000, lanes: { pages: ["render"] } });
    let called = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      called++;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1" });
    expect((await rows())[0]).toMatchObject({ availableAt: 1_000_000, lane: "pages" });

    const report = await queue.relay("run-1");
    expect(called).toBe(0);
    expect(report).toEqual({
      status: "pending",
      pipelines: [{ event: "x", pipeline: "render", status: "queued", attempts: 0, dead: false, error: null }],
    });

    expect(await queue.tickLane("pages")).toBe(1);
    expect(called).toBe(1);
  });

  it("still gives no head start even when relayPipelines explicitly names the lane pipeline", async () => {
    const { queue, rows } = await make({ relayMs: 1000, relayPipelines: ["render"], lanes: { pages: ["render"] } });
    let called = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      called++;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1" });
    expect((await rows())[0]).toMatchObject({ availableAt: 1_000_000 });
    const report = await queue.relay("run-1");
    expect(called).toBe(0);
    expect(report.status).toBe("pending");
  });
});

describe("events/queue lanes: a pipeline moved out of a lane between two boots", () => {
  it("keeps a loop, via startWorker, until its pending rows finish", async () => {
    const db = createFakePersistence();
    const queue1 = await createEventsQueue(
      { ...CONFIG, lanes: { pages: ["render"] } },
      { db, logger: silentLogger, instanceId: "a@host" },
    );
    queue1.setDelivery([{ event: "x", pipeline: "render" }], async () => OK);
    await queue1.enqueue("x", {});

    const queue2 = await createEventsQueue(
      { ...CONFIG, lanes: {}, pollMs: 2 },
      { db, logger: silentLogger, instanceId: "b@host" },
    );
    let calls = 0;
    queue2.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      calls++;
      return OK;
    });
    queue2.startWorker();
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(1);
    await queue2.stopWorker();
  });
});

describe("events/queue lanes: startWorker re-arms every lane this process knows of", () => {
  it("a discovered lane's loop restarts at once across a stop/start pair, without waiting for another scan", async () => {
    const db = createFakePersistence();
    const queue = await createEventsQueue({ ...CONFIG, lanes: {}, pollMs: 5 }, { db, logger: silentLogger });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      return OK;
    });
    await db.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: { id: "1" },
      pipeline: "render",
      state: "pending",
      attempts: 0,
      createdAt: 1,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });

    queue.startWorker();
    await new Promise((r) => setTimeout(r, 40));
    expect(runs).toBe(1);

    await queue.stopWorker();
    await db.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: { id: "2" },
      pipeline: "render",
      state: "pending",
      attempts: 0,
      createdAt: 2,
      availableAt: 2,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });

    queue.startWorker();
    await new Promise((r) => setTimeout(r, 40));
    expect(runs).toBe(2);
    await queue.stopWorker();
  });
});

describe("events/queue lanes: an orphan lane's rows are never stranded", () => {
  it("retrying a dead row in a lane the current config no longer names starts that lane's loop on the next main tick", async () => {
    const db = createFakePersistence();
    const queue = await createEventsQueue(
      { ...CONFIG, lanes: {}, pollMs: 5 },
      { db, logger: silentLogger, instanceId: "a@host" },
    );
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      return OK;
    });
    await db.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: "render",
      state: "dead",
      attempts: 3,
      createdAt: 1,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: 1,
      error: "boom",
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });

    queue.startWorker();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(0);

    expect(expectOk(await queue.retryDead("all"))).toEqual({ retried: 1, skipped: 0 });
    await new Promise((r) => setTimeout(r, 40));
    expect(runs).toBe(1);
    await queue.stopWorker();
  });

  it("a discovery scan that fails is retried after the throttle window instead of stranding a lane's rows forever", async () => {
    const realDb = createFakePersistence();
    let discoveryCalls = 0;
    function isDiscoveryQuery(filter: Record<string, unknown>): boolean {
      return "state" in filter && !("lane" in filter) && !("pipeline" in filter) && !("lockedAt" in filter);
    }
    const db: typeof realDb = {
      ...realDb,
      findMany: boundaryCast<typeof realDb.findMany>(
        async (collection: string, filter: Record<string, unknown>, options?: Record<string, unknown>) => {
          if (isDiscoveryQuery(filter)) {
            discoveryCalls++;
            if (discoveryCalls === 1) return err(failure("TRANSIENT", "boom"));
          }
          return realDb.findMany<QueueRow>(collection, filter, options);
        },
        "host",
      ),
    };
    const clock = { t: 1_000_000 };
    const queue = await createEventsQueue(
      { ...CONFIG, lanes: {}, pollMs: 5 },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "a@host" },
    );
    await realDb.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: {},
      pipeline: "render",
      state: "pending",
      attempts: 0,
      createdAt: 1,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      return OK;
    });

    queue.startWorker();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(0);
    expect(discoveryCalls).toBeGreaterThanOrEqual(1);

    clock.t += DISCOVERY_INTERVAL_MS;
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(1);
    expect(discoveryCalls).toBeGreaterThanOrEqual(2);
    await queue.stopWorker();
  });

  it("finds an orphan lane's row behind 200 active rows on the first page", async () => {
    const { db, queue } = await make({ lanes: {} });
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => OK);
    for (let i = 0; i < 200; i++) {
      await db.createOne<QueueRow>(QUEUE, {
        id: `filler-${String(i).padStart(3, "0")}`,
        name: "x",
        payload: {},
        pipeline: "filler",
        state: "running",
        attempts: 0,
        createdAt: i,
        availableAt: i,
        lockedAt: 1_000_000,
        lockedBy: "someone",
        finishedAt: null,
        error: null,
        runId: null,
        coalesceKey: null,
        lane: "main",
      });
    }
    await db.createOne<QueueRow>(QUEUE, {
      id: "zzz-orphan",
      name: "x",
      payload: {},
      pipeline: "render",
      state: "pending",
      attempts: 0,
      createdAt: 300,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });

    expect(await queue.tick()).toBe(0);
    const status = expectOk(await queue.status());
    expect(status.lanes).toEqual({ pages: { pending: 1, running: 0, oldestPendingAt: 1, blocked: null } });
  });
});

describe("events/queue lanes: a lost claim retries at once", () => {
  it("a lost lane claim schedules its next attempt at once instead of waiting pollMs", async () => {
    const realDb = createFakePersistence();
    let findManyCalls = 0;
    const waiters: Array<() => void> = [];
    function isLaneClaimQuery(filter: Record<string, unknown>): boolean {
      return filter.lane === "pages";
    }
    const db: typeof realDb = {
      ...realDb,
      findMany: boundaryCast<typeof realDb.findMany>(
        async (collection: string, filter: Record<string, unknown>, options?: Record<string, unknown>) => {
          const result = await realDb.findMany<QueueRow>(collection, filter, options);
          if (!isLaneClaimQuery(filter) || findManyCalls >= 2) return result;
          findManyCalls++;
          if (findManyCalls === 1) {
            await new Promise<void>((resolve) => waiters.push(resolve));
          } else {
            for (const release of waiters.splice(0)) release();
          }
          return result;
        },
        "host",
      ),
    };
    const queueA = await createEventsQueue(
      { ...CONFIG, pollMs: 3000, lanes: { pages: ["render"] } },
      { db, logger: silentLogger, instanceId: "a@host" },
    );
    const queueB = await createEventsQueue(
      { ...CONFIG, pollMs: 3000, lanes: { pages: ["render"] } },
      { db, logger: silentLogger, instanceId: "b@host" },
    );
    await realDb.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: { id: "1" },
      pipeline: "render",
      state: "pending",
      attempts: 0,
      createdAt: 1,
      availableAt: 1,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });
    await realDb.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: { id: "2" },
      pipeline: "render",
      state: "pending",
      attempts: 0,
      createdAt: 2,
      availableAt: 2,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: null,
      lane: "pages",
    });
    const order: string[] = [];
    let releaseWinnerOfFirstRow: (() => void) | undefined;
    const firstRowGate = new Promise<void>((r) => {
      releaseWinnerOfFirstRow = r;
    });
    const run =
      (label: string): Runner =>
      async (_pipeline, input) => {
        const id = String(input.payload?.id);
        order.push(`${label}:${id}`);
        if (id === "1") await firstRowGate;
        return OK;
      };
    queueA.setDelivery([{ event: "x", pipeline: "render" }], run("a"));
    queueB.setDelivery([{ event: "x", pipeline: "render" }], run("b"));

    queueA.startWorker();
    queueB.startWorker();
    await new Promise((r) => setTimeout(r, 50));
    expect(order.map((entry) => entry.split(":")[1]).sort()).toEqual(["1", "2"]);

    releaseWinnerOfFirstRow?.();
    await queueA.stopWorker();
    await queueB.stopWorker();
  });
});

describe("events/queue lanes: a claim error does not spin the loop", () => {
  it("a claim whose UPDATE fails does not spin the lane loop", async () => {
    const real = createFakePersistence();
    const originalUpdateMany = real.updateMany.bind(real);
    let claimAttempts = 0;
    const db: typeof real = {
      ...real,
      updateMany: boundaryCast<typeof real.updateMany>(
        async (collection: string, filter: Record<string, unknown>, patch: Record<string, unknown>) => {
          if (patch.state === "running") {
            claimAttempts++;
            return err(failure("INTERNAL", "database or disk is full"));
          }
          return originalUpdateMany(
            collection,
            boundaryCast<Parameters<typeof originalUpdateMany>[1]>(filter, "host"),
            boundaryCast<Parameters<typeof originalUpdateMany>[2]>(patch, "host"),
          );
        },
        "host",
      ),
    };
    const queue = await createEventsQueue(
      { ...CONFIG, pollMs: 1000, lanes: { pages: ["render"] } },
      { db, logger: silentLogger },
    );
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => OK);
    await queue.enqueue("x", {});
    queue.startWorker();
    await new Promise((r) => setTimeout(r, 100));
    await queue.stopWorker();
    expect(claimAttempts).toBeLessThanOrEqual(2);
  });
});

describe("events/queue lanes: fake-timer pins for the shutdown ordering", () => {
  afterEach(() => vi.useRealTimers());

  it("stopWorker leaves no timer pending the moment it is called, while the main tick is still in flight", async () => {
    vi.useFakeTimers();
    const db = createFakePersistence();
    const queue = await createEventsQueue(
      { ...CONFIG, pollMs: 500, lanes: { pages: ["render"] } },
      { db, logger: silentLogger },
    );
    let releaseMain: (() => void) | undefined;
    const mainGate = new Promise<void>((r) => {
      releaseMain = r;
    });
    const laneStarts: string[] = [];
    queue.setDelivery(
      [
        { event: "m", pipeline: "main1" },
        { event: "x", pipeline: "render" },
      ],
      async (pipeline) => {
        if (pipeline === "main1") await mainGate;
        else laneStarts.push(pipeline);
        return OK;
      },
    );
    await queue.enqueue("m", {});
    queue.startWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await queue.enqueue("x", {});
    const stopping = queue.stopWorker();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(laneStarts).toEqual([]);
    releaseMain?.();
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a stop/start pair while a lane tick is in flight leaves exactly one timer chain per loop", async () => {
    vi.useFakeTimers();
    const db = createFakePersistence();
    const queue = await createEventsQueue(
      { ...CONFIG, pollMs: 500, lanes: { pages: ["render"] } },
      { db, logger: silentLogger },
    );
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      if (runs === 1) await gate;
      return OK;
    });
    await queue.enqueue("x", {});
    queue.startWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);
    void queue.stopWorker();
    queue.startWorker();
    await vi.advanceTimersByTimeAsync(0);
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(vi.getTimerCount()).toBe(2);
    await queue.stopWorker();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("events/queue lanes: stopWorker awaits every loop", () => {
  it("awaits the main loop and every lane loop before resolving", async () => {
    const { queue } = await make({ lanes: { pages: ["render"] }, pollMs: 2 });
    let releaseMain: (() => void) | undefined;
    let releaseLane: (() => void) | undefined;
    const mainGate = new Promise<void>((r) => {
      releaseMain = r;
    });
    const laneGate = new Promise<void>((r) => {
      releaseLane = r;
    });
    let mainDone = false;
    let laneDone = false;
    queue.setDelivery(
      [
        { event: "x", pipeline: "other" },
        { event: "y", pipeline: "render" },
      ],
      async (pipeline) => {
        if (pipeline === "other") {
          await mainGate;
          mainDone = true;
        } else {
          await laneGate;
          laneDone = true;
        }
        return OK;
      },
    );
    await queue.enqueue("x", {});
    await queue.enqueue("y", {});
    queue.startWorker();
    await new Promise((r) => setTimeout(r, 20));
    const stopping = queue.stopWorker();
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    releaseMain?.();
    releaseLane?.();
    await stopping;
    expect(mainDone).toBe(true);
    expect(laneDone).toBe(true);
  });

  it("stopWorker still waits for a lane job once the main loop has already settled", async () => {
    const { queue } = await make({ lanes: { pages: ["render"] } });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started: (() => void) | undefined;
    const startedP = new Promise<void>((r) => {
      started = r;
    });
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      started?.();
      await gate;
      return OK;
    });
    await queue.enqueue("x", {});
    queue.startWorker();
    await startedP;
    let stopped = false;
    const stopping = queue.stopWorker().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    release?.();
    await stopping;
    expect(stopped).toBe(true);
  });
});

describe("events/queue delayMs: a fixed window per pipeline", () => {
  it("a delayed row comes due delayMs after the first event; a same-key event inside the window joins it without moving it, and the first payload wins", async () => {
    const { queue, clock, rows } = await make({ delayMs: { refresh: 1000 } });
    const t0 = clock.t;
    const seen: unknown[] = [];
    queue.setDelivery([{ event: "x", pipeline: "refresh" }], async (_pipeline, input) => {
      seen.push(input.payload);
      return OK;
    });
    await queue.enqueue("x", { coalesceKey: "k", n: 1 });
    expect(await rows()).toMatchObject([
      { pipeline: "refresh", state: "pending", availableAt: t0 + 1000, coalesceKey: "refresh:k" },
    ]);

    clock.t = t0 + 600;
    await queue.enqueue("x", { coalesceKey: "k", n: 2 });
    expect(await rows()).toMatchObject([{ availableAt: t0 + 1000, payload: { n: 1 } }]);

    clock.t = t0 + 999;
    expect(await queue.tick()).toBe(0);
    clock.t = t0 + 1000;
    expect(await queue.tick()).toBe(1);
    expect(seen).toEqual([{ coalesceKey: "k", n: 1 }]);

    await queue.enqueue("x", { coalesceKey: "k", n: 3 });
    const stored = await rows();
    expect(stored).toHaveLength(2);
    expect(stored[1]).toMatchObject({ state: "pending", availableAt: t0 + 2000, payload: { n: 3 } });
  });

  it("delays only the named pipeline; another pipeline of the same event is due at once", async () => {
    const { queue, clock, rows } = await make({ delayMs: { refresh: 1000 } });
    queue.setDelivery(
      [
        { event: "x", pipeline: "refresh" },
        { event: "x", pipeline: "other" },
      ],
      async () => OK,
    );
    await queue.enqueue("x", {});
    const stored = await rows();
    expect(stored.find((r) => r.pipeline === "refresh")).toMatchObject({ availableAt: clock.t + 1000 });
    expect(stored.find((r) => r.pipeline === "other")).toMatchObject({ availableAt: clock.t });
  });

  it("a delayed pipeline is never relayed: the relay reports it queued and the row stays pending until its window ends", async () => {
    const { queue, clock, rows } = await make({ relayMs: 5000, delayMs: { refresh: 1000 } });
    const order: string[] = [];
    queue.setDelivery(
      [
        { event: "x", pipeline: "refresh" },
        { event: "x", pipeline: "publish" },
      ],
      async (pipeline) => {
        order.push(pipeline);
        return OK;
      },
    );
    await queue.enqueue("x", { runId: "run-1" });
    expect((await rows()).find((r) => r.pipeline === "refresh")).toMatchObject({ availableAt: clock.t + 1000 });

    const report = await queue.relay("run-1");
    expect(order).toEqual(["publish"]);
    expect(report.pipelines).toContainEqual({
      event: "x",
      pipeline: "refresh",
      status: "queued",
      attempts: 0,
      dead: false,
      error: null,
    });
    expect((await rows()).find((r) => r.pipeline === "refresh")).toMatchObject({ state: "pending" });

    clock.t += 1000;
    expect(await queue.tick()).toBe(1);
    expect(order).toEqual(["publish", "refresh"]);
  });

  it("a delay of 0 behaves as no entry: the row keeps its relay head start and the relay delivers it", async () => {
    const { queue, clock, rows } = await make({ relayMs: 5000, delayMs: { p1: 0 } });
    let calls = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      calls++;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1" });
    expect((await rows())[0]).toMatchObject({ availableAt: clock.t + 5000 });
    expect((await queue.relay("run-1")).status).toBe("done");
    expect(calls).toBe(1);
  });

  it("fanOutUnfanned sets the delay from the moment of the fan-out", async () => {
    const { queue, clock, rows } = await make({ delayMs: { refresh: 1000 } });
    await queue.enqueue("x", { coalesceKey: "k" });
    clock.t += 5000;
    queue.setDelivery([{ event: "x", pipeline: "refresh" }], async () => OK);
    expect(await queue.fanOutUnfanned()).toBe(1);
    expect(await rows()).toMatchObject([
      { pipeline: "refresh", availableAt: clock.t + 1000, coalesceKey: "refresh:k" },
    ]);
    expect(await queue.tick()).toBe(0);
    clock.t += 1000;
    expect(await queue.tick()).toBe(1);
  });

  it("a delayed pipeline in a lane is claimed by that lane only once its window ends", async () => {
    const { queue, clock } = await make({ lanes: { indexes: ["refresh"] }, delayMs: { refresh: 1000 } });
    queue.setDelivery([{ event: "x", pipeline: "refresh" }], async () => OK);
    await queue.enqueue("x", { coalesceKey: "k" });
    expect(await queue.tickLane("indexes")).toBe(0);
    clock.t += 1000;
    expect(await queue.tickLane("indexes")).toBe(1);
  });
});

describe("events/queue retry: a pending row of the same key supersedes a failed one", () => {
  const FAIL: RunResult = { runId: "r", status: 500, error: "down", code: "INTERNAL", retryable: false };

  it("a failed row whose key a pending row holds is marked done as superseded instead of retried", async () => {
    const { queue, rows } = await make();
    let calls = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      calls++;
      if (calls === 1) await queue.enqueue("x", { coalesceKey: "k", n: 2 });
      return FAIL;
    });
    await queue.enqueue("x", { coalesceKey: "k", n: 1 });
    expect(await queue.tick()).toBe(1);
    const stored = await rows();
    expect(stored).toHaveLength(2);
    expect(stored.find((r) => r.payload.n === 1)).toMatchObject({
      state: "done",
      attempts: 1,
      coalesceKey: null,
      lockedAt: null,
      lockedBy: null,
      finishedAt: 1_000_000,
      error: "down",
    });
    expect(stored.find((r) => r.payload.n === 2)).toMatchObject({ state: "pending", attempts: 0, coalesceKey: "p1:k" });
  });

  it("a failed row whose key no pending row holds is retried as before", async () => {
    const { queue, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => FAIL);
    await queue.enqueue("x", { coalesceKey: "k" });
    expect(await queue.tick()).toBe(1);
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 1, coalesceKey: null, error: "down" }]);
  });

  it("a row at maxAttempts whose key a pending row holds is superseded, not dead", async () => {
    const { queue, rows } = await make({ maxAttempts: 1 });
    let calls = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      calls++;
      if (calls === 1) await queue.enqueue("x", { coalesceKey: "k", n: 2 });
      return FAIL;
    });
    await queue.enqueue("x", { coalesceKey: "k", n: 1 });
    await queue.tick();
    expect((await rows()).find((r) => r.payload.n === 1)).toMatchObject({ state: "done" });
    expect(expectOk(await queue.deliveryStatus()).dead).toBe(0);
  });

  it("a key held only by a running row does not supersede", async () => {
    const { db, queue, rows } = await make();
    await db.createOne<QueueRow>(QUEUE, {
      name: "x",
      payload: { coalesceKey: "k" },
      pipeline: "p1",
      state: "running",
      attempts: 0,
      createdAt: 1,
      availableAt: 1,
      lockedAt: 1_000_000,
      lockedBy: "other@host",
      finishedAt: null,
      error: null,
      runId: null,
      coalesceKey: "p1:k",
      lane: "main",
    });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => FAIL);
    await queue.enqueue("x", { coalesceKey: "k", n: 1 });
    await queue.tick();
    expect((await rows()).find((r) => r.payload.n === 1)).toMatchObject({ state: "pending", attempts: 1 });
  });

  it("the relay reports a superseded row as an error, never as dead", async () => {
    const { queue } = await make({ maxAttempts: 1, relayMs: 1000 });
    let calls = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      calls++;
      if (calls === 1) await queue.enqueue("x", { coalesceKey: "k", n: 2 });
      return FAIL;
    });
    await queue.enqueue("x", { runId: "run-1", coalesceKey: "k", n: 1 });
    const report = await queue.relay("run-1");
    expect(report.pipelines).toEqual([
      { event: "x", pipeline: "p1", status: "error", attempts: 1, dead: false, error: "down" },
    ]);
  });

  it("no outcome patch ever writes coalesceKey, whether the row is done, retried, dead or superseded", async () => {
    const { db, queue, clock } = await make({ maxAttempts: 2 });
    const patches: Record<string, unknown>[] = [];
    const originalUpdateMany = db.updateMany.bind(db);
    db.updateMany = boundaryCast<typeof db.updateMany>(
      async (collection: string, filter: Record<string, unknown>, patch: Record<string, unknown>) => {
        if (patch.state !== undefined && patch.state !== "running") patches.push(patch);
        return originalUpdateMany(
          collection,
          boundaryCast<Parameters<typeof originalUpdateMany>[1]>(filter, "host"),
          boundaryCast<Parameters<typeof originalUpdateMany>[2]>(patch, "host"),
        );
      },
      "host",
    );
    let calls = 0;
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "y", pipeline: "p2" },
      ],
      async (pipeline) => {
        calls++;
        if (pipeline === "p2") return OK;
        if (calls === 1) await queue.enqueue("x", { coalesceKey: "k" });
        return FAIL;
      },
    );
    await queue.enqueue("x", { coalesceKey: "k" });
    await queue.enqueue("y", { coalesceKey: "k" });
    for (let i = 0; i < 4; i++) {
      clock.t += 200_000;
      await queue.tick();
    }
    const states = patches.map((p) => p.state);
    expect(states).toEqual(expect.arrayContaining(["done", "pending", "dead"]));
    for (const patch of patches) expect(patch).not.toHaveProperty("coalesceKey");
  });
});

describe("events/queue retry: repeated requests during an outage", () => {
  const FAIL: RunResult = { runId: "r", status: 500, error: "down", code: "INTERNAL", retryable: false };

  it("a request every five minutes to a delayed lane job that always fails leaves no dead letters and at most one retrying row", async () => {
    const { queue, clock, rows } = await make({
      maxAttempts: 5,
      backoffSeconds: [5, 30, 120, 600],
      lanes: { indexes: ["refresh"] },
      delayMs: { refresh: 1000 },
    });
    let deliveries = 0;
    queue.setDelivery([{ event: "stale", pipeline: "refresh" }], async () => {
      deliveries++;
      return FAIL;
    });
    const start = clock.t;
    const end = start + 4 * 3600_000;
    const nextSecond = (t: number) => start + Math.ceil((t - start) / 1000) * 1000;
    let nextRequest = start;
    while (clock.t <= end) {
      if (clock.t === nextRequest) {
        await queue.enqueue("stale", { coalesceKey: "indexes" });
        nextRequest += 300_000;
      }
      while ((await queue.tickLane("indexes")) > 0);
      const due = Math.min(
        nextRequest,
        ...(await rows()).filter((r) => r.state === "pending").map((r) => r.availableAt),
      );
      clock.t = Math.max(clock.t + 1000, nextSecond(due));
    }
    const stored = await rows();
    expect(deliveries).toBeGreaterThan(stored.length);
    expect(stored.filter((r) => r.state === "dead")).toEqual([]);
    expect(stored.filter((r) => r.state === "pending" && r.attempts > 0).length).toBeLessThanOrEqual(1);
    expect(expectOk(await queue.deliveryStatus()).dead).toBe(0);
  });

  it("a newer request supersedes an older row that waits for its retry, and keeps the payload of the newer one", async () => {
    const { queue, clock, rows } = await make({ maxAttempts: 5, backoffSeconds: [600] });
    queue.setDelivery([{ event: "stale", pipeline: "refresh" }], async () => FAIL);
    await queue.enqueue("stale", { coalesceKey: "k", n: 1 });
    await queue.tick();
    clock.t += 300_000;
    await queue.enqueue("stale", { coalesceKey: "k", n: 2 });
    await queue.tick();
    const stored = await rows();
    expect(stored.find((r) => r.payload.n === 1)).toMatchObject({ state: "done", attempts: 1 });
    expect(stored.find((r) => r.payload.n === 2)).toMatchObject({ state: "pending", attempts: 1 });
  });

  it("rows of the same key for another pipeline are never superseded", async () => {
    const { queue, clock, rows } = await make({ maxAttempts: 5, backoffSeconds: [600] });
    queue.setDelivery(
      [
        { event: "stale", pipeline: "p1" },
        { event: "stale", pipeline: "p2" },
      ],
      async () => FAIL,
    );
    await queue.enqueue("stale", { coalesceKey: "k" });
    await queue.tick();
    clock.t += 300_000;
    await queue.enqueue("stale", { coalesceKey: "k" });
    await queue.tick();
    await queue.tick();
    const pending = (await rows()).filter((r) => r.state === "pending");
    expect(pending.map((r) => r.pipeline).sort()).toEqual(["p1", "p2"]);
  });
});

describe("events/queue quiesce", () => {
  function gated() {
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started = () => {};
    const running = new Promise<void>((r) => {
      started = r;
    });
    return { gate, release: () => release(), running, started: () => started() };
  }

  function afterClaimWrite(db: ReturnType<typeof createFakePersistence>, hook: (claims: number) => void): () => number {
    const updateMany = db.updateMany.bind(db);
    let claims = 0;
    vi.spyOn(db, "updateMany").mockImplementation(
      async <T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>) => {
        const result = await updateMany<T>(collection, filter, patch);
        if (patch["state"] === "running") hook(++claims);
        return result;
      },
    );
    return () => claims;
  }

  function afterRead(db: ReturnType<typeof createFakePersistence>, hook: () => void): void {
    const findMany = db.findMany.bind(db);
    vi.spyOn(db, "findMany").mockImplementation(
      async <T extends Document>(collection: string, filter: Filter, options?: FindOptions) => {
        const result = await findMany<T>(collection, filter, options);
        hook();
        return result;
      },
    );
  }

  it("a tick after quiesce claims nothing, fans out nothing and does not touch the store, even once rows come due on the clock", async () => {
    const { db, queue, clock, rows } = await make({ delayMs: { p1: 1000 } });
    await queue.enqueue("x", { id: "unfanned" });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      runs++;
      return OK;
    });
    await queue.enqueue("x", { id: "delayed" });
    queue.quiesce();
    clock.t += 5000;
    const reads = vi.spyOn(db, "findMany");
    const writes = vi.spyOn(db, "updateMany");
    expect(await queue.tick()).toBe(0);
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(runs).toBe(0);
    expect((await rows()).map((r) => [r.pipeline, r.state])).toEqual([
      [null, "pending"],
      ["p1", "pending"],
    ]);
  });

  it("a lane tick after quiesce claims nothing", async () => {
    const { queue, rows } = await make({ lanes: { pages: ["render"] } });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      return OK;
    });
    await queue.enqueue("x", {});
    queue.quiesce();
    expect(await queue.tickLane("pages")).toBe(0);
    expect(runs).toBe(0);
    expect(await rows()).toMatchObject([{ state: "pending", lockedBy: null }]);
  });

  it("a lane tick that quiesce interrupts between reading its due row and claiming it claims nothing", async () => {
    const { db, queue, rows } = await make({ lanes: { pages: ["render"] } });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      return OK;
    });
    await queue.enqueue("x", { coalesceKey: "k" });
    afterRead(db, () => queue.quiesce());
    const claims = afterClaimWrite(db, () => {});
    expect(await queue.tickLane("pages")).toBe(0);
    expect(claims()).toBe(0);
    expect(runs).toBe(0);
    expect((await rows()).map((r) => [r.state, r.attempts, r.lockedAt, r.lockedBy, r.coalesceKey])).toEqual([
      ["pending", 0, null, null, "render:k"],
    ]);
  });

  it("a lane row whose claim quiesce interrupts goes back to pending unlocked, with attempts and coalesceKey as before, and does not run", async () => {
    const { db, queue, rows } = await make({ lanes: { pages: ["render"] } });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      return OK;
    });
    await queue.enqueue("x", { coalesceKey: "k" });
    const row = expectOk(await db.findMany<QueueRow>(QUEUE, {})).items[0]!;
    expectOk(await db.updateOne<QueueRow>(QUEUE, row.id, { attempts: 1 }));
    const claims = afterClaimWrite(db, () => queue.quiesce());
    expect(await queue.tickLane("pages")).toBe(0);
    expect(claims()).toBe(1);
    expect(runs).toBe(0);
    expect((await rows()).map((r) => [r.state, r.attempts, r.lockedAt, r.lockedBy, r.coalesceKey])).toEqual([
      ["pending", 1, null, null, "render:k"],
    ]);
  });

  it("a main-lane claim that quiesce interrupts claims no further row of the batch and hands back the one it won", async () => {
    const { db, queue, rows } = await make({ batch: 2 });
    let runs = 0;
    queue.setDelivery(
      [
        { event: "a", pipeline: "pa" },
        { event: "b", pipeline: "pb" },
      ],
      async () => {
        runs++;
        return OK;
      },
    );
    await queue.enqueue("a", {});
    await queue.enqueue("b", { coalesceKey: "k" });
    const claims = afterClaimWrite(db, () => queue.quiesce());
    expect(await queue.tick()).toBe(0);
    expect(claims()).toBe(1);
    expect(runs).toBe(0);
    expect((await rows()).map((r) => [r.pipeline, r.state, r.attempts, r.lockedAt, r.lockedBy, r.coalesceKey])).toEqual(
      [
        ["pa", "pending", 0, null, null, null],
        ["pb", "pending", 0, null, null, "pb:k"],
      ],
    );
  });

  it("the relay after quiesce claims nothing and reports its rows pending for the worker", async () => {
    const { db, queue, rows } = await make();
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      runs++;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1" });
    queue.quiesce();
    const writes = vi.spyOn(db, "updateMany");
    expect(await queue.relay("run-1")).toEqual({
      status: "pending",
      pipelines: [{ event: "x", pipeline: "p1", status: "pending", attempts: 0, dead: false, error: null }],
    });
    expect(writes).not.toHaveBeenCalled();
    expect(runs).toBe(0);
    expect(await rows()).toMatchObject([{ state: "pending", lockedAt: null, lockedBy: null }]);
  });

  it("a relay claim that quiesce interrupts hands the row back pending, unlocked and with its coalesceKey, runs nothing and reports it pending", async () => {
    const { db, queue, rows } = await make();
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      runs++;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1", coalesceKey: "k" });
    const claims = afterClaimWrite(db, () => queue.quiesce());
    expect(await queue.relay("run-1")).toEqual({
      status: "pending",
      pipelines: [{ event: "x", pipeline: "p1", status: "pending", attempts: 0, dead: false, error: null }],
    });
    expect(claims()).toBe(1);
    expect(runs).toBe(0);
    expect((await rows()).map((r) => [r.state, r.attempts, r.lockedAt, r.lockedBy, r.coalesceKey])).toEqual([
      ["pending", 0, null, null, "p1:k"],
    ]);
  });

  it("a relay already delivering finishes its row and leaves the rest pending once quiesce comes", async () => {
    const { queue, rows } = await make();
    const first = gated();
    const delivered: string[] = [];
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "p2" },
      ],
      async (pipeline) => {
        delivered.push(pipeline);
        first.started();
        await first.gate;
        return OK;
      },
    );
    await queue.enqueue("x", { runId: "run-1" });
    const relaying = queue.relay("run-1");
    await first.running;
    queue.quiesce();
    first.release();
    const report = await relaying;
    expect(delivered).toEqual(["p1"]);
    expect(report.pipelines.map((p) => [p.pipeline, p.status])).toEqual([
      ["p1", "done"],
      ["p2", "pending"],
    ]);
    expect((await rows()).map((r) => [r.pipeline, r.state, r.lockedBy])).toEqual([
      ["p1", "done", null],
      ["p2", "pending", null],
    ]);
  });

  it("the row running when quiesce comes ends done; the rest of its claimed batch goes back to pending without a lock, with attempts and coalesceKey as before the claim", async () => {
    const { db, queue, rows } = await make({ batch: 3 });
    const first = gated();
    const delivered: string[] = [];
    queue.setDelivery(
      [
        { event: "a", pipeline: "pa" },
        { event: "b", pipeline: "pb" },
        { event: "c", pipeline: "pc" },
      ],
      async (pipeline) => {
        delivered.push(pipeline);
        first.started();
        await first.gate;
        return OK;
      },
    );
    await queue.enqueue("a", {});
    await queue.enqueue("b", { coalesceKey: "k" });
    await queue.enqueue("c", {});
    const retried = expectOk(await db.findMany<QueueRow>(QUEUE, { pipeline: "pc" })).items[0]!;
    expectOk(await db.updateOne<QueueRow>(QUEUE, retried.id, { attempts: 1 }));
    const ticking = queue.tick();
    await first.running;
    queue.quiesce();
    first.release();
    expect(await ticking).toBe(1);
    expect(delivered).toEqual(["pa"]);
    expect(
      (await rows()).map((r) => ({
        pipeline: r.pipeline,
        state: r.state,
        attempts: r.attempts,
        lockedAt: r.lockedAt,
        lockedBy: r.lockedBy,
        coalesceKey: r.coalesceKey,
      })),
    ).toEqual([
      { pipeline: "pa", state: "done", attempts: 0, lockedAt: null, lockedBy: null, coalesceKey: null },
      { pipeline: "pb", state: "pending", attempts: 0, lockedAt: null, lockedBy: null, coalesceKey: "pb:k" },
      { pipeline: "pc", state: "pending", attempts: 1, lockedAt: null, lockedBy: null, coalesceKey: null },
    ]);
  });

  it("a released row whose coalesceKey another pending row took meanwhile goes back to pending without the key", async () => {
    const { queue, rows } = await make({ batch: 2 });
    const first = gated();
    queue.setDelivery(
      [
        { event: "a", pipeline: "pa" },
        { event: "b", pipeline: "pb" },
      ],
      async () => {
        first.started();
        await first.gate;
        return OK;
      },
    );
    await queue.enqueue("a", {});
    await queue.enqueue("b", { coalesceKey: "k" });
    const ticking = queue.tick();
    await first.running;
    await queue.enqueue("b", { coalesceKey: "k", later: true });
    queue.quiesce();
    first.release();
    await ticking;
    const pb = (await rows()).filter((r) => r.pipeline === "pb");
    expect(pb.map((r) => [r.state, r.coalesceKey, r.lockedBy])).toEqual([
      ["pending", null, null],
      ["pending", "pb:k", null],
    ]);
  });

  it("quiesce stops the worker's timers at once, and startWorker afterwards claims again", async () => {
    const { queue, rows } = await make({ pollMs: 2 });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      runs++;
      return OK;
    });
    queue.startWorker();
    queue.quiesce();
    expect(queue.workerRunning()).toBe(false);
    await queue.enqueue("x", {});
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(0);
    queue.startWorker();
    await vi.waitFor(() => expect(runs).toBe(1));
    expect(await rows()).toMatchObject([{ state: "done" }]);
    await queue.stopWorker();
  });

  it("startWorker after quiesce and stopWorker claims again, and enqueue keeps writing rows meanwhile", async () => {
    const { queue, rows } = await make({ lanes: { pages: ["render"] } });
    const delivered: string[] = [];
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "y", pipeline: "render" },
      ],
      async (pipeline) => {
        delivered.push(pipeline);
        return OK;
      },
    );
    queue.quiesce();
    await queue.stopWorker();
    await queue.enqueue("x", {});
    await queue.enqueue("y", {});
    expect((await rows()).map((r) => r.state)).toEqual(["pending", "pending"]);
    queue.startWorker();
    await vi.waitFor(() => expect(delivered.sort()).toEqual(["p1", "render"]));
    await queue.stopWorker();
  });

  it("a second instance on the same store delivers what a quiesced one left pending", async () => {
    const db = createFakePersistence();
    const clock = { t: 1_000_000 };
    const queueA = await createEventsQueue(
      { ...CONFIG, batch: 2 },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "a@host" },
    );
    const queueB = await createEventsQueue(
      { ...CONFIG, batch: 2 },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "b@host" },
    );
    const first = gated();
    const deliveredBy: string[] = [];
    queueA.setDelivery(
      [
        { event: "a", pipeline: "pa" },
        { event: "b", pipeline: "pb" },
      ],
      async (pipeline) => {
        deliveredBy.push(`a:${pipeline}`);
        first.started();
        await first.gate;
        return OK;
      },
    );
    queueB.setDelivery(
      [
        { event: "a", pipeline: "pa" },
        { event: "b", pipeline: "pb" },
      ],
      async (pipeline) => {
        deliveredBy.push(`b:${pipeline}`);
        return OK;
      },
    );
    await queueA.enqueue("a", {});
    await queueA.enqueue("b", {});
    const ticking = queueA.tick();
    await first.running;
    queueA.quiesce();
    first.release();
    await ticking;
    expect(await queueB.tick()).toBe(1);
    expect(deliveredBy).toEqual(["a:pa", "b:pb"]);
  });
});

describe("events/queue tick queries", () => {
  function label(filter: Filter): string {
    const keys = Object.keys(filter).sort().join(",");
    if (keys === "pipeline,state" && filter.pipeline === null) return "fanOut";
    if (keys === "availableAt,lane,pipeline,state" && filter.lane === "main") return "claim";
    if (keys === "availableAt,lane,state") return "claimLane";
    if (keys === "state" || keys === "id,state") return "discover";
    if (keys === "lockedAt,state" || keys === "lane,lockedAt,state") return "reclaim";
    return `unexpected ${keys}`;
  }

  it("every paged query of a tick skips the total count", async () => {
    const db = createFakePersistence();
    const spy = vi.spyOn(db, "findMany");
    const clock = { t: 1_000_000 };
    const queue = await createEventsQueue(
      { ...CONFIG, lanes: { pages: ["render"] } },
      { db, logger: silentLogger, now: () => clock.t, instanceId: "test@host" },
    );
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "x", pipeline: "render" },
      ],
      async () => OK,
    );
    const base = {
      name: "x",
      payload: {},
      state: "pending" as const,
      attempts: 0,
      createdAt: 1_000_000,
      availableAt: 1_000_000,
      lockedAt: null,
      lockedBy: null,
      finishedAt: null,
      error: null,
      coalesceKey: null,
    };
    await db.createOne<QueueRow>(QUEUE, { ...base, pipeline: null, lane: "main" });
    await db.createOne<QueueRow>(QUEUE, { ...base, pipeline: "p1", lane: "main" });
    await db.createOne<QueueRow>(QUEUE, { ...base, pipeline: "render", lane: "pages" });
    spy.mockClear();
    await queue.tick();
    await queue.tickLane("pages");

    const paged = spy.mock.calls.filter(([, , options]) => options?.limit !== undefined);
    expect([...new Set(paged.map(([, filter]) => label(filter)))].sort()).toEqual([
      "claim",
      "claimLane",
      "discover",
      "fanOut",
      "reclaim",
    ]);
    for (const [, , options] of paged) expect(options?.withTotal).not.toBe(true);
  });
});

describe("events/queue runTimeoutSeconds: a run that does not end is detected, not cut off", () => {
  const TIMED_OUT = "the run did not end within runTimeoutSeconds";
  afterEach(() => vi.useRealTimers());

  async function hanging(overrides: Partial<Config> = {}) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { queue, rows } = await make({ runTimeoutSeconds: 30, lanes: { pages: ["render"] }, ...overrides });
    let finish: (result: RunResult) => void = () => {};
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    queue.setDelivery(
      [
        { event: "x", pipeline: "p1" },
        { event: "y", pipeline: "render" },
      ],
      () => {
        started();
        return new Promise<RunResult>((resolve) => {
          finish = resolve;
        });
      },
    );
    return { queue, rows, running, finish: (result: RunResult) => finish(result) };
  }

  it("counts a lane run past runTimeoutSeconds as a failed attempt and reports its lane blocked until it ends", async () => {
    const { queue, rows, running, finish } = await hanging();
    await queue.enqueue("y", {});
    const ticked = queue.tickLane("pages");
    await running;
    const [row] = await rows();
    await vi.advanceTimersByTimeAsync(29_999);
    expect((await rows())[0]).toMatchObject({ state: "running", attempts: 0, error: null });
    expect(expectOk(await queue.status()).lanes.pages?.blocked).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect((await rows())[0]).toMatchObject({ state: "running", attempts: 1, error: TIMED_OUT });
    expect(expectOk(await queue.status()).lanes.pages?.blocked).toEqual({
      id: row!.id,
      event: "y",
      pipeline: "render",
      startedAt: 1_000_000,
    });
    expect(queue.tickLane("pages")).toBe(ticked);
    finish(OK);
    expect(await ticked).toBe(1);
    expect((await rows())[0]).toMatchObject({ state: "done", attempts: 1, error: null });
    expect(expectOk(await queue.status()).lanes.pages?.blocked).toBeNull();
  });

  it("counts a run that times out and then fails once, not twice", async () => {
    const { queue, rows, running, finish } = await hanging();
    await queue.enqueue("y", {});
    const ticked = queue.tickLane("pages");
    await running;
    await vi.advanceTimersByTimeAsync(30_000);
    finish({ runId: "r", status: 500, error: "gave up", code: "INTERNAL", retryable: false });
    await ticked;
    expect((await rows())[0]).toMatchObject({
      state: "pending",
      attempts: 1,
      error: "gave up",
      availableAt: 1_010_000,
    });
  });

  it("reports the main loop blocked in worker.blocked and leaves the lanes alone", async () => {
    const { queue, rows, running, finish } = await hanging();
    await queue.enqueue("x", {});
    const ticked = queue.tick();
    await running;
    await vi.advanceTimersByTimeAsync(30_000);
    const status = expectOk(await queue.status());
    expect(status.worker.blocked).toEqual({
      id: (await rows())[0]!.id,
      event: "x",
      pipeline: "p1",
      startedAt: 1_000_000,
    });
    expect(status.lanes.pages?.blocked).toBeNull();
    finish(OK);
    await ticked;
    expect(expectOk(await queue.status()).worker.blocked).toBeNull();
  });

  it("counts nothing and blocks nothing for a run that ends in time", async () => {
    const { queue, rows, running, finish } = await hanging();
    await queue.enqueue("y", {});
    const ticked = queue.tickLane("pages");
    await running;
    await vi.advanceTimersByTimeAsync(10_000);
    finish(OK);
    await ticked;
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await rows())[0]).toMatchObject({ state: "done", attempts: 0, error: null });
    expect(expectOk(await queue.status()).lanes.pages?.blocked).toBeNull();
  });

  it("counts a relay run past runTimeoutSeconds, which holds up its request and no lane", async () => {
    const { queue, rows, running, finish } = await hanging();
    await queue.enqueue("x", { runId: "run-1" });
    const relayed = queue.relay("run-1");
    await running;
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await rows())[0]).toMatchObject({ state: "running", attempts: 1, error: TIMED_OUT });
    expect(expectOk(await queue.status()).worker.blocked).toBeNull();
    finish(OK);
    expect(await relayed).toMatchObject({ status: "done" });
  });

  it("detects nothing without runTimeoutSeconds", async () => {
    const { queue, rows, running, finish } = await hanging({ runTimeoutSeconds: undefined });
    await queue.enqueue("y", {});
    const ticked = queue.tickLane("pages");
    await running;
    await vi.advanceTimersByTimeAsync(55_000);
    expect((await rows())[0]).toMatchObject({ state: "running", attempts: 0, error: null });
    expect(expectOk(await queue.status()).lanes.pages?.blocked).toBeNull();
    finish(OK);
    await ticked;
  });
});

describe("events/queue: a run that throws", () => {
  function delivering(failing: string) {
    const delivered: string[] = [];
    const run: Runner = async (pipeline) => {
      if (pipeline === failing) throw new TypeError("broken");
      delivered.push(pipeline);
      return OK;
    };
    return { delivered, run };
  }

  const entries = [
    { event: "x", pipeline: "p1" },
    { event: "x", pipeline: "p2" },
    { event: "x", pipeline: "p3" },
  ];

  it("is a failed attempt of its own row and the rest of the batch runs at once", async () => {
    const { queue, clock, rows } = await make({ batch: 3 });
    const { delivered, run } = delivering("p1");
    queue.setDelivery(entries, run);
    await queue.enqueue("x", {});
    expect(await queue.tick()).toBe(3);
    expect(delivered).toEqual(["p2", "p3"]);
    const [failed, ...others] = await rows();
    expect(failed).toMatchObject({
      pipeline: "p1",
      state: "pending",
      attempts: 1,
      availableAt: clock.t + 10_000,
      lockedAt: null,
      lockedBy: null,
    });
    expect(failed?.error).toBe(
      'events/queue: running pipeline "p1" threw TypeError; the server log has it under this event id; fix that fault, a dead event is requeued with events.retryDead',
    );
    expect(others.map((row) => row.state)).toEqual(["done", "done"]);
  });

  it("logs what was thrown with the row and a reason of its own", async () => {
    const db = createFakePersistence();
    const lines: Array<Record<string, unknown>> = [];
    const logger = {
      ...silentLogger,
      error: (message: string, data?: Record<string, unknown>) => lines.push({ message, ...data }),
    };
    const queue = await createEventsQueue(CONFIG, { db, logger });
    queue.setDelivery([{ event: "x", pipeline: "p1" }], delivering("p1").run);
    await queue.enqueue("x", {});
    await queue.tick();
    expect(lines).toMatchObject([
      { message: "events/queue: running a pipeline threw", pipeline: "p1", reason: "run-threw", error: "broken" },
      { message: "events/queue: handler failed, will retry", pipeline: "p1", reason: "run-threw", attempts: 1 },
    ]);
  });

  it("does not run a row of a pipeline this process does not have and ends it as dead after maxAttempts", async () => {
    const { queue, clock, rows } = await make({ batch: 3 });
    const { delivered, run } = delivering("none");
    queue.setDelivery(entries, run);
    queue.setPipelines(["p2", "p3"]);
    await queue.enqueue("x", {});
    await queue.tick();
    expect(delivered).toEqual(["p2", "p3"]);
    expect((await rows())[0]).toMatchObject({ state: "pending", attempts: 1 });
    clock.t += 10_000;
    await queue.tick();
    clock.t += 100_000;
    await queue.tick();
    expect((await rows())[0]).toMatchObject({ state: "dead", attempts: 3 });
    expect(expectOk(await queue.listDead(10)).items).toMatchObject([
      {
        pipeline: "p1",
        reason: "failed",
        error:
          'events/queue: no pipeline "p1" in the process that claimed the event (removed or renamed, or processes of different releases share the store); add a pipeline of that name, a dead event is then requeued with events.retryDead',
      },
    ]);
  });

  it.each([
    ["run-threw", undefined],
    ["pipeline-unknown", ["p2", "p3"]],
  ])("names the cause %s in the failure of the dead letter, with no run id", async (reason, known) => {
    const { queue, rows } = await make({ batch: 3, maxAttempts: 1 });
    queue.setDelivery(entries, delivering("p1").run);
    if (known) queue.setPipelines(known);
    await queue.enqueue("x", {});
    await queue.tick();
    expect((await rows())[0]).toMatchObject({ pipeline: "p1", state: "dead" });
    const { items } = expectOk(await queue.listDead(10));
    expect(items.map((item) => [item.reason, item.failure])).toEqual([["failed", { reason }]]);
    expect(validateSchema(DEAD_SCHEMA, { items })).toEqual([]);
  });

  it("leaves the retry of an unknown pipeline to a process on the same store that has it", async () => {
    const db = createFakePersistence();
    const clock = { t: 1_000_000 };
    const delivered: string[] = [];
    const on = async (instanceId: string, pipelines: string[]) => {
      const queue = await createEventsQueue(CONFIG, { db, logger: silentLogger, now: () => clock.t, instanceId });
      queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
        delivered.push(instanceId);
        return OK;
      });
      queue.setPipelines(pipelines);
      return queue;
    };
    const newer = await on("newer", ["p1"]);
    const older = await on("older", []);
    await newer.enqueue("x", {});
    await older.tick();
    clock.t += 10_000;
    await newer.tick();
    expect(delivered).toEqual(["newer"]);
    expect(expectOk(await db.findMany<QueueRow>(QUEUE, {})).items).toMatchObject([{ state: "done", error: null }]);
  });

  it("is a failed attempt in a lane", async () => {
    const { queue, rows } = await make({ lanes: { pages: ["render"] } });
    queue.setDelivery([{ event: "x", pipeline: "render" }], delivering("render").run);
    await queue.enqueue("x", {});
    expect(await queue.tickLane("pages")).toBe(1);
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 1, lockedBy: null }]);
  });

  it("is a failed attempt in the relay, which reports it and delivers the next row", async () => {
    const { queue, rows } = await make();
    const { delivered, run } = delivering("p1");
    queue.setDelivery(entries.slice(0, 2), run);
    await queue.enqueue("x", { runId: "run-1" });
    const report = await queue.relay("run-1");
    expect(report.pipelines.map((p) => [p.pipeline, p.status, p.attempts])).toEqual([
      ["p1", "error", 1],
      ["p2", "done", 0],
    ]);
    expect(delivered).toEqual(["p2"]);
    expect((await rows()).map((row) => [row.state, row.lockedBy])).toEqual([
      ["pending", null],
      ["done", null],
    ]);
  });
});

describe("events/queue: a run of the worker that ends early", () => {
  const entries = [
    { event: "a", pipeline: "pa" },
    { event: "b", pipeline: "pb" },
  ];

  function rejectingWrite(
    db: ReturnType<typeof createFakePersistence>,
    when: (filter: Filter, patch: Record<string, unknown>) => boolean,
  ): void {
    const updateMany = db.updateMany.bind(db);
    let rejected = false;
    vi.spyOn(db, "updateMany").mockImplementation(
      async <T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>) => {
        if (!rejected && when(filter, patch)) {
          rejected = true;
          throw new Error("connection lost");
        }
        return updateMany<T>(collection, filter, patch);
      },
    );
  }

  const markingAsStarted = (_filter: Filter, patch: Record<string, unknown>) => typeof patch.startedAt === "number";

  async function two(overrides: Partial<Config> = {}) {
    const made = await make(overrides);
    const delivered: string[] = [];
    made.queue.setDelivery(entries, async (pipeline) => {
      delivered.push(pipeline);
      return OK;
    });
    await made.queue.enqueue("a", {});
    await made.queue.enqueue("b", { coalesceKey: "k" });
    const states = async () =>
      (await made.rows()).map((r) => [r.state, r.attempts, r.lockedAt, r.lockedBy, r.coalesceKey]);
    return { ...made, delivered, states };
  }

  const untouched = [
    ["pending", 0, null, null, null],
    ["pending", 0, null, null, "pb:k"],
  ];

  it("releases the rows it claimed when a later claim rejects", async () => {
    const { db, queue, delivered, states } = await two();
    let claims = 0;
    rejectingWrite(db, (_filter, patch) => patch.state === "running" && ++claims === 2);
    expect(await queue.tick()).toBe(0);
    expect(delivered).toEqual([]);
    expect(await states()).toEqual(untouched);
  });

  it("releases the rows it has not run when marking one as started rejects", async () => {
    const { db, queue, delivered, states } = await two();
    rejectingWrite(db, markingAsStarted);
    expect(await queue.tick()).toBe(0);
    expect(delivered).toEqual([]);
    expect(await states()).toEqual(untouched);
    expect(await queue.tick()).toBe(2);
    expect(delivered).toEqual(["pa", "pb"]);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("connection lost"))],
    ["answers with an error", () => Promise.resolve(err(failure("TRANSIENT", "connection lost")))],
  ])(
    "releases a row without an attempt when the write that marked it as started was stored and then %s",
    async (_how, answer) => {
      const { db, clock, queue, delivered, states } = await two({ maxAttempts: 1 });
      const updateMany = db.updateMany.bind(db);
      let lost = false;
      vi.spyOn(db, "updateMany").mockImplementation(
        async <T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>) => {
          const written = await updateMany<T>(collection, filter, patch);
          const fields: Record<string, unknown> = patch;
          if (fields.state === "running") clock.t += 5;
          if (lost || typeof fields.startedAt !== "number") return written;
          lost = true;
          return answer();
        },
      );
      await queue.tick();
      expect((await states())[0]).toEqual(["pending", 0, null, null, null]);
      await queue.tick();
      expect(delivered).toContain("pa");
    },
  );

  const LOST_ANSWERS = [
    ["the answer rejects", () => Promise.reject(new Error("connection lost"))],
    ["an error is answered", () => Promise.resolve(err(failure("TRANSIENT", "connection lost")))],
  ] as const;

  function losingTheClaim(
    db: ReturnType<typeof createFakePersistence>,
    answer: () => Promise<Result<never, PersistenceError>>,
  ): void {
    const updateMany = db.updateMany.bind(db);
    let lost = false;
    vi.spyOn(db, "updateMany").mockImplementation(
      async <T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>) => {
        const written = await updateMany<T>(collection, filter, patch);
        const fields: Record<string, unknown> = patch;
        if (lost || fields.state !== "running" || fields.startedAt !== null) return written;
        lost = true;
        return answer();
      },
    );
  }

  it.each(LOST_ANSWERS)("hands back a row of the main loop whose claim was stored when %s", async (_how, answer) => {
    const { db, queue, delivered, rows } = await two();
    losingTheClaim(db, answer);
    await queue.tick();
    expect(delivered).not.toContain("pa");
    const [first] = await rows();
    expect([first?.state, first?.attempts, first?.lockedAt, first?.lockedBy]).toEqual(["pending", 0, null, null]);
    await queue.tick();
    expect(delivered).toContain("pa");
  });

  it.each(LOST_ANSWERS)("hands back the row of a lane whose claim was stored when %s", async (_how, answer) => {
    const { db, queue, rows } = await make({ lanes: { pages: ["render"] } });
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => {
      runs++;
      return OK;
    });
    await queue.enqueue("x", { coalesceKey: "k" });
    losingTheClaim(db, answer);
    expect(await queue.tickLane("pages")).toBe(0);
    expect(runs).toBe(0);
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 0, lockedBy: null, coalesceKey: "render:k" }]);
  });

  it.each(LOST_ANSWERS)("hands back the row of a relay whose claim was stored when %s", async (_how, answer) => {
    const { db, queue, rows } = await make();
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => {
      runs++;
      return OK;
    });
    await queue.enqueue("x", { runId: "run-1", coalesceKey: "k" });
    losingTheClaim(db, answer);
    expect(await queue.relay("run-1")).toMatchObject({ status: "pending" });
    expect(runs).toBe(0);
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 0, lockedBy: null, coalesceKey: "p1:k" }]);
  });

  it("leaves a row alone that a relay claimed at the same time and is running, after its own claim failed", async () => {
    const db = createFakePersistence();
    let at = 1_000_000;
    const queue = await createEventsQueue(CONFIG, { db, logger: silentLogger, now: () => at });
    let runs = 0;
    let endRun = () => {};
    queue.setDelivery([{ event: "x", pipeline: "p1" }], () => {
      runs++;
      return new Promise((resolve) => {
        endRun = () => resolve(OK);
      });
    });
    await queue.enqueue("x", { runId: "run-1" });
    at += 60_000;
    const updateMany = db.updateMany.bind(db);
    let relayed: Promise<unknown> | undefined;
    vi.spyOn(db, "updateMany").mockImplementation(
      async <T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>) => {
        const fields: Record<string, unknown> = patch;
        if (relayed !== undefined || fields.state !== "running") return updateMany<T>(collection, filter, patch);
        relayed = queue.relay("run-1");
        await vi.waitFor(() => expect(runs).toBe(1));
        return err(failure("TRANSIENT", "connection lost"));
      },
    );
    await queue.tick();
    const second = queue.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toBe(1);
    endRun();
    await Promise.all([relayed, second]);
    expect(runs).toBe(1);
  });

  it("logs one line for a batch whose claims the store neither answers nor takes back", async () => {
    const db = createFakePersistence();
    const lines: Array<Record<string, unknown>> = [];
    const logger = {
      ...silentLogger,
      error: (message: string, data?: Record<string, unknown>) => lines.push({ message, ...data }),
    };
    const queue = await createEventsQueue(CONFIG, { db, logger });
    queue.setDelivery(entries, async () => OK);
    await queue.enqueue("a", {});
    await queue.enqueue("b", {});
    vi.spyOn(db, "updateMany").mockResolvedValue(err(failure("TRANSIENT", "disk full")));
    expect(await queue.tick()).toBe(0);
    expect(lines.filter((line) => String(line.message).includes("hand back"))).toMatchObject([
      {
        message:
          "events/queue: cannot hand back rows whose claim was not answered, a stored one waits for lockTtlSeconds",
        count: 2,
        error: "disk full",
        code: "TRANSIENT",
      },
    ]);
  });

  it("releases the rows it has not run when recording an outcome rejects", async () => {
    const { db, queue, delivered, rows } = await two();
    rejectingWrite(db, (_filter, patch) => patch.state === "done");
    await queue.tick();
    expect(delivered).toEqual(["pa"]);
    expect((await rows()).map((r) => [r.pipeline, r.state, r.lockedBy, r.coalesceKey])).toEqual([
      ["pa", "running", "test@host", null],
      ["pb", "pending", null, "pb:k"],
    ]);
  });

  it("releases the other rows when releasing one rejects", async () => {
    const { db, queue, rows } = await two();
    let claims = 0;
    const updateMany = db.updateMany.bind(db);
    vi.spyOn(db, "updateMany").mockImplementation(
      async <T extends Document>(collection: string, filter: Filter, patch: Partial<Omit<T, "id">>) => {
        const fields: Record<string, unknown> = patch;
        if (typeof fields.startedAt === "number") throw new Error("connection lost");
        if (fields.state === "pending" && ++claims === 1) throw new Error("connection lost");
        return updateMany<T>(collection, filter, patch);
      },
    );
    await queue.tick();
    expect((await rows()).map((r) => r.state)).toEqual(["running", "pending"]);
  });

  it("releases the row of a lane it has not run", async () => {
    const { db, queue, rows } = await make({ lanes: { pages: ["render"] } });
    queue.setDelivery([{ event: "x", pipeline: "render" }], async () => OK);
    await queue.enqueue("x", { coalesceKey: "k" });
    rejectingWrite(db, markingAsStarted);
    expect(await queue.tickLane("pages")).toBe(0);
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 0, lockedBy: null, coalesceKey: "render:k" }]);
  });

  it("releases the row of a relay it has not run", async () => {
    const { db, queue, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async () => OK);
    await queue.enqueue("x", { runId: "run-1", coalesceKey: "k" });
    rejectingWrite(db, markingAsStarted);
    expect(await queue.relay("run-1")).toMatchObject({ status: "pending" });
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 0, lockedBy: null, coalesceKey: "p1:k" }]);
  });
});
