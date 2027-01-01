import { afterEach, describe, expect, it } from "vitest";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import type { EventData } from "@michaelthielemann/kestrel-contracts/events";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { server, stopSites, type Site } from "./__fixtures__/site.ts";
import { createLifecycle, type Lifecycle } from "./lifecycle.ts";
import { ENTRIES, ENTRIES_SCHEMA, JOBS, JOBS_SCHEMA, type EntryRow, type JobRow } from "./store.ts";

afterEach(stopSites);

const FINISHED = "bulk.finished";
const finishedOf = (site: Site) => site.delivered.filter(({ name }) => name === FINISHED).map(({ data }) => data);

function endsWithItsJob(site: Site): Promise<void> {
  const db = site.kestrel.contracts.get(PERSISTENCE);
  const updateMany = db.updateMany.bind(db);
  return new Promise((resolve) => {
    db.updateMany = async (collection, filter, patch) => {
      const changed = await updateMany(collection, filter, patch);
      if (collection === JOBS && "phase" in patch && patch.phase === "finished") {
        site.kill();
        resolve();
      }
      return changed;
    };
  });
}

describe.each(["direct", "queue"] as const)("bulk.finished with events-%s", (delivery) => {
  it("is raised by the next bulk.advance when the process ended right after the job, and only once", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const [page] = await first.addPages(["One"]);
    if (page === undefined) throw new Error("a page");
    const ended = endsWithItsJob(first);
    const { id } = await first.start("startPublishPages", "owner", [{ id: page.id, updatedAt: page.updatedAt - 1 }]);
    await ended;
    await first.stop();
    expect(finishedOf(first)).toEqual([]);
    const second = await boot();
    expect((await second.job("owner", id)).state).toBe("finished");
    await second.advance();
    await expect.poll(() => finishedOf(second)).toMatchObject([{ jobId: id, state: "finished", failed: 1 }]);
    expect((await second.advance()).status).toBe(200);
    await second.stop();
    const third = await boot();
    await third.advance();
    expect(finishedOf(third)).toEqual([]);
    expect(finishedOf(second)).toHaveLength(1);
  });

  it("is not raised any more for a job that goes at the end of its retention", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const [page] = await first.addPages(["One"]);
    if (page === undefined) throw new Error("a page");
    const ended = endsWithItsJob(first);
    await first.start("startPublishPages", "owner", [{ id: page.id, updatedAt: page.updatedAt - 1 }]);
    await ended;
    await first.stop();
    const second = await boot();
    expectOk(await second.kestrel.contracts.get(PERSISTENCE).updateMany(JOBS, {}, { expiresAt: Date.now() - 1 }));
    expect(await second.advance()).toMatchObject({ status: 200, result: { removed: 1 } });
    await second.stop();
    expect(finishedOf(second)).toEqual([]);
  });
});

const entry = (jobId: string, state: EntryRow["state"]): EntryRow => ({
  id: `${jobId}:0`,
  jobId,
  position: 0,
  targetId: "page",
  version: 1,
  state,
  generation: 1,
  attempts: 1,
  runId: null,
  started: false,
  written: false,
  deferredAt: null,
  retryable: true,
  failure: null,
  documentId: null,
  follow: null,
  corrected: null,
});

interface Bench {
  db: ReturnType<typeof createFakePersistence>;
  raised: EventData[];
  lines: string[];
  clock: { at: number };
  refuses: { with: string | null; after?: Promise<void> };
  add: (id: string, state?: EntryRow["state"]) => Promise<JobRow>;
  row: (id: string) => Promise<JobRow | null>;
  lifecycle: Lifecycle;
  another: () => Lifecycle;
}

async function bench(): Promise<Bench> {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection(JOBS, JOBS_SCHEMA));
  expectOk(await db.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
  const raised: EventData[] = [];
  const lines: string[] = [];
  const clock = { at: 1000 };
  const refuses: Bench["refuses"] = { with: null };
  const logger: Logger = {
    ...silentLogger,
    error: (message, data) => void lines.push(`${message} ${String(data?.jobId)}`),
  };
  const another = (): Lifecycle =>
    createLifecycle(
      { retentionDays: 7 },
      {
        db,
        events: {
          emit: async (_name, data) => {
            raised.push(data);
            await refuses.after;
            if (refuses.with !== null)
              throw new AggregateError([new Error(refuses.with)], "events: 1 handler(s) failed");
          },
          on: () => () => undefined,
        },
        logger,
        now: () => clock.at,
      },
    );
  return {
    db,
    raised,
    lines,
    clock,
    refuses,
    lifecycle: another(),
    another,
    row: async (id) => expectOk(await db.findOne<JobRow>(JOBS, { id })),
    add: async (id, state = "failed") => {
      expectOk(await db.createOne(ENTRIES, entry(id, state)));
      return expectOk(
        await db.createOne<JobRow>(JOBS, {
          id,
          userId: "ada",
          startKey: `ada:${id}`,
          slot: `ada:${id}`,
          digest: "digest",
          pipeline: "bulkPublishPage",
          action: "publish",
          collection: "pages",
          total: 1,
          body: {},
          query: {},
          phase: "running",
          generation: 0,
          stop: null,
          createdAt: 1,
          updatedAt: 1,
          endedAt: null,
          expiresAt: null,
        }),
      );
    },
  };
}

describe("bulk.finished that could not be raised", () => {
  it("is raised again with the same eventId until a listener takes it", async () => {
    const { add, lifecycle, raised, refuses, row, clock } = await bench();
    refuses.with = "the mailbox is locked";
    expect(expectOk(await lifecycle.finish(await add("job")))).toBe(true);
    clock.at += 60_000;
    expectOk(await lifecycle.announceOwed());
    refuses.with = null;
    expectOk(await lifecycle.announceOwed());
    expectOk(await lifecycle.announceOwed());
    expect(raised).toHaveLength(3);
    expect(new Set(raised.map((data) => JSON.stringify(data))).size).toBe(1);
    expect(raised[0]).toMatchObject({ jobId: "job", userId: "ada", state: "finished", failed: 1 });
    expect(raised[0]?.eventId).toEqual(expect.any(String));
    expect((await row("job"))?.announced).toBe(true);
  });

  it("names neither the job nor the time in its eventId", async () => {
    const { add, lifecycle, raised } = await bench();
    await lifecycle.finish(await add("job-7"));
    expect(raised[0]?.eventId).not.toMatch(/job-7|1000/);
  });

  it("leaves one line in the log per job and cause, however often it is tried", async () => {
    const { add, lifecycle, lines, refuses } = await bench();
    refuses.with = "the mailbox is locked";
    await lifecycle.finish(await add("a"));
    await lifecycle.finish(await add("b"));
    for (let pass = 0; pass < 5; pass += 1) expectOk(await lifecycle.announceOwed());
    expect(lines).toEqual([
      expect.stringMatching(/raises it again.* a$/),
      expect.stringMatching(/raises it again.* b$/),
    ]);
    refuses.with = "the disk is full";
    for (let pass = 0; pass < 5; pass += 1) expectOk(await lifecycle.announceOwed());
    expect(lines).toHaveLength(4);
  });

  it("reaches every job though a hundred before it fail each time", async () => {
    const { add, lifecycle, raised, refuses } = await bench();
    refuses.with = "the mailbox is locked";
    for (let n = 0; n < 150; n += 1) expectOk(await lifecycle.finish(await add(`job-${String(n).padStart(3, "0")}`)));
    raised.length = 0;
    expectOk(await lifecycle.announceOwed());
    expect(raised).toHaveLength(100);
    expectOk(await lifecycle.announceOwed());
    expect(raised).toHaveLength(150);
    expect(new Set(raised.map(({ jobId }) => jobId)).size).toBe(150);
  });

  it("goes on from the front in the next pass when a pass took the last job owed", async () => {
    const { add, lifecycle, raised, refuses } = await bench();
    refuses.with = "the mailbox is locked";
    for (let n = 0; n < 100; n += 1) expectOk(await lifecycle.finish(await add(`job-${String(n).padStart(3, "0")}`)));
    raised.length = 0;
    expectOk(await lifecycle.announceOwed());
    expect(raised).toHaveLength(100);
    expectOk(await lifecycle.announceOwed());
    expect(raised).toHaveLength(200);
  });

  it.each([
    ["removed", { phase: "removing" }],
    ["started again", { phase: "resuming", generation: 1, announced: null }],
    ["told of by another process", { announced: true }],
  ])("is not raised for a job %s while the jobs before it are told of", async (_what, patch) => {
    const { add, db, lifecycle, raised, refuses } = await bench();
    refuses.with = "the mailbox is locked";
    for (const id of ["a", "b"]) expectOk(await lifecycle.finish(await add(id)));
    raised.length = 0;
    refuses.with = null;
    let release = (): void => undefined;
    refuses.after = new Promise((resolve) => (release = resolve));
    const pass = lifecycle.announceOwed();
    await expect.poll(() => raised.length).toBe(1);
    expectOk(await db.updateMany(JOBS, { id: "b" }, patch));
    release();
    expectOk(await pass);
    expect(raised.map(({ jobId }) => jobId)).toEqual(["a"]);
  });

  it("is not raised again while its first listener still runs, and carries one eventId when two processes raise it", async () => {
    const { add, lifecycle, another, raised, refuses, row } = await bench();
    let release = (): void => undefined;
    refuses.after = new Promise((resolve) => (release = resolve));
    const ending = lifecycle.finish(await add("job"));
    await expect.poll(() => raised.length).toBe(1);
    expectOk(await lifecycle.announceOwed());
    expect(raised).toHaveLength(1);
    const other = another().announceOwed();
    await expect.poll(() => raised.length).toBe(2);
    release();
    expectOk(await other);
    expect(raised[1]?.eventId).toBe(raised[0]?.eventId);
    expect(expectOk(await ending)).toBe(true);
    expect((await row("job"))?.announced).toBe(true);
  });

  it("is given up for a job that was started again, whose next end raises its own", async () => {
    const { add, db, lifecycle, raised, refuses, row, clock } = await bench();
    refuses.with = "the mailbox is locked";
    await lifecycle.finish(await add("job"));
    expectOk(await db.updateMany(JOBS, { id: "job" }, { phase: "resuming", generation: 1, endedAt: null }));
    const resuming = await row("job");
    if (resuming === null) throw new Error("a job");
    expect(expectOk(await lifecycle.resume(resuming))).toBe(true);
    expect(await row("job")).toMatchObject({ phase: "running", announced: null });
    expectOk(await lifecycle.announceOwed());
    expect(raised).toHaveLength(1);
    refuses.with = null;
    expectOk(await db.updateMany(ENTRIES, { jobId: "job" }, { state: "failed" }));
    clock.at += 1;
    const running = await row("job");
    if (running === null) throw new Error("a job");
    await lifecycle.finish(running);
    expect(raised).toHaveLength(2);
    expect(raised[1]?.eventId).not.toBe(raised[0]?.eventId);
    expect((await row("job"))?.announced).toBe(true);
  });
});

describe("a job with nothing to tell", () => {
  it("counts as told when it ends, and is never raised", async () => {
    const { add, lifecycle, raised, row } = await bench();
    await lifecycle.finish(await add("done", "done"));
    expect((await row("done"))?.announced).toBe(true);
    expectOk(await lifecycle.announceOwed());
    expect(raised).toEqual([]);
  });

  it("is told of without a failed entry when it was stopped", async () => {
    const { add, lifecycle, raised } = await bench();
    await lifecycle.stop(await add("stopped", "pending"), { code: "action-gone", message: "gone", fix: "start anew" });
    expect(raised).toMatchObject([{ jobId: "stopped", state: "stopped", failed: 0 }]);
  });
});
