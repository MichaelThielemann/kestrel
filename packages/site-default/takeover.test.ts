import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { modelOf, MOUNTED, TOP_LEVEL } from "./__fixtures__/mounted.ts";
import {
  expectComplete,
  gate,
  saveIn,
  startingProcess,
  type Gate,
  type SiteProcess,
  type Starting,
} from "./__fixtures__/processes.ts";
import { LATE_ROWS_MS } from "./rebuildRuns.ts";
import { routesHash, type RoutesConfig } from "./routes.ts";
import { DOCS, META, PATHS, RUNS, type DocRow, type MetaRow } from "./table.ts";

const MODEL = modelOf(["de", "en"]);
const LEASE_MS = 200;
const COMPARED = /^info: .*every stored path.*took over.*7 days/;
const CORRECTED = /^info: .*corrected.*took over/;
const said = (p: SiteProcess): string[] => p.log.map(({ level, message }) => `${level}: ${message}`);
const POSTS = 1_100;

let dir = "";
let opened: PersistenceSqlite[] = [];
let running: SiteProcess[] = [];
let ahead = 0;

beforeEach(() => {
  dir = tempDir("kestrel-site-takeover-");
  ahead = 0;
});
afterEach(async () => {
  for (const { paths } of running) await paths.end();
  for (const db of opened) db.close();
  opened = [];
  running = [];
});

const starting = (
  config: RoutesConfig,
  wrap?: (db: Persistence) => Persistence,
  model: ContentModel = MODEL,
): Promise<Starting> =>
  startingProcess(
    {
      file: join(dir, "site.db"),
      model,
      config,
      shared: true,
      leaseMs: LEASE_MS,
      now: () => Date.now() + ahead,
      ...(wrap === undefined ? {} : { wrap }),
    },
    opened,
  );
async function up({ started }: Starting): Promise<SiteProcess> {
  const p = await started;
  running.push(p);
  await expect.poll(() => p.paths.building() ?? p.paths.comparing(), { timeout: 5_000 }).toBeNull();
  return p;
}

type Write = (collection: unknown, target: unknown, patch: unknown) => boolean;
const idOf = (target: unknown): unknown => (isRecord(target) ? target.id : target);

const standingBefore =
  (matches: Write, held: Gate) =>
  (db: Persistence): Persistence => {
    let isHeld = false;
    return new Proxy(db, {
      get(target, name, receiver) {
        const original: unknown = Reflect.get(target, name, receiver);
        if (typeof original !== "function" || !/^(create|update|delete)/.test(String(name))) return original;
        return async (...args: unknown[]) => {
          if (!isHeld && matches(args[0], args[1], args[2])) {
            isHeld = true;
            await held.stand();
          }
          return Reflect.apply(original, target, args) as unknown;
        };
      },
    });
  };

const ROWS: Write = (collection) => collection === DOCS || collection === PATHS;
const creating =
  (collection: string, id?: string): Write =>
  (into, target, patch) =>
    into === collection && patch === undefined && (id === undefined ? Array.isArray(target) : idOf(target) === id);

const HASH: Write = (collection, target, patch) =>
  collection === META && idOf(target) === "routes" && isRecord(patch) && typeof patch.hash === "string";
const MOMENTS: Array<[string, Write]> = [
  ["it takes the number of its run", (collection, target) => collection === META && idOf(target) === "seq"],
  [
    "it empties the stored configuration",
    (collection, target, patch) =>
      collection === META && idOf(target) === "routes" && isRecord(patch) && patch.hash === null,
  ],
  ["it stores its run", (collection) => collection === RUNS],
  ["it stores the mounts", (collection, target) => collection === META && String(idOf(target)).startsWith("mount:")],
  [
    "its run counts",
    (collection, _target, patch) => collection === RUNS && isRecord(patch) && patch.announced === false,
  ],
  ["it names its configuration", HASH],
];

async function seeded(): Promise<string> {
  const p = await up(await starting(TOP_LEVEL));
  const create = async (type: string, slug: string): Promise<string> => {
    let id = "";
    const save = async () => (id = expectOk(await p.raw.create(type, { slug, title: slug, status: "published" })).id);
    expect(await saveIn(p, type, save)).toBeNull();
    return id;
  };
  const blog = await create("pages", "blog");
  const post = await create("posts", "p");
  expectOk(await p.raw.set("settings", { mounts: { posts: blog } }));
  return post;
}

async function expectRepaired(processes: SiteProcess[], post: string): Promise<void> {
  const routes = expectOk(await processes[0]!.db.findOne<MetaRow>(META, { id: "routes" }));
  const owner = processes.find(({ paths }) => routesHash(paths.config, MODEL) === routes?.hash);
  expect(owner, "the stored configuration is that of one of the processes").toBeDefined();
  expectOk(await owner!.paths.resume());
  await expectComplete(owner!);
  const restarted = await up(await starting(MOUNTED));
  expect(restarted.paths.pathsOf("posts", post, "reachable").de).toBe("/blog/p");
  await expectComplete(restarted);
}

describe("site/default: a process that another one with other routes took the writing of the paths over from", () => {
  it.each(MOMENTS)(
    "leaves no path of the other under its own routes when it stood still before %s",
    async (_moment, write) => {
      const post = await seeded();
      const held = gate();
      const next = await starting(MOUNTED, standingBefore(write, held));
      await held.reached;
      const earlier = await up(await starting(TOP_LEVEL));
      held.open();
      await expectRepaired([earlier, await up(next)], post);
    },
    20_000,
  );

  it.each(MOMENTS)(
    "leaves none either when the other is not done as it goes on before %s",
    async (_moment, write) => {
      const post = await seeded();
      const held = gate();
      const next = await starting(MOUNTED, standingBefore(write, held));
      await held.reached;
      const busy = gate();
      const earlier = await starting(
        TOP_LEVEL,
        standingBefore(
          (collection, target, patch) => collection === DOCS || collection === PATHS || HASH(collection, target, patch),
          busy,
        ),
      );
      await Promise.race([busy.reached, earlier.started]);
      held.open();
      await new Promise((resolve) => setTimeout(resolve, LEASE_MS / 4));
      busy.open();
      await expectRepaired(await Promise.all([up(earlier), up(next)]), post);
    },
    20_000,
  );

  it("names its configuration over no rows of a running process either, which replaces them for site.planRebuild", async () => {
    const post = await seeded();
    const busy = gate();
    const earlier = await up(await starting(TOP_LEVEL, standingBefore(HASH, busy)));
    const outcome = await earlier.db.scope({ pipeline: "seed", group: 1 }, async () => {
      for (let i = 0; i < POSTS; i += 1)
        expectOk(await earlier.raw.create("posts", { slug: `p-${i}`, title: "P", status: "published" }));
      return "commit";
    });
    expect(outcome.kind).toBe("settled");
    const held = gate();
    const next = await starting(MOUNTED, standingBefore(HASH, held));
    await held.reached;
    const planned = earlier.paths.planRebuild();
    await busy.reached;
    held.open();
    await new Promise((resolve) => setTimeout(resolve, LEASE_MS / 4));
    busy.open();
    await planned;
    await expectRepaired([earlier, await up(next)], post);
  }, 30_000);
});

describe("site/default: a process that computed the paths before another one began to replace them and stopped halfway", () => {
  const LOCK: Write = (collection, target, patch) =>
    collection === META && idOf(target) === "build" && isRecord(patch) && patch.ref !== null;
  const COUNTED: Write = (collection, _target, patch) =>
    collection === RUNS && isRecord(patch) && patch.announced === false;
  const RESERVING = { ...MOUNTED, reservedPaths: ["/api"] };

  const titled = async (p: SiteProcess, id: string): Promise<void> =>
    void expectOk(await p.raw.update("posts", id, { title: "Past the index" }));
  const addressesIn = async (p: SiteProcess): Promise<Array<string | null>> =>
    expectOk(await p.db.findMany<DocRow>(DOCS, { type: "posts", locale: "de" })).items.map(({ tail }) => tail);

  it.each<[string, RoutesConfig, number]>([
    ["compares its own paths", MOUNTED, 0],
    ["compares its own paths, with more entries than it computes one by one", MOUNTED, 600],
    ["starts with changed routes", RESERVING, 0],
    ["starts with changed routes, with more entries than it computes one by one", RESERVING, 600],
  ])(
    "leaves no path of the other when it %s",
    async (_case, config, more) => {
      const post = await seeded();
      const before = await up(await starting(TOP_LEVEL));
      await before.db.scope({ pipeline: "seed", group: 1 }, async () => {
        for (let i = 0; i < more; i += 1)
          expectOk(await before.raw.create("posts", { slug: `p-${i}`, title: "P", status: "published" }));
        return "commit";
      });
      const own = await up(await starting(MOUNTED));
      await titled(own, post);
      const held = gate();
      const planned = await starting(config, standingBefore(LOCK, held));
      await held.reached;
      const dead = gate();
      await starting(TOP_LEVEL, standingBefore(COUNTED, dead));
      await dead.reached;
      held.open();
      const p = await up(planned);
      expect(new Set((await addressesIn(p)).map((tail) => tail?.split("/")[0]))).toEqual(new Set(["blog"]));
      await expectComplete(p);
      await expectComplete(await up(await starting(config)));
    },
    20_000,
  );

  it("lets no process store a path over the rows of the other while it computes its own again", async () => {
    const post = await seeded();
    const own = await up(await starting(MOUNTED));
    const plan = expectOk(await own.paths.planRebuild());
    await titled(own, post);
    const held = gate();
    const again = gate();
    let isReleased = false;
    const AFTER_RELEASE: Write = (collection, target, patch) => {
      if (collection === META && idOf(target) === "build" && isRecord(patch) && patch.ref === null) isReleased = true;
      return isReleased && LOCK(collection, target, patch);
    };
    const planned = await starting(MOUNTED, (db) =>
      standingBefore(AFTER_RELEASE, again)(standingBefore(LOCK, held)(db)),
    );
    await held.reached;
    const dead = gate();
    await starting(TOP_LEVEL, standingBefore(COUNTED, dead));
    await dead.reached;
    held.open();
    await again.reached;
    const refused = { code: "TRANSIENT", details: { reason: "site-paths-building" } };
    expect(await saveIn(own, "posts", async () => post)).toMatchObject(refused);
    expect(await own.paths.applyRebuild(plan, null)).toMatchObject({ ok: false, error: refused });
    again.open();
    await expectComplete(await up(planned));
  }, 20_000);

  it.each<[string, string, Write]>([
    ["finishes", "a claim", (collection) => collection === PATHS],
    ["dies as well", "a claim", (collection) => collection === PATHS],
    ["finishes", "its run", (collection) => collection === RUNS],
    ["dies as well", "its run", (collection) => collection === RUNS],
  ])(
    "leaves no path of the other when that one only stood still, goes on and %s, having stood before it stored %s",
    async (end, _before, write) => {
      const post = await seeded();
      const stalled = gate();
      const dead = gate();
      const other = await starting(MOUNTED, (db) => standingBefore(write, stalled)(standingBefore(COUNTED, dead)(db)));
      await stalled.reached;
      const held = gate();
      const config = { ...TOP_LEVEL, reservedPaths: ["/api"] };
      const planned = await starting(config, standingBefore(LOCK, held));
      await held.reached;
      if (end === "finishes") dead.open();
      stalled.open();
      await (end === "finishes" ? up(other) : dead.reached);
      held.open();
      const p = await up(planned);
      expect(p.paths.pathsOf("posts", post, "reachable").de).toBe("/p");
      await expectComplete(p);
      await expectComplete(await up(await starting(config)));
    },
    20_000,
  );

  it("stores the paths in site.planRebuild while the other stands still, also when that one then goes on", async () => {
    const post = await seeded();
    const own = await up(await starting(MOUNTED));
    await titled(own, post);
    const stalled = gate();
    const other = await starting(MOUNTED, standingBefore(ROWS, stalled));
    await stalled.reached;
    const plan = expectOk(await own.paths.planRebuild());
    stalled.open();
    const p = await up(other);
    expectOk(await own.paths.applyRebuild(plan, null));
    await expectComplete(own);
    await expectComplete(p);
  }, 20_000);

  it("applies no plan made from the rows of a stopped rebuild", async () => {
    await seeded();
    const own = await up(await starting(MOUNTED));
    const plan = expectOk(await own.paths.planRebuild());
    expect(await own.paths.applyRebuild({ ...plan, stoppedAt: 1 }, null)).toMatchObject({
      ok: false,
      error: { code: "TRANSIENT", details: { reason: "site-paths-building" } },
    });
  });

  it.each<[string, number, Write]>([
    ["replaced a few paths", 0, COUNTED],
    ["replaced more paths than one group stores", POSTS, COUNTED],
    ["took the lock and replaced none", 0, (collection, target) => collection === META && idOf(target) === "seq"],
  ])(
    "is replaced by a running process with site.planRebuild and site.applyRebuild when the other %s",
    async (_case, more, write) => {
      const post = await seeded();
      const own = await up(await starting(MOUNTED));
      await own.db.scope({ pipeline: "seed", group: 1 }, async () => {
        for (let i = 0; i < more; i += 1)
          expectOk(await own.raw.create("posts", { slug: `p-${i}`, title: "P", status: "published" }));
        return "commit";
      });
      const dead = gate();
      await starting(TOP_LEVEL, standingBefore(write, dead));
      await dead.reached;
      const refused = { code: "TRANSIENT", details: { reason: "site-paths-building" } };
      expect(await saveIn(own, "posts", async () => post)).toMatchObject(refused);
      const plan = expectOk(await own.paths.planRebuild());
      expectOk(await own.paths.applyRebuild(plan, null));
      expect(await saveIn(own, "posts", async () => post)).toBeNull();
      await expectComplete(own);
      await expectComplete(await up(await starting(MOUNTED)));
    },
    30_000,
  );

  it("lets a running process save again once the start of another one has finished the rebuild", async () => {
    const post = await seeded();
    const own = await up(await starting(MOUNTED));
    const dead = gate();
    await starting(TOP_LEVEL, standingBefore(COUNTED, dead));
    await dead.reached;
    expect(await saveIn(own, "posts", async () => post)).toMatchObject({
      code: "TRANSIENT",
      details: { reason: "site-paths-building" },
    });
    const started = await up(await starting(MOUNTED));
    expect(await saveIn(own, "posts", async () => post)).toBeNull();
    expect(own.paths.pathsOf("posts", post, "reachable").de).toBe("/blog/p");
    await expectComplete(own);
    await expectComplete(started);
  }, 20_000);

  it("says at the next starts why they compare every path, and that they only compare", async () => {
    await seeded();
    const dead = gate();
    await starting(MOUNTED, standingBefore(COUNTED, dead));
    await dead.reached;
    await up(await starting(MOUNTED));
    const held = gate();
    const next = await (await starting(MOUNTED, standingBefore(LOCK, held))).started;
    await held.reached;
    expect({ building: next.paths.building(), comparing: next.paths.comparing() }).toEqual({
      building: null,
      comparing: { failed: false },
    });
    held.open();
    await expect.poll(() => next.paths.comparing()).toBeNull();
    running.push(next);
    expect(said(next)).toEqual([expect.stringMatching(COMPARED)]);
  }, 20_000);

  it("names its configuration when the other emptied the name and nothing is left to change", async () => {
    const post = await seeded();
    const own = await up(await starting(MOUNTED));
    await titled(own, post);
    const held = gate();
    const planned = await starting(MOUNTED, standingBefore(LOCK, held));
    await held.reached;
    expect(await saveIn(own, "posts", async () => post)).toBeNull();
    const dead = gate();
    await starting(TOP_LEVEL, standingBefore(ROWS, dead));
    await dead.reached;
    held.open();
    const p = await up(planned);
    expect(expectOk(await p.db.findOne<MetaRow>(META, { id: "routes" }))?.hash).toBe(routesHash(MOUNTED, MODEL));
    await expectComplete(p);
  }, 20_000);

  it("removes the rows of a language only the other one knew", async () => {
    await seeded();
    const held = gate();
    const planned = await starting(MOUNTED, standingBefore(LOCK, held));
    await held.reached;
    await up(await starting(TOP_LEVEL, undefined, modelOf(["de", "en", "fr"])));
    held.open();
    await expectComplete(await up(planned));
  }, 20_000);
});

describe("site/default: a process that stood still right before it replaces a part of the rows, until another one took over and finished", () => {
  const PARTS = ["the old claims go", "the new claims are stored", "the old rows go", "the new rows are stored"];
  const CONFIGS: Array<[string, RoutesConfig]> = [
    ["the same routes", MOUNTED],
    ["other routes", { ...TOP_LEVEL, reservedPaths: ["/api"] }],
  ];

  it.each(CONFIGS.flatMap(([name, config]) => PARTS.map((part, at) => ({ name, config, part, at }))))(
    "leaves none of its late rows when $part and the other has $name",
    async ({ config, at }) => {
      await seeded();
      const held = gate();
      let seen = 0;
      const late = await starting(
        MOUNTED,
        standingBefore((...write) => ROWS(...write) && seen++ === at, held),
      );
      await held.reached;
      const taker = await up(await starting(config));
      held.open();
      const p = await up(late);
      await expectComplete(p);
      expectOk(await taker.paths.resume());
      const routes = expectOk(await p.db.findOne<MetaRow>(META, { id: "routes" }));
      expect(routes?.hash).toBe(routesHash(MOUNTED, MODEL));
      await expectComplete(await up(await starting(MOUNTED)));
    },
    20_000,
  );

  it.each(PARTS.map((part, at) => ({ part, at })))(
    "is repaired by the next start when it ends right after $part",
    async ({ at }) => {
      await seeded();
      const held = gate();
      const dead = gate();
      let seen = 0;
      let isWritten = false;
      const AFTER: Write = () => {
        const isNext = isWritten;
        isWritten = seen > at;
        return isNext;
      };
      await starting(MOUNTED, (db) =>
        standingBefore((...write) => ROWS(...write) && seen++ === at, held)(standingBefore(AFTER, dead)(db)),
      );
      await held.reached;
      await up(await starting(MOUNTED));
      held.open();
      await dead.reached;
      await expectComplete(await up(await starting(MOUNTED)));
    },
    20_000,
  );

  it("is repaired without a start by site.resumePaths once LATE_ROWS_MS have passed, and only once", async () => {
    await seeded();
    const held = gate();
    const dead = gate();
    let isWritten = false;
    const OLD_ROWS: Write = (collection, target) =>
      collection === DOCS && !Array.isArray(target) && isRecord(target) && !isWritten;
    const AFTER: Write = (collection, target) => {
      const isNext = isWritten;
      isWritten ||= OLD_ROWS(collection, target, undefined);
      return isNext;
    };
    await starting(MOUNTED, (db) => standingBefore(OLD_ROWS, held)(standingBefore(AFTER, dead)(db)));
    await held.reached;
    const taker = await up(await starting(MOUNTED));
    const other = await up(await starting(MOUNTED));
    held.open();
    await dead.reached;
    const count = async (): Promise<number> => expectOk(await taker.db.count(DOCS, {}));
    const late = await count();
    const resumed = async (p: SiteProcess): Promise<void> => {
      expectOk(await p.paths.resume());
      await expect.poll(() => p.paths.building() ?? p.paths.comparing(), { timeout: 5_000 }).toBeNull();
    };
    await resumed(taker);
    expect(await count()).toBe(late);
    ahead = LATE_ROWS_MS + 1_000;
    await resumed(taker);
    expect(await count()).toBeGreaterThan(late);
    await expectComplete(taker);
    expect(said(taker).slice(-3)).toEqual([
      expect.stringMatching(COMPARED),
      expect.stringMatching(CORRECTED),
      expect.stringContaining("paths rebuilt"),
    ]);
    expect(taker.log.at(-2)?.data).toMatchObject({ total: 1, paths: [{ type: "posts", locale: "de", to: "blog/p" }] });
    const before = [taker.log.length, other.log.length];
    await resumed(taker);
    await resumed(other);
    expect([taker.log.length, other.log.length]).toEqual(before);
    await expectComplete(other);
  }, 20_000);

  it("is left by site.resumePaths of a process with other routes to one with the stored ones", async () => {
    await seeded();
    const earlier = await up(await starting(MOUNTED));
    expectOk(await earlier.raw.set("settings", { mounts: {} }));
    const held = gate();
    const late = await starting(
      MOUNTED,
      standingBefore((collection) => collection === DOCS, held),
    );
    await held.reached;
    const taker = await up(await starting({ ...MOUNTED, reservedPaths: ["/api"] }));
    held.open();
    await up(late);
    ahead = LATE_ROWS_MS + 1_000;
    for (const p of [earlier, taker]) {
      const lines = p.log.length;
      expectOk(await p.paths.resume());
      await expect.poll(() => p.paths.building() ?? p.paths.comparing(), { timeout: 5_000 }).toBeNull();
      expect(p.log.slice(lines).some(({ message }) => message.includes("every stored path"))).toBe(p === taker);
    }
    await expectComplete(taker);
  }, 20_000);

  it("is repaired by the next start when it had been running and the other has different routes", async () => {
    await seeded();
    const before = await up(await starting(MOUNTED));
    expectOk(await before.raw.set("settings", { mounts: {} }));
    const held = gate();
    const late = await starting(
      MOUNTED,
      standingBefore((collection) => collection === DOCS, held),
    );
    await held.reached;
    const other = { ...MOUNTED, reservedPaths: ["/api"] };
    await up(await starting(other));
    held.open();
    await up(late);
    await expectComplete(await up(await starting(other)));
  }, 20_000);

  it.each<[string, Write, (p: Persistence) => Promise<number>]>([
    ["claims", creating(PATHS), async (db) => expectOk(await db.count(PATHS, {}))],
    ["rows", creating(DOCS), async (db) => expectOk(await db.count(DOCS, {}))],
    ["mounts", creating(META, "mount:posts"), async (db) => expectOk(await db.count(META, { id: "mount:posts" }))],
  ])(
    "fails no start of the one that took over when its late %s are the ones that one is about to store",
    async (_what, write, count) => {
      await seeded();
      const held = gate();
      const late = await starting(MOUNTED, standingBefore(write, held));
      await held.reached;
      const busy = gate();
      const taker = await starting(MOUNTED, standingBefore(write, busy));
      await busy.reached;
      const db = running[0]!.db;
      const stored = await count(db);
      held.open();
      await expect.poll(() => count(db), { interval: 5 }).toBeGreaterThan(stored);
      busy.open();
      await expectComplete(await up(taker));
      await expectComplete(await up(late));
      await expectComplete(await up(await starting(MOUNTED)));
    },
    20_000,
  );
});
