import { describe, expect, it } from "vitest";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createReferencesDefault, INDEX, type IndexEntry, type References } from "./impl.ts";
import { site, targets, type Site } from "./site.fixture.ts";

type Point = "before the rows are read" | "before the content is read" | "before the new rows are stored" | "before the old rows go";
const POINTS: Point[] = ["before the rows are read", "before the content is read", "before the new rows are stored", "before the old rows go"];

function processOn(db: Persistence, content: Content) {
  let armed: { point: Point; meanwhile: () => Promise<void> } | undefined;
  const at = async (point: Point): Promise<void> => {
    if (armed?.point !== point) return;
    const { meanwhile } = armed;
    armed = undefined;
    await meanwhile();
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
  return { refs: createReferencesDefault({ targets }, read, store, () => 1, createFakeMedia()), interrupt: (point: Point, meanwhile: () => Promise<void>) => void (armed = { point, meanwhile }) };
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
