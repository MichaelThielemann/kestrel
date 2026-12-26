import { afterEach, describe, expect, it, vi } from "vitest";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createReferencesDefault, INDEX, META, type IndexEntry, type References, type ReferencesError } from "./impl.ts";
import { OUTDATED } from "./owner.ts";
import { site, targets, type Site } from "./site.fixture.ts";

type Point = "before the rows are read" | "before the content is read" | "before the new rows are stored" | "before the old rows go";
const POINTS: Point[] = ["before the rows are read", "before the content is read", "before the new rows are stored", "before the old rows go"];

const PLAIN = { type: "object", properties: { image: { type: "string" } } };
const MARKED = { type: "object", properties: { image: { type: "string", "x-kestrel-ref": "media" } } };

function processOn(db: Persistence, content: Content, schema: Record<string, unknown> = PLAIN) {
  const armed = new Map<Point, () => Promise<void>>();
  const at = async (point: Point): Promise<void> => {
    const meanwhile = armed.get(point);
    armed.delete(point);
    await meanwhile?.();
  };
  const store: Persistence = {
    ...db,
    findMany: async (collection: string, ...rest: [never, never]) => {
      if (collection === INDEX) await at("before the rows are read");
      return db.findMany(collection, ...rest);
    },
    createMany: async (collection, rows) => {
      if (collection === INDEX) await at("before the new rows are stored");
      return db.createMany(collection, rows);
    },
    deleteMany: async (collection, filter) => {
      if (collection === INDEX) await at("before the old rows go");
      return db.deleteMany(collection, filter);
    },
  };
  const read: Content = {
    ...content,
    get: async (type, id, options) => {
      await at("before the content is read");
      return content.get(type, id, options);
    },
  };
  return { refs: createReferencesDefault({ targets, schemas: { "pages.body": { schema } } }, read, store, () => 1, createFakeMedia()), interrupt: (point: Point, meanwhile: () => Promise<void>) => void armed.set(point, meanwhile) };
}

const targetsIn = async (db: Persistence): Promise<string[]> => expectOk(await db.findMany<IndexEntry>(INDEX, {})).items.map(({ toId }) => toId).sort();
const users = async (refs: References, id: string): Promise<number> => expectOk(await refs.referrers("media", id)).length;

async function save({ docs }: Site, refs: References, id: string, change: Record<string, unknown>): Promise<void> {
  docs.set(id, { ...docs.get(id)!, ...change });
  expectOk(await refs.index("pages", id));
}

describe("two processes that write the references of one entry at once", () => {
  async function two(hero: string | null = "old") {
    const pages = site();
    const id = pages.add({ hero });
    const db = createFakePersistence();
    const [building, other] = [processOn(db, pages.content), processOn(db, pages.content)];
    expectOk(await other.refs.reconcile());
    return { pages, id, db, building, other };
  }

  it.each(POINTS)("keep exactly what a save of the other one stored %s", async (point) => {
    const { pages, id, db, building, other } = await two();
    building.interrupt(point, () => save(pages, other.refs, id, { hero: "new" }));
    expectOk(await building.refs.rebuild());
    expect(await targetsIn(db)).toEqual(["new"]);
    expect([await users(building.refs, "new"), await users(building.refs, "old")]).toEqual([1, 0]);
  });

  it.each(POINTS)("keep nothing of an entry the other one has emptied %s", async (point) => {
    const { pages, id, db, building, other } = await two();
    building.interrupt(point, () => save(pages, other.refs, id, { hero: null }));
    expectOk(await building.refs.rebuild());
    expect(await targetsIn(db)).toEqual([]);
  });

  it.each(POINTS)("keep nothing of an entry the other one has deleted %s", async (point) => {
    const { pages, id, db, building, other } = await two();
    building.interrupt(point, async () => {
      pages.docs.delete(id);
      expectOk(await other.refs.unindex("pages", id));
    });
    expectOk(await building.refs.rebuild());
    expect(await targetsIn(db)).toEqual([]);
  });

  it.each(POINTS)("store every reference once when the other one builds the index as well %s", async (point) => {
    const { db, building, other } = await two();
    building.interrupt(point, async () => void expectOk(await other.refs.rebuild()));
    expectOk(await building.refs.rebuild());
    expect(await targetsIn(db)).toEqual(["old"]);
  });

  it.each(POINTS)("never leave a reference of the stored entry out, not even for a moment, when the other one saves %s", async (point) => {
    const { pages, id, db, building, other } = await two();
    const seen: string[][] = [];
    const watched = processOn({ ...db, deleteMany: async (...args) => db.deleteMany(...args).finally(async () => void seen.push(await targetsIn(db))) }, pages.content);
    watched.interrupt(point, () => save(pages, other.refs, id, { hero: "new" }));
    expectOk(await watched.refs.rebuild());
    expect(building).toBeDefined();
    expect(seen.filter((rows) => !rows.includes(String(pages.docs.get(id)?.hero)))).toEqual([]);
  });

  it("remove a reference that is stored twice when one of them builds the index", async () => {
    const { db, building, other } = await two();
    const [row] = expectOk(await db.findMany<IndexEntry>(INDEX, {})).items;
    expectOk(await db.createOne(INDEX, { ...row!, id: "twice" }));
    expectOk(await building.refs.rebuild());
    expect(await targetsIn(db)).toEqual(["old"]);
    expect(await users(other.refs, "old")).toBe(1);
  });
});

describe("two processes with different configurations on one store", () => {
  async function releases() {
    const pages = site();
    const id = pages.add({ hero: "h", body: { image: "used" } });
    const db = createFakePersistence();
    const earlier = processOn(db, pages.content, PLAIN).refs;
    expectOk(await earlier.reconcile());
    const next = processOn(db, pages.content, MARKED).refs;
    expectOk(await next.reconcile());
    return { pages, id, db, earlier, next };
  }

  const refusedFor = async (refs: References, cause: string): Promise<void> => {
    const refusal = { status: 503, retryable: true, details: { reason: "reference-index-building", cause, retryAfterSeconds: 5 }, hint: expect.stringMatching(/./) as unknown };
    const reads: Array<() => Promise<Result<unknown, ReferencesError>>> = [() => refs.referrers("media", "used"), () => refs.referrersMany("media", ["used"]), () => refs.report(), () => refs.scan()];
    for (const read of reads) expect(expectErr(await read(), "TRANSIENT")).toMatchObject(refusal);
  };

  it("refuse every read of the index after the earlier one has saved, until the saved entry is read again", async () => {
    const { pages, id, db, earlier, next } = await releases();
    expect(await users(next, "used")).toBe(1);
    await save(pages, earlier, id, { body: { image: "used too" } });
    await refusedFor(next, "entries-outdated");
    expect(expectOk(await next.reconcile())).toEqual({ rebuilt: false });
    expect([await users(next, "used too"), await users(next, "used"), await users(next, "h")]).toEqual([1, 0, 1]);
    expect(expectOk(await db.count(OUTDATED, {}))).toBe(0);
  });

  it("read the entries the earlier one has saved again at the next start, and no other", async () => {
    const { pages, id, db, earlier } = await releases();
    const other = pages.add({ hero: "h2" });
    await save(pages, earlier, id, { title: "b" });
    const read = new Set<string>();
    pages.hooks.get = (asked) => void read.add(asked);
    const restarted = processOn(db, pages.content, MARKED).refs;
    expect(expectOk(await restarted.reconcile())).toEqual({ rebuilt: false });
    expect([...read]).toEqual([id]);
    expect(read.has(other)).toBe(false);
    expect(await users(restarted, "used")).toBe(1);
  });

  it("keep a note of an entry the earlier one saves again while it is being read", async () => {
    const { pages, id, db, earlier } = await releases();
    await save(pages, earlier, id, { title: "b" });
    const restarted = processOn(db, pages.content, MARKED);
    restarted.interrupt("before the old rows go", () => save(pages, earlier, id, { body: { image: "last" } }));
    expectOk(await restarted.refs.reconcile());
    await refusedFor(restarted.refs, "entries-outdated");
    expectOk(await restarted.refs.reconcile());
    expect(await users(restarted.refs, "last")).toBe(1);
  });

  it("end the reading of noted entries while the earlier one goes on saving", async () => {
    const { pages, id, db, earlier } = await releases();
    const restarted = processOn(db, pages.content, MARKED);
    const again = async (): Promise<void> => {
      await save(pages, earlier, id, { title: "b" });
      restarted.interrupt("before the content is read", again);
    };
    await again();
    expect(expectOk(await restarted.refs.reconcile())).toEqual({ rebuilt: false });
    await refusedFor(restarted.refs, "entries-outdated");
  });

  it("refuse a read during which the earlier one saves", async () => {
    const { pages, id, db, earlier } = await releases();
    const reading = processOn(db, pages.content, MARKED);
    expectOk(await reading.refs.reconcile());
    reading.interrupt("before the rows are read", () => save(pages, earlier, id, { title: "b" }));
    expect(expectErr(await reading.refs.referrers("media", "used"), "TRANSIENT").details).toMatchObject({ cause: "entries-outdated" });
  });

  it.each(POINTS)("never leave out what the next one has found, when it builds the index %s of a save of the earlier one", async (point) => {
    const pages = site();
    const id = pages.add({ hero: "h", body: { image: "used" } });
    const db = createFakePersistence();
    const [earlier, next] = [processOn(db, pages.content, PLAIN), processOn(db, pages.content, MARKED).refs];
    expectOk(await earlier.refs.reconcile());
    const answers: Array<number | string> = [];
    const ask = async (): Promise<void> => {
      const found = await next.referrers("media", "used");
      answers.push(found.ok ? found.value.length : found.error.code);
    };
    earlier.interrupt(point, async () => {
      expectOk(await next.reconcile());
      await ask();
      for (const later of POINTS) earlier.interrupt(later, ask);
    });
    await save(pages, earlier.refs, id, { title: "b" });
    await ask();
    expect(answers[0]).toBe(1);
    expect(answers.filter((answer) => answer !== 1 && answer !== "TRANSIENT")).toEqual([]);
    expectOk(await next.reconcile());
    expect(await users(next, "used")).toBe(1);
  });

  it("read past a noted entry of a type only the earlier one knows", async () => {
    const { db, next } = await releases();
    expectOk(await db.createOne(OUTDATED, { fromType: "events", fromId: "e1" }));
    expectOk(await db.createMany(INDEX, [{ fromType: "events", fromId: "e1", field: "hero", toTarget: "media", toId: "h", via: "field", broken: false }]));
    await refusedFor(next, "entries-outdated");
    expect(expectOk(await next.reconcile())).toEqual({ rebuilt: false });
    expect(await users(next, "h")).toBe(1);
  });

  it("answer the earlier one by its own configuration once it has built the index again, as after an update that was taken back", async () => {
    const { earlier, next } = await releases();
    await refusedFor(earlier, "other-configuration");
    expect(expectOk(await earlier.reconcile())).toMatchObject({ rebuilt: true });
    expect([await users(earlier, "h"), await users(earlier, "used")]).toEqual([1, 0]);
    await refusedFor(next, "other-configuration");
  });

  it("give a build up that the other one takes over, and never call it complete", async () => {
    const pages = site();
    pages.add({ hero: "h", body: { image: "used" } });
    const db = createFakePersistence();
    const [earlier, next] = [processOn(db, pages.content, PLAIN), processOn(db, pages.content, MARKED)];
    next.interrupt("before the new rows are stored", async () => void expectOk(await earlier.refs.rebuild()));
    expect(expectOk(await next.refs.reconcile())).toEqual({ rebuilt: false });
    await refusedFor(next.refs, "other-configuration");
    next.interrupt("before the new rows are stored", async () => void expectOk(await earlier.refs.rebuild()));
    expect(expectErr(await next.refs.rebuild(), "TRANSIENT")).toMatchObject({ details: { reason: "reference-index-taken-over" }, hint: expect.stringContaining("references.rebuild") as unknown });
  });
});

describe("a process that finds the index unfinished", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function unfinished() {
    const pages = site(3);
    const db = createFakePersistence();
    const reading = processOn(db, pages.content).refs;
    expectOk(await reading.reconcile());
    expectOk(await db.updateOne(META, "extraction", { hash: "", pulse: 1 }));
    let read = 0;
    pages.hooks.get = () => void (read += 1);
    return { db, reading, reads: () => read };
  }
  const cause = async (refs: References): Promise<unknown> => expectErr(await refs.referrers("media", "m1"), "TRANSIENT").details?.cause;

  it("waits for the process that builds it, and builds nothing itself", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { db, reading, reads } = await unfinished();
    const asked: unknown[] = [];
    reading.watchReads({ outdated: (doubt) => asked.push(doubt), pending: () => {} });
    for (let pulse = 2; pulse < 6; pulse += 1) {
      expect(await cause(reading)).toBe("other-process");
      vi.advanceTimersByTime(4_000);
      expectOk(await db.updateOne(META, "extraction", { pulse }));
    }
    expect([asked, reads()]).toEqual([[], 0]);
  });

  it("builds it anew once that process has not gone on for five seconds", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { reading } = await unfinished();
    const asked: unknown[] = [];
    reading.watchReads({ outdated: (doubt) => asked.push(doubt), pending: () => {} });
    expect(await cause(reading)).toBe("other-process");
    vi.advanceTimersByTime(5_000);
    expect(await cause(reading)).toBe("stopped-halfway");
    expect(asked).toEqual(["stopped-halfway"]);
    expect(expectOk(await reading.reconcile())).toMatchObject({ rebuilt: true });
    expect(await users(reading, "m1")).toBe(3);
  });
});

describe("a process that has the store for itself", () => {
  it("reads and writes no more for a save than the rows and the content of the entry", async () => {
    const pages = site();
    const id = pages.add({ hero: "h" });
    const calls: string[] = [];
    const db = createFakePersistence();
    const counted: Persistence & { exclusive: boolean } = {
      ...db,
      exclusive: true,
      findOne: (collection, filter) => (calls.push(`findOne ${collection}`), db.findOne(collection, filter)),
      findMany: (collection: string, ...rest: [never, never]) => (calls.push(`findMany ${collection}`), db.findMany(collection, ...rest)),
      createOne: (collection, data) => (calls.push(`createOne ${collection}`), db.createOne(collection, data)),
      createMany: (collection, data) => (calls.push(`createMany ${collection}`), db.createMany(collection, data)),
      deleteMany: (collection, filter) => (calls.push(`deleteMany ${collection}`), db.deleteMany(collection, filter)),
    };
    pages.hooks.get = () => void calls.push("content");
    const refs = createReferencesDefault({ targets }, pages.content, counted, () => 1, createFakeMedia());
    expectOk(await refs.reconcile());
    calls.length = 0;
    expectOk(await refs.index("pages", id));
    expect(calls.sort()).toEqual(["content", "createMany references_index", "deleteMany references_index", "findMany references_index"]);
  });
});
