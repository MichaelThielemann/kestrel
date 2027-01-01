import { describe, expect, it, vi } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { createEventsQueue, QUEUE, type Config, type QueueRow } from "./impl.ts";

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
const never = () => new Promise<RunResult>(() => {});

async function make(overrides: Partial<Config> = {}) {
  const db = createFakePersistence();
  const clock = { t: 1_000_000 };
  const lines: Array<Record<string, unknown>> = [];
  const logger = {
    ...silentLogger,
    error: (message: string, data?: Record<string, unknown>) => lines.push({ message, ...data }),
  };
  const queue = await createEventsQueue(
    { ...CONFIG, ...overrides },
    { db, logger, now: () => clock.t, instanceId: "test@host" },
  );
  const rows = async () => expectOk(await db.findMany<QueueRow>(QUEUE, {}, { sort: { createdAt: "asc" } })).items;
  return { db, clock, queue, lines, rows };
}

async function twoDue(run: (pipeline: string) => Promise<RunResult>) {
  const made = await make();
  const delivered: string[] = [];
  made.queue.setDelivery(
    [
      { event: "a", pipeline: "pa" },
      { event: "b", pipeline: "pb" },
    ],
    (pipeline) => {
      delivered.push(pipeline);
      return run(pipeline);
    },
  );
  await made.queue.enqueue("a", {});
  made.clock.t += 1;
  await made.queue.enqueue("b", { coalesceKey: "k" });
  return { ...made, delivered };
}

const LEFT_BEHIND = {
  message: "events/queue: a run was still going when the shutdown deadline ran out and is left behind",
  reason: "run-unfinished-at-shutdown",
  runningMs: 1234,
  hint: expect.stringMatching(/failed attempt.*\bdead\b.*a timeout.*shutdownTimeoutMs.*split the pipeline/) as unknown,
};

describe("events/queue: stopWorker with a timeout", () => {
  it("leaves a run behind that does not end, names it and hands back the rows it has not started", async () => {
    const { clock, queue, delivered, lines, rows } = await twoDue(never);
    void queue.tick();
    await vi.waitFor(() => expect(delivered).toEqual(["pa"]));
    clock.t += 1234;
    queue.quiesce();
    await queue.stopWorker(20);
    const [a, b] = await rows();
    expect(lines).toMatchObject([{ ...LEFT_BEHIND, id: a?.id, event: "a", pipeline: "pa", lane: "main" }]);
    expect([a?.state, a?.lockedBy, typeof a?.startedAt]).toEqual(["running", "test@host", "number"]);
    expect([b?.state, b?.lockedBy, b?.lockedAt, b?.coalesceKey]).toEqual(["pending", null, null, "pb:k"]);
  });

  it("leaves the run of a lane behind the same way", async () => {
    const { clock, queue, lines, rows } = await make({ lanes: { pages: ["render"] } });
    let started = 0;
    queue.setDelivery([{ event: "x", pipeline: "render" }], () => {
      started++;
      return never();
    });
    await queue.enqueue("x", {});
    void queue.tickLane("pages");
    await vi.waitFor(() => expect(started).toBe(1));
    clock.t += 1234;
    queue.quiesce();
    await queue.stopWorker(20);
    expect(lines).toMatchObject([{ ...LEFT_BEHIND, pipeline: "render", lane: "pages" }]);
    expect(await rows()).toMatchObject([{ state: "running" }]);
  });

  it("waits for a run that ends within the timeout and logs nothing", async () => {
    const { queue, delivered, lines, rows } = await twoDue(
      () => new Promise((resolve) => setTimeout(() => resolve(OK), 50)),
    );
    void queue.tick();
    await vi.waitFor(() => expect(delivered).toEqual(["pa"]));
    queue.quiesce();
    await queue.stopWorker(5_000);
    expect(lines).toEqual([]);
    expect(await rows()).toMatchObject([{ state: "done" }, { state: "pending", lockedBy: null }]);
  });

  it("leaves a worker behind whose store does not answer, with one line that says so", async () => {
    const { db, queue, lines } = await make();
    queue.setDelivery([{ event: "x", pipeline: "p" }], async () => OK);
    vi.spyOn(db, "findMany").mockReturnValue(new Promise(() => {}));
    void queue.tick();
    queue.quiesce();
    await queue.stopWorker(20);
    expect(lines).toMatchObject([{ reason: "worker-unfinished-at-shutdown", hint: expect.any(String) as unknown }]);
  });
});
