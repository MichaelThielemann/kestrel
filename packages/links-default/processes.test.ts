import { describe, expect, it } from "vitest";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { ok } from "@michaelthielemann/kestrel/result";
import { createLinksDefault, INDEX, LINK_LIMIT_ERROR, type LinkEntry, type Links } from "./impl.ts";

type Point =
  | "before the rows are read"
  | "before the content is read"
  | "before the new rows are stored"
  | "before the old rows go";
const POINTS: Point[] = [
  "before the rows are read",
  "before the content is read",
  "before the new rows are stored",
  "before the old rows go",
];

const config = {
  timeoutMs: 1000,
  concurrency: 1,
  recheckAfterSeconds: 3600,
  userAgent: "test",
  allowPrivate: true,
  maxLinksPerDocument: 3,
  checkBudgetSeconds: 3600,
};

function site() {
  const docs = new Map<string, ContentDocument>();
  const notNeeded = () => Promise.reject(new Error("not needed"));
  const content: Content = {
    model: () => ({ types: { pages: { kind: "multi", fields: { text: "text" } } } }),
    validate: () => ({ ok: true, data: {} }),
    get: async (_type, id = "") => ok(docs.get(id) ?? null),
    list: async (_type, filter = {}, options = {}) => {
      const all = [...docs.values()].filter((doc) => matchesFilter(doc, filter)).sort((a, b) => (a.id < b.id ? -1 : 1));
      return ok({ items: all.slice(0, options.limit), total: all.length });
    },
    create: notNeeded,
    set: notNeeded,
    update: notNeeded,
    remove: notNeeded,
    removeTranslation: notNeeded,
  };
  const write = (id: string, ...hosts: string[]): void =>
    void docs.set(id, {
      id,
      createdAt: 1,
      updatedAt: 1,
      text: hosts.map((host) => `https://${host}.example`).join(" "),
    });
  return { docs, content, write };
}

async function processOn(db: Persistence, content: Content) {
  const armed = new Map<Point, () => Promise<void>>();
  const at = async (point: Point): Promise<void> => {
    const meanwhile = armed.get(point);
    armed.delete(point);
    await meanwhile?.();
  };
  const store: Persistence = {
    ...db,
    findMany: async (collection: string, ...rest: [never, never]) => {
      await at("before the rows are read");
      return db.findMany(collection, ...rest);
    },
    createMany: async (collection, rows) => {
      await at("before the new rows are stored");
      return db.createMany(collection, rows);
    },
    deleteMany: async (collection, filter) => {
      await at("before the old rows go");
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
  const links = await createLinksDefault(config, read, store, async () => ({ status: 200 }));
  return { links, interrupt: (point: Point, meanwhile: () => Promise<void>) => void armed.set(point, meanwhile) };
}

const rowsIn = async (db: Persistence): Promise<LinkEntry[]> => expectOk(await db.findMany<LinkEntry>(INDEX, {})).items;
const hostsIn = async (db: Persistence): Promise<string[]> =>
  (await rowsIn(db)).map(({ url }) => new URL(url).hostname.replace(".example", "")).sort();

describe("two processes that write the links of one document at once", () => {
  async function two(...hosts: string[]) {
    const pages = site();
    pages.write("p", ...hosts);
    const db = createFakePersistence();
    const [first, other] = [await processOn(db, pages.content), await processOn(db, pages.content)];
    expectOk(await other.links.rebuild());
    const save = async (links: Links, ...changed: string[]): Promise<void> => {
      pages.write("p", ...changed);
      expectOk(await links.extract("pages", "p"));
    };
    return { pages, db, first, other, save };
  }

  it.each(POINTS)("keep exactly what the other one saved %s of a rebuild", async (point) => {
    const { pages, db, first, other, save } = await two("oldest", "kept");
    pages.write("p", "old", "kept");
    first.interrupt(point, () => save(other.links, "new", "kept"));
    expectOk(await first.links.rebuild());
    expect(await hostsIn(db)).toEqual(["kept", "new"]);
  });

  it.each(POINTS)("keep exactly what the other one saved %s of a save", async (point) => {
    const { db, first, other, save } = await two("old", "kept");
    first.interrupt(point, () => save(other.links, "new", "kept"));
    await save(first.links, "older", "kept");
    expect(await hostsIn(db)).toEqual(["kept", "new"]);
  });

  it.each(POINTS)("store no link twice when the other one rebuilds %s of a rebuild", async (point) => {
    const { pages, db, first, other } = await two();
    pages.write("p", "a", "b");
    first.interrupt(point, async () => void expectOk(await other.links.rebuild()));
    expectOk(await first.links.rebuild());
    expect(await hostsIn(db)).toEqual(["a", "b"]);
  });

  it("remove the links that were stored twice at the next rebuild, and keep the result of the last check", async () => {
    const { db, first } = await two("a");
    expectOk(await first.links.check());
    expectOk(
      await db.createMany(
        INDEX,
        (await rowsIn(db)).map((row) => ({ ...row, id: "again" })),
      ),
    );
    expect(await rowsIn(db)).toHaveLength(2);
    expect(expectOk(await first.links.rebuild())).toEqual({ documents: 1, entries: 1 });
    expect(await rowsIn(db)).toEqual([
      expect.objectContaining({ url: "https://a.example", ok: true, status: 200 }) as unknown,
    ]);
  });

  it("count the links and not the row that marks the ones left out", async () => {
    const { db, first } = await two("a", "b", "c", "d");
    expect(expectOk(await first.links.extract("pages", "p"))).toBe(3);
    expect(expectOk(await first.links.rebuild())).toEqual({ documents: 1, entries: 3 });
    expect((await rowsIn(db)).filter(({ error }) => error === LINK_LIMIT_ERROR)).toHaveLength(1);
  });
});

describe("a process that has the store for itself", () => {
  it("asks for the rows and the content once and writes once for a save", async () => {
    const pages = site();
    pages.write("p", "a");
    const calls: string[] = [];
    const db = createFakePersistence();
    const counted: Persistence & { exclusive: boolean } = {
      ...db,
      exclusive: true,
      findMany: (...args: [string, never, never]) => (calls.push("findMany"), db.findMany(...args)),
      createMany: (...args) => (calls.push("createMany"), db.createMany(...args)),
      deleteMany: (...args) => (calls.push("deleteMany"), db.deleteMany(...args)),
    };
    const links = await createLinksDefault(
      config,
      { ...pages.content, get: (...args) => (calls.push("content"), pages.content.get(...args)) },
      counted,
      async () => ({ status: 200 }),
    );
    expectOk(await links.extract("pages", "p"));
    calls.length = 0;
    pages.write("p", "b");
    expectOk(await links.extract("pages", "p"));
    expect(calls.sort()).toEqual(["content", "createMany", "deleteMany", "findMany"]);
  });
});
