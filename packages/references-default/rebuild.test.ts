import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { MIGRATIONS, type Migrations, type PendingMigration } from "@michaelthielemann/kestrel-contracts/migrations";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context, type Step } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps, ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createReferencesDefault, INDEX, META, type IndexEntry, type References } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { gateAt, gatesAt, site, type Site, soleStore, targets } from "./site.fixture.ts";

const referencesOf = (content: Content, db: Persistence): References =>
  createReferencesDefault({ targets }, content, db, () => 1, createFakeMedia());

async function rowsOf(db: Persistence): Promise<string[]> {
  const rows = expectOk(await db.findMany<IndexEntry>(INDEX, {})).items;
  return rows
    .map((row) => [row.fromType, row.fromId, row.field, row.locale, row.toTarget, row.toId, row.via].join(" "))
    .sort();
}

async function rowsAtRest(content: Content): Promise<string[]> {
  const db = soleStore();
  expectOk(await referencesOf(content, db).rebuild());
  return rowsOf(db);
}

function busyFor(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

async function turnsDuring(work: Promise<unknown>): Promise<number> {
  let over = false;
  let turns = 0;
  const watching = (async () => {
    while (!over) {
      await new Promise((resolve) => setImmediate(resolve));
      turns += 1;
    }
  })();
  await work.finally(() => {
    over = true;
  });
  await watching;
  return turns;
}

describe("the rebuild gives the event loop its turn", () => {
  it("runs in steps bounded by time, not in one", async () => {
    const { content, hooks } = site(200);
    hooks.get = () => busyFor(2);
    const refs = referencesOf(content, soleStore());
    expect(await turnsDuring(refs.rebuild())).toBeGreaterThan(20);
  });

  it("re-checks the references in steps too, and leaves out an entry removed in between", async () => {
    const { content, hooks, docs } = site(120);
    const db = soleStore();
    const refs = referencesOf(content, db);
    for (const id of docs.keys()) docs.set(id, { ...docs.get(id)!, parent: randomUUID(), hero: null });
    expectOk(await refs.rebuild());
    hooks.list = () => {
      busyFor(2);
      return ok();
    };
    const scan = refs.scan();
    const removing = (async () => {
      await new Promise((resolve) => setImmediate(resolve));
      for (const id of [...docs.keys()].slice(0, 60)) {
        docs.delete(id);
        expectOk(await refs.unindex("pages", id));
      }
    })();
    expect(await turnsDuring(Promise.all([scan, removing]))).toBeGreaterThan(10);
    expectOk(await scan);
    expect(expectOk(await refs.report())).toHaveLength(60);
  });
});

describe("an index built while entries change is the index built at rest", () => {
  it("skips no entry when entries it has passed are deleted", async () => {
    const { content, docs, hooks } = site(400);
    const db = soleStore();
    const refs = referencesOf(content, db);
    let read = 0;
    hooks.get = async (id) => {
      read += 1;
      if (read !== 150) return;
      for (const passed of [...docs.keys()].filter((other) => other < id).slice(0, 100)) {
        docs.delete(passed);
        expectOk(await refs.unindex("pages", passed));
      }
    };
    expectOk(await refs.rebuild());
    hooks.get = undefined;
    expect(await rowsOf(db)).toEqual(await rowsAtRest(content));
    expect(await rowsOf(db)).toHaveLength(300);
  });

  it("keeps what is created, changed and deleted between its steps", async () => {
    const { content, docs, hooks, add } = site(300);
    const db = soleStore();
    const refs = referencesOf(content, db);
    for (const id of docs.keys()) expectOk(await refs.index("pages", id));
    hooks.get = () => busyFor(0.5);
    let over = false;
    let writes = 0;
    const editor = (async () => {
      while (!over) {
        await new Promise((resolve) => setImmediate(resolve));
        const ids = [...docs.keys()];
        const [changed, deleted] = [ids[(writes * 7919) % ids.length]!, ids[(writes * 104729 + 13) % ids.length]!];
        expectOk(await refs.index("pages", add({ hero: `m${writes}` })));
        docs.set(changed, { ...docs.get(changed)!, hero: null, parent: randomUUID() });
        expectOk(await refs.index("pages", changed));
        docs.delete(deleted);
        expectOk(await refs.unindex("pages", deleted));
        writes += 1;
      }
    })();
    const rebuilt = await refs.rebuild().finally(() => {
      over = true;
    });
    await editor;
    expectOk(rebuilt);
    hooks.get = undefined;
    expect(writes).toBeGreaterThan(5);
    expect(await rowsOf(db)).toEqual(await rowsAtRest(content));
  });

  it.each([1, 2, 3, 4, 5, 6])(
    "reads an entry again that was changed while it was being indexed, %i turns into it",
    async (turns) => {
      const { content, docs, hooks, add } = site();
      const db = soleStore();
      const refs = referencesOf(content, db);
      const id = add({ hero: "old" });
      const save = async (): Promise<void> => {
        for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
        docs.set(id, { ...docs.get(id)!, hero: "new" });
        expectOk(await refs.index("pages", id));
      };
      let saved: Promise<void> | undefined;
      hooks.get = () => {
        saved ??= save();
      };
      expectOk(await refs.rebuild());
      await saved;
      expect((await rowsOf(db)).map((row) => row.split(" ")[5])).toEqual(["new"]);
    },
  );

  it("keeps the entries of a document that comes back under its id while stale entries are removed", async () => {
    const { content, docs, hooks, add } = site(1);
    const db = soleStore();
    const refs = referencesOf(content, db);
    const id = add({ hero: "before" });
    expectOk(await refs.index("pages", id));
    docs.delete(id);
    hooks.get = async (asked) => {
      if (asked !== id || docs.has(id)) return;
      docs.set(id, { id, createdAt: 1, updatedAt: 1, type: "pages", hero: "after" });
      expectOk(await refs.index("pages", id));
    };
    expectOk(await refs.rebuild());
    hooks.get = undefined;
    expect(await rowsOf(db)).toEqual(await rowsAtRest(content));
    expect(await rowsOf(db)).toHaveLength(2);
  });
});

describe("an entry that is indexed again", () => {
  it("is never seen without its references by a request that reads in between", async () => {
    const { content, docs } = site(30);
    const db = soleStore();
    const seen = new Set<number>();
    const watched: Persistence = {
      ...db,
      async createMany(collection, rows) {
        seen.add((await rowsOf(db)).filter((row) => row.includes(" m1 ")).length);
        return db.createMany(collection, rows);
      },
      async deleteMany(collection, filter) {
        const deleted = await db.deleteMany(collection, filter);
        seen.add(expectOk(await refs.referrers("media", "m1")).length);
        return deleted;
      },
    };
    const refs = referencesOf(content, watched);
    for (const id of docs.keys()) expectOk(await refs.index("pages", id));
    seen.clear();
    for (const id of docs.keys()) expectOk(await refs.index("pages", id));
    expect([...seen]).toEqual([30]);
  });
});

interface Started {
  refs: References;
  health: () => ModuleHealth | undefined;
  stop: () => Promise<void>;
}

const running: Started[] = [];

async function start(
  content: Content,
  db: Persistence,
  logger: Logger = silentLogger,
  extra: Record<string, unknown> = {},
  migrations?: Migrations,
): Promise<Started> {
  const providers = new Map<string, unknown>([
    [CONTENT.name, content],
    [PERSISTENCE.name, db],
    [MEDIA.name, createFakeMedia()],
    [MIGRATIONS.name, migrations],
  ]);
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => boundaryCast<T>(providers.get(contract.name), "host"),
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger,
    root: process.cwd(),
    eventTriggers: [],
  };
  const refs = boundaryCast<References>(await module.setup(configSchema.parse({ targets, ...extra }), deps), "host");
  const started: Started = { refs, health: () => module.health?.(refs), stop: async () => module.teardown?.(refs) };
  running.push(started);
  return started;
}

const followed = (applied: readonly string[], pending: PendingMigration[] = []): Migrations => ({
  list: async () =>
    ok({ applied: applied.map((id) => ({ id, appliedAt: 1, documents: 0, durationMs: 1 })), pending: [...pending] }),
  check: () => Promise.reject(new Error("not needed")),
  apply: () => Promise.reject(new Error("not needed")),
});

const contextOf = (params: Record<string, string>, more: Partial<Context> = {}): Context => ({
  ...createContext({ trigger: { kind: "http", name: "t" }, params }),
  ...more,
});

describe("a start whose index has to be built", () => {
  afterEach(async () => {
    vi.useRealTimers();
    for (const started of running.splice(0)) await started.stop();
  });

  async function startedInTheMiddle(count = 40, logger: Logger = silentLogger) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const made = site(count);
    const gate = gateAt(made.hooks, 21);
    const db = soleStore();
    const starting = start(made.content, db, logger);
    await gate.waiting;
    await vi.advanceTimersByTimeAsync(1000);
    const started = await starting;
    const finish = async (): Promise<void> => {
      gate.open();
      await vi.waitFor(() => expect(started.refs.building()).toBeNull());
    };
    return { ...made, db, started, finish, gate };
  }

  it("is over before the module is ready when the build is quick", async () => {
    const { content } = site(30);
    const db = soleStore();
    const { refs, health } = await start(content, db);
    expect(refs.building()).toBeNull();
    expect(health()).toEqual({ ok: true });
    expect(await rowsOf(db)).toHaveLength(30);
  });

  it("goes on beside the server when the build takes longer, and says how far it is", async () => {
    const { started, finish, db } = await startedInTheMiddle();
    expect(started.refs.building()).toEqual({ done: 20, total: 40, failed: false });
    expect(started.health()).toEqual({
      ok: true,
      note: "the reference index is being built, 20 of 40 entries are done",
      progress: { what: "reference index", done: 20, total: 40 },
    });
    await finish();
    expect(started.health()).toEqual({ ok: true });
    expect(await rowsOf(db)).toHaveLength(40);
  });

  const needIndex: Array<[string, (steps: ReturnType<NonNullable<typeof module.steps>>) => Step, Context]> = [
    ["references.guard", (steps) => steps.guard("media"), contextOf({ id: "unused" })],
    ["references.guardAll", (steps) => steps.guardAll("media"), contextOf({}, { result: { ids: ["unused"] } })],
    [
      "references.dropReferenced",
      (steps) => steps.dropReferenced("media"),
      contextOf({}, { result: { ids: ["unused"] } }),
    ],
    ["references.referrers", (steps) => steps.referrers("media"), contextOf({ id: "unused" })],
    [
      "references.referrersMany",
      (steps) => steps.referrersMany("media"),
      contextOf({}, { payload: { ids: "unused" } }),
    ],
    ["references.report", (steps) => steps.report, contextOf({})],
    ["references.scan", (steps) => steps.scan, contextOf({})],
  ];

  it.each(needIndex)("refuses %s with 503 until the index is complete", async (_name, stepOf, ctx) => {
    const { started, finish } = await startedInTheMiddle();
    const step = stepOf(module.steps!(started.refs));
    expect(expectErr(await step(ctx), "TRANSIENT")).toMatchObject({
      status: 503,
      retryable: true,
      message: "references/default: the reference index cannot be read: it is being built, 20 of 40 entries are done",
      details: { reason: "reference-index-building", done: 20, total: 40, retryAfterSeconds: 5 },
      hint: expect.stringContaining("kestrel status") as unknown,
    });
    await finish();
    expectOk(await step(ctx));
  });

  it("goes on checking, writing and removing references, and a report scope needs no index", async () => {
    const { started, finish, docs, add, db, content } = await startedInTheMiddle();
    const steps = module.steps!(started.refs);
    const made = add({ hero: "m2" });
    const gone = [...docs.keys()].sort()[0]!;
    docs.delete(gone);
    expectOk(await steps.index("pages")(contextOf({}, { result: { id: made } })));
    expectOk(await steps.unindex("pages")(contextOf({ id: gone })));
    expectOk(await steps.check("pages")(contextOf({}, { payload: { title: "a" } })));
    expectOk(await steps.remap("pages")(contextOf({}, { payload: { title: "a" } })));
    expectOk(await steps.reportScope(contextOf({})));
    await finish();
    expect(await rowsOf(db)).toEqual(await rowsAtRest(content));
  });

  it("lets a rebuild asked for meanwhile read every entry again, after the one of the start", async () => {
    const { started, finish, docs, db, content } = await startedInTheMiddle();
    for (const [id, doc] of docs) docs.set(id, { ...doc, hero: "m3" });
    const asked = started.refs.rebuild();
    await finish();
    expect(expectOk(await asked)).toEqual({ documents: 40, entries: 40 });
    expect(await rowsOf(db)).toEqual(await rowsAtRest(content));
  });

  it("starts over at the next start when it was stopped in the middle", async () => {
    const { started, db, content, gate } = await startedInTheMiddle();
    const stopping = started.stop();
    gate.open();
    await stopping;
    expect(await rowsOf(db)).toHaveLength(21);
    vi.useRealTimers();
    const next = await start(content, db);
    expect(next.refs.building()).toBeNull();
    expect(await rowsOf(db)).toHaveLength(40);
  });

  it("counts an index left in the middle as unfinished for the configuration before, too", async () => {
    const { content, hooks } = site(40);
    const db = soleStore();
    await start(content, db);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const gate = gateAt(hooks, 21);
    const changed = start(content, db, silentLogger, { richtextLinks: true });
    await gate.waiting;
    await vi.advanceTimersByTimeAsync(1000);
    await changed;
    expect(expectOk(await db.findOne(META, { id: "extraction" }))).toMatchObject({ hash: "" });
    hooks.get = undefined;
    vi.useRealTimers();
    const lines: string[] = [];
    await start(content, db, { ...silentLogger, info: (message) => lines.push(message) });
    expect(lines).toEqual(["references/default: index rebuilt"]);
    gate.open();
  });

  it("says that a build failed, keeps refusing, and tries again by itself", async () => {
    const errors: Array<[string, Record<string, unknown> | undefined]> = [];
    const { started, hooks, gate } = await startedInTheMiddle(40, {
      ...silentLogger,
      error: (message, data) => errors.push([message, data]),
    });
    hooks.list = () => err(failure("TRANSIENT", "the store does not answer"));
    gate.open();
    await vi.waitFor(() => expect(started.refs.building()).toMatchObject({ failed: true }));
    expect(errors).toEqual([
      [
        expect.stringContaining("the reference index could not be built") as unknown,
        expect.objectContaining({ code: "TRANSIENT", error: "the store does not answer", retryInMs: 5000 }) as unknown,
      ],
    ]);
    expect(expectErr(await started.refs.referrers("media", "m1"), "TRANSIENT").message).toBe(
      "references/default: the reference index cannot be read: it could not be built, and the next attempt follows",
    );
    expect(started.health()).toMatchObject({ ok: true, progress: { failed: true } });
    hooks.list = undefined;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(started.refs.building()).toBeNull());
    expect(expectOk(await started.refs.referrers("media", "m1"))).toHaveLength(40);
  });
});

describe("a server beside one with another configuration", () => {
  afterEach(async () => {
    for (const started of running.splice(0)) await started.stop();
  });

  it("says why it refuses, reads the saved entries again by itself and answers then", async () => {
    const { content, docs, add } = site();
    const id = add({ hero: null, text: '<a href="kestrel:media:m9">m9</a>' });
    const db = createFakePersistence();
    const earlier = await start(content, db);
    const warned: Array<[string, Record<string, unknown> | undefined]> = [];
    const next = await start(
      content,
      db,
      { ...silentLogger, warn: (message, data) => warned.push([message, data]) },
      { richtextLinks: true },
    );
    const remove = () => module.steps!(next.refs).guard("media")(contextOf({ id: "m9" }));
    expectErr(await remove(), "CONFLICT");

    docs.set(id, { ...docs.get(id)!, title: "b" });
    expectOk(await module.steps!(earlier.refs).index("pages")(contextOf({}, { result: { id } })));
    expect(expectErr(await remove(), "TRANSIENT")).toMatchObject({
      status: 503,
      message:
        "references/default: the reference index cannot be read: a process with another configuration has saved entries, whose references are read again first",
      details: { reason: "reference-index-building", cause: "entries-outdated", retryAfterSeconds: 5 },
    });
    expect(warned).toEqual([
      [
        "references/default: the reference index cannot be read: a process with another configuration has saved entries, whose references are read again first",
        expect.objectContaining({
          cause: "entries-outdated",
          hint: expect.stringContaining(
            "end the processes that still run with another configuration or release",
          ) as unknown,
        }) as unknown,
      ],
    ]);
    await vi.waitFor(() => expect(next.refs.building()).toBeNull());
    expectErr(await remove(), "CONFLICT");
    expect(next.health()).toEqual({ ok: true });
  });
});

describe("a rebuild another process takes over", () => {
  afterEach(async () => {
    vi.useRealTimers();
    for (const started of running.splice(0)) await started.stop();
  });

  it("is not tried again, and the log says who builds the index next instead of promising an attempt", async () => {
    const { content, hooks } = site(3);
    const db = createFakePersistence();
    const warned: unknown[] = [];
    const errors: unknown[] = [];
    const started = await start(content, db, {
      ...silentLogger,
      warn: (message, data) => warned.push([message, data]),
      error: (message) => errors.push(message),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    hooks.get = async () => {
      hooks.get = undefined;
      await start(content, db, silentLogger, { richtextLinks: true });
    };
    const rebuilt = await module.steps!(started.refs).rebuild(contextOf({}));
    expect(expectErr(rebuilt, "TRANSIENT")).toMatchObject({
      message:
        "references/default: the rebuild of the reference index was given up, because another process has taken it over",
      details: { reason: "reference-index-taken-over" },
    });
    expect(warned).toEqual([
      [
        "references/default: the rebuild of the reference index was given up, because another process has taken it over; the next request that reads it builds it anew if it does not follow this configuration then",
        {
          reason: "reference-index-taken-over",
          hint: expect.stringContaining("end the processes that still run with another configuration") as unknown,
        },
      ],
    ]);
    let read = 0;
    hooks.get = () => void (read += 1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect([errors, read]).toEqual([[], 0]);
    expectErr(await started.refs.referrers("media", "m1"), "TRANSIENT");
    hooks.get = undefined;
    await vi.waitFor(async () => expect(expectOk(await started.refs.referrers("media", "m1"))).toHaveLength(3));
  });
});

describe("a rebuild that is asked for", () => {
  afterEach(async () => {
    vi.useRealTimers();
    for (const started of running.splice(0)) await started.stop();
  });

  const move = ({ docs }: Site, hero: string): void => {
    for (const [id, doc] of docs) docs.set(id, { ...doc, hero });
  };

  async function complete(count = 40, logger: Logger = silentLogger) {
    const made = site(count);
    const db = soleStore();
    const started = await start(made.content, db, logger);
    expect(started.refs.building()).toBeNull();
    const steps = module.steps!(started.refs);
    return {
      made,
      db,
      started,
      rebuild: () => steps.rebuild(contextOf({})),
      remove: (id: string) => steps.guard("media")(contextOf({ id })),
    };
  }

  const hashOf = async (db: Persistence): Promise<unknown> =>
    expectOk(await db.findOne<{ id: string; hash: string }>(META, { id: "extraction" }))?.hash;

  it("refuses deletes from the call on until every changed entry is indexed", async () => {
    const { made, rebuild, remove } = await complete();
    move(made, "m2");
    const gate = gateAt(made.hooks, 21);
    const asked = rebuild();
    expectErr(await remove("m2"), "TRANSIENT");
    await gate.waiting;
    expect(expectErr(await remove("m2"), "TRANSIENT")).toMatchObject({
      status: 503,
      details: { reason: "reference-index-building", done: 20, total: 40 },
    });
    gate.open();
    expect(expectOk(await asked).result).toEqual({ documents: 40, entries: 40 });
    expectErr(await remove("m2"), "CONFLICT");
    expectOk(await remove("m1"));
  });

  it("is made up for at the next start, which refuses deletes until then, when the process ends in the middle", async () => {
    const { made, db, started, rebuild } = await complete();
    move(made, "m2");
    const gate = gateAt(made.hooks, 21);
    const asked = rebuild();
    await gate.waiting;
    const stopping = started.stop();
    gate.open();
    await stopping;
    expectErr(await asked, "TRANSIENT");
    expect(await hashOf(db)).toBe("");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const again = gateAt(made.hooks, 1);
    const starting = start(made.content, db);
    await again.waiting;
    await vi.advanceTimersByTimeAsync(1000);
    const next = await starting;
    const remove = module.steps!(next.refs).guard("media");
    expectErr(await remove(contextOf({ id: "m2" })), "TRANSIENT");
    again.open();
    await vi.waitFor(() => expect(next.refs.building()).toBeNull());
    expectErr(await remove(contextOf({ id: "m2" })), "CONFLICT");
  });

  it("keeps deletes refused when an earlier rebuild ends before it", async () => {
    const { made, db, started, rebuild, remove } = await complete();
    const [first, second] = gatesAt(made.hooks, 1, 101);
    const valid = await hashOf(db);
    const earlier = rebuild();
    await first!.waiting;
    move(made, "m2");
    const later = rebuild();
    first!.open();
    await second!.waiting;
    expect(started.refs.building()).toEqual({ done: 20, total: 40, failed: false });
    expectErr(await remove("m2"), "TRANSIENT");
    expect(await hashOf(db)).toBe("");
    second!.open();
    expectOk(await earlier);
    expectErr(await remove("m2"), "CONFLICT");
    expect(await hashOf(db)).toBe(valid);
    expectOk(await later);
  });

  it.each([
    ["at the same time", 0],
    ["while the first one runs", 21],
  ])("lets a scan behind each of two rebuilds run, the second asked for %s", async (_when, at) => {
    const { made, started, rebuild } = await complete();
    const { scan } = module.steps!(started.refs);
    const thenScan = async () => {
      expectOk(await rebuild());
      return scan(contextOf({}));
    };
    const [gate] = gatesAt(made.hooks, at);
    const first = thenScan();
    if (at > 0) await gate!.waiting;
    const second = thenScan();
    gate!.open();
    expect(expectOk(await first).result).toEqual({ checked: 40, broken: 40 });
    expect(expectOk(await second).result).toEqual({ checked: 40, broken: 40 });
  });

  it("answers a rebuild that throws with the result of the one asked for after it", async () => {
    const { made, started, rebuild } = await complete();
    const gate = gateAt(made.hooks, 21);
    const first = rebuild();
    await gate.waiting;
    const second = rebuild();
    made.hooks.list = () => {
      made.hooks.list = undefined;
      throw new Error("the driver broke");
    };
    gate.open();
    expect(expectOk(await first).result).toEqual({ documents: 40, entries: 40 });
    expectOk(await second);
    expect(started.refs.building()).toBeNull();
  });

  it("answers a rebuild with the failure of the one asked for after it, and is complete after the next attempt", async () => {
    const { made, started, rebuild } = await complete();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const [ofFirst, ofSecond] = gatesAt(made.hooks, 1, 81);
    const first = rebuild();
    await ofFirst!.waiting;
    const second = rebuild();
    ofFirst!.open();
    await ofSecond!.waiting;
    made.hooks.list = () => err(failure("TRANSIENT", "the store does not answer"));
    ofSecond!.open();
    expectErr(await first, "TRANSIENT");
    expectErr(await second, "TRANSIENT");
    made.hooks.list = undefined;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(started.refs.building()).toBeNull());
  });

  it("keeps deletes refused when the build of the start ends before it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const made = site(40);
    const [boot, own] = gatesAt(made.hooks, 21, 101);
    const db = soleStore();
    const starting = start(made.content, db);
    await boot!.waiting;
    await vi.advanceTimersByTimeAsync(1000);
    const { refs } = await starting;
    move(made, "m2");
    const asked = refs.rebuild();
    boot!.open();
    await own!.waiting;
    expect(refs.building()).toEqual({ done: 20, total: 40, failed: false });
    expectErr(await refs.referrers("media", "m2"), "TRANSIENT");
    expect(await hashOf(db)).toBe("");
    own!.open();
    expect(expectOk(await asked)).toEqual({ documents: 40, entries: 40 });
    expect(expectOk(await refs.referrers("media", "m2"))).toHaveLength(40);
    expect(await hashOf(db)).toMatch(/./);
  });

  it("fails, keeps deletes refused and tries again when the index cannot be marked as unfinished", async () => {
    const errors: string[] = [];
    const { made, db, started, rebuild, remove } = await complete(40, {
      ...silentLogger,
      error: (message) => errors.push(message),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    move(made, "m2");
    const update = vi
      .spyOn(db, "updateMany")
      .mockResolvedValueOnce(err(failure("TRANSIENT", "the disk is full", { details: { reason: "storage-full" } })));
    const failed = expectErr(await rebuild(), "TRANSIENT");
    expect(failed.message).toBe(
      "references/default: the reference index was not rebuilt, and a start before the next attempt may take it for complete, because it could not be marked as unfinished: the disk is full",
    );
    expect(failed.details).toEqual({ reason: "storage-full" });
    expect(started.refs.building()).toMatchObject({ failed: true });
    expectErr(await remove("m2"), "TRANSIENT");
    expect(errors).toHaveLength(1);
    update.mockRestore();
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(started.refs.building()).toBeNull());
    expectErr(await remove("m2"), "CONFLICT");
  });

  it("is tried again by the module when it throws", async () => {
    const errors: Array<Record<string, unknown> | undefined> = [];
    const { made, started, rebuild, remove } = await complete(40, {
      ...silentLogger,
      error: (_message, data) => errors.push(data),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    move(made, "m2");
    made.hooks.get = () => {
      made.hooks.get = undefined;
      throw new Error("the driver broke");
    };
    await expect(rebuild()).rejects.toThrow("the driver broke");
    expect(started.refs.building()).toMatchObject({ failed: true });
    expectErr(await remove("m2"), "TRANSIENT");
    expect(errors).toEqual([expect.objectContaining({ error: "the driver broke", retryInMs: 5000 })]);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(started.refs.building()).toBeNull());
    expectErr(await remove("m2"), "CONFLICT");
  });

  it("is tried again by the module when it fails, and an attempt of somebody else ends the waiting", async () => {
    const errors: string[] = [];
    const { made, started, rebuild } = await complete(40, {
      ...silentLogger,
      error: (message) => errors.push(message),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    made.hooks.list = () => err(failure("TRANSIENT", "the store does not answer"));
    expectErr(await rebuild(), "TRANSIENT");
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(errors).toHaveLength(2));
    made.hooks.list = undefined;
    let reads = 0;
    made.hooks.get = () => {
      reads += 1;
    };
    expectOk(await rebuild());
    expect(started.refs.building()).toBeNull();
    const read = reads;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads).toBe(read);
    expect(errors).toHaveLength(2);
  });
});

describe("a start after a migration", () => {
  afterEach(async () => {
    for (const started of running.splice(0)) await started.stop();
  });

  it("has the index built by itself once a read finds a migration that was applied since, one build for all reads", async () => {
    const made = site(40);
    const db = soleStore();
    const applied: string[] = [];
    const lines: string[] = [];
    const { refs } = await start(
      made.content,
      db,
      { ...silentLogger, info: (message) => lines.push(message) },
      {},
      followed(applied),
    );
    lines.length = 0;
    for (const [id, doc] of made.docs) made.docs.set(id, { ...doc, hero: "m2" });
    applied.push("move");
    const { guard, guardAll } = module.steps!(refs);
    const answers = await Promise.all([
      guard("media")(contextOf({ id: "m2" })),
      guardAll("media")(contextOf({}, { result: { ids: ["m2"] } })),
      guard("media")(contextOf({ id: "m2" })),
    ]);
    for (const answer of answers)
      expect(expectErr(answer, "TRANSIENT").details).toMatchObject({ reason: "reference-index-building" });
    await vi.waitFor(() => expect(refs.building()).toBeNull());
    expectErr(await guard("media")(contextOf({ id: "m2" })), "CONFLICT");
    expectOk(await guard("media")(contextOf({ id: "m1" })));
    expect(lines).toEqual(["references/default: index rebuilt"]);
  });

  it("tries the build a read has started again when it fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const made = site(5);
    const applied: string[] = [];
    const errors: string[] = [];
    const { refs } = await start(
      made.content,
      soleStore(),
      { ...silentLogger, error: (message) => errors.push(message) },
      {},
      followed(applied),
    );
    applied.push("move");
    made.hooks.list = () => err(failure("TRANSIENT", "the store does not answer"));
    expectErr(await refs.referrers("media", "m1"), "TRANSIENT");
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(refs.building()).toMatchObject({ failed: true });
    made.hooks.list = undefined;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(refs.building()).toBeNull());
    expect(expectOk(await refs.referrers("media", "m1"))).toHaveLength(5);
    vi.useRealTimers();
  });

  it("refuses to read the index while a migration is not applied, and says which one", async () => {
    const pending = [{ id: "move", collection: "pages" }];
    const applied: string[] = [];
    const { refs, health } = await start(site(5).content, soleStore(), silentLogger, {}, followed(applied, pending));
    const text =
      "the reference index cannot be read: it misses the references in entries that wait for a migration that is not applied: move (pages)";
    expect(health()).toEqual({ ok: true, note: text });
    const refused = expectErr(await module.steps!(refs).guard("media")(contextOf({ id: "m1" })), "TRANSIENT");
    expect(refused).toMatchObject({
      status: 503,
      retryable: false,
      message: `references/default: ${text}`,
      hint: expect.stringContaining("migrations.apply") as unknown,
    });
    expect(refused.details).toEqual({ reason: "reference-index-migration-pending", migrations: ["move"] });
    applied.push(...pending.splice(0).map(({ id }) => id));
    expect(expectErr(await refs.referrers("media", "m1"), "TRANSIENT").details).toMatchObject({
      reason: "reference-index-building",
    });
    await vi.waitFor(() => expect(refs.building()).toBeNull());
    expect(health()).toEqual({ ok: true });
    expect(expectOk(await refs.referrers("media", "m1"))).toHaveLength(5);
  });

  it("refuses a request that asks for the applied migrations when a rebuild is asked for", async () => {
    const migrations = followed([]);
    const { refs } = await start(site(5).content, soleStore(), silentLogger, {}, migrations);
    let rebuilding: Promise<unknown> | undefined;
    const answer = await migrations.list();
    vi.spyOn(migrations, "list").mockImplementationOnce(async () => {
      rebuilding = refs.rebuild();
      return answer;
    });
    expect(expectErr(await refs.referrers("media", "m2"), "TRANSIENT").details).toMatchObject({
      reason: "reference-index-building",
    });
    await rebuilding;
    expect(expectOk(await refs.referrers("media", "m2"))).toEqual([]);
  });

  it("lets a request without ids pass while the index cannot be read, since it asks nothing of it", async () => {
    const { refs } = await start(
      site(5).content,
      soleStore(),
      silentLogger,
      {},
      followed([], [{ id: "move", collection: "pages" }]),
    );
    const { guardAll, dropReferenced } = module.steps!(refs);
    const guarded = contextOf({}, { result: { ids: [], folder: "f1" } });
    expect(expectOk(await guardAll("media")(guarded)).result).toEqual({ ids: [], folder: "f1" });
    expect(expectOk(await dropReferenced("media")(contextOf({}, { result: { ids: [] } }))).result).toEqual({
      ids: [],
      skipped: [],
    });
    expectErr(await guardAll("media")(contextOf({}, { result: { ids: ["m1"] } })), "TRANSIENT");
  });

  it("logs the first refusal over a migration that is not applied, once per process", async () => {
    const warned: Array<{ message: string; hint: unknown }> = [];
    const { refs } = await start(
      site(5).content,
      soleStore(),
      { ...silentLogger, warn: (message, data) => warned.push({ message, hint: data?.hint }) },
      {},
      followed([], [{ id: "move", collection: "pages" }]),
    );
    expect(warned).toEqual([]);
    for (let asked = 0; asked < 3; asked += 1) expectErr(await refs.referrers("media", "m1"), "TRANSIENT");
    expect(warned).toEqual([
      {
        message:
          "references/default: deletes, usage lists and the report of missing targets are refused with 503, because the reference index misses the references in entries that wait for a migration that is not applied: move (pages)",
        hint: expect.stringContaining("migrations.apply") as unknown,
      },
    ]);
  });

  it("asks once per request which migrations are applied, and refuses when that cannot be read", async () => {
    const migrations = followed([]);
    const { refs } = await start(site(5).content, soleStore(), silentLogger, {}, migrations);
    const list = vi.spyOn(migrations, "list");
    const { guard, guardAll, dropReferenced, referrersMany } = module.steps!(refs);
    const ids = ["m2", "m3", "m4"];
    for (const run of [
      () => guard("media")(contextOf({ id: "m2" })),
      () => guardAll("media")(contextOf({}, { result: { ids } })),
      () => dropReferenced("media")(contextOf({}, { result: { ids } })),
      () => referrersMany("media")(contextOf({}, { payload: { ids } })),
    ]) {
      list.mockClear();
      expectOk(await run());
      expect(list).toHaveBeenCalledTimes(1);
      list.mockResolvedValueOnce(err(failure("TRANSIENT", "the store does not answer")));
      expect(expectErr(await run(), "TRANSIENT").message).toBe(
        "references/default: the applied migrations could not be read: the store does not answer",
      );
    }
  });

  const ledger = (...ids: string[]): Migrations => followed(ids);

  it.each(["a rebuild that was asked for", "the build of a start"])(
    "indexes everything again after %s ended with the process, whatever it had written by then",
    async (kind) => {
      const asked = kind === "a rebuild that was asked for";
      const outcomes: Array<{ writes: number; allowed: number }> = [];
      for (let writes = 0, over = false; !over; writes += 1) {
        const made = site(6);
        const db = soleStore();
        let left = Number.POSITIVE_INFINITY;
        let died = (): void => {};
        const death = new Promise<false>((resolve) => (died = () => resolve(false)));
        const alive = <R>(work: () => Promise<R>): Promise<R> => {
          if (left > 0) {
            left -= 1;
            return work();
          }
          died();
          return new Promise<R>(() => {});
        };
        const mortal: Persistence = {
          ...db,
          createOne: (collection, data) => alive(() => db.createOne(collection, data)),
          createMany: (collection, rows) => alive(() => db.createMany(collection, rows)),
          updateOne: (collection, id, patch) => alive(() => db.updateOne(collection, id, patch)),
          deleteOne: (collection, id) => alive(() => db.deleteOne(collection, id)),
          deleteMany: (collection, filter) => alive(() => db.deleteMany(collection, filter)),
        };
        const refs = referencesOf(made.content, mortal);
        const changed = createReferencesDefault(
          { targets, richtextLinks: true },
          made.content,
          mortal,
          Date.now,
          createFakeMedia(),
        );
        expectOk(await refs.rebuild());
        for (const [id, doc] of made.docs) made.docs.set(id, { ...doc, hero: `of-${id}` });
        left = writes;
        over = await Promise.race([(asked ? refs.rebuild() : changed.reconcile()).then(() => true), death]);

        const next = await start(
          made.content,
          db,
          silentLogger,
          asked ? {} : { richtextLinks: true },
          asked && writes === 0 ? ledger("move") : undefined,
        );
        const remove = module.steps!(next.refs).guard("media");
        const answers = await Promise.all([...made.docs.keys()].map((id) => remove(contextOf({ id: `of-${id}` }))));
        outcomes.push({ writes, allowed: answers.filter((answer) => answer.ok).length });
      }
      expect(outcomes.length).toBeGreaterThan(12);
      expect(outcomes.filter(({ allowed }) => allowed > 0)).toEqual([]);
    },
  );

  async function builds(content: Content, db: Persistence, migrations?: Migrations): Promise<boolean> {
    const lines: string[] = [];
    await start(content, db, { ...silentLogger, info: (message) => lines.push(message) }, {}, migrations);
    return lines.includes("references/default: index rebuilt");
  }

  it("builds the index anew once per applied migration, also when nobody asked for a rebuild", async () => {
    const made = site(5);
    const db = soleStore();
    expect(await builds(made.content, db)).toBe(true);
    expect(await builds(made.content, db, ledger())).toBe(false);
    for (const [id, doc] of made.docs) made.docs.set(id, { ...doc, hero: "m2" });
    expect(await builds(made.content, db, ledger("first"))).toBe(true);
    expect(await rowsOf(db)).toEqual(await rowsAtRest(made.content));
    expect(await builds(made.content, db, ledger("first"))).toBe(false);
    expect(await builds(made.content, db, ledger("second", "first"))).toBe(true);
    expect(await builds(made.content, db, ledger("first", "second"))).toBe(false);
  });
});
