import { describe, expect, it } from "vitest";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { configSchema } from "./config.ts";
import { createTransferDefault } from "./impl.ts";

const ENTRY_LINE =
  "transfer/default: recording the end of an entry's run failed; transfer.advance retries the entry after stuckAfterSeconds";
const CHUNK_LINE =
  "transfer/default: recording the end of an export chunk failed; transfer.advance retries it after stuckAfterSeconds";
const JOBS_LINE = "transfer/default: advancing the jobs failed; the next transfer.advance tries again";
const EXPORTS_LINE = "transfer/default: advancing the exports failed; the next transfer.advance tries again";

describe("a store that throws instead of answering", () => {
  it("leaves the lines of the recording and of the advance, and rejects nothing", async () => {
    const lines: { message: string; data: Record<string, unknown> | undefined }[] = [];
    const logger: Logger = { ...silentLogger, error: (message, data) => void lines.push({ message, data }) };
    const db = createFakePersistence();
    const transfer = await createTransferDefault(
      configSchema.parse({ exports: [{ pipeline: "exportUsers", read: "listUsers", area: "users" }] }),
      { db, blobs: createFakeBlobstore(), events: { emit: async () => {}, on: () => () => {} }, logger },
    );
    const full = () => Promise.reject(new Error("database or disk is full"));
    Object.assign(db, { findOne: full, findMany: full });

    const ended = (name: string): RunEndEvent => ({
      runId: "run-1",
      requestId: "req-7",
      pipeline: "p",
      trigger: { kind: "event", name },
      at: 1,
      ms: 1,
      status: 503,
      outcome: "fail",
      code: "TRANSIENT",
    });
    transfer.scheduler.runEnded(ended("transfer.importPage.scheduled"));
    transfer.exporter.runEnded(ended("transfer.exportUsers.scheduled"));
    await expect.poll(() => lines.length).toBe(4);
    await Promise.all([transfer.scheduler.idle(), transfer.exporter.idle()]);

    const thrown = { error: "database or disk is full", stack: expect.any(String) as unknown };
    const recorded = { runId: "run-1", requestId: "req-7", ...thrown };
    expect(new Map(lines.map(({ message, data }) => [message, data]))).toEqual(
      new Map([
        [ENTRY_LINE, recorded],
        [CHUNK_LINE, recorded],
        [JOBS_LINE, thrown],
        [EXPORTS_LINE, thrown],
      ]),
    );
  });
});
