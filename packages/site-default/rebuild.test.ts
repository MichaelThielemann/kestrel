import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { AtomicOutcome } from "@michaelthielemann/kestrel/atomic";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createPersistenceSqlite, type PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createBuildLock } from "./buildLock.ts";
import module from "./module.ts";
import { modelOf, MOUNTED, stallingWithLock, TOP_LEVEL } from "./__fixtures__/mounted.ts";
import {
  byRow,
  derivedRows,
  gate,
  rowsOf,
  saveIn,
  startingProcess,
  type Gate,
  type ProcessOptions,
  type SiteProcess,
  type Starting,
} from "./__fixtures__/processes.ts";
import type { ProcessReport } from "./__fixtures__/siteProcess.ts";
import type { RebuildPlan } from "./rebuild.ts";
import type { RoutesConfig } from "./routes.ts";
import {
  claimOf,
  DOCS,
  META,
  META_SCHEMA,
  PATHS,
  RUNS,
  type ClaimRow,
  type DocRow,
  type MetaRow,
  type RunRow,
} from "./table.ts";

const MODEL = modelOf(["de", "en"]);

let dir = "";
let opened: PersistenceSqlite[] = [];
let running: SiteProcess[] = [];

beforeEach(() => {
  dir = tempDir("kestrel-site-rebuild-");
});
afterEach(async () => {
  for (const { paths } of running) await paths.end();
  for (const db of opened) db.close();
  opened = [];
  running = [];
});

const starting = (config: RoutesConfig, options: Partial<ProcessOptions> = {}): Promise<Starting> =>
  startingProcess({ file: join(dir, "site.db"), model: MODEL, config, ...options }, opened);

async function start(config: RoutesConfig, options: Partial<ProcessOptions> = {}): Promise<SiteProcess> {
  const { started } = await starting(config, options);
  const p = await started;
  running.push(p);
  return p;
}

const settled = async (p: SiteProcess): Promise<void> => void expectOk(await p.paths.planRebuild());

type Moment = "before" | "after";

const holding =
  (held: Gate, moment: Moment, matches: (locale: string | undefined) => boolean) =>
  (content: Content): Content => {
    let isHeld = false;
    return {
      ...content,
      async list(type, filter, options) {
        const isWalk = !isHeld && options?.limit !== 1 && filter?.id === undefined && matches(options?.locale);
        if (isWalk) isHeld = true;
        if (isWalk && moment === "before") await held.stand();
        const page = await content.list(type, filter, options);
        if (isWalk && moment === "after") await held.stand();
        return page;
      },
    };
  };
const secondRows: Call = ["createMany", DOCS, (nth) => nth === 2];
const comparing = (locale: string | undefined): boolean => locale === undefined;
const computing = (locale: string | undefined): boolean => locale !== undefined;

type Call = [
  method: "createOne" | "createMany" | "updateOne" | "updateMany",
  collection: string,
  matches: (nth: number, args: unknown[]) => boolean,
];

const interrupting =
  ([method, collection, matches]: Call, at: () => Promise<void>) =>
  (db: Persistence): Persistence => {
    let calls = 0;
    return new Proxy(db, {
      get(target, name, receiver) {
        const original: unknown = Reflect.get(target, name, receiver);
        if (name !== method || typeof original !== "function") return original;
        return async (...args: unknown[]) => {
          if (args[0] === collection && matches(++calls, args)) await at();
          return Reflect.apply(original, target, args) as unknown;
        };
      },
    });
  };

async function create(p: SiteProcess, type: string, fields: Record<string, unknown>): Promise<string> {
  let id = "";
  const refused = await saveIn(
    p,
    type,
    async () => (id = expectOk(await p.raw.create(type, { title: "T", status: "published", ...fields })).id),
  );
  if (refused !== null) throw new Error(refused.message);
  return id;
}

async function seed(posts: number): Promise<{ blog: string; ids: string[] }> {
  const p = await start(TOP_LEVEL);
  const blog = await create(p, "pages", { slug: "blog" });
  const ids: string[] = [];
  const outcome = await p.db.scope({ pipeline: "seed", group: 1 }, async () => {
    for (let i = 0; i < posts; i++)
      ids.push(expectOk(await p.raw.create("posts", { slug: `p-${i}`, title: "P", status: "published" })).id);
    expectOk(await p.raw.set("settings", { mounts: { posts: blog } }));
    return "commit";
  });
  expect(outcome).toEqual({ kind: "settled", verdict: "commit" });
  const plan = expectOk(await p.paths.planRebuild());
  expectOk(await p.paths.applyRebuild(plan, null));
  expectOk(await p.paths.resume());
  await p.paths.end();
  return { blog, ids };
}

const servedAt = (p: SiteProcess, ids: readonly string[]): Array<string | null | undefined> =>
  ids.map((id) => p.paths.pathsOf("posts", id, "reachable").de);

async function expectComplete(p: SiteProcess): Promise<void> {
  const stored = await rowsOf<DocRow>(p.db, DOCS);
  expect(byRow(stored)).toEqual(byRow(await derivedRows(p)));
  expect((await rowsOf<ClaimRow>(p.db, PATHS)).map(({ id }) => id).sort()).toEqual(
    stored.flatMap((row) => claimOf(row)?.id ?? []).sort(),
  );
  const documents = [...new Map(stored.map((row) => [`${row.type}/${row.docId}`, row])).values()];
  expect(byRow(documents.flatMap((row) => p.paths.table.rowsOf(row.type, row.docId)))).toEqual(byRow(stored));
}

describe("site/default: a restart with unchanged routes", () => {
  it("refuses no save while it compares the stored paths with the entries, and computes nothing", async () => {
    const { ids } = await seed(3);
    const held = gate();
    const p = await start(TOP_LEVEL, { read: holding(held, "before", comparing) });
    expect(servedAt(p, ids)).toEqual(["/p-0", "/p-1", "/p-2"]);
    const added = await create(p, "posts", { slug: "added" });
    expect(
      await saveIn(p, "posts", async () => expectOk(await p.raw.update("posts", ids[0] ?? "", { slug: "renamed" })).id),
    ).toBeNull();
    expect(servedAt(p, [added, ids[0] ?? ""])).toEqual(["/added", "/renamed"]);
    expect(p.paths.building()).toBeNull();
    held.open();
    await settled(p);
    expect(p.log).toEqual([]);
    await expectComplete(p);
  });

  it("lets a save during the comparison go for no difference, whichever of the two read the entry first", async () => {
    const { ids } = await seed(3);
    const held = gate();
    const p = await start(TOP_LEVEL, { read: holding(held, "after", comparing) });
    expect(
      await saveIn(p, "posts", async () => expectOk(await p.raw.update("posts", ids[0] ?? "", { slug: "renamed" })).id),
    ).toBeNull();
    expect(
      await saveIn(p, "posts", async () => {
        expectOk(await p.raw.remove("posts", ids[1] ?? ""));
        return ids[1] ?? "";
      }),
    ).toBeNull();
    held.open();
    await settled(p);
    expect(p.log).toEqual([]);
    await expectComplete(p);
  });

  it.each([
    [
      "changed",
      async (p: SiteProcess, ids: string[]) => expectOk(await p.raw.update("posts", ids[0] ?? "", { slug: "other" })),
    ],
    ["deleted", async (p: SiteProcess, ids: string[]) => expectOk(await p.raw.remove("posts", ids[0] ?? ""))],
    [
      "new",
      async (p: SiteProcess) =>
        expectOk(await p.raw.create("posts", { slug: "late", title: "L", status: "published" })),
    ],
    [
      "restored with an older time",
      async (p: SiteProcess, ids: string[]) =>
        expectOk(await p.db.updateOne("posts", ids[0] ?? "", { slug__de: "earlier", updatedAt: 1 })),
    ],
    ["mount", async (p: SiteProcess) => expectOk(await p.raw.set("settings", { mounts: { posts: null } }))],
  ])("finds what was written past the index: %s", async (_name, write) => {
    const { ids } = await seed(3);
    const before = await start(MOUNTED);
    await before.paths.end();
    await write(before, ids);
    const p = await start(MOUNTED);
    expect(p.log.map(({ message }) => message)).toEqual(["site/default: paths rebuilt"]);
    await expectComplete(p);
  });
});

describe("site/default: a start with changed routes", () => {
  it("serves the earlier paths and refuses saves with their own reason until the new ones are complete", async () => {
    const { ids } = await seed(3);
    const held = gate();
    const p = await start(MOUNTED, { read: holding(held, "after", computing) });
    expect(servedAt(p, ids)).toEqual(["/p-0", "/p-1", "/p-2"]);
    expect(p.paths.building()).toEqual({ done: 0, total: 4, failed: false });
    const refused = await saveIn(
      p,
      "posts",
      async () => expectOk(await p.raw.update("posts", ids[0] ?? "", { title: "Other" })).id,
    );
    expect(refused).toMatchObject({
      code: "TRANSIENT",
      retryable: true,
      details: { reason: "site-paths-building", done: 0, total: 4, retryAfterSeconds: 5 },
      hint: expect.stringContaining("save again") as unknown,
    });
    held.open();
    await settled(p);
    expect(servedAt(p, ids)).toEqual(["/blog/p-0", "/blog/p-1", "/blog/p-2"]);
    expect(p.paths.building()).toBeNull();
    expect(
      await saveIn(p, "posts", async () => expectOk(await p.raw.update("posts", ids[0] ?? "", { title: "Other" })).id),
    ).toBeNull();
    expectOk(await p.paths.resume());
    expect(p.emitted.flat().map(({ id, locale, from, to }) => ({ id, locale, from, to }))).toEqual(
      expect.arrayContaining(ids.map((id, i) => ({ id, locale: "de", from: `/p-${i}`, to: `/blog/p-${i}` }))),
    );
    await expectComplete(p);
  });

  it("waits when the earlier paths cannot serve the configuration, such as a new language", async () => {
    const { ids } = await seed(2);
    const held = gate();
    const model = modelOf(["de", "en", "fr"]);
    const { started } = await starting(TOP_LEVEL, { model, read: holding(held, "before", computing) });
    let isStarted = false;
    void started.then(() => {
      isStarted = true;
    });
    await held.reached;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(isStarted).toBe(false);
    held.open();
    const p = await started;
    running.push(p);
    expect(p.paths.pathsOf("posts", ids[0] ?? "", "reachable")).toEqual({ de: "/p-0", en: null, fr: null });
  });

  it("says that the attempt failed and goes on with the earlier paths", async () => {
    const { ids } = await seed(2);
    const held = gate();
    const p = await start(MOUNTED, {
      read: (content) => {
        const slow = holding(held, "before", computing)(content);
        return {
          ...slow,
          list: async (type, filter, options) => {
            const page = await slow.list(type, filter, options);
            return options?.locale === undefined
              ? page
              : { ok: false, error: failure("TRANSIENT", "the store is locked") };
          },
        };
      },
    });
    held.open();
    await expect.poll(() => p.paths.building()?.failed).toBe(true);
    expect(p.log.at(-1)).toMatchObject({
      level: "error",
      message: expect.stringContaining("could not be computed again") as unknown,
      data: { retryInMs: 5000 },
    });
    expect(servedAt(p, ids)).toEqual(["/p-0", "/p-1"]);
    expect(expectErr(await p.paths.planRebuild(), "TRANSIENT").details).toMatchObject({
      reason: "site-paths-building",
      failed: true,
    });
  });

  it("ends with the process and leaves the earlier state for the next start", async () => {
    const { ids } = await seed(2);
    const held = gate();
    const before = await start(TOP_LEVEL);
    const stored = await rowsOf<DocRow>(before.db, DOCS);
    const p = await start(MOUNTED, { read: holding(held, "after", computing) });
    const ended = p.paths.end();
    held.open();
    await ended;
    expect(await rowsOf<DocRow>(p.db, DOCS)).toEqual(stored);
    expect(p.log.filter(({ message }) => message.includes("ended before"))).toEqual([
      {
        level: "warn",
        message: expect.stringContaining("the pages keep the addresses from before") as unknown,
        data: { hint: expect.stringContaining("start it again") as unknown },
      },
    ]);
    const next = await start(MOUNTED);
    expect(servedAt(next, ids)).toEqual(["/blog/p-0", "/blog/p-1"]);
  });
});

describe("site/default: a save while the paths are computed again", () => {
  it.each<Moment>(["before", "after"])(
    "wins over what the computation read, when it commits %s the entries are read",
    async (moment) => {
      const first = await start(TOP_LEVEL);
      const parent = await create(first, "pages", { slug: "parent" });
      const child = await create(first, "pages", { slug: "child", parent });
      const changed = await create(first, "posts", { slug: "changed" });
      const deleted = await create(first, "posts", { slug: "deleted" });
      const past = await create(first, "posts", { slug: "past" });
      await first.paths.end();
      expectOk(await first.raw.update("posts", past, { slug: "past-the-index" }));

      const held = gate();
      const p = await start(TOP_LEVEL, { read: holding(held, moment, computing) });
      await held.reached;
      expect(p.paths.pathsOf("posts", past, "reachable").de).toBe("/past");
      expect(
        await saveIn(
          p,
          "posts",
          async () => expectOk(await p.raw.update("posts", changed, { slug: "changed-now" })).id,
        ),
      ).toBeNull();
      expect(
        await saveIn(p, "pages", async () => expectOk(await p.raw.update("pages", parent, { slug: "moved" })).id),
      ).toBeNull();
      expect(
        await saveIn(p, "posts", async () => {
          expectOk(await p.raw.remove("posts", deleted));
          return deleted;
        }),
      ).toBeNull();
      const added = await create(p, "posts", { slug: "added" });
      held.open();
      await settled(p);

      const path = (type: string, id: string): string | null | undefined => p.paths.pathsOf(type, id, "reachable").de;
      expect([
        path("posts", past),
        path("posts", changed),
        path("posts", deleted),
        path("posts", added),
        path("pages", child),
      ]).toEqual(["/past-the-index", "/changed-now", null, "/added", "/moved/child"]);
      await expectComplete(p);
    },
  );
});

describe("site/default: several processes on one database", () => {
  const POSTS = 600;
  const mounted = Array.from({ length: POSTS }, (_, i) => `/blog/p-${i}`);
  const topLevel = Array.from({ length: POSTS }, (_, i) => `/p-${i}`);
  const never = (): Promise<never> => new Promise(() => {});

  it.each<[string, boolean, Call]>([
    ["before the first move", false, ["createOne", RUNS, (nth) => nth === 1]],
    ["before the first path", false, ["createMany", PATHS, (nth) => nth === 1]],
    ["between the paths", true, secondRows],
    ["after the last path", true, ["updateMany", RUNS, (nth) => nth === 1]],
    [
      "before the configuration",
      true,
      ["updateOne", META, (_nth, [, , patch]) => isRecord(patch) && typeof patch.hash === "string"],
    ],
  ])(
    "a process that stops %s is stored leaves a state the next start completes, with every move",
    async (_point, hasNewPaths, call) => {
      const { ids } = await seed(POSTS);
      const older = await start(TOP_LEVEL);
      const stopped = gate();
      await starting(MOUNTED, { wrap: interrupting(call, () => stopped.stand().then(never)) });
      await stopped.reached;
      stopped.open();

      expect(
        (await rowsOf<DocRow>(older.db, DOCS)).filter((row) => row.type === "posts" && row.tail?.startsWith("blog/"))
          .length > 0,
      ).toBe(hasNewPaths);
      expect(expectOk(await older.db.findOne<MetaRow>(META, { id: "routes" }))?.hash).toBeNull();
      expectOk(await older.paths.resume());
      expect(servedAt(older, ids)).toEqual(topLevel);
      expect(older.emitted).toEqual([]);
      expect(
        (
          await saveIn(
            older,
            "posts",
            async () => expectOk(await older.raw.update("posts", ids[0] ?? "", { title: "Other" })).id,
          )
        )?.details,
      ).toEqual({ reason: "site-paths-building", retryAfterSeconds: 5 });

      const next = await start(MOUNTED, { leaseMs: 100 });
      expect(servedAt(next, ids)).toEqual(mounted);
      await expectComplete(next);
      expectOk(await next.paths.resume());
      const moves = next.emitted.flat();
      expect(
        moves
          .filter(({ locale }) => locale === "de")
          .map(({ from, to }) => `${from} ${to}`)
          .sort(),
      ).toEqual(topLevel.map((from, i) => `${from} ${mounted[i]}`).sort());
      expectOk(await older.paths.resume());
      expect(servedAt(older, ids)).toEqual(mounted);
    },
  );

  it("a second start waits for the paths another process is storing", async () => {
    const { ids } = await seed(POSTS);
    const held = gate();
    const first = await starting(MOUNTED, { wrap: interrupting(secondRows, held.stand) });
    await held.reached;
    const second = await starting(MOUNTED);
    let isStarted = false;
    void second.started.then(() => {
      isStarted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(isStarted).toBe(false);
    held.open();
    const both = [await first.started, await second.started];
    running.push(...both);
    for (const p of both) expect(servedAt(p, ids)).toEqual(mounted);
    expect(second.log).toEqual([]);
    expect((await rowsOf<RunRow>(first.db, RUNS)).filter(({ seq }) => seq === 0)).toEqual([]);
  });

  it("two starts with the same changed routes at the same time store the paths once", async () => {
    const { ids } = await seed(20);
    const processes = await Promise.all([starting(MOUNTED), starting(MOUNTED)]);
    const both = await Promise.all(processes.map(({ started }) => started));
    running.push(...both);
    for (const p of both) expect(servedAt(p, ids)).toEqual(mounted.slice(0, 20));
    expect(processes.flatMap(({ log }) => log.map(({ message }) => message))).toEqual(["site/default: paths rebuilt"]);
  });
});

describe("site/default: a process that stood still while it held the lock", () => {
  it.each([
    ["changed content", TOP_LEVEL, "/other"],
    ["changed routes", MOUNTED, "/blog/other"],
  ])(
    "refuses no save for good once another process took over, after %s",
    async (_name, config, path) => {
      const { ids } = await seed(3);
      const before = await start(TOP_LEVEL);
      await before.paths.end();
      expectOk(await before.raw.update("posts", ids[0] ?? "", { slug: "other" }));
      const held = gate();
      const { started } = await starting(config, { leaseMs: 100, wrap: stallingWithLock(held.stand) });
      await held.reached;
      const other = await start(config, { leaseMs: 100 });
      await settled(other);
      expect(servedAt(other, ids.slice(0, 1))).toEqual([path]);
      held.open();
      const p = await started;
      running.push(p);
      const save = (): Promise<unknown> =>
        saveIn(p, "posts", async () => expectOk(await p.raw.update("posts", ids[1] ?? "", { title: "Saved" })).id);
      await expect.poll(save, { timeout: 9_000, interval: 200 }).toBeNull();
      await expectComplete(p);
    },
    15_000,
  );
});

describe("site/default: two processes of the operating system on one database", () => {
  const PROCESS = fileURLToPath(new URL("./__fixtures__/siteProcess.ts", import.meta.url));

  function processOf(
    name: string,
    saves: number,
    stalls = "",
  ): { child: ChildProcess; stalled: Promise<void>; report: Promise<ProcessReport> } {
    const child = spawn(
      process.execPath,
      ["--no-warnings", PROCESS, join(dir, "site.db"), name, String(saves), stalls],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let [output, errors] = ["", ""];
    let stall = (): void => {};
    const stalled = new Promise<void>((resolve) => {
      stall = resolve;
    });
    child.stdout.on("data", (data: Buffer) => {
      output += data.toString();
      if (output.includes("stalled\n")) stall();
    });
    child.stderr.on("data", (data: Buffer) => {
      errors += data.toString();
    });
    const report = new Promise<ProcessReport>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0
          ? resolve(boundaryCast<ProcessReport>(JSON.parse(output.trim().split("\n").at(-1) ?? ""), "json"))
          : reject(new Error(errors)),
      );
    });
    return { child, stalled, report };
  }

  async function expectAllMoved(ids: readonly string[], reports: readonly ProcessReport[]): Promise<void> {
    const p = await start(MOUNTED);
    await settled(p);
    expect(p.log).toEqual([]);
    expect(servedAt(p, ids)).toEqual(ids.map((_, i) => `/blog/p-${i}`));
    const added = reports.flatMap(({ stored }) => stored);
    expect(servedAt(p, added)).toEqual(
      added.map(() => expect.stringMatching(/^\/blog\/(first|second)-\d+$/) as unknown),
    );
    const announced = new Set(
      reports
        .flatMap(({ moves }) => moves)
        .filter(({ locale }) => locale === "de")
        .map(({ from, to }) => `${from} ${to}`),
    );
    expect(ids.map((_, i) => `/p-${i} /blog/p-${i}`).filter((move) => !announced.has(move))).toEqual([]);
    await expectComplete(p);
  }

  it("that start with changed routes at the same time and save meanwhile lose no path and no move", async () => {
    const { ids } = await seed(600);
    const reports = await Promise.all([processOf("first", 40).report, processOf("second", 40).report]);
    expect(reports.map(({ stored }) => stored.length)).toEqual([40, 40]);
    expect(
      reports.flatMap(({ log }) => log).filter((message) => message.startsWith("site/default: paths rebuilt")),
    ).toHaveLength(1);
    await expectAllMoved(ids, reports);
  }, 60_000);

  it("of which one is stopped with the lock in its hand go on, and that one saves again once it continues", async () => {
    const { ids } = await seed(600);
    const first = processOf("first", 5, "stalls");
    await first.stalled;
    const second = await processOf("second", 5).report;
    expect(second.log).toContain("site/default: paths rebuilt");
    first.child.kill("SIGCONT");
    await expectAllMoved(ids, [await first.report, second]);
  }, 60_000);
});

describe("site/default: a rebuild while the server runs", () => {
  const POSTS = 1_500;
  const slow = (db: Persistence): Persistence =>
    new Proxy(db, {
      get(target, name, receiver) {
        const original: unknown = Reflect.get(target, name, receiver);
        if (name !== "createMany" || typeof original !== "function") return original;
        return (...args: unknown[]) => {
          const until = performance.now() + 25;
          while (performance.now() < until);
          return Reflect.apply(original, target, args) as unknown;
        };
      },
    });

  async function renamedPastTheIndex(
    options: Partial<ProcessOptions>,
    count: number,
  ): Promise<{ p: SiteProcess; ids: string[] }> {
    const { ids } = await seed(POSTS);
    const p = await start(TOP_LEVEL, options);
    await settled(p);
    for (const [i, id] of ids.slice(0, count).entries())
      expectOk(await p.db.updateOne("posts", id, { slug__de: `q-${i}` }));
    return { p, ids };
  }

  const inGroup = async (p: SiteProcess, plan: RebuildPlan): Promise<{ outcome: AtomicOutcome; turns: number }> => {
    let turns = 0;
    let isOver = false;
    const count = (): void => {
      turns += 1;
      if (!isOver) setImmediate(count);
    };
    const outcome = await p.db.scope({ pipeline: "rebuildPaths", group: 1 }, async () => {
      setImmediate(count);
      return (await p.paths.applyRebuild(plan, "run")).ok ? "commit" : "rollback";
    });
    isOver = true;
    return { outcome, turns };
  };

  it("holds the group for a short part of many changed paths only, and stores the others before it", async () => {
    const { p, ids } = await renamedPastTheIndex({ scopeTimeoutMs: 100, wrap: slow }, POSTS);
    const plan = expectOk(await p.paths.planRebuild());
    expect(await inGroup(p, plan)).toEqual({ outcome: { kind: "settled", verdict: "commit" }, turns: 0 });
    await p.paths.announce("run");
    expect(servedAt(p, [ids[0] ?? "", ids[POSTS - 1] ?? ""])).toEqual(["/q-0", `/q-${POSTS - 1}`]);
    expect(
      p.emitted.flat().filter(({ from, to }) => from?.startsWith("/p-") === true && to?.startsWith("/q-") === true),
    ).toHaveLength(POSTS);
    expect(p.paths.building()).toBeNull();
    await expectComplete(p);
  });

  it("stores nothing once more than 500 entries were saved since the paths were computed", async () => {
    const { p } = await renamedPastTheIndex({}, 1);
    const plan = expectOk(await p.paths.planRebuild());
    const [run] = await rowsOf<RunRow>(p.db, RUNS);
    const { value: seq } = expectOk(await p.db.findOne<MetaRow>(META, { id: "seq" })) ?? {};
    const touched = Array.from({ length: 501 }, (_, i) => `posts/other-${i}`);
    expectOk(
      await p.db.createOne<RunRow>(RUNS, {
        ...run,
        id: "later",
        runId: null,
        seq: plan.baseSeq + 1,
        touched,
        moves: [],
        announced: true,
        at: Date.now(),
      }),
    );
    expect(seq).toBe(plan.baseSeq);
    const refused = expectErr(await p.paths.applyRebuild(plan, "run"), "TRANSIENT");
    expect(refused).toMatchObject({
      retryable: true,
      details: { reason: "rebuild-outdated", retryAfterSeconds: 5 },
      hint: expect.stringContaining("run the pipeline again") as unknown,
    });
  });

  it("gives no turn away inside the group, so that nothing else ends it", async () => {
    const { p, ids } = await renamedPastTheIndex({ wrap: slow }, 200);
    const plan = expectOk(await p.paths.planRebuild());
    expect(servedAt(p, ids.slice(0, 1))).toEqual(["/p-0"]);
    expect(await inGroup(p, plan)).toEqual({ outcome: { kind: "settled", verdict: "commit" }, turns: 0 });
    await p.paths.announce("run");
    expect(servedAt(p, ids.slice(0, 1))).toEqual(["/q-0"]);
    await expectComplete(p);
  });
});

describe("site/default: the event loop during a start", () => {
  it.each([
    ["unchanged", TOP_LEVEL],
    ["changed", MOUNTED],
  ])("gets its turns between the reads, with %s routes", async (_name, config) => {
    await seed(1000);
    const slow = (content: Content): Content => ({
      ...content,
      list(...args) {
        const until = performance.now() + 6;
        while (performance.now() < until);
        return content.list(...args);
      },
    });
    let turns = 0;
    let isOver = false;
    const count = (): void => {
      turns += 1;
      if (!isOver) setImmediate(count);
    };
    const { started } = await starting(config, { read: slow });
    setImmediate(count);
    const p = await started;
    running.push(p);
    await settled(p);
    isOver = true;
    expect(turns).toBeGreaterThan(5);
  });
});

describe("site/default: a lock another process holds for long", () => {
  it("is named by health() with cause and fix, and no more once the paths are read", async () => {
    let clock = Date.now();
    const p = await start(TOP_LEVEL, { shared: true, now: () => clock });
    const other = createPersistenceSqlite({ file: join(dir, "site.db") });
    opened.push(other);
    await other.ensureCollection(META, META_SCHEMA);
    const lock = createBuildLock(other);
    await lock.acquire(() => {});
    const health = () =>
      module.health?.(boundaryCast<Parameters<NonNullable<typeof module.health>>[0]>({ paths: p.paths }, "host"));
    const refresh = async () => p.paths.refresh?.();

    expect(await refresh()).toMatchObject({ ok: false });
    expect(health()).toEqual({ ok: true });
    clock += 61_000;
    await refresh();
    expect(health()).toMatchObject({
      ok: true,
      note: expect.stringMatching(/replaced by another process.*start it again/s) as unknown,
    });
    await lock.release();
    expect(await refresh()).toMatchObject({ ok: true });
    expect(health()).toEqual({ ok: true });
  });
});
