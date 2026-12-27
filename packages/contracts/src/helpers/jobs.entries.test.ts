import { beforeEach, describe, expect, it } from "vitest";
import { createFakePersistence } from "../testing/fakePersistence.ts";
import { expectOk } from "../testing/result.ts";
import { createEntryRuns, isSuperseded, type EntryRuns, type EntryState, type ReleaseOptions } from "./jobs.entries.ts";

const ENTRIES = "entries";

interface Row extends EntryState {
  jobId: string;
  updatedAt: number;
}

describe("the runs of an entry", () => {
  let db: ReturnType<typeof createFakePersistence>;
  let runs: EntryRuns<Row>;
  let clock: number;

  beforeEach(async () => {
    clock = 1000;
    db = createFakePersistence();
    expectOk(
      await db.ensureCollection(ENTRIES, {
        jobId: "string",
        state: "string",
        generation: "number",
        attempts: "number",
        runId: "string",
        updatedAt: "number",
      }),
    );
    runs = createEntryRuns<Row>(db, ENTRIES, () => ({ updatedAt: clock }));
  });

  const entry = async (more: Partial<Row> = {}): Promise<Row> =>
    expectOk(
      await db.createOne<Row>(ENTRIES, {
        jobId: "job",
        state: "pending",
        generation: 0,
        attempts: 0,
        runId: null,
        updatedAt: 1,
        ...more,
      }),
    );
  const stored = async (row: Row): Promise<Row> => {
    const found = expectOk(await db.findOne<Row>(ENTRIES, { id: row.id }));
    if (found === null) throw new Error("the entry is gone");
    return found;
  };

  it("raise it once, for the one of two that read it alike", async () => {
    const row = await entry();
    expect(expectOk(await runs.raise(row))).toBe(1);
    expect(expectOk(await runs.raise(row))).toBeNull();
    expect(await stored(row)).toMatchObject({ state: "scheduled", generation: 1, updatedAt: 1000 });
  });

  it("claim it for one run, which alone writes its end", async () => {
    const row = await entry({ state: "scheduled", generation: 1 });
    expect(expectOk(await runs.claim(row, { generation: 1 }, "a"))).toBe(true);
    expect(expectOk(await runs.claim(row, { generation: 1 }, "b"))).toBe(false);
    expect(expectOk(await runs.heldBy("b"))).toBeNull();
    const held = expectOk(await runs.heldBy("a"));
    expect(held).toMatchObject({ id: row.id, attempts: 1 });
    expect(expectOk(await runs.end(row, "b", { state: "settled" }))).toBe(false);
    expect(expectOk(await runs.end(row, "a", { state: "settled" }))).toBe(true);
    expect(expectOk(await runs.end(row, "a", { state: "pending" }))).toBe(false);
    expect((await stored(row)).state).toBe("settled");
  });

  it("claim it for no event of an earlier run, also when the caller did not ask whether the event is superseded", async () => {
    const row = await entry({ state: "scheduled", generation: 2 });
    expect(expectOk(await runs.claim(row, { generation: 1 }, "a"))).toBe(false);
    expect(await stored(row)).toMatchObject({ state: "scheduled", attempts: 0, runId: null });
    expect(expectOk(await runs.claim(row, { generation: 2 }, "b"))).toBe(true);
  });

  const putBack = (row: Row) => ({ state: "pending", generation: row.generation + 1, runId: null });
  const release = (more: Partial<ReleaseOptions<Row>> = {}) =>
    runs.release({
      filter: { jobId: "job", updatedAt: { lt: clock - 100 } },
      maxAttempts: 3,
      limit: 10,
      whenRetrying: "givenUp",
      putBack,
      givenUp: () => ({ state: "settled" }),
      ...more,
    });

  it("put a lost one back, and give one up that is spent or whose event does not come again", async () => {
    const lost = await entry({ state: "running", attempts: 1, runId: "a" });
    const unheard = await entry({ state: "scheduled", attempts: 3 });
    const spent = await entry({ state: "running", attempts: 3, runId: "b" });
    const refused = await entry({ state: "retrying", attempts: 1 });
    const fresh = await entry({ state: "running", attempts: 1, updatedAt: 950 });
    const foreign = await entry({ state: "running", attempts: 3, jobId: "other" });
    expectOk(await release());
    const states = async () =>
      Promise.all([lost, unheard, spent, refused, fresh, foreign].map(async (row) => (await stored(row)).state));
    expect(await states()).toEqual(["pending", "pending", "settled", "settled", "running", "running"]);
    clock = 1051;
    expectOk(await release());
    expect((await stored(fresh)).state).toBe("pending");
  });

  it("put a refused one back as long as it has attempts left, for a module that starts it again itself", async () => {
    const refused = await entry({ state: "retrying", attempts: 1, generation: 1 });
    const spent = await entry({ state: "retrying", attempts: 3, generation: 3 });
    expectOk(await release({ whenRetrying: "putBack" }));
    expect(await stored(refused)).toMatchObject({ state: "pending", generation: 2 });
    expect((await stored(spent)).state).toBe("settled");
  });

  it("leave an entry alone that a run claimed after it was read as lost", async () => {
    const row = await entry({ state: "scheduled", generation: 1 });
    let claimed: ReturnType<typeof runs.claim> | undefined;
    const claimedInBetween = (read: Row) => {
      claimed = runs.claim(read, { generation: 1 }, "a");
      return putBack(read);
    };
    expectOk(await release({ filter: { jobId: "job" }, putBack: claimedInBetween }));
    expect(claimed === undefined ? null : expectOk(await claimed)).toBe(true);
    expect(await stored(row)).toMatchObject({ state: "running", runId: "a" });
  });

  it("leave no time on an entry for a module that keeps none", async () => {
    expectOk(
      await db.ensureCollection("timeless", {
        jobId: "string",
        state: "string",
        generation: "number",
        attempts: "number",
        runId: "string",
      }),
    );
    const timeless = createEntryRuns<EntryState>(db, "timeless");
    const row = expectOk(
      await db.createOne<EntryState>("timeless", {
        jobId: "job",
        state: "pending",
        generation: 0,
        attempts: 0,
        runId: null,
      }),
    );
    expect(expectOk(await timeless.raise(row))).toBe(1);
    const raised = expectOk(await db.findOne<EntryState>("timeless", { id: row.id }));
    if (raised === null) throw new Error("the entry is gone");
    expect(expectOk(await timeless.claim(raised, { generation: 1 }, "a"))).toBe(true);
    expect(expectOk(await timeless.end(raised, "a", { state: "settled" }))).toBe(true);
    expect(expectOk(await db.findOne("timeless", { id: row.id }))).toEqual({
      id: row.id,
      jobId: "job",
      state: "settled",
      generation: 1,
      attempts: 1,
      runId: "a",
    });
  });

  it("tell an event of an earlier run by its generation and by the state", () => {
    expect(isSuperseded({ state: "scheduled", generation: 2 }, { generation: 2 }, ["pending"])).toBe(false);
    expect(isSuperseded({ state: "scheduled", generation: 2 }, { generation: 1 }, ["pending"])).toBe(true);
    expect(isSuperseded({ state: "pending", generation: 2 }, { generation: 2 }, ["pending"])).toBe(true);
  });
});
