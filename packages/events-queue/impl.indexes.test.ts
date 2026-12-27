import { afterEach, describe, expect, it } from "vitest";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { createEventsQueue, QUEUE, type Config, type QueueRow } from "./impl.ts";

const CONFIG: Config = {
  pollMs: 5,
  batch: 2,
  maxAttempts: 3,
  backoffSeconds: [10, 100],
  lockTtlSeconds: 60,
  retentionDays: 1,
  relayMs: 5000,
  relayPipelines: "all",
  lanes: { pages: ["render"] },
  delayMs: {},
};
const OK: RunResult = { runId: "r", status: 200 };
const AT = 1_000_000;
const CLAIM_INDEX = declaredIndexName(QUEUE, ["state", "lane", "availableAt"]);
const FAN_OUT_INDEX = declaredIndexName(QUEUE, ["pipeline", "state"]);

let probe: PlanProbe;
afterEach(() => probe.stop());

async function filledQueue() {
  probe = probePlans();
  const queue = await createEventsQueue(CONFIG, {
    db: probe.db,
    logger: silentLogger,
    now: () => AT,
    instanceId: "test@host",
  });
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
    createdAt: AT,
    availableAt: AT,
    lockedAt: null,
    lockedBy: null,
    finishedAt: null,
    error: null,
    coalesceKey: null,
  };
  expectOk(await probe.db.createOne<QueueRow>(QUEUE, { ...base, pipeline: null, lane: "main" }));
  expectOk(await probe.db.createOne<QueueRow>(QUEUE, { ...base, pipeline: "p1", lane: "main" }));
  expectOk(await probe.db.createOne<QueueRow>(QUEUE, { ...base, pipeline: "render", lane: "pages" }));
  probe.reset();
  return queue;
}

describe("events/queue indexes", () => {
  it("claims the main lane through the state, lane and availability index", async () => {
    const queue = await filledQueue();
    await queue.tick();
    for (const statement of probe.serving(QUEUE, '"availableAt" <=', '"lane" = ?', '"pipeline" IS NOT NULL'))
      expect(statement.indexes).toContain(CLAIM_INDEX);
  });

  it("claims a named lane through the same index", async () => {
    const queue = await filledQueue();
    await queue.tickLane("pages");
    for (const statement of probe.serving(QUEUE, '"availableAt" <=', '"lane" = ?'))
      expect(statement.indexes).toContain(CLAIM_INDEX);
  });

  it("fans out the unrouted rows through the pipeline and state index", async () => {
    const queue = await filledQueue();
    await queue.tick();
    for (const statement of probe.serving(QUEUE, '"pipeline" IS NULL', '"state" IN'))
      expect(statement.indexes).toContain(FAN_OUT_INDEX);
  });
});
