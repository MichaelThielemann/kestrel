import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { isErr } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite, type PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { recordingEvents } from "./__fixtures__/routed.ts";
import { createSitePaths, type SitePaths } from "./paths.ts";
import { routeWith, routesConfig, type Mounts, type Move } from "./routes.ts";
import {
  claimOf,
  derive,
  DOCS,
  META,
  PATHS,
  RUNS,
  type Base,
  type ClaimRow,
  type DocRow,
  type MetaRow,
  type RunRow,
} from "./table.ts";

const FIELDS: ContentModel["types"][string]["fields"] = {
  slug: { type: "slug", localized: true },
  title: { type: "text", localized: true },
  status: { type: "enum", options: ["draft", "published"], localized: true },
};
const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: { kind: "multi", fields: { ...FIELDS, parent: { type: "ref", to: "pages" } } },
    posts: { kind: "multi", fields: FIELDS },
    settings: { kind: "single", fields: { mounts: { type: "json" } } },
  },
};
const LOCALES = ["de", "en"];
const CONFIG = routesConfig({
  routes: {
    pages: routeWith({ home: "home", parentField: "parent", liveWhen: { status: "published" } }),
    posts: routeWith({ liveWhen: { status: "published" }, mount: true }),
  },
  mounts: { type: "settings", field: "mounts" },
});
const FORMAT = { defaultLocale: "de", locales: LOCALES, config: CONFIG };
const DAY = 24 * 60 * 60 * 1000;

interface Process {
  db: PersistenceSqlite;
  raw: Content;
  paths: SitePaths;
  emitted: Move[][];
  readByCollection: Map<string, number>;
}

interface Seams {
  now?: () => number;
  wrap?: (db: Persistence) => Persistence;
}

let dir = "";
let open: PersistenceSqlite[] = [];

beforeEach(() => {
  dir = tempDir("kestrel-site-stock-");
});
afterEach(() => {
  for (const db of open) db.close();
  open = [];
});

function counting(db: Persistence, read: Map<string, number>): Persistence {
  return new Proxy(db, {
    get(target, name, receiver) {
      if (name !== "findMany") return Reflect.get(target, name, receiver) as unknown;
      return async (collection: string, ...rest: [Parameters<Persistence["findMany"]>[1]]) => {
        const page = await target.findMany(collection, ...rest);
        if (page.ok) read.set(collection, (read.get(collection) ?? 0) + page.value.items.length);
        return page;
      };
    },
  });
}

async function startProcess(seams: Seams = {}): Promise<Process> {
  const db = createPersistenceSqlite({ file: join(dir, "site.db") });
  open.push(db);
  const raw = await createContentDefault(MODEL, db);
  const read = new Map<string, number>();
  const emitted: Move[][] = [];
  const stored = counting(db, read);
  const paths = await createSitePaths(CONFIG, {
    content: raw,
    db: seams.wrap?.(stored) ?? stored,
    events: recordingEvents(emitted),
    logger: silentLogger,
    ...(seams.now === undefined ? {} : { now: seams.now }),
  });
  return { db, raw, paths, emitted, readByCollection: read };
}

type Write = () => Promise<{ type: string; id: string; locale?: string }>;

async function save(
  p: Process,
  write: Write,
  end: "commit" | "rollback" = "commit",
): Promise<{ runId: string } | { code: string }> {
  const runId = randomUUID();
  let code: string | undefined;
  const outcome = await p.db.scope({ pipeline: "save", group: 1 }, async () => {
    const { type, id, locale } = await write();
    const indexed =
      type === "settings" ? await p.paths.indexMounts(runId) : await p.paths.index(type, id, runId, locale);
    if (isErr(indexed)) code = indexed.error.code;
    return code === undefined ? end : "rollback";
  });
  if (outcome.kind === "failed") throw new Error(outcome.error.message);
  return code === undefined ? { runId } : { code };
}

async function rows<T extends Document>(db: Persistence, collection: string): Promise<T[]> {
  return expectOk(await db.findMany<T>(collection, {}, { sort: { id: "asc" } })).items;
}

async function mountsOf(db: Persistence): Promise<Mounts> {
  return { posts: expectOk(await db.findOne<MetaRow>(META, { id: "mount:posts" }))?.ref ?? null };
}

async function basesFromContent(raw: Content): Promise<Base[]> {
  const bases: Base[] = [];
  for (const type of ["pages", "posts"]) {
    for (const locale of LOCALES) {
      for (const doc of expectOk(await raw.list(type, {}, { locale, sort: { id: "asc" }, limit: 1000 })).items) {
        const own = typeof doc.slug === "string" && doc.slug !== "" ? doc.slug : null;
        const parent = typeof doc.parent === "string" ? doc.parent : null;
        bases.push({
          type,
          docId: doc.id,
          locale,
          own,
          slug: own,
          live: doc.status === "published",
          parent,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        });
      }
    }
  }
  return bases;
}

const byId = <T extends { id: string }>(items: readonly T[]): T[] => [...items].sort((a, b) => (a.id < b.id ? -1 : 1));

async function fullDerivation(p: Process, before: readonly DocRow[]): Promise<DocRow[]> {
  return byId(derive(FORMAT, await basesFromContent(p.raw), before, await mountsOf(p.db)).rows);
}

async function expectStoredAsDerived(p: Process, before: readonly DocRow[]): Promise<void> {
  const stored = await rows<DocRow>(p.db, DOCS);
  expect(stored).toEqual(await fullDerivation(p, before));
  expect(await rows<ClaimRow>(p.db, PATHS)).toEqual(byId(stored.flatMap((r) => claimOf(r) ?? [])));
}

async function expectMemoryAsStored(p: Process): Promise<void> {
  const stored = await rows<DocRow>(p.db, DOCS);
  const { table } = p.paths;
  const documents = [...new Map(stored.map((r) => [`${r.type}/${r.docId}`, r])).values()];
  expect(byId(documents.flatMap((r) => table.rowsOf(r.type, r.docId)))).toEqual(stored);
  for (const row of stored) if (row.tail !== null) expect(table.claim(row.locale, row.tail).strong?.id).toBe(row.id);
  expect(table.mounts).toEqual(await mountsOf(p.db));
}

function generator(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const page =
  (p: Process, fields: Record<string, unknown>): Write =>
  async () => ({
    type: "pages",
    id: expectOk(await p.raw.create("pages", { title: "T", status: "published", ...fields })).id,
  });
const change =
  (p: Process, id: string, fields: Record<string, unknown>, locale = "de"): Write =>
  async () => {
    expectOk(await p.raw.update("pages", id, fields, { locale }));
    return { type: "pages", id, locale };
  };

describe("site/default path index: what a save reads", () => {
  it("reads the same number of stored rows with 50 and with 500 pages", async () => {
    const readBy = async (count: number): Promise<number> => {
      const p = await startProcess();
      const have = (await rows(p.db, "pages")).length;
      const outcome = await p.db.scope({ pipeline: "seed", group: 1 }, async () => {
        for (let i = have; i < count; i++)
          expectOk(await p.raw.create("pages", { slug: `s-${i}`, title: "S", status: "published" }));
        return "commit";
      });
      expect(outcome).toEqual({ kind: "settled", verdict: "commit" });
      const booted = await startProcess();
      expectOk(await booted.paths.resume());
      booted.readByCollection.clear();
      const saved = await save(booted, page(booted, { slug: `new-${count}` }));
      if (!("runId" in saved)) throw new Error(saved.code);
      await booted.paths.announce(saved.runId);
      return (
        (booted.readByCollection.get(DOCS) ?? 0) +
        (booted.readByCollection.get(PATHS) ?? 0) +
        (booted.readByCollection.get(RUNS) ?? 0)
      );
    };
    const small = await readBy(50);
    expect(await readBy(500)).toBe(small);
    expect(small).toBeLessThan(10);
  });

  it("gives a freed path to the document that waits for it, wherever that one lies", async () => {
    const p = await startProcess();
    const first = expectOk(await p.raw.create("pages", { slug: "a", title: "First", status: "published" }));
    await new Promise((resolve) => setTimeout(resolve, 2));
    const waiting = expectOk(await p.raw.create("pages", { slug: "a", title: "Waiting", status: "published" }));
    const below = expectOk(
      await p.raw.create("pages", { slug: "b", title: "Below", status: "published", parent: waiting.id }),
    );
    const booted = await startProcess();
    expect(booted.paths.pathsOf("pages", waiting.id, "reachable").de).toBeNull();
    const before = await rows<DocRow>(booted.db, DOCS);
    const saved = await save(booted, change(booted, first.id, { slug: "c" }));
    if (!("runId" in saved)) throw new Error(saved.code);
    await booted.paths.announce(saved.runId);
    await expectStoredAsDerived(booted, before);
    expect(booted.paths.pathsOf("pages", waiting.id, "reachable").de).toBe("/a");
    expect(booted.paths.pathsOf("pages", below.id, "reachable").de).toBe("/a/b");
  });
});

describe("site/default path index: below a document that lost its path", () => {
  it("refuses a page whose path another document holds, and stores a draft with the path it would have", async () => {
    const p = await startProcess();
    const winner = expectOk(await p.raw.create("pages", { slug: "a", title: "Winner", status: "published" }));
    await new Promise((resolve) => setTimeout(resolve, 2));
    const loser = expectOk(await p.raw.create("pages", { slug: "a", title: "Loser", status: "published" }));
    expectOk(await p.raw.create("pages", { slug: "b", title: "Below", status: "published", parent: winner.id }));
    const booted = await startProcess();
    expect(await save(booted, page(booted, { slug: "b", parent: loser.id }))).toEqual({ code: "CONFLICT" });
    const before = await rows<DocRow>(booted.db, DOCS);
    const saved = await save(booted, page(booted, { slug: "c", parent: loser.id, status: "draft" }));
    if (!("runId" in saved)) throw new Error(saved.code);
    await expectStoredAsDerived(booted, before);
    expect((await rows<DocRow>(booted.db, DOCS)).find((r) => r.own === "c")).toMatchObject({
      tail: "a/c",
      valid: false,
    });
  });
});

describe("site/default path index: memory plus newer runs equals a full read", () => {
  it.each([1, 2, 3, 4])(
    "for random saves of two processes on one file, rolled back and unannounced ones included (seed %i)",
    async (seed) => {
      const next = generator(seed);
      const written = await startProcess();
      for (const slug of ["a", "a", "b", "b", "b"])
        expectOk(await written.raw.create("pages", { slug, title: "T", status: "published" }));
      const processes = [await startProcess(), await startProcess()];
      const slugs = ["home", "a", "b", "c", "d", "en"];
      const pending: Array<{ p: Process; runId: string }> = [];
      let refused = 0;
      for (let step = 0; step < 90; step++) {
        const p = processes[next(2)]!;
        const pages = await rows(p.db, "pages");
        const posts = await rows(p.db, "posts");
        const some = pages[next(Math.max(pages.length, 1))]?.id;
        const other = next(3) === 0 ? (pages[next(Math.max(pages.length, 1))]?.id ?? null) : null;
        const post = posts[next(Math.max(posts.length, 1))]?.id;
        const slug = slugs[next(slugs.length)]!;
        const status = next(4) === 0 ? "draft" : "published";
        const locale = LOCALES[next(2)]!;
        const kind = next(10);
        const write: Write =
          kind < 3 || some === undefined || post === undefined
            ? async () => {
                const type = kind === 2 || post === undefined ? "posts" : "pages";
                return {
                  type,
                  id: expectOk(
                    await p.raw.create(type, {
                      slug,
                      title: "T",
                      status,
                      ...(type === "pages" ? { parent: other } : {}),
                    }),
                  ).id,
                };
              }
            : kind < 7
              ? change(p, some, { slug, title: "T", status }, locale)
              : kind === 7
                ? change(p, some, { parent: other })
                : kind === 8
                  ? async () => {
                      expectOk(await p.raw.remove("pages", some));
                      return { type: "pages", id: some };
                    }
                  : async () => {
                      expectOk(await p.raw.set("settings", { mounts: { posts: next(3) === 0 ? null : some } }));
                      return { type: "settings", id: "settings" };
                    };
        const before = await rows<DocRow>(p.db, DOCS);
        const saved = await save(p, write, next(6) === 0 ? "rollback" : "commit");
        if ("code" in saved) refused++;
        else pending.push({ p, runId: saved.runId });
        await expectStoredAsDerived(p, before);
        while (pending.length > next(4)) {
          const due = pending.splice(next(pending.length), 1)[0]!;
          await due.p.paths.announce(due.runId);
        }
      }
      expect(refused).toBeGreaterThan(5);
      expect(refused).toBeLessThan(70);
      for (const p of processes) {
        expectOk(await p.paths.resume());
        await expectMemoryAsStored(p);
      }
    },
  );

  it("two saves right after each other see each other before either is announced", async () => {
    const p = await startProcess();
    const first = await save(p, page(p, { slug: "a" }));
    expect(await save(p, page(p, { slug: "a" }))).toEqual({ code: "CONFLICT" });
    const second = await save(p, page(p, { slug: "b" }));
    if (!("runId" in first) || !("runId" in second)) throw new Error("both saves are free of conflicts");
    await p.paths.announce(second.runId);
    await expectMemoryAsStored(p);
    await p.paths.announce(first.runId);
    await expectMemoryAsStored(p);
    expect(
      p.emitted
        .flat()
        .map((m) => m.to)
        .sort(),
    ).toEqual(["/a", "/b"]);
  });

  it("a process that was idle for longer than runs are kept reads every row again", async () => {
    let clock = Date.now();
    const now = () => clock;
    const idle = await startProcess({ now });
    const busy = await startProcess({ now });
    const taken = await save(busy, page(busy, { slug: "a" }));
    if (!("runId" in taken)) throw new Error(taken.code);
    await busy.paths.announce(taken.runId);
    clock += 8 * DAY;
    expect(expectOk(await busy.paths.resume()).pruned).toBeGreaterThan(0);
    const before = await rows<DocRow>(idle.db, DOCS);
    expect(await save(idle, page(idle, { slug: "a" }))).toEqual({ code: "CONFLICT" });
    await expectStoredAsDerived(idle, before);
    expectOk(await idle.paths.resume());
    await expectMemoryAsStored(idle);
  });

  it("a running process learns what another one rebuilt at its start, and its save during that is refused", async () => {
    const running = await startProcess();
    const seen = await save(running, page(running, { slug: "a" }));
    if (!("runId" in seen)) throw new Error(seen.code);
    await running.paths.announce(seen.runId);
    const unindexed = expectOk(await running.raw.create("pages", { slug: "late", title: "Late", status: "published" }));
    let raced = false;
    await startProcess({
      wrap: (db) =>
        new Proxy(db, {
          get(target, name, receiver) {
            if (name !== "createOne") return Reflect.get(target, name, receiver) as unknown;
            return async (collection: string, row: RunRow) => {
              if (collection === RUNS && !raced) {
                raced = true;
                expect(await save(running, page(running, { slug: "between" }))).toEqual({ code: "TRANSIENT" });
              }
              return target.createOne<RunRow>(collection, row);
            };
          },
        }),
    });
    expect(raced).toBe(true);
    expectOk(await running.paths.resume());
    expect(running.paths.pathsOf("pages", unindexed.id, "reachable").de).toBe("/late");
    const again = await save(running, page(running, { slug: "late" }));
    expect(again).toEqual({ code: "CONFLICT" });
    const between = await save(running, page(running, { slug: "between" }));
    if (!("runId" in between)) throw new Error(between.code);
    await running.paths.announce(between.runId);
    await expectMemoryAsStored(running);
  });
});
