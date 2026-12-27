import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, type Result } from "@michaelthielemann/kestrel/result";
import type { EventData } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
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
  before?: (operation: number, collection: string | null) => Promise<void> | void;
  fault?: (operation: number, collection: string, filter: unknown) => Fault | null;
}

type Fault = "answers an error" | "throws";

async function site(
  pages: Array<[string, FoundRef[]]> = TREE,
  {
    raiseBatch = 200,
    collections = {},
    users = [],
  }: { raiseBatch?: number; collections?: Record<string, string>; users?: string[] } = {},
) {
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  const queue: Raised[] = [];
  const raised: Raised[] = [];
  const finished: EventData[] = [];
  const created: string[] = [];
  const updated: string[] = [];
  const failing = new Set<string>();
  const errors: string[] = [];
  const logger: Logger = { ...silentLogger, error: (message) => void errors.push(message) };
  const refsOf = new Map(pages);
  let clock = START;
  const config = configSchema.parse({
    routes: [
      { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
      { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
      { pipeline: "importUser", save: "createUser", kind: "user" },
      { pipeline: "importUpdateUser", save: "updateUser", kind: "updateUser" },
      { pipeline: "importDeactivateUser", save: "deactivateUser", kind: "deactivateUser" },
    ],
    stuckAfterSeconds: STUCK_MS / 1000,
    raiseBatch,
  });

  const host = async ({ diesAt = Number.POSITIVE_INFINITY, before, fault }: HostOptions = {}): Promise<
    Host & { write(id: string, kind: "create" | "update"): Promise<boolean> }
  > => {
    let count = 0;
    let started = false;
    let die: () => void = () => undefined;
    const died = new Promise<void>((resolve) => (die = resolve));
    let dead = false;
    const operation = async <T>(work: (own: number) => T, collection: string | null = null): Promise<Awaited<T>> => {
      let own = -1;
      if (started) {
        if (dead) return NEVER;
        own = count++;
        await before?.(own, collection);
        if (dead) return NEVER;
        if (own >= diesAt) {
          dead = true;
          die();
          return NEVER;
        }
      }
      return await work(own);
    };
    const stored = <T>(
      [collection, filter]: readonly unknown[],
      work: () => Promise<Result<T, PersistenceError>>,
    ): Promise<Result<T, PersistenceError>> =>
      operation(async (own) => {
        const failed = own < 0 ? null : (fault?.(own, String(collection), filter) ?? null);
        if (failed === "throws") throw new Error("database or disk is full");
        return failed === null ? work() : err(failure("TRANSIENT", "the store is busy"));
      }, String(collection));
    const alive = <T>(work: () => T): T | Promise<never> => (dead ? NEVER : work());
    const wrapped: Persistence = {
      ...db,
      findOne: (...args) => alive(() => db.findOne(...args)),
      findMany: boundaryCast<Persistence["findMany"]>(
        (...args: Parameters<Persistence["findMany"]>) => alive(() => db.findMany(...args)),
        "host",
      ),
      count: (...args) => alive(() => db.count(...args)),
      createOne: (...args) => stored(args, () => db.createOne(...args)),
      createMany: (...args) => stored(args, () => db.createMany(...args)),
      updateOne: (...args) => stored(args, () => db.updateOne(...args)),
      updateMany: (...args) => stored(args, () => db.updateMany(...args)),
      deleteMany: (...args) => stored(args, () => db.deleteMany(...args)),
    };
    const events = {
      emit: (name: string, data: EventData) =>
        operation(() => {
          if (name === "transfer.finished") finished.push(data);
          else for (const list of [queue, raised]) list.push({ name, data });
        }),
      on: () => () => undefined,
    };
    const transfer = await createTransferDefault(config, { db: wrapped, blobs, events, logger, now: () => clock });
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
    const end = (status: number, more: Record<string, unknown> = {}) =>
      scheduler.runEnded({
        runId,
        pipeline,
        trigger,
        at: clock,
        ms: 1,
        status,
        outcome: status < 400 ? "ok" : "fail",
        ...more,
      });
    const loaded = await scheduler.load(check ? pipeline.replace("check", "import") : pipeline, trigger, data, runId);
    if (!loaded.ok) return end(403, { code: "FORBIDDEN" });
    if ("skipped" in loaded.value) return end(200);
    const row = expectOk(await db.findOne<EntryRow>(ENTRIES, { runId }));
    if (check) {
      const known =
        row?.area === "users"
          ? { status: "changed" as const, existingId: row.sourceId ?? "" }
          : { status: "new" as const };
      expectOk(await scheduler.recordCheck(runId, { check: known, refs: refsOf.get(row?.sourceId ?? "") ?? [] }));
      return end(200);
    }
    if (row?.pass === "relink" && failing.has(row.sourceId ?? "")) return end(400, { code: "VALIDATION" });
    const landed = await process.write(
      loaded.value.params.id ?? "",
      pipeline === "importCreatePage" ? "create" : "update",
    );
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
  expectOk(
    await db.updateMany<JobRow>(
      JOBS,
      { id: job },
      { ...UNCHECKED, phase: "staged", counts: { content: {}, media: 0, framing: 0, users: 0 } },
    ),
  );
  for (const [n, [sourceId]] of pages.entries()) {
    expectOk(
      await db.createOne<EntryRow>(ENTRIES, {
        id: randomUUID(),
        jobId: job,
        n,
        area: "content",
        collection: collections[sourceId] ?? "pages",
        locale: "de",
        sourceId,
        file: null,
        data: { title: `Page ${n}` },
        state: "staged",
        ...UNSCHEDULED,
        passes: [],
        updatedAt: START,
      }),
    );
  }
  for (const [index, sourceId] of users.entries()) {
    expectOk(
      await db.createOne<EntryRow>(ENTRIES, {
        id: randomUUID(),
        jobId: job,
        n: pages.length + index,
        area: "users",
        collection: null,
        locale: null,
        sourceId,
        file: null,
        data: { username: `user-${index}`, roles: [], active: false },
        state: "staged",
        ...UNSCHEDULED,
        passes: [],
        updatedAt: START,
      }),
    );
  }
  const jobRow = async (): Promise<JobRow> =>
    boundaryCast<JobRow>(expectOk(await db.findOne<JobRow>(JOBS, { id: job })), "host");
  const phase = async (): Promise<Phase> => (await jobRow()).phase;
  const rows = async (): Promise<EntryRow[]> =>
    expectOk(await db.findMany<EntryRow>(ENTRIES, { jobId: job }, { sort: { n: "asc" } })).items;

  return {
    db,
    job,
    host,
    drain,
    deliver,
    quiet,
    queue,
    raised,
    finished,
    created,
    updated,
    failing,
    errors,
    jobRow,
    phase,
    rows,
    wait: (ms: number) => (clock += ms),
  };
}

type Site = Awaited<ReturnType<typeof site>>;
type Running = Awaited<ReturnType<Site["host"]>>;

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
    expect(expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false))).toMatchObject({
      phase: "importing",
      step: null,
    });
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
    const on = await site(pages, {
      raiseBatch: 2,
      collections: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [page(n), "notes"])),
    });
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
    for (const row of await on.rows())
      if (row.state === "pending")
        expectOk(await on.db.updateOne<EntryRow>(ENTRIES, row.id, { parent: first?.n ?? null }));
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
    expect((await on.rows()).filter((row) => row.outcome === "failed").map((row) => row.pass)).toEqual([
      "relink",
      "relink",
    ]);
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
    const on = await site(
      [1, 2, 3, 4, 5].map((n): [string, FoundRef[]] => [page(n), []]),
      { raiseBatch: 2 },
    );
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
    const on = await site(
      [1, 2, 3, 4].map((n): [string, FoundRef[]] => [page(n), []]),
      { raiseBatch: 3 },
    );
    for (const row of await on.rows())
      expectOk(
        await on.db.updateOne<EntryRow>(ENTRIES, row.id, {
          state: "pending",
          pass: "import",
          route: null,
          wave: row.n < 2 ? 1 : 2,
        }),
      );
    expectOk(
      await on.db.updateMany<JobRow>(
        JOBS,
        { id: on.job },
        { phase: "importing", conflictMode: "skip", planned: true, wave: 1, waves: [1, 2] },
      ),
    );
    const process = await on.host();
    expectOk(await process.transfer.scheduler.advance());
    expect((await on.rows()).filter((row) => row.state === "settled")).toHaveLength(3);
    await on.drain(process);
    expect(await on.phase()).toBe("finished");
  });

  it("takes at most raiseBatch entries of a job when none of them can be raised", async () => {
    const pages = [1, 2, 3, 4, 5].map((n): [string, FoundRef[]] => [page(n), []]);
    const on = await site(pages, {
      raiseBatch: 2,
      collections: Object.fromEntries(pages.map(([id]) => [id, "notes"])),
    });
    expectOk(
      await on.db.updateMany<JobRow>(JOBS, { id: on.job }, { phase: "checking", mode: "import", planned: true }),
    );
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
    expect(expectOk(await process.transfer.job(on.job))).toMatchObject({
      phase: "importing",
      step: null,
      progress: { total: 4, settled: 0 },
    });
  });
});

async function takeOver(on: Site, end: Phase): Promise<void> {
  const process = await on.host();
  if ((await on.phase()) === "staged") expectOk(await process.transfer.check(on.job, ANNA, "import"));
  if (end === "finished" && (await on.phase()) === "checked")
    expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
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
  it.each(DELIVERIES)(
    "between any two operations of a check leaves a job that is checked whole after it, when the delivery $delivery",
    async ({ lost }) => {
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
    },
  );

  it.each(DELIVERIES)(
    "between any two operations of an import leaves a job that writes every page once after it, when the delivery $delivery",
    async ({ lost }) => {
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
        expect(left, `after ${diesAt} operations`).toEqual(
          (await whole.rows()).map((row) => ({ outcome: row.outcome, passes: row.passes.at(-1) })),
        );
        expect(new Set(on.created).size).toBe(4);
        expect(on.created).toHaveLength(4);
      }
    },
  );
});

describe("two processes that advance the same job at the same time", () => {
  it.each(Array.from({ length: 24 }, (_, seed) => seed + 1))(
    "raise and write every entry once (order %i)",
    async (seed) => {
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
    },
  );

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
        if (
          met ||
          !(await on.jobRow()).planned ||
          (await on.phase()) !== "importing" ||
          (await on.rows()).some((row) => row.state !== "settled")
        )
          return;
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

const ENDINGS = {
  "never starts": null,
  "is lost": null,
  "fails for now": { status: 503, outcome: "fail", code: "TRANSIENT", retryable: true },
  "is stale": { status: 409, outcome: "fail", code: "CONFLICT", details: { reason: "stale", updatedAt: START + 1 } },
  "writes the document": { status: 200, outcome: "ok" },
  "fails for good": { status: 400, outcome: "fail", code: "VALIDATION" },
} as const;

async function afterRuns(runs: ReadonlyArray<keyof typeof ENDINGS>) {
  const on = await site([[page(1), []]]);
  await checked(on);
  const process = await on.host();
  expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
  await on.quiet(process);
  for (const [index, run] of runs.entries()) {
    const raised = on.raised.at(-1);
    if (raised === undefined) throw new Error("the entry is raised");
    const trigger = { kind: "event" as const, name: raised.name };
    const runId = `run-${index}`;
    if (run !== "never starts")
      expect(
        expectOk(await process.transfer.scheduler.load("importCreatePage", trigger, raised.data, runId)),
      ).not.toHaveProperty("skipped");
    const end = ENDINGS[run];
    if (end === null) {
      on.wait(STUCK_MS + 1);
      expectOk(await process.transfer.scheduler.advance());
    } else
      process.transfer.scheduler.runEnded({ runId, pipeline: "importCreatePage", trigger, at: START, ms: 1, ...end });
    await on.quiet(process);
  }
  return { on, process };
}

it.each([
  { runs: ["is lost", "writes the document"], left: { outcome: "created", failure: null } },
  { runs: ["is lost", "fails for good"], left: { outcome: "failed", failure: { code: "VALIDATION" } } },
  { runs: ["is lost", "is lost", "is lost"], left: { outcome: "failed", failure: { reason: "no-outcome" } } },
] as const)("gives an entry no reason beside its outcome once it is settled ($runs)", async ({ runs, left }) => {
  const { on } = await afterRuns(runs);
  expect(await on.rows()).toMatchObject([{ state: "settled", reason: null, ...left }]);
  expect(await on.phase()).toBe("finished");
});

it("leaves the reason of an entry as it is when a run of its check or of its relink pass is lost", async () => {
  const on = await site([
    [HOME, [ref("related", TEAM)]],
    [TEAM, [ref("parent", HOME)]],
  ]);
  const process = await on.host();
  const loseNext = async (route: string): Promise<EntryRow> => {
    await on.quiet(process);
    const [raised] = on.queue.splice(0);
    if (raised === undefined) throw new Error("an entry is raised");
    const runId = randomUUID();
    expect(
      expectOk(await process.transfer.scheduler.load(route, { kind: "event", name: raised.name }, raised.data, runId)),
    ).not.toHaveProperty("skipped");
    const claimed = expectOk(await on.db.findOne<EntryRow>(ENTRIES, { runId }));
    on.wait(STUCK_MS + 1);
    expectOk(await process.transfer.scheduler.advance());
    const row = (await on.rows()).find(({ id }) => id === claimed?.id);
    if (row === undefined) throw new Error("the run held an entry");
    expect(row).toMatchObject({ attempts: 1, state: "scheduled" });
    return row;
  };
  expectOk(await process.transfer.check(on.job, ANNA, "import"));
  expect(await loseNext("importCreatePage")).toMatchObject({ pass: "check", reason: null });
  await on.drain(process);
  expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
  await on.quiet(process);
  while ((await on.phase()) === "importing") {
    const next = on.queue.shift();
    if (next === undefined) throw new Error("the import goes on");
    await on.deliver(process, next);
    await on.quiet(process);
  }
  expect(await on.phase()).toBe("relinking");
  expectOk(
    await on.db.updateMany<EntryRow>(
      ENTRIES,
      { jobId: on.job, pass: "relink" },
      { reason: "written-before-lost-outcome" },
    ),
  );
  expect(await loseNext("importUpdatePage")).toMatchObject({ pass: "relink", reason: "written-before-lost-outcome" });
  await on.drain(process);
  expect(await on.phase()).toBe("finished");
});

it.each(["skip", "stop"] as const)(
  "says that the entry was written when the runs that fill in its references are lost, and fills them in with a retry (%s)",
  async (mode) => {
    const on = await site([
      [HOME, [ref("related", TEAM)]],
      [TEAM, [ref("parent", HOME)]],
    ]);
    await checked(on);
    const process = await on.host();
    expectOk(await process.transfer.confirm(on.job, ANNA, mode, false));
    await on.quiet(process);
    for (let next = on.queue.shift(); next !== undefined; next = on.queue.shift()) {
      if ((await on.phase()) === "relinking" && next.data.entry === 0) {
        expect(
          expectOk(
            await process.transfer.scheduler.load(
              "importUpdatePage",
              { kind: "event", name: next.name },
              next.data,
              randomUUID(),
            ),
          ),
        ).not.toHaveProperty("skipped");
        on.wait(STUCK_MS + 1);
        expectOk(await process.transfer.scheduler.advance());
      } else await on.deliver(process, next);
      await on.quiet(process);
    }
    expect(await on.phase()).toBe("finished");
    expect(await on.rows()).toMatchObject([
      {
        state: "settled",
        pass: "relink",
        outcome: "failed",
        reason: null,
        attempts: 3,
        failure: {
          code: "TRANSIENT",
          reason: "links-no-outcome",
          message:
            "the entry was started and no outcome was recorded (attempts: 3), so whether its cut references were filled in is not known",
        },
      },
      { state: "settled", pass: "relink", outcome: "created", reason: null, failure: null },
    ]);
    expect(on.updated).toHaveLength(1);
    expectOk(await process.transfer.retry(on.job, ANNA));
    await on.drain(process);
    expect(await on.phase()).toBe("finished");
    expect(await on.rows()).toMatchObject([
      { outcome: "created", reason: null, failure: null },
      { outcome: "created", reason: null, failure: null },
    ]);
    expect([on.created.length, on.updated.length, new Set(on.updated).size]).toEqual([2, 2, 2]);
  },
);

describe("an import that stops at the first failed entry", () => {
  const WRITTEN_BEFORE = { outcome: "created", reason: "written-before-lost-outcome" };

  const stopped = async (): Promise<{ on: Site; process: Running }> => {
    const on = await site([1, 2, 3].map((n): [string, FoundRef[]] => [page(n), []]));
    await checked(on);
    const process = await on.host();
    expectOk(await process.transfer.confirm(on.job, ANNA, "stop", false));
    await on.quiet(process);
    const [lost, failing] = on.queue.splice(0);
    if (lost === undefined || failing === undefined) throw new Error("three entries are raised");
    const trigger = { kind: "event" as const, name: lost.name };
    const loaded = expectOk(await process.transfer.scheduler.load("importCreatePage", trigger, lost.data, "lost"));
    if ("skipped" in loaded) throw new Error("the entry runs");
    expect(await process.write(loaded.params.id ?? "", "create")).toBe(true);
    expect(
      expectOk(await process.transfer.scheduler.load("importCreatePage", trigger, failing.data, "failing")),
    ).not.toHaveProperty("skipped");
    process.transfer.scheduler.runEnded({
      runId: "failing",
      pipeline: "importCreatePage",
      trigger,
      at: START,
      ms: 1,
      ...ENDINGS["fails for good"],
    });
    await on.quiet(process);
    on.wait(STUCK_MS + 1);
    expectOk(await process.transfer.scheduler.advance());
    expect(await on.phase()).toBe("finished");
    return { on, process };
  };

  it("says that no outcome is known of an entry whose run was lost, and that it stopped before any other one", async () => {
    const { on } = await stopped();
    expect(await on.rows()).toMatchObject([
      { state: "settled", outcome: "skipped", reason: "no-outcome" },
      { state: "settled", outcome: "failed", reason: null },
      { state: "settled", outcome: "skipped", reason: "stopped" },
    ]);
  });

  it("runs all of them again with a retry, which writes no document twice", async () => {
    const { on, process } = await stopped();
    expectOk(await process.transfer.retry(on.job, ANNA));
    await on.drain(process);
    expect(await on.phase()).toBe("finished");
    expect(await on.rows()).toMatchObject([
      WRITTEN_BEFORE,
      { outcome: "created", reason: null },
      { outcome: "created", reason: null },
    ]);
    expect(new Set(on.created).size).toBe(3);
    expect(on.created).toHaveLength(3);
  });

  it("can be retried when the entry whose run was lost is the only one left", async () => {
    const { on, process } = await stopped();
    expectOk(
      await on.db.updateMany<EntryRow>(ENTRIES, { jobId: on.job, n: { gt: 0 } }, { outcome: "created", reason: null }),
    );
    expectOk(await process.transfer.retry(on.job, ANNA));
    await on.drain(process);
    expect(await on.rows()).toMatchObject([WRITTEN_BEFORE, { outcome: "created" }, { outcome: "created" }]);
  });

  it("still says so when a retry is cancelled before the entry ran again", async () => {
    const { on, process } = await stopped();
    expectOk(await process.transfer.retry(on.job, ANNA));
    await on.quiet(process);
    expectOk(await process.transfer.cancel(on.job));
    expect((await on.rows()).map(({ outcome, reason }) => [outcome, reason])).toEqual([
      ["cancelled", "no-outcome"],
      ["cancelled", null],
      ["cancelled", null],
    ]);
  });
});

it("does not run an entry again with a retry that was left out because its check gave no outcome", async () => {
  const on = await site([1, 2].map((n): [string, FoundRef[]] => [page(n), []]));
  await checked(on);
  expectOk(
    await on.db.updateMany<EntryRow>(
      ENTRIES,
      { jobId: on.job, n: 0 },
      { check: { status: "invalid", reason: "no-outcome" } },
    ),
  );
  const process = await on.host();
  expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
  await on.drain(process);
  const left = { state: "settled", outcome: "skipped", reason: "no-outcome", attempts: 1 };
  expect(await on.rows()).toMatchObject([left, { outcome: "created" }]);
  expect(expectErr(await process.transfer.retry(on.job, ANNA), "CONFLICT").details).toEqual({ reason: "none-failed" });
  expectOk(await on.db.updateMany<EntryRow>(ENTRIES, { jobId: on.job, n: 1 }, { outcome: "failed" }));
  expectOk(await process.transfer.retry(on.job, ANNA));
  await on.drain(process);
  expect((await on.rows())[0]).toMatchObject(left);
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
      expect(
        (await on.rows()).filter((row) => row.state !== "settled"),
        `at operation ${cancelAt}`,
      ).toEqual([]);
    }
  });

  const imported = async (on: Site, options: HostOptions = {}): Promise<Running> => {
    await checked(on);
    const process = await on.host(options);
    expectOk(await process.transfer.confirm(on.job, ANNA, "overwrite", false));
    return process;
  };
  const cancelledSite = async (
    cancelAt: number,
    faultAfter: number | null,
    fault: Fault,
  ): Promise<{ on: Site; process: Running; reached: boolean }> => {
    const on = await site(TREE, { users: [page(9)] });
    let first = Number.POSITIVE_INFINITY;
    const process: Running = await imported(on, {
      before: async (operation) => {
        if (operation !== cancelAt) return;
        first = process.operations() + 1;
        await process.transfer.cancel(on.job).catch(() => undefined);
      },
      fault: (operation) => (faultAfter !== null && operation === first + faultAfter ? fault : null),
    });
    await on.drain(process);
    return { on, process, reached: process.operations() > cancelAt };
  };
  const open = async (on: Site): Promise<EntryRow[]> =>
    (await on.rows()).filter(
      (row) => row.state !== "settled" || row.outcome === null || (row.outcome === "deferred" && row.reason === null),
    );

  it("leaves no entry open, those the plan adds included", async () => {
    for (let cancelAt = 2; ; cancelAt++) {
      const { on, reached } = await cancelledSite(cancelAt, null, "throws");
      if (!reached) break;
      if ((await on.phase()) === "finished") continue;
      expect(
        (await on.rows()).filter((row) => row.state !== "settled"),
        `at operation ${cancelAt}`,
      ).toEqual([]);
    }
  });

  it.each(["answers an error", "throws"] as const)(
    "leaves no entry open after the next transfer.advance when the store fails meanwhile (it %s)",
    async (fault) => {
      for (let cancelAt = 2; ; cancelAt++) {
        const { reached } = await cancelledSite(cancelAt, null, fault);
        if (!reached) break;
        for (let faultAfter = 0; faultAfter < 8; faultAfter++) {
          const { on, process } = await cancelledSite(cancelAt, faultAfter, fault);
          if ((await on.phase()) === "finished") continue;
          expectOk(await process.transfer.scheduler.advance());
          on.wait(STUCK_MS + 1);
          expectOk(await process.transfer.scheduler.advance());
          expect(await open(on), `at operation ${cancelAt}, ${faultAfter} later`).toEqual([]);
          expect(await on.jobRow()).toMatchObject({ phase: "cancelled", busyAt: 0 });
        }
      }
    },
  );

  it.each(["answers an error", "throws"] as const)(
    "is answered as done when the entries could not be settled at once, and says who settles them (the store %s)",
    async (fault) => {
      const on = await site();
      let refused = Number.NaN;
      const process = await imported(on, { fault: (operation) => (operation === refused ? fault : null) });
      await on.quiet(process);
      refused = process.operations() + 1;
      expect(expectOk(await process.transfer.cancel(on.job))).toMatchObject({ phase: "cancelled" });
      expect(on.errors).toEqual([
        "transfer/default: the import was cancelled, and settling its entries failed; the next transfer.advance settles them",
      ]);
      await on.quiet(process);
      expect(await open(on)).toEqual([]);
    },
  );

  it("ends an entry whose run fails for now after it, and one whose run is never heard of again", async () => {
    const on = await site([
      [page(1), []],
      [page(2), []],
    ]);
    const process = await imported(on);
    await on.quiet(process);
    const [flaky, lost] = on.queue.splice(0);
    if (flaky === undefined || lost === undefined) throw new Error("two entries are raised");
    const trigger = { kind: "event" as const, name: flaky.name };
    for (const [runId, { data }] of [
      ["flaky", flaky],
      ["lost", lost],
    ] as const)
      expect(
        expectOk(await process.transfer.scheduler.load("importCreatePage", trigger, data, runId)),
      ).not.toHaveProperty("skipped");
    expectOk(await process.transfer.cancel(on.job));
    process.transfer.scheduler.runEnded({
      runId: "flaky",
      pipeline: "importCreatePage",
      trigger,
      at: START,
      ms: 1,
      status: 503,
      outcome: "fail",
      code: "TRANSIENT",
      retryable: true,
    });
    await on.quiet(process);
    expectOk(await process.transfer.scheduler.advance());
    expect(await on.rows()).toMatchObject([
      { state: "settled", outcome: "cancelled" },
      { state: "running", outcome: null },
    ]);
    on.wait(STUCK_MS + 1);
    expectOk(await process.transfer.scheduler.advance());
    expect(await on.rows()).toMatchObject([
      { outcome: "cancelled" },
      { state: "settled", outcome: "failed", failure: { reason: "no-outcome" } },
    ]);
    expect(await on.jobRow()).toMatchObject({ busyAt: 0 });
    const settled = process.operations();
    expectOk(await process.transfer.scheduler.advance());
    expect(process.operations()).toBe(settled);
  });

  it.each([
    {
      what: "fails for now",
      end: { status: 503, outcome: "fail", code: "TRANSIENT", retryable: true },
      ended: { state: "retrying" },
    },
    {
      what: "wrote the document and left its references for later",
      end: { status: 200, outcome: "ok" },
      ended: { state: "settled", outcome: "deferred", reason: null },
    },
  ] as const)(
    "leaves no entry open whose run $what at any moment of the transfer.advance that closes the import",
    async ({ end, ended }) => {
      for (let endsAt = 0; ; endsAt++) {
        const on = await site([
          [HOME, [ref("related", TEAM)]],
          [TEAM, [ref("parent", HOME)]],
        ]);
        const process = await imported(on);
        await on.quiet(process);
        const [raised] = on.queue.splice(0);
        if (raised === undefined) throw new Error("an entry is raised");
        const trigger = { kind: "event" as const, name: raised.name };
        expect(
          expectOk(await process.transfer.scheduler.load("importCreatePage", trigger, raised.data, "slow")),
        ).not.toHaveProperty("skipped");
        expectOk(await process.transfer.cancel(on.job));
        await on.quiet(process);
        on.wait(STUCK_MS + 1);
        const whole: Persistence = { ...on.db };
        const slow = async (): Promise<EntryRow | null> =>
          expectOk(await whole.findOne<EntryRow>(ENTRIES, { runId: "slow" }));
        let calls = 0;
        const meanwhile = async (): Promise<void> => {
          if (calls++ !== endsAt) return;
          const before = (await slow())?.state;
          process.transfer.scheduler.runEnded({
            runId: "slow",
            pipeline: "importCreatePage",
            trigger,
            at: START,
            ms: 1,
            ...end,
          });
          while ((await slow())?.state === "running") await new Promise((resolve) => setImmediate(resolve));
          if (before === "running") expect(await slow()).toMatchObject(ended);
        };
        on.db.findMany = boundaryCast<Persistence["findMany"]>(
          async (...args: Parameters<Persistence["findMany"]>) => (await meanwhile(), whole.findMany(...args)),
          "host",
        );
        on.db.updateMany = async (...args) => (await meanwhile(), whole.updateMany(...args));
        expectOk(await process.transfer.scheduler.advance());
        await on.quiet(process);
        Object.assign(on.db, whole);
        if (calls <= endsAt) break;
        if ((await on.jobRow()).busyAt === 0) expect(await open(on), `at call ${endsAt}`).toEqual([]);
        expectOk(await process.transfer.scheduler.advance());
        expect(await open(on), `at call ${endsAt}`).toEqual([]);
        expect(await on.jobRow()).toMatchObject({ busyAt: 0 });
      }
    },
  );

  it.each([
    { history: "never ran", runs: [], left: { reason: null, failure: null } },
    { history: "never ran, however long it waited", runs: ["never starts"], left: { reason: null, failure: null } },
    { history: "was lost", runs: ["is lost"], left: { reason: "no-outcome", failure: null } },
    {
      history: "was lost, and the next one failed for now",
      runs: ["is lost", "fails for now"],
      left: { reason: "no-outcome", failure: { code: "TRANSIENT" } },
    },
    {
      history: "failed for now, and the next one was lost",
      runs: ["fails for now", "is lost"],
      left: { reason: "no-outcome", failure: { code: "TRANSIENT" } },
    },
    {
      history: "was lost, and the next one was refused as stale",
      runs: ["is lost", "is stale"],
      left: { reason: "no-outcome", failure: null },
    },
    { history: "failed for now", runs: ["fails for now"], left: { reason: null, failure: { code: "TRANSIENT" } } },
    { history: "was refused as stale", runs: ["is stale"], left: { reason: null, failure: null } },
  ] as const)(
    "says that no outcome is known of an entry only when a run was lost before it (the run $history)",
    async ({ runs, left }) => {
      const { on, process } = await afterRuns(runs);
      expect(await on.rows()).toMatchObject([
        { attempts: runs.filter((run) => run !== "never starts").length, outcome: null },
      ]);
      expectOk(await process.transfer.cancel(on.job));
      expect(await on.rows()).toMatchObject([{ state: "settled", outcome: "cancelled", ...left }]);
    },
  );

  it("waits for a run that claims its entry while transfer.advance settles the import, however long that takes", async () => {
    const on = await site([[page(1), []]]);
    let refused = Number.NaN;
    const process = await imported(on, { fault: (operation) => (operation === refused ? "answers an error" : null) });
    await on.quiet(process);
    const [raised] = on.queue.splice(0);
    if (raised === undefined) throw new Error("an entry is raised");
    let claims: () => void = () => undefined;
    const claiming = new Promise<void>((resolve) => (claims = resolve));
    const late = await on.host({ before: () => claiming });
    const loading = late.transfer.scheduler.load(
      "importCreatePage",
      { kind: "event", name: raised.name },
      raised.data,
      "late",
    );
    await new Promise((resolve) => setImmediate(resolve));
    const whole: Persistence = { ...on.db };
    let read = false;
    on.db.findMany = boundaryCast<Persistence["findMany"]>(async (...args: Parameters<Persistence["findMany"]>) => {
      const found = await whole.findMany(...args);
      if (read || args[0] !== ENTRIES || args[1].state !== "running") return found;
      read = true;
      claims();
      expect(expectOk(await loading)).not.toHaveProperty("skipped");
      on.wait(STUCK_MS + 1);
      return found;
    }, "host");
    refused = process.operations() + 1;
    expectOk(await process.transfer.cancel(on.job));
    await on.quiet(process);
    expect(read).toBe(true);
    expect(await on.rows()).toMatchObject([{ state: "running" }]);
    expect((await on.jobRow()).busyAt).not.toBe(0);
    on.wait(STUCK_MS + 1);
    expectOk(await process.transfer.scheduler.advance());
    expectOk(await process.transfer.scheduler.advance());
    expect(await on.rows()).toMatchObject([{ state: "settled", outcome: "failed", failure: { reason: "no-outcome" } }]);
    expect(await on.jobRow()).toMatchObject({ busyAt: 0 });
  });

  it("settles what a step that was under way changes after it, and waits for a run that began meanwhile", async () => {
    const on = await site([
      [page(1), []],
      [page(2), []],
    ]);
    const process = await imported(on);
    await on.quiet(process);
    expectOk(await process.transfer.cancel(on.job));
    await on.quiet(process);
    expectOk(await on.db.updateMany<EntryRow>(ENTRIES, { jobId: on.job, n: 0 }, { state: "pending", outcome: null }));
    on.wait(STUCK_MS / 2);
    expectOk(
      await on.db.updateMany<EntryRow>(
        ENTRIES,
        { jobId: on.job, n: 1 },
        { state: "running", outcome: null, runId: "late", updatedAt: START + STUCK_MS / 2 },
      ),
    );
    expectOk(await process.transfer.scheduler.advance());
    expect(await on.rows()).toMatchObject([{ state: "settled", outcome: "cancelled" }, { state: "running" }]);
    on.wait(STUCK_MS / 2 + 1);
    expectOk(await process.transfer.scheduler.advance());
    expect(await on.rows()).toMatchObject([{ outcome: "cancelled" }, { state: "running" }]);
    on.wait(STUCK_MS / 2);
    expectOk(await process.transfer.scheduler.advance());
    expect(await on.rows()).toMatchObject([{ outcome: "cancelled" }, { state: "settled", outcome: "failed" }]);
    expect(await on.jobRow()).toMatchObject({ busyAt: 0 });
  });

  it("looks through the entries once until transfer.advance runs, however many entries of another job end", async () => {
    const on = await site();
    let looks = 0;
    const process = await imported(on, {
      before: (_operation, collection) => {
        if (collection === ENTRIES) looks++;
      },
    });
    await on.quiet(process);
    expectOk(await process.transfer.cancel(on.job));
    await on.quiet(process);
    looks = 0;
    for (let end = 0; end < 5; end++) {
      process.transfer.scheduler.nudge();
      await on.quiet(process);
    }
    expect(looks).toBe(0);
    expectOk(await process.transfer.scheduler.advance());
    expect(looks).toBeGreaterThan(0);
  });

  it("leaves the entries of a cancelled check as the check left them", async () => {
    const on = await site();
    const process = await on.host();
    expectOk(await process.transfer.check(on.job, ANNA, "import"));
    expectOk(await process.transfer.cancel(on.job));
    const left = await on.rows();
    expectOk(await process.transfer.scheduler.advance());
    expect(await on.rows()).toEqual(left);
  });
});

const ADVANCE_FAILED = "transfer/default: advancing the jobs failed;";

async function leftToJudge(): Promise<Site> {
  let first = Number.POSITIVE_INFINITY;
  const check = async (on: Site, diesAt?: number): Promise<void> => {
    const process = await on.host({
      ...(diesAt === undefined ? {} : { diesAt }),
      before: async (operation, collection) => {
        if (collection === JOBS && (await on.rows()).every((row) => row.state === "settled"))
          first = Math.min(first, operation);
      },
    });
    expectOk(await process.transfer.check(on.job, ANNA, "import"));
    await on.drain(process);
  };
  await check(await site(TREE, { users: [page(9)] }));
  const on = await site(TREE, { users: [page(9)] });
  await check(on, first);
  on.queue.length = 0;
  expect(await on.jobRow()).toMatchObject({ phase: "checking", planned: true, busyAt: 0 });
  return on;
}

const HELD_WORK = [
  {
    work: "the end of a check",
    site: leftToJudge,
    start: async (_on: Site, process: Host) => Promise.resolve(process.transfer.scheduler.nudge()),
    holding: (job: JobRow) => job.phase === "checking" && job.planned && job.busyAt !== 0,
    end: "checked",
  },
  {
    work: "the plan of an import",
    site: async () => {
      const on = await site(TREE, { users: [page(9)] });
      await checked(on);
      return on;
    },
    start: async (on: Site, process: Host) =>
      expectOk(await process.transfer.confirm(on.job, ANNA, "overwrite", false)),
    holding: (job: JobRow) => job.phase === "importing" && !job.planned && job.busyAt !== 0,
    end: "finished",
  },
] as const;

type HeldWork = (typeof HELD_WORK)[number];
const outcomes = async (on: Site) =>
  (await on.rows()).map(({ n, area, state, check, outcome, reason, passes }) => ({
    n,
    area,
    state,
    check: check?.status,
    outcome,
    reason,
    passes,
  }));

async function undisturbed({ site: open, start, holding }: HeldWork) {
  const on = await open();
  const operations: Array<{ operation: number; collection: string | null }> = [];
  const process = await on.host({
    before: async (operation, collection) => {
      if (holding(await on.jobRow())) operations.push({ operation, collection });
    },
  });
  await start(on, process);
  await on.drain(process);
  return { operations, outcomes: await outcomes(on) };
}

describe.each(HELD_WORK)("a store that refuses a write of $work", (held) => {
  it.each(["answers an error", "throws"] as const)(
    "is asked again by the next transfer.advance, whichever write it was (it %s)",
    async (fault) => {
      const whole = await undisturbed(held);
      const first = whole.operations[0]?.operation ?? Number.NaN;
      for (const refused of [first - 1, ...whole.operations.map(({ operation }) => operation)]) {
        const on = await held.site();
        const process = await on.host({ fault: (operation) => (operation === refused ? fault : null) });
        await held.start(on, process);
        await on.drain(process);
        expect(on.errors, `at operation ${refused}`).toEqual([
          `${ADVANCE_FAILED} the next transfer.advance tries again`,
        ]);
        expect(await on.jobRow()).toMatchObject({ busyAt: 0 });
        expectOk(await process.transfer.scheduler.advance());
        await on.drain(process);
        expect(await on.phase(), `at operation ${refused}`).toBe(held.end);
        expect(await outcomes(on), `at operation ${refused}`).toEqual(whole.outcomes);
      }
    },
  );

  it.each(["answers an error", "throws"] as const)(
    "is asked again after stuckAfterSeconds, as the log says, when it refuses the release of the job as well (it %s)",
    async (fault) => {
      const whole = await undisturbed(held);
      for (const { operation: refused } of whole.operations) {
        const on = await held.site();
        let full = true;
        const process = await on.host({ fault: (operation) => (full && operation >= refused ? fault : null) });
        await held.start(on, process);
        await on.drain(process);
        expect(on.errors, `at operation ${refused}`).toEqual([
          `${ADVANCE_FAILED} transfer.advance tries again after stuckAfterSeconds`,
        ]);
        full = false;
        const left = await on.jobRow();
        expectOk(await process.transfer.scheduler.advance());
        expect(await on.jobRow()).toEqual(left);
        on.wait(STUCK_MS + 1);
        expectOk(await process.transfer.scheduler.advance());
        await on.drain(process);
        expect(await on.phase(), `at operation ${refused}`).toBe(held.end);
        expect(await outcomes(on), `at operation ${refused}`).toEqual(whole.outcomes);
      }
    },
  );

  it.each(["answers an error", "throws"] as const)(
    "goes on at once when an advance was asked for while it failed (it %s)",
    async (fault) => {
      const whole = await undisturbed(held);
      const refused = whole.operations[1]?.operation ?? Number.NaN;
      const on = await held.site();
      let asked: Promise<unknown> = Promise.resolve();
      const process: Host = await on.host({
        before: (operation) => {
          if (operation === refused) asked = process.transfer.scheduler.advance().catch(() => undefined);
        },
        fault: (operation) => (operation === refused ? fault : null),
      });
      await held.start(on, process);
      await on.drain(boundaryCast<Awaited<ReturnType<Site["host"]>>>(process, "host"));
      await asked;
      expect(on.errors).toHaveLength(1);
      expect(await on.phase()).toBe(held.end);
    },
  );
});

describe.each(HELD_WORK)("a process whose write fails in $work", (held) => {
  it("does not release the job for another one that holds it by then", async () => {
    const { operations } = await undisturbed(held);
    for (const { operation: refused } of operations) {
      const on = await held.site();
      const taken = START + 5 * STUCK_MS;
      const process = await on.host({
        before: async (operation) => {
          if (operation === refused) expectOk(await on.db.updateMany<JobRow>(JOBS, { id: on.job }, { busyAt: taken }));
        },
        fault: (operation) => (operation === refused ? "answers an error" : null),
      });
      await held.start(on, process);
      await on.quiet(process);
      expect(await on.jobRow(), `at operation ${refused}`).toMatchObject({ busyAt: taken });
    }
  });
});

describe("a store that refuses every write", () => {
  it("logs the failure of every job", async () => {
    const on = await site();
    const process = await on.host({ fault: () => "answers an error" });
    const importing = { ...(await on.jobRow()), phase: "importing", planned: false, conflictMode: "skip" } as const;
    expectOk(
      await on.db.updateMany<JobRow>(
        JOBS,
        { id: on.job },
        { phase: "importing", planned: false, conflictMode: "skip" },
      ),
    );
    expectOk(await on.db.createOne<JobRow>(JOBS, { ...importing, id: randomUUID() }));
    process.transfer.scheduler.nudge();
    await on.quiet(process);
    expect(on.errors).toEqual(
      Array.from({ length: 2 }, () => `${ADVANCE_FAILED} the next transfer.advance tries again`),
    );
  });
});

describe("a job whose plan fails every time", () => {
  it.each(["answers an error", "throws"] as const)(
    "is planned and logged once until transfer.advance runs, however many entries of another job end (the store %s)",
    async (fault) => {
      const on = await site(Array.from({ length: 12 }, (_, n): [string, FoundRef[]] => [page(n + 1), []]));
      await checked(on);
      const full = expectOk(
        await on.db.createOne<JobRow>(JOBS, {
          ...(await on.jobRow()),
          id: randomUUID(),
          phase: "importing",
          conflictMode: "skip",
          updatedAt: 0,
        }),
      ).id;
      let plans = 0;
      const process = await on.host({
        fault: (_operation, collection, filter) => {
          if (collection !== ENTRIES || boundaryCast<{ jobId?: string }>(filter, "host").jobId !== full) return null;
          plans++;
          return fault;
        },
      });
      expectOk(await process.transfer.confirm(on.job, ANNA, "skip", false));
      await on.drain(process);
      expect(await on.phase()).toBe("finished");
      expect(on.created).toHaveLength(12);
      expect(plans).toBe(1);
      expect(on.errors).toEqual([`${ADVANCE_FAILED} the next transfer.advance tries again`]);
      await process.transfer.scheduler.advance().catch(() => undefined);
      expect(plans).toBe(2);
    },
  );
});

describe.each(HELD_WORK)("a process that stalls for longer than stuckAfterSeconds in $work", (held) => {
  const takeOvers = [
    {
      meanwhile: "raised its entries",
      act: async (on: Site, other: Host) => {
        expectOk(await other.transfer.scheduler.advance());
        if ((await on.phase()) === "checked") expectOk(await other.transfer.confirm(on.job, ANNA, "overwrite", false));
        await on.quiet(other);
        expect(await on.jobRow()).toMatchObject({ phase: "importing", planned: true });
      },
    },
    {
      meanwhile: "finished the import",
      act: async (on: Site, other: Host) => {
        const process = boundaryCast<Awaited<ReturnType<Site["host"]>>>(other, "host");
        expectOk(await other.transfer.scheduler.advance());
        await on.drain(process);
        if ((await on.phase()) === "checked") expectOk(await other.transfer.confirm(on.job, ANNA, "overwrite", false));
        await on.drain(process);
        expect(await on.phase()).toBe("finished");
      },
    },
  ];

  it.each(takeOvers)("changes nothing more once another one $meanwhile", async ({ act }) => {
    const { operations } = await undisturbed(held);
    const reached = operations.filter(
      ({ operation }) => operations.find((earlier) => earlier.operation === operation - 1)?.collection !== JOBS,
    );
    expect(reached.length).toBeGreaterThan(1);
    const whole = await HELD_WORK[1].site();
    const process = await whole.host();
    expectOk(await process.transfer.confirm(whole.job, ANNA, "overwrite", false));
    await whole.drain(process);
    for (const { operation: stall } of reached) {
      const on = await held.site();
      const other = await on.host();
      let left: EntryRow[] = [];
      let job: JobRow | null = null;
      const late = await on.host({
        before: async (operation) => {
          if (operation !== stall) return;
          on.wait(STUCK_MS + 1);
          await act(on, other);
          left = await on.rows();
          job = await on.jobRow();
        },
      });
      await held.start(on, late);
      await on.quiet(late);
      expect(await on.rows(), `at operation ${stall}`).toEqual(left);
      expect(await on.jobRow(), `at operation ${stall}`).toEqual(job);
      await on.drain(late);
      expect(await on.phase(), `at operation ${stall}`).toBe("finished");
      expect(await outcomes(on), `at operation ${stall}`).toEqual(await outcomes(whole));
      const names = on.raised
        .filter(({ data }) => data.pass !== "check")
        .map(({ data }) => `${String(data.entry)}:${String(data.pass)}`);
      expect(names, `at operation ${stall}`).toHaveLength(new Set(names).size);
      expect(on.finished).toHaveLength(1);
      expect(on.errors).toEqual([]);
    }
  });
});
