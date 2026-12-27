import { describe, expect, it } from "vitest";
import { createEntryRuns } from "@michaelthielemann/kestrel-contracts/helpers/jobs.entries";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createLifecycle } from "./lifecycle.ts";
import { ENTRIES, ENTRIES_SCHEMA, JOBS, JOBS_SCHEMA, type EntryRow, type JobRow } from "./store.ts";

const JOB: JobRow = {
  id: "job",
  userId: "ada",
  startKey: "ada:key",
  slot: "ada:0",
  digest: "digest",
  pipeline: "bulkPublishPage",
  action: "publish",
  collection: "pages",
  total: 1,
  body: {},
  query: {},
  phase: "cancelling",
  generation: 0,
  stop: null,
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
  expiresAt: null,
};
const ENTRY: EntryRow = {
  id: "job:0",
  jobId: "job",
  position: 0,
  targetId: "page",
  version: 1,
  state: "scheduled",
  generation: 1,
  attempts: 0,
  runId: null,
  started: false,
  written: false,
  deferredAt: null,
  retryable: false,
  failure: null,
  documentId: null,
  follow: null,
  corrected: null,
};

describe("a cancelled job", () => {
  it("does not end while a run that read it before the cancel could still take an entry", async () => {
    const db = createFakePersistence();
    expectOk(await db.ensureCollection(JOBS, JOBS_SCHEMA));
    expectOk(await db.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
    expectOk(await db.createOne(JOBS, JOB));
    expectOk(await db.createOne(ENTRIES, ENTRY));
    const claims: boolean[] = [];
    const count = db.count.bind(db);
    db.count = async (collection, filter) => {
      const counted = await count(collection, filter);
      if (filter?.state === "running")
        claims.push(expectOk(await createEntryRuns<EntryRow>(db, ENTRIES).claim(ENTRY, ENTRY, "late")));
      return counted;
    };
    const lifecycle = createLifecycle(
      { retentionDays: 7 },
      { db, events: { emit: async () => undefined, on: () => () => undefined }, now: () => 2 },
    );
    expect(expectOk(await lifecycle.closeCancelled(JOB))).toBe(true);
    expect(claims).toEqual([false]);
    expect(expectOk(await db.findOne<JobRow>(JOBS, { id: "job" }))?.phase).toBe("cancelled");
    expect(expectOk(await db.findOne<EntryRow>(ENTRIES, { id: "job:0" }))).toMatchObject({
      state: "pending",
      runId: null,
    });
  });
});
