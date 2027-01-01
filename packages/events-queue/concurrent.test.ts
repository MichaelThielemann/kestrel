import { describe, expect, it, vi } from "vitest";
import type { Document, Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err } from "@michaelthielemann/kestrel/result";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { createEventsQueue, QUEUE, QueueWriteError, type Config, type QueueRow } from "./impl.ts";
import { RUN_TIMED_OUT } from "./runTimeout.ts";

const CONFIG: Config = {
  pollMs: 5,
  batch: 2,
  maxAttempts: 3,
  backoffSeconds: [10],
  lockTtlSeconds: 60,
  retentionDays: 1,
  relayMs: 5000,
  relayPipelines: [],
  lanes: {},
  delayMs: {},
};
const OK: RunResult = { runId: "r", status: 200 };
const FAILED: RunResult = { runId: "r", status: 500 };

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

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("events/queue: retryDead crossing another requeue of the same row", () => {
  it("leaves the row alone once another requeue has taken it, so it does not run a second time", async () => {
    const { db, queue, rows } = await make({ maxAttempts: 1 });
    const other = await createEventsQueue(
      { ...CONFIG, maxAttempts: 1 },
      { db, logger: silentLogger, instanceId: "other@host" },
    );
    const run = gate();
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "p" }], async () => {
      if (++runs === 1) return FAILED;
      await run.opened;
      return OK;
    });
    await queue.enqueue("x", {});
    await queue.tick();
    const [dead] = await rows();

    const read = gate();
    const findOne = db.findOne.bind(db);
    vi.spyOn(db, "findOne").mockImplementationOnce(async <T extends Document>(collection: string, filter: Filter) => {
      const found = await findOne<T>(collection, filter);
      await read.opened;
      return found;
    });
    const late = other.retryDead(dead!.id);
    expect(expectOk(await queue.retryDead(dead!.id))).toEqual({ retried: 1, skipped: 0 });
    const ticking = queue.tick();
    await vi.waitFor(() => expect(runs).toBe(2));
    read.open();

    expect(expectOk(await late)).toEqual({ retried: 0, skipped: 0 });
    expect(await rows()).toMatchObject([{ state: "running" }]);
    run.open();
    await ticking;
  });
});

describe("events/queue: a run that fails after its row was given up", () => {
  it("leaves the older retrying row of the same coalesceKey to be delivered", async () => {
    const { clock, queue, rows } = await make();
    const second = gate();
    let runs = 0;
    queue.setDelivery([{ event: "x", pipeline: "p" }], async () => {
      if (++runs === 2) await second.opened;
      return FAILED;
    });
    await queue.enqueue("x", { n: 1, coalesceKey: "k" });
    await queue.tick();
    clock.t += 1;
    await queue.enqueue("x", { n: 2, coalesceKey: "k" });
    const ticking = queue.tick();
    await vi.waitFor(() => expect(runs).toBe(2));
    const [, newer] = await rows();
    expect(expectOk(await queue.abandon(newer!.id))).toEqual({ abandoned: 1 });
    second.open();
    await ticking;

    expect(await rows()).toMatchObject([
      { payload: { n: 1 }, state: "pending" },
      { payload: { n: 2 }, state: "dead" },
    ]);
  });
});

describe("events/queue: a run that ends after another process requeued its row", () => {
  it.each([
    ["fails", FAILED],
    ["succeeds", OK],
  ])("and then %s leaves the requeued row and the older one of its coalesceKey to be delivered", async (_, outcome) => {
    const config = { ...CONFIG, maxAttempts: 2 };
    const { db, clock, queue, rows } = await make(config);
    const other = await createEventsQueue(config, {
      db,
      logger: silentLogger,
      now: () => clock.t,
      instanceId: "other@host",
    });
    const olderRun = gate();
    const newerRun = gate();
    let newerRuns = 0;
    queue.setDelivery([{ event: "x", pipeline: "p" }], async () => {
      if (++newerRuns === 1) return FAILED;
      await newerRun.opened;
      return outcome;
    });
    other.setDelivery([{ event: "x", pipeline: "p" }], async () => {
      await olderRun.opened;
      return FAILED;
    });

    await queue.enqueue("x", { n: 1, coalesceKey: "k" });
    const olderTick = other.tick();
    await vi.waitFor(async () => expect(await rows()).toMatchObject([{ state: "running" }]));
    clock.t += 1;
    await queue.enqueue("x", { n: 2, coalesceKey: "k" });
    await queue.tick();
    clock.t += 10_000;
    const newerTick = queue.tick();
    await vi.waitFor(() => expect(newerRuns).toBe(2));
    olderRun.open();
    await olderTick;

    const [, newer] = await rows();
    expect(expectOk(await other.abandon(newer!.id))).toEqual({ abandoned: 1 });
    clock.t += 1;
    expect(expectOk(await other.retryDead(newer!.id))).toEqual({ retried: 1, skipped: 0 });
    newerRun.open();
    await newerTick;

    expect(await rows()).toMatchObject([
      { payload: { n: 1 }, state: "pending", attempts: 1 },
      { payload: { n: 2 }, state: "pending", attempts: 0, error: null },
    ]);
  });
});

describe("events/queue: a run that ends after its row was counted twice", () => {
  it("leaves the count of the later run as it is", async () => {
    const { db, clock, queue, rows } = await make();
    const boot = async (instanceId: string) =>
      createEventsQueue(CONFIG, { db, logger: silentLogger, now: () => clock.t, instanceId });
    const first = gate();
    let started = 0;
    queue.setDelivery([{ event: "x", pipeline: "p" }], async () => {
      started++;
      await first.opened;
      return FAILED;
    });
    const dying = await boot("dying@host");
    dying.setDelivery([{ event: "x", pipeline: "p" }], () => {
      started++;
      return new Promise<RunResult>(() => {});
    });
    const other = await boot("other@host");
    other.setDelivery([{ event: "x", pipeline: "p" }], async () => OK);

    await queue.enqueue("x", {});
    const ticking = queue.tick();
    await vi.waitFor(() => expect(started).toBe(1));
    clock.t += 60_000;
    await other.tick();
    clock.t += 10_000;
    void dying.tick();
    await vi.waitFor(() => expect(started).toBe(2));
    clock.t += 60_000;
    await other.tick();
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 2 }]);

    first.open();
    await ticking;

    expect(await rows()).toMatchObject([{ state: "pending", attempts: 2 }]);
  });
});

describe("events/queue: the process ends while a run past runTimeoutSeconds goes on", () => {
  const NEVER = () => new Promise<RunResult>(() => {});
  const SHORT = { ...CONFIG, runTimeoutSeconds: 0.02 };

  async function nextProcess(db: ReturnType<typeof createFakePersistence>) {
    await createEventsQueue({ ...CONFIG, exclusiveStore: true }, { db, logger: silentLogger, instanceId: "next@host" });
  }

  it("does not count the attempt a second time", async () => {
    const { db, queue, rows } = await make(SHORT);
    queue.setDelivery([{ event: "x", pipeline: "p" }], NEVER);
    await queue.enqueue("x", {});
    void queue.tick();
    await vi.waitFor(async () => expect(await rows()).toMatchObject([{ attempts: 1, error: RUN_TIMED_OUT }]));

    await nextProcess(db);
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 1 }]);
  });

  it("counts a later run of the same row that the process ends in", async () => {
    const { db, queue, rows } = await make();
    let started = 0;
    queue.setDelivery([{ event: "x", pipeline: "p" }], () => {
      started++;
      return NEVER();
    });
    await queue.enqueue("x", {});
    expectOk(await db.updateMany<QueueRow>(QUEUE, {}, { attempts: 1, error: RUN_TIMED_OUT }));
    void queue.tick();
    await vi.waitFor(() => expect(started).toBe(1));

    await nextProcess(db);
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 2 }]);
  });
});

describe("events/queue: a coalesceKey held by a row that does not wait", () => {
  const refused = () => err(failure("TRANSIENT", "the store is read-only"));

  async function heldByDoneRow() {
    const made = await make();
    made.queue.setDelivery([{ event: "x", pipeline: "p" }], async () => OK);
    await made.queue.enqueue("x", { n: 1, coalesceKey: "k" });
    expectOk(await made.db.updateMany<QueueRow>(QUEUE, {}, { state: "done" }));
    return made;
  }

  it("is freed and the event is stored", async () => {
    const { queue, rows } = await heldByDoneRow();
    await queue.enqueue("x", { n: 2, coalesceKey: "k" });
    expect(await rows()).toMatchObject([{ coalesceKey: null }, { payload: { n: 2 }, state: "pending" }]);
  });

  it("fails the enqueue when the key cannot be freed", async () => {
    const { db, queue } = await heldByDoneRow();
    vi.spyOn(db, "updateMany").mockResolvedValueOnce(refused());
    await expect(queue.enqueue("x", { n: 2, coalesceKey: "k" })).rejects.toBeInstanceOf(QueueWriteError);
  });

  it("fails the enqueue when the holder cannot be read", async () => {
    const { db, queue } = await heldByDoneRow();
    vi.spyOn(db, "findOne").mockResolvedValueOnce(refused());
    await expect(queue.enqueue("x", { n: 2, coalesceKey: "k" })).rejects.toBeInstanceOf(QueueWriteError);
  });

  it("stores the event when the waiting row it collided with has been claimed meanwhile", async () => {
    const { db, queue, rows } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p" }], async () => OK);
    vi.spyOn(db, "createOne").mockResolvedValueOnce(
      err(failure("CONFLICT", "coalesceKey is taken", { details: { field: "coalesceKey" } })),
    );
    await queue.enqueue("x", { n: 2, coalesceKey: "k" });
    expect(await rows()).toMatchObject([{ payload: { n: 2 }, state: "pending", coalesceKey: "p:k" }]);
  });

  async function unfanned() {
    const made = await make();
    expectOk(
      await made.db.createOne<QueueRow>(QUEUE, {
        name: "x",
        payload: { n: 1, coalesceKey: "k" },
        pipeline: "p",
        state: "done",
        attempts: 0,
        createdAt: 1,
        availableAt: 1,
        lockedAt: null,
        lockedBy: null,
        startedAt: null,
        finishedAt: 1,
        error: null,
        runId: null,
        coalesceKey: "p:k",
        originKey: "p:k",
        lane: "main",
      }),
    );
    await made.queue.enqueue("x", { n: 2, coalesceKey: "k" });
    made.queue.setDelivery([{ event: "x", pipeline: "p" }], async () => OK);
    return made;
  }

  it("is freed when a stored event is fanned out", async () => {
    const { queue, rows } = await unfanned();
    await queue.fanOutUnfanned();
    expect(await rows()).toMatchObject([
      { payload: { n: 1 }, coalesceKey: null },
      { payload: { n: 2 }, pipeline: "p", state: "pending" },
    ]);
  });

  it("keeps the stored event for the next tick when the key cannot be freed", async () => {
    const { db, queue, rows } = await unfanned();
    vi.spyOn(db, "updateMany").mockResolvedValueOnce(refused());
    await queue.fanOutUnfanned();
    expect(await rows()).toMatchObject([{ payload: { n: 1 } }, { payload: { n: 2 }, pipeline: null }]);
  });
});
