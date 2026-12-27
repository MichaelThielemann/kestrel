import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ContextInput } from "@michaelthielemann/kestrel/context";
import { customFailure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err } from "@michaelthielemann/kestrel/result";
import type { RunResult, Runner } from "@michaelthielemann/kestrel/runner";
import { legacyQueueFile } from "./__fixtures__/legacyQueue.ts";
import { createEventsQueue, QUEUE, type Config, type QueueRow } from "./impl.ts";

const CONFIG: Config = {
  pollMs: 5,
  batch: 5,
  maxAttempts: 2,
  backoffSeconds: [10],
  lockTtlSeconds: 60,
  retentionDays: 1,
  relayMs: 0,
  relayPipelines: "all",
  lanes: {},
  delayMs: {},
};
const OK: RunResult = { runId: "r", status: 200 };
const FULL: RunResult = {
  runId: "run-of-event",
  status: 503,
  error: "media: could not store the file",
  code: "TRANSIENT",
  retryable: false,
  step: "media.store",
  details: { reason: "storage-full", path: "/srv/files" },
};
const ORIGIN = { runId: "run-a", requestId: "req-7" };
const STORE_FULL = customFailure("TRANSIENT", 503, "store: could not write", {
  retryable: false,
  cause: new Error("disk full"),
  details: { reason: "storage-full" },
  hint: "free space on the volume",
});
const STORE_FULL_DATA = {
  error: "store: could not write",
  cause: "disk full",
  code: "TRANSIENT",
  reason: "storage-full",
  hint: "free space on the volume",
  stack: expect.stringContaining("disk full") as unknown,
};

async function make(run: Runner, overrides: Partial<Config> = {}) {
  const db = createFakePersistence();
  const clock = { t: 1_000_000 };
  const lines: Record<string, unknown>[] = [];
  const line = (message: string, data?: Record<string, unknown>) => void lines.push({ message, ...data });
  const queue = await createEventsQueue(
    { ...CONFIG, ...overrides },
    {
      db,
      logger: { ...silentLogger, info: line, warn: line, error: line },
      now: () => clock.t,
      instanceId: "test@host",
    },
  );
  queue.setDelivery([{ event: "x", pipeline: "p1" }], run);
  const row = async () => expectOk(await db.findMany<QueueRow>(QUEUE, {})).items[0]!;
  const die = async () => {
    await queue.tick();
    clock.t += 10_000;
    await queue.tick();
  };
  return { db, clock, lines, queue, row, die };
}

describe("events/queue: the request an event goes back to", () => {
  it("reaches the run of the event, also after a restart, and is absent for an event that names none", async () => {
    const inputs: ContextInput[] = [];
    const { db, clock, queue } = await make(async () => OK);
    await queue.enqueue("x", { id: "1", ...ORIGIN });
    await queue.enqueue("x", { id: "2", runId: "run-b" });
    const restarted = await createEventsQueue(CONFIG, {
      db,
      logger: silentLogger,
      now: () => clock.t,
      instanceId: "next@host",
    });
    restarted.setDelivery([{ event: "x", pipeline: "p1" }], async (_pipeline, input) => {
      inputs.push(input);
      return OK;
    });
    expect(await restarted.tick()).toBe(2);
    expect(inputs.map((input) => [input.payload?.id, input.parentRunId, input.requestId]).sort()).toEqual([
      ["1", "run-a", "req-7"],
      ["2", "run-b", undefined],
    ]);
    expect(inputs.some((input) => input.payload?.id === "2" && "requestId" in input)).toBe(false);
  });

  it("stands with the ids of the failed run on the lines of a retry and of a dead letter", async () => {
    const { lines, queue, row, die } = await make(async () => FULL);
    await queue.enqueue("x", ORIGIN);
    await die();
    const known = {
      id: (await row()).id,
      event: "x",
      pipeline: "p1",
      parentRunId: "run-a",
      requestId: "req-7",
      runId: "run-of-event",
      step: "media.store",
      error: "media: could not store the file",
      code: "TRANSIENT",
      reason: "storage-full",
    };
    expect(lines).toEqual([
      { message: "events/queue: handler failed, will retry", ...known, attempts: 1, retryInSeconds: 10 },
      { message: "events/queue: event moved to dead-letter", ...known, attempts: 2 },
    ]);
  });

  it("stands on the line of a refused run without the text of the refusal, which the dead letter keeps", async () => {
    const refused: RunResult = {
      runId: "run-of-event",
      status: 409,
      error: 'the name "s3cret" is taken',
      code: "CONFLICT",
      retryable: false,
      step: "content.create",
      details: { reason: "taken" },
    };
    const { lines, queue, row, die } = await make(async () => refused);
    await queue.enqueue("x", ORIGIN);
    await die();
    const known = {
      id: (await row()).id,
      event: "x",
      pipeline: "p1",
      parentRunId: "run-a",
      requestId: "req-7",
      runId: "run-of-event",
      step: "content.create",
      code: "CONFLICT",
      reason: "taken",
    };
    expect(lines).toEqual([
      { message: "events/queue: handler failed, will retry", ...known, attempts: 1, retryInSeconds: 10 },
      { message: "events/queue: event moved to dead-letter", ...known, attempts: 2 },
    ]);
    expect(expectOk(await queue.listDead(10)).items[0]?.error).toBe('the name "s3cret" is taken');
  });

  it("stands on the line about a row the store refuses to change, with the cause", async () => {
    const { db, lines, queue, row } = await make(async () => OK);
    await queue.enqueue("x", ORIGIN);
    const id = (await row()).id;
    const update = db.updateMany.bind(db);
    db.updateMany = async (collection, filter, patch) =>
      "startedAt" in patch && patch.startedAt !== null ? err(STORE_FULL) : update(collection, filter, patch);
    await queue.tick();
    expect(lines).toEqual([
      {
        message:
          "events/queue: cannot mark a claimed row as started, it is not run and goes back to pending once its lock expires",
        id,
        event: "x",
        pipeline: "p1",
        parentRunId: "run-a",
        requestId: "req-7",
        ...STORE_FULL_DATA,
      },
    ]);
  });

  it("stands on the line of a relay that could not load its rows", async () => {
    const { db, lines, queue } = await make(async () => OK, { relayMs: 5000 });
    await queue.enqueue("x", ORIGIN);
    db.findMany = async () => err(STORE_FULL);
    expect(await queue.relay("run-a", "req-7")).toMatchObject({ status: "pending" });
    expect(lines).toEqual([{ message: "events/queue: relay could not load its rows", ...ORIGIN, ...STORE_FULL_DATA }]);
  });

  it("names what a failed tick was doing, with the cause", async () => {
    const { db, lines, queue } = await make(async () => OK, { lanes: { pages: ["render"] } });
    const find = db.findMany.bind(db);
    db.findMany = boundaryCast<Persistence["findMany"]>(
      (...[collection, filter, options]: Parameters<Persistence["findMany"]>) =>
        "lockedAt" in filter ? Promise.resolve(err(STORE_FULL)) : find(collection, filter, options),
      "host",
    );
    await queue.tick();
    await queue.tickLane("pages");
    const { error, code, ...cause } = STORE_FULL_DATA;
    expect(code).toBe("TRANSIENT");
    const known = {
      error: "events/queue: cannot list the running rows whose lock has expired",
      ...cause,
      cause: `${error}: disk full`,
      stack: expect.any(String) as unknown,
    };
    expect(lines).toEqual([
      { message: "events/queue: worker tick failed", ...known },
      { message: "events/queue: lane tick failed", lane: "pages", ...known },
    ]);
  });
});

describe("events/queue: what a dead letter keeps", () => {
  it("names the last run, its step, code and reason and the request, and no other detail", async () => {
    const { queue, row, die } = await make(async () => FULL);
    await queue.enqueue("x", ORIGIN);
    await die();
    const [entry] = expectOk(await queue.listDead(10)).items;
    expect(entry).toMatchObject({
      error: "media: could not store the file",
      reason: "failed",
      runId: "run-a",
      requestId: "req-7",
    });
    expect(entry?.failure).toEqual({
      runId: "run-of-event",
      step: "media.store",
      code: "TRANSIENT",
      reason: "storage-full",
    });
    expect(Object.keys((await row()).failure ?? {}).sort()).toEqual(["at", "code", "reason", "runId", "step"]);
    expect(JSON.stringify(await row())).not.toContain("/srv/files");
  });

  it.each([
    [
      "a sentence as the reason",
      { reason: "the volume of the media folder is full" },
      "TRANSIENT",
      { code: "TRANSIENT" },
    ],
    ["a reason of any length", { reason: "x".repeat(10_000) }, "TRANSIENT", { code: "TRANSIENT" }],
    [
      "a code that is none",
      { reason: "storage-full" },
      `refused for ${"x".repeat(10_000)}`,
      { reason: "storage-full" },
    ],
  ])("leaves out %s", async (_what, details, code, kept) => {
    const { queue, die } = await make(async () => ({ ...FULL, code, details }));
    await queue.enqueue("x", ORIGIN);
    await die();
    expect(expectOk(await queue.listDead(10)).items[0]?.failure).toEqual({
      runId: "run-of-event",
      step: "media.store",
      ...kept,
    });
  });

  it("has no failure for a row that was retried and then given up by an administrator", async () => {
    const { queue, row, die } = await make(async () => FULL);
    await queue.enqueue("x", ORIGIN);
    await die();
    const { id } = await row();
    expectOk(await queue.retryDead(id));
    expect((await row()).failure).toBeNull();
    expectOk(await queue.abandon(id));
    const [entry] = expectOk(await queue.listDead(10)).items;
    expect(entry).toMatchObject({ reason: "abandoned", requestId: "req-7" });
    expect("failure" in entry!).toBe(false);
  });
});

describe("events/queue beside a release that does not know the request id", () => {
  let file: string | undefined;

  afterEach(() => {
    if (file) rmSync(file, { force: true });
    file = undefined;
  });

  const BEFORE = {
    name: "string",
    payload: "json",
    pipeline: "string",
    state: "string",
    attempts: "number",
    createdAt: "number",
    availableAt: "number",
    lockedAt: "number",
    lockedBy: "string",
    startedAt: "number",
    finishedAt: "number",
    error: "string",
    runId: "string",
    coalesceKey: { type: "string", unique: true },
    originKey: "string",
    lane: "string",
  } as const;
  const stored = {
    name: "x",
    pipeline: "p1",
    attempts: 0,
    createdAt: 1,
    availableAt: 1,
    lockedAt: null,
    lockedBy: null,
    startedAt: null,
    finishedAt: null,
    error: null,
    runId: "run-old",
    coalesceKey: null,
    originKey: null,
    lane: "main",
  };

  it("runs its rows, lists its dead letters, and leaves it a table it can go on using", async () => {
    file = legacyQueueFile();
    const old = createPersistenceSqlite({ file });
    expectOk(await old.ensureCollection(QUEUE, BEFORE));
    expectOk(await old.createOne(QUEUE, { ...stored, payload: { id: "1", runId: "run-old" }, state: "pending" }));
    expectOk(
      await old.createOne(QUEUE, {
        ...stored,
        payload: { id: "2" },
        state: "dead",
        attempts: 5,
        finishedAt: 7,
        error: "boom",
      }),
    );

    const db = createPersistenceSqlite({ file });
    const inputs: ContextInput[] = [];
    const queue = await createEventsQueue(
      { ...CONFIG, maxAttempts: 1 },
      { db, logger: silentLogger, now: () => 1_000_000 },
    );
    queue.setDelivery([{ event: "x", pipeline: "p1" }], async (_pipeline, input) => {
      inputs.push(input);
      return input.payload?.id === "3" ? FULL : OK;
    });
    expect(await queue.tick()).toBe(1);
    expect(inputs).toMatchObject([{ parentRunId: "run-old", payload: { id: "1" } }]);
    const [listed] = expectOk(await queue.listDead(10)).items;
    expect(listed).toMatchObject({ error: "boom", reason: "failed" });
    expect("failure" in listed! || "requestId" in listed!).toBe(false);

    await queue.enqueue("x", { id: "3", ...ORIGIN });
    await queue.tick();
    const failed = expectOk(await old.findOne<QueueRow>(QUEUE, { finishedAt: 1_000_000, state: "dead" }))!;
    expect(failed).toMatchObject({ error: "media: could not store the file", payload: { requestId: "req-7" } });
    expect(expectOk(await queue.listDead(10)).items.find((entry) => entry.id === failed.id)?.failure).toMatchObject({
      runId: "run-of-event",
    });

    expectOk(await old.ensureCollection(QUEUE, BEFORE));
    expectOk(await old.createOne(QUEUE, { ...stored, payload: { id: "4" }, state: "pending" }));
    expectOk(await old.updateOne<QueueRow>(QUEUE, failed.id, { finishedAt: 2_000_000, error: "another cause" }));
    const again = expectOk(await queue.listDead(10)).items.find((entry) => entry.id === failed.id)!;
    expect(again.error).toBe("another cause");
    expect("failure" in again).toBe(false);
    db.close();
    old.close();
  });
});
