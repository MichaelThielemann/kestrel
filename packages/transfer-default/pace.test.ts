import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { EventData } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { FoundRef } from "@michaelthielemann/kestrel-contracts/transferContext";
import { configSchema } from "./config.ts";
import { createTransferDefault, type TransferDefault } from "./impl.ts";
import { ENTRIES, JOBS, UNCHECKED, UNSCHEDULED, type EntryRow, type JobRow, type Phase } from "./store.ts";

const ANNA = "user-anna";
const START = Date.parse("2026-12-01T10:00:00.000Z");
const STUCK_MS = 60_000;
const NEVER = new Promise<never>(() => undefined);
const page = (n: number): string => `0a0a0a0a-0000-4000-8000-00000000000${n}`;
const [HOME, TEAM, JOBS_PAGE, CONTACT] = [page(1), page(2), page(3), page(4)];
const ref = (field: string, id: string): FoundRef => ({ target: "pages", id, field, via: "field", required: false });
const TREE: Array<[string, FoundRef[]]> = [
  [HOME, [ref("related", TEAM)]],
  [TEAM, [ref("parent", HOME)]],
  [JOBS_PAGE, [ref("parent", TEAM)]],
  [CONTACT, []],
];

interface Raised {
  name: string;
  data: EventData;
}

interface Host {
  transfer: TransferDefault;
  died: Promise<void>;
  dead(): boolean;
  operations(): number;
}

interface HostOptions {
  diesAt?: number;
  before?: (operation: number) => Promise<void> | void;
}

async function site(pages: Array<[string, FoundRef[]]> = TREE, { raiseBatch = 200, collections = {} }: { raiseBatch?: number; collections?: Record<string, string> } = {}) {
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  const queue: Raised[] = [];
  const raised: Raised[] = [];
  const finished: EventData[] = [];
  const created: string[] = [];
  const updated: string[] = [];
  const failing = new Set<string>();
  const refsOf = new Map(pages);
  let clock = START;
  const config = configSchema.parse({ routes: [{ pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" }, { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" }], stuckAfterSeconds: STUCK_MS / 1000, raiseBatch });

  const host = async ({ diesAt = Number.POSITIVE_INFINITY, before }: HostOptions = {}): Promise<Host & { write(id: string, kind: "create" | "update"): Promise<boolean> }> => {
    let count = 0;
    let started = false;
    let die: () => void = () => undefined;
    const died = new Promise<void>((resolve) => (die = resolve));
    let dead = false;
    const operation = async <T>(work: () => T): Promise<Awaited<T>> => {
      if (started) {
        if (dead) return NEVER;
        const own = count++;
        await before?.(own);
        if (dead) return NEVER;
        if (own >= diesAt) {
          dead = true;
          die();
          return NEVER;
        }
      }
      return await work();
    };
    const alive = <T>(work: () => T): T | Promise<never> => (dead ? NEVER : work());
    const wrapped: Persistence = {
      ...db,
      findOne: (...args) => alive(() => db.findOne(...args)),
      findMany: boundaryCast<Persistence["findMany"]>((...args: Parameters<Persistence["findMany"]>) => alive(() => db.findMany(...args)), "host"),
      count: (...args) => alive(() => db.count(...args)),
      createOne: (...args) => operation(() => db.createOne(...args)),
      createMany: (...args) => operation(() => db.createMany(...args)),
      updateOne: (...args) => operation(() => db.updateOne(...args)),
      updateMany: (...args) => operation(() => db.updateMany(...args)),
      deleteMany: (...args) => operation(() => db.deleteMany(...args)),
    };
    const events = {
      emit: (name: string, data: EventData) =>
        operation(() => {
          if (name === "transfer.finished") finished.push(data);
          else for (const list of [queue, raised]) list.push({ name, data });
        }),
      on: () => () => undefined,
    };
    const transfer = await createTransferDefault(config, { db: wrapped, blobs, events, logger: silentLogger, now: () => clock });
    transfer.attached.remapped.add("pages");
    started = true;
    const write = (id: string, kind: "create" | "update"): Promise<boolean> =>
      operation(() => {
        if (kind === "create" && created.includes(id)) return false;
        (kind === "create" ? created : updated).push(id);
        return true;
      });
    return { transfer, died, dead: () => dead, operations: () => count, write };
  };
  type Running = Awaited<ReturnType<typeof host>>;

  const deliver = async (process: Running, { name, data }: Raised): Promise<void> => {
    const { scheduler } = process.transfer;
    const pipeline = name.slice("transfer.".length, -".scheduled".length);
    const check = pipeline.startsWith("check");
    const trigger = { kind: "event" as const, name };
    const runId = randomUUID();
    const end = (status: number, more: Record<string, unknown> = {}) => scheduler.runEnded({ runId, pipeline, trigger, at: clock, ms: 1, status, outcome: status < 400 ? "ok" : "fail", ...more });
    const loaded = await scheduler.load(check ? pipeline.replace("check", "import") : pipeline, trigger, data, runId);
    if (!loaded.ok) return end(403, { code: "FORBIDDEN" });
    if ("skipped" in loaded.value) return end(200);
    const row = expectOk(await db.findOne<EntryRow>(ENTRIES, { runId }));
    if (check) {
      expectOk(await scheduler.recordCheck(runId, { check: { status: "new" }, refs: refsOf.get(row?.sourceId ?? "") ?? [] }));
      return end(200);
    }
    if (row?.pass === "relink" && failing.has(row.sourceId ?? "")) return end(400, { code: "VALIDATION" });
    const landed = await process.write(loaded.value.params.id ?? "", pipeline === "importCreatePage" ? "create" : "update");
    return landed ? end(200) : end(409, { code: "CONFLICT", details: { reason: "exists" } });
  };

  const quiet = async (process: Host): Promise<void> => {
    for (let turn = 0; turn < 3; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
      await Promise.race([process.transfer.scheduler.idle(), process.died]);
    }
  };

  const drain = async (process: Running): Promise<void> => {
    await quiet(process);
    for (let next = queue[0]; next !== undefined && !process.dead(); next = queue[0]) {
      await Promise.race([deliver(process, next), process.died]);
      if (!process.dead()) queue.splice(queue.indexOf(next), 1);
      await quiet(process);
    }
  };

  const job = expectOk(await (await host()).transfer.createUpload(ANNA, 1, "0".repeat(64))).id;
  expectOk(await db.updateMany<JobRow>(JOBS, { id: job }, { ...UNCHECKED, phase: "staged", counts: { content: {}, media: 0, framing: 0, users: 0 } }));
  for (const [n, [sourceId]] of pages.entries()) {
    expectOk(await db.createOne<EntryRow>(ENTRIES, { id: randomUUID(), jobId: job, n, area: "content", collection: collections[sourceId] ?? "pages", locale: "de", sourceId, file: null, data: { title: `Page ${n}` }, state: "staged", ...UNSCHEDULED, passes: [], updatedAt: START }));
  }
  const jobRow = async (): Promise<JobRow> => boundaryCast<JobRow>(expectOk(await db.findOne<JobRow>(JOBS, { id: job })), "host");
  const phase = async (): Promise<Phase> => (await jobRow()).phase;
  const rows = async (): Promise<EntryRow[]> => expectOk(await db.findMany<EntryRow>(ENTRIES, { jobId: job }, { sort: { n: "asc" } })).items;

  return { db, job, host, drain, deliver, quiet, queue, raised, finished, created, updated, failing, jobRow, phase, rows, wait: (ms: number) => (clock += ms) };
}

type Site = Awaited<ReturnType<typeof site>>;

async function checked(on: Site): Promise<void> {
  const process = await on.host();
  expectOk(await process.transfer.check(on.job, ANNA, "import"));
  await on.drain(process);
  expect(await on.phase()).toBe("checked");
}

describe("a job whose schedule does not run", () => {
  it("is checked as soon as it is asked for", async () => {
    const on = await site();
    await checked(on);
    expect((await on.jobRow()).summary).toEqual({ "content.pages": { new: 4 } });
  });

  it("is planned, imported wave by wave, relinked and finished as soon as it is confirmed", async () => {
    const on = await site();
    await checked(on);
    const process = await on.host();
    expect(expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false))).toMatchObject({ phase: "importing", step: null });
    expect(on.created).toEqual([]);
    await on.drain(process);
    expect(await on.phase()).toBe("finished");
    expect((await on.jobRow()).waves?.length).toBeGreaterThan(1);
    expect(on.created).toHaveLength(4);
    expect(on.updated).toHaveLength(2);
    expect(new Set(on.updated).size).toBe(2);
    expect(on.finished).toHaveLength(1);
  });

  it("goes past entries that no pipeline takes, however many there are", async () => {
    const pages = [1, 2, 3, 4, 5, 6].map((n): [string, FoundRef[]] => [page(n), []]);
    const on = await site(pages, { raiseBatch: 2, collections: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [page(n), "notes"])) });
    await checked(on);
    const process = await on.host();
    expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
    await on.drain(process);
    expect(await on.phase()).toBe("finished");
    expect(on.created).toHaveLength(1);
  });

  it("goes past a wave whose documents were not imported", async () => {
    const on = await site();
    await checked(on);
    const process = await on.host();
    expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
    await on.quiet(process);
    const [first] = (await on.rows()).filter((row) => row.state === "scheduled");
    for (const row of await on.rows()) if (row.state === "pending") expectOk(await on.db.updateOne<EntryRow>(ENTRIES, row.id, { parent: first?.n ?? null }));
    expectOk(await on.db.updateOne<EntryRow>(ENTRIES, first?.id ?? "", { state: "settled", outcome: "failed" }));
    await on.drain(process);
    expect(await on.phase()).toBe("finished");
    expect((await on.rows()).some((row) => row.reason === "parent-not-imported")).toBe(true);
  });

  it("runs the failed entries again as soon as a retry is asked for, those of the relink pass included", async () => {
    const on = await site();
    await checked(on);
    const process = await on.host();
    for (const { sourceId } of await on.rows()) on.failing.add(sourceId ?? "");
    expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
    await on.drain(process);
    expect((await on.rows()).filter((row) => row.outcome === "failed").map((row) => row.pass)).toEqual(["relink", "relink"]);
    on.failing.clear();
    expectOk(await process.transfer.retry(on.job, ANNA));
    await on.drain(process);
    expect(await on.phase()).toBe("finished");
    expect((await on.rows()).filter((row) => row.outcome === "failed")).toEqual([]);
    expect(on.updated).toHaveLength(2);
    expect(new Set(on.updated).size).toBe(2);
  });
});

describe("one run of transfer.advance", () => {
  it("raises at most raiseBatch entries of a job", async () => {
    const on = await site([1, 2, 3, 4, 5].map((n): [string, FoundRef[]] => [page(n), []]), { raiseBatch: 2 });
    const process = await on.host();
    expectOk(await process.transfer.check(on.job, ANNA, "import"));
    expectOk(await process.transfer.scheduler.advance());
    expect(on.raised).toHaveLength(2);
  });

  it("lets other work of the process run between two steps of a job", async () => {
    const on = await site();
    await checked(on);
    const process = await on.host();
    expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
    let turns = 0;
    let watching = true;
    const watch = (): void => {
      turns++;
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    expectOk(await process.transfer.scheduler.advance());
    watching = false;
    expect(on.raised.filter(({ data }) => data.pass === "import").length).toBeGreaterThan(0);
    expect(turns).toBeGreaterThan(0);
  });

  it("starts nothing more once the process shuts down", async () => {
    const on = await site();
    await checked(on);
    const process = await on.host();
    const before = on.raised.length;
    expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
    process.transfer.scheduler.stop();
    await on.quiet(process);
    expect(on.raised).toHaveLength(before);
    expect(await on.jobRow()).toMatchObject({ phase: "importing", planned: false });
  });

  it("ends with the step it is at when the process shuts down meanwhile", async () => {
    const on = await site([[HOME, []]], { collections: { [HOME]: "notes" } });
    await checked(on);
    let shutDown: () => void = () => undefined;
    const process = await on.host({ before: (operation) => (operation === 1 ? shutDown() : undefined) });
    shutDown = () => process.transfer.scheduler.stop();
    expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
    await on.quiet(process);
    expect(await on.jobRow()).toMatchObject({ phase: "importing", planned: true });
  });

  it("counts the entries of all its steps towards raiseBatch", async () => {
    const on = await site([1, 2, 3, 4].map((n): [string, FoundRef[]] => [page(n), []]), { raiseBatch: 3 });
    for (const row of await on.rows()) expectOk(await on.db.updateOne<EntryRow>(ENTRIES, row.id, { state: "pending", pass: "import", route: null, wave: row.n < 2 ? 1 : 2 }));
    expectOk(await on.db.updateMany<JobRow>(JOBS, { id: on.job }, { phase: "importing", conflictMode: "skip", planned: true, wave: 1, waves: [1, 2] }));
    const process = await on.host();
    expectOk(await process.transfer.scheduler.advance());
    expect((await on.rows()).filter((row) => row.state === "settled")).toHaveLength(3);
    await on.drain(process);
    expect(await on.phase()).toBe("finished");
  });

  it("takes at most raiseBatch entries of a job when none of them can be raised", async () => {
    const pages = [1, 2, 3, 4, 5].map((n): [string, FoundRef[]] => [page(n), []]);
    const on = await site(pages, { raiseBatch: 2, collections: Object.fromEntries(pages.map(([id]) => [id, "notes"])) });
    expectOk(await on.db.updateMany<JobRow>(JOBS, { id: on.job }, { phase: "checking", mode: "import", planned: true }));
    const process = await on.host();
    expectOk(await process.transfer.scheduler.advance());
    expect((await on.rows()).filter((row) => row.state === "settled")).toHaveLength(2);
    await on.drain(process);
    expect(await on.phase()).toBe("checked");
  });

  it("shows no entry as done while the import is planned", async () => {
    const on = await site();
    await checked(on);
    const process = await on.host();
    expect(expectOk(await process.transfer.job(on.job))?.progress).toEqual({ total: 4, settled: 4 });
    expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
    process.transfer.scheduler.stop();
    expect(expectOk(await process.transfer.job(on.job))).toMatchObject({ phase: "importing", step: null, progress: { total: 4, settled: 0 } });
  });
});

async function takeOver(on: Site, end: Phase): Promise<void> {
  const process = await on.host();
  if ((await on.phase()) === "staged") expectOk(await process.transfer.check(on.job, ANNA, "import"));
  if (end === "finished" && (await on.phase()) === "checked") expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
  await on.drain(process);
  for (let minute = 0; minute < 8 && (await on.phase()) !== end; minute++) {
    on.wait(STUCK_MS + 1);
    expectOk(await process.transfer.scheduler.advance());
    await on.drain(process);
  }
  expect(await on.phase()).toBe(end);
}

const DELIVERIES = [
  { delivery: "keeps what was raised", lost: false },
  { delivery: "loses what was raised", lost: true },
];

describe("a process that ends", () => {
  it.each(DELIVERIES)("between any two operations of a check leaves a job that is checked whole after it, when the delivery $delivery", async ({ lost }) => {
    const whole = await site();
    const process = await whole.host();
    expectOk(await process.transfer.check(whole.job, ANNA, "import"));
    await whole.drain(process);
    for (let diesAt = 0; diesAt < process.operations(); diesAt++) {
      const on = await site();
      const ending = await on.host({ diesAt });
      await Promise.race([ending.transfer.check(on.job, ANNA, "import"), ending.died]);
      await on.drain(ending);
      expect(ending.dead()).toBe(true);
      if (lost) on.queue.length = 0;
      await takeOver(on, "checked");
      expect((await on.jobRow()).summary, `after ${diesAt} operations`).toEqual({ "content.pages": { new: 4 } });
    }
  });

  it.each(DELIVERIES)("between any two operations of an import leaves a job that writes every page once after it, when the delivery $delivery", async ({ lost }) => {
    const whole = await site();
    await checked(whole);
    const process = await whole.host();
    expectOk(await process.transfer.confirm(whole.job, ANNA, "skip", false));
    await whole.drain(process);
    expect(process.operations()).toBeGreaterThan(20);
    for (let diesAt = 0; diesAt < process.operations(); diesAt++) {
      const on = await site();
      await checked(on);
      const ending = await on.host({ diesAt });
      await Promise.race([ending.transfer.confirm(on.job, ANNA, "skip", false), ending.died]);
      await on.drain(ending);
      expect(ending.dead()).toBe(true);
      if (lost) on.queue.length = 0;
      if ((await on.phase()) !== "finished") await takeOver(on, "finished");
      const left = (await on.rows()).map((row) => ({ outcome: row.outcome, passes: row.passes.at(-1) }));
      expect(left, `after ${diesAt} operations`).toEqual((await whole.rows()).map((row) => ({ outcome: row.outcome, passes: row.passes.at(-1) })));
      expect(new Set(on.created).size).toBe(4);
      expect(on.created).toHaveLength(4);
    }
  });
});

describe("two processes that advance the same job at the same time", () => {
  it.each(Array.from({ length: 24 }, (_, seed) => seed + 1))("raise and write every entry once (order %i)", async (seed) => {
    const on = await site();
    await checked(on);
    let state = seed;
    const turns = async (): Promise<void> => {
      state = (state * 48_271) % 2_147_483_647;
      for (let turn = state % 4; turn > 0; turn--) await new Promise((resolve) => setImmediate(resolve));
    };
    const processes = [await on.host({ before: turns }), await on.host({ before: turns })];
    const [first, second] = processes;
    if (first === undefined || second === undefined) throw new Error("two processes were started");
    const before = on.raised.length;
    expectOk(await first.transfer.confirm(on.job, ANNA, "skip", false));
    for (let round = 0; round < 60 && (await on.phase()) !== "finished"; round++) {
      const advancing = processes.map((process) => process.transfer.scheduler.advance());
      const due = on.queue.splice(0);
      await Promise.all(due.map((event, index) => on.deliver(processes[index % 2] ?? first, event)));
      for (const result of await Promise.all(advancing)) expectOk(result);
      for (const process of processes) await on.quiet(process);
    }
    expect(await on.phase()).toBe("finished");
    const names = on.raised.slice(before).map(({ data }) => `${String(data.entry)}:${String(data.pass)}`);
    expect(names).toHaveLength(new Set(names).size);
    expect(on.created).toHaveLength(4);
    expect(new Set(on.created).size).toBe(4);
    expect(on.updated).toHaveLength(2);
    expect(new Set(on.updated).size).toBe(2);
    expect(on.finished).toHaveLength(1);
  });

  const onceEach = (on: Site): void => {
    const names = on.raised.map(({ data }) => `${String(data.entry)}:${String(data.pass)}`);
    expect(names).toHaveLength(new Set(names).size);
    expect(on.created).toHaveLength(4);
    expect(on.updated).toHaveLength(2);
    expect(on.finished).toHaveLength(1);
  };

  it("do not plan a job again that one of them read before the other had planned it", async () => {
    const on = await site();
    await checked(on);
    const other = await on.host();
    let met = false;
    const late = await on.host({
      before: async (operation) => {
        if (operation !== 1) return;
        met = true;
        expectOk(await other.transfer.scheduler.advance());
        expect(await on.jobRow()).toMatchObject({ phase: "importing", planned: true, busyAt: 0 });
      },
    });
    expectOk(await late.transfer.confirm(on.job, ANNA, "skip", false));
    await on.drain(late);
    expect(met).toBe(true);
    expect(await on.phase()).toBe("finished");
    onceEach(on);
  });

  it("do not raise a reference again that one of them raised while the other was about to", async () => {
    const on = await site();
    await checked(on);
    const other = await on.host();
    let met = false;
    const late = await on.host({
      before: async () => {
        if (met || !(await on.jobRow()).planned || (await on.phase()) !== "importing" || (await on.rows()).some((row) => row.state !== "settled")) return;
        met = true;
        expectOk(await other.transfer.scheduler.advance());
        expect(await on.phase()).toBe("relinking");
      },
    });
    expectOk(await late.transfer.confirm(on.job, ANNA, "skip", false));
    await on.drain(late);
    expect(met).toBe(true);
    expect(await on.phase()).toBe("finished");
    onceEach(on);
  });

  it.each([
    { what: "resets its entries", state: { phase: "checking", planned: false } },
    { what: "completes its check", state: { phase: "checking", planned: true } },
    { what: "plans its import", state: { phase: "importing", planned: false } },
    { what: "schedules its retry", state: { phase: "importing", planned: true, wave: 1 } },
  ] as const)("leave a job alone while the other one $what", async ({ state }) => {
    const on = await site([[HOME, []]]);
    await checked(on);
    expectOk(await on.db.updateMany<JobRow>(JOBS, { id: on.job }, { ...state, conflictMode: "skip", busyAt: START }));
    const process = await on.host();
    expectOk(await process.transfer.scheduler.advance());
    expect(process.operations()).toBe(0);
  });
});

describe("a cancel while an import goes from step to step", () => {
  it("ends it before the next step, whatever it does at that moment", async () => {
    const whole = await site();
    await checked(whole);
    const process = await whole.host();
    expectOk(await process.transfer.confirm(whole.job, ANNA, "skip", false));
    await whole.drain(process);
    for (let cancelAt = 1; cancelAt < process.operations() - 1; cancelAt++) {
      const on = await site();
      await checked(on);
      const other = await on.host();
      let raisedBefore = Number.NaN;
      const running = await on.host({
        before: async (operation) => {
          if (operation !== cancelAt) return;
          expectOk(await other.transfer.cancel(on.job));
          raisedBefore = on.raised.length;
        },
      });
      expectOk(await running.transfer.confirm(on.job, ANNA, "skip", false));
      await on.drain(running);
      expect(await on.phase(), `at operation ${cancelAt}`).toBe("cancelled");
      expect(on.raised.length - raisedBefore, `at operation ${cancelAt}`).toBeLessThanOrEqual(1);
      expect((await on.rows()).filter((row) => row.state !== "settled"), `at operation ${cancelAt}`).toEqual([]);
    }
  });
});
