import { describe, expect, it, vi } from "vitest";
import type { Document, Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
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
