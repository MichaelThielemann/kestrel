import { describe, expect, it } from "vitest";
import type { StorageReason } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { isErr } from "@michaelthielemann/kestrel/result";
import type { Runner } from "@michaelthielemann/kestrel/runner";
import { createEventsQueue, QUEUE, type QueueRow } from "./impl.ts";

const CAUSES: Array<[name: string, cause: Error, reason: StorageReason]> = [
  ["no write permission", Object.assign(new Error("permission denied"), { code: "EACCES" }), "storage-access-denied"],
  ["a full disk", Object.assign(new Error("no space left on device"), { code: "ENOSPC" }), "storage-full"],
  [
    "S3 AccessDenied",
    Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
    "storage-access-denied",
  ],
];

async function setUp(maxAttempts: number) {
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  const clock = { t: 1_000_000 };
  const queue = await createEventsQueue(
    {
      pollMs: 5,
      batch: 10,
      maxAttempts,
      backoffSeconds: [10],
      lockTtlSeconds: 60,
      retentionDays: 1,
      relayMs: 5000,
      relayPipelines: "all",
      lanes: {},
      delayMs: {},
    },
    { db, logger: silentLogger, now: () => clock.t, instanceId: "test@host" },
  );
  const answers: unknown[] = [];
  const run: Runner = async (_pipeline, input) => {
    const put = await blobs.put(`out/${String(input.payload?.id)}`, new Uint8Array([1]));
    if (!isErr(put)) return { runId: "r", status: 200 };
    const { status, message, code, retryable, details } = put.error;
    answers.push({ code, retryable, details });
    return { runId: "r", status, error: message, code, retryable, ...(details === undefined ? {} : { details }) };
  };
  queue.setDelivery([{ event: "changed", pipeline: "write" }], run);
  const ids = ["a", "b", "c"];
  for (const id of ids) await queue.enqueue("changed", { id });
  const pass = async (): Promise<void> => {
    await queue.tick();
    clock.t += 10_000;
  };
  const rows = async (): Promise<QueueRow[]> =>
    expectOk(await db.findMany<QueueRow>(QUEUE, {}, { sort: { id: "asc" } })).items;
  const written = async (): Promise<number> => expectOk(await blobs.list("out/")).length;
  return { queue, blobs, ids, answers, pass, rows, written };
}

describe("events whose pipeline meets a store that refuses", () => {
  it.each(CAUSES)(
    "are repeated after %s although the failure is not retryable, and run by themselves once it is fixed in time",
    async (_name, cause, reason) => {
      const q = await setUp(3);
      q.blobs.failWith(cause);
      await q.pass();
      await q.pass();
      expect(q.answers).toHaveLength(6);
      expect(q.answers).toContainEqual({ code: "TRANSIENT", retryable: false, details: { reason } });
      expect(await q.rows()).toMatchObject(q.ids.map(() => ({ state: "pending", attempts: 2 })));
      q.blobs.recover();
      await q.pass();
      expect(await q.rows()).toMatchObject(q.ids.map(() => ({ state: "done", error: null })));
      expect(await q.written()).toBe(3);
    },
  );

  it.each(CAUSES)(
    "are all run by one retry of the dead ones when %s lasted longer than their attempts",
    async (_name, cause) => {
      const q = await setUp(2);
      q.blobs.failWith(cause);
      for (let pass = 0; pass < 3; pass++) await q.pass();
      expect(await q.rows()).toMatchObject(q.ids.map(() => ({ state: "dead", attempts: 2 })));
      q.blobs.recover();
      expect(expectOk(await q.queue.retryDead("all"))).toEqual({ retried: 3, skipped: 0 });
      await q.pass();
      expect(await q.rows()).toMatchObject(q.ids.map(() => ({ state: "done" })));
      expect(await q.written()).toBe(3);
    },
  );
});
