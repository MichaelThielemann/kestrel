import { describe, expect, it } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import {
  describeFindings,
  walkFailures,
  type FailureWalk,
} from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { StoreFaults } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { Runner } from "@michaelthielemann/kestrel/runner";
import { createEventsQueue, QUEUE, type EventsQueue, type QueueRow } from "./impl.ts";

const ATTEMPTS = 2;
const PIPELINES = ["write", "index"];
const ENTRIES = PIPELINES.map((pipeline) => ({ event: "changed", pipeline }));

async function queueing(faults: StoreFaults, deliver = true) {
  const store = createFakePersistence();
  const clock = { t: 1_000_000 };
  const listener = { healthy: true, delivered: new Set<string>() };
  const run: Runner = async (pipeline) => {
    if (!listener.healthy) return { runId: "r", status: 500, error: "broken", code: "INTERNAL" };
    listener.delivered.add(pipeline);
    return { runId: "r", status: 200 };
  };
  const start = async (db: Persistence, instanceId: string, deliver = true): Promise<EventsQueue> => {
    const queue = await createEventsQueue(
      {
        pollMs: 5,
        batch: 10,
        maxAttempts: ATTEMPTS,
        backoffSeconds: [10],
        lockTtlSeconds: 60,
        retentionDays: 1,
        relayMs: 5000,
        relayPipelines: "all",
        lanes: {},
        delayMs: {},
      },
      { db, logger: silentLogger, now: () => clock.t, instanceId },
    );
    if (deliver) queue.setDelivery(ENTRIES, run);
    return queue;
  };
  const queue = await start(faults.persistence(store), "one@host", deliver);
  const rows = async (): Promise<QueueRow[]> => expectOk(await store.findMany<QueueRow>(QUEUE, {})).items;
  const tick = async (on: EventsQueue): Promise<void> => {
    await on.tick();
    clock.t += 61_000;
  };
  return { listener, queue, rows, run, store, tick, next: () => start(store, "two@host") };
}

type Queueing = Awaited<ReturnType<typeof queueing>>;

async function deliverAll({ listener, queue, rows, tick, next }: Queueing, { dead }: { dead: boolean }) {
  listener.healthy = true;
  const running = dead ? await next() : queue;
  for (let pass = 0; pass <= ATTEMPTS; pass++) await tick(running);
  if ((await rows()).some(({ state }) => state === "dead")) {
    expectOk(await running.retryDead("all"));
    await tick(running);
  }
}

const walkQueue = async (walk: Pick<FailureWalk<Queueing>, "operation"> & Partial<FailureWalk<Queueing>>) => {
  const { calls, findings } = await walkFailures<Queueing>({
    setUp: queueing,
    repair: deliverAll,
    problems: async ({ rows, listener }) => {
      const states = (await rows()).map(({ state }) => state);
      const open = states.filter((state) => state !== "done").map((state) => `a row is left ${state}`);
      const missed = PIPELINES.filter((pipeline) => !listener.delivered.has(pipeline));
      return [...open, ...missed.map((pipeline) => `the event never reached ${pipeline}`)];
    },
    ...walk,
  });
  return { calls: calls.length, findings: describeFindings(findings) };
};

describe("events/queue: each call to the store fails once", () => {
  it("an event is delivered when its listener fails until the row is dead, and the row is requeued", async () => {
    const walked = await walkQueue({
      setUp: async (faults) => {
        const made = await queueing(faults);
        made.listener.healthy = false;
        await made.queue.enqueue("changed", { id: "a" });
        return made;
      },
      operation: async ({ listener, queue, rows, tick }) => {
        for (let pass = 0; pass <= ATTEMPTS; pass++) await tick(queue);
        const retried = await queue.retryDead("all");
        listener.healthy = true;
        await tick(queue);
        return { ok: retried.ok && (await rows()).every(({ state }) => state === "done") };
      },
    });
    expect(walked.findings).toEqual([]);
    expect(walked.calls).toBeGreaterThan(10);
  });

  it("an event is delivered when the run that emitted it relays it", async () => {
    const walked = await walkQueue({
      setUp: async (faults) => {
        const made = await queueing(faults);
        await made.queue.enqueue("changed", { id: "a", runId: "r" });
        return made;
      },
      operation: async ({ queue, rows }) => {
        const { status } = await queue.relay("r");
        return { ok: status === "done" && (await rows()).every(({ state }) => state === "done") };
      },
    });
    expect(walked.findings).toEqual([]);
  });

  it("an event emitted before the listeners were known reaches each of them", async () => {
    const walked = await walkQueue({
      setUp: async (faults) => {
        const made = await queueing(faults, false);
        await made.queue.enqueue("changed", { id: "a" });
        made.queue.setDelivery(ENTRIES, made.run);
        return made;
      },
      operation: async ({ queue, rows, tick }) => {
        await tick(queue);
        return { ok: (await rows()).every(({ state }) => state === "done") };
      },
    });
    expect(walked.findings).toEqual([]);
  });

  describe("an accepted event", () => {
    const walkEnqueue = (keyHeldByDoneRow: boolean) =>
      walkQueue({
        throws: "reported",
        setUp: async (faults) => {
          const made = await queueing(faults);
          if (!keyHeldByDoneRow) return made;
          await made.queue.enqueue("changed", { id: "earlier", coalesceKey: "a" });
          expectOk(await made.store.updateMany(QUEUE, {}, { state: "done" }));
          return made;
        },
        operation: async ({ queue }) => {
          await queue.enqueue("changed", { id: "a", coalesceKey: "a" });
          return { ok: true };
        },
        repair: async ({ queue, next }, { dead }) => {
          await (dead ? await next() : queue).enqueue("changed", { id: "a", coalesceKey: "a" });
        },
        problems: async ({ rows }) => {
          const stored = (await rows()).filter(({ payload }) => payload.id === "a").map(({ pipeline }) => pipeline);
          return PIPELINES.filter((pipeline) => !stored.includes(pipeline)).map((pipeline) => `no row for ${pipeline}`);
        },
      });

    it("is stored for each listener", async () => {
      expect((await walkEnqueue(false)).findings).toEqual([]);
    });

    describe("when a delivered row still holds its coalesceKey", () => {
      const isMissing = (finding: string) =>
        finding.endsWith("(right after it reported success)") && finding.includes(": no row for ");

      it("is stored for each listener once it is sent again", async () => {
        expect((await walkEnqueue(true)).findings.filter((finding) => !isMissing(finding))).toEqual([]);
      });

      it.fails("is stored for each listener when it was accepted", async () => {
        expect((await walkEnqueue(true)).findings.filter(isMissing)).toEqual([]);
      });
    });
  });
});
