import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isErr, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { modelOf, MOUNTED, TOP_LEVEL } from "./__fixtures__/mounted.ts";
import { expectComplete, saveIn, startingProcess, type SiteProcess, type Starting } from "./__fixtures__/processes.ts";
import { routesHash } from "./routes.ts";
import { META, type MetaRow } from "./table.ts";

const RUNS = 40;
const TURNS = 250;
const STEPS = 6_000;
const MODEL = modelOf(["de", "en"]);
const CONFIG = { earlier: TOP_LEVEL, next: MOUNTED };
const CALLS = [
  "findMany",
  "findOne",
  "count",
  "createOne",
  "createMany",
  "updateOne",
  "updateMany",
  "deleteMany",
] as const;

type Release = keyof typeof CONFIG;
interface Process {
  release: Release;
  parts: Starting;
  site: SiteProcess | null;
  calls: Array<() => void>;
}
type Outcome = "stored" | "none" | "building" | "other routes" | "invalid";

const inGroup = new AsyncLocalStorage<true>();

function seeded(seed: number): (below: number) => number {
  let state = seed * 7919 + 1;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function run(seed: number, outcomes: Map<string, number>): Promise<void> {
  const pick = seeded(seed);
  const one = <T>(of: readonly T[]): T => of[pick(of.length)]!;
  const file = join(tempDir("kestrel-site-releases-"), "site.db");
  const opened: PersistenceSqlite[] = [];
  const processes = new Set<Process>();
  const posts: string[] = [];
  const pages: string[] = [];
  let named = 0;

  const start = async (release: Release): Promise<Process> => {
    const calls: Process["calls"] = [];
    const turn = (): Promise<void> =>
      inGroup.getStore() === true ? Promise.resolve() : new Promise((resolve) => calls.push(resolve));
    const wrap = (db: Persistence): Persistence => {
      const gated = CALLS.map((name) => {
        const call = boundaryCast<(...args: unknown[]) => Promise<unknown>>(Reflect.get(db, name), "host");
        return [name, async (...args: unknown[]) => (await turn(), call(...args))] as const;
      });
      return boundaryCast<Persistence>({ ...db, ...Object.fromEntries(gated) }, "host");
    };
    const read = (content: Content): Content => ({
      ...content,
      get: async (...args) => (await turn(), content.get(...args)),
      list: async (...args) => (await turn(), content.list(...args)),
    });
    const parts = await startingProcess(
      { file, model: MODEL, config: CONFIG[release], shared: true, wrap, read },
      opened,
    );
    const started: Process = { release, parts, site: null, calls };
    void parts.started.then((site) => (started.site = site));
    processes.add(started);
    return started;
  };

  const step = async (): Promise<void> => {
    const waiting = [...processes].filter(({ calls }) => calls.length > 0);
    if (waiting.length === 0) vi.advanceTimersByTime(50);
    else one(waiting).calls.shift()?.();
    await settle();
  };
  const until = async (isDone: () => boolean): Promise<void> => {
    for (let turn = 0; !isDone(); turn += 1) {
      if (turn === STEPS) throw new Error(`seed ${seed} does not come to an end`);
      await step();
    }
  };
  const isIdle = ({ site, calls }: Process): boolean =>
    site !== null && calls.length === 0 && site.paths.building() === null && site.paths.comparing() === null;

  const atOnce = async <T>({ calls }: Process, work: () => Promise<T>): Promise<T> => {
    let isDone = false;
    const running = inGroup.run(true, work).finally(() => (isDone = true));
    for (let turn = 0; !isDone; turn += 1) {
      if (turn === STEPS) throw new Error(`seed ${seed}: a save does not come to an end`);
      await settle();
      if (turn > 20) calls.shift()?.();
    }
    return running;
  };
  const storedHash = async ({ parts }: Process): Promise<string | null> =>
    expectOk(await parts.db.findOne<MetaRow>(META, { id: "routes" }))?.hash ?? null;

  const save = async (by: Process): Promise<void> => {
    const { site, release } = by;
    if (site === null) return;
    const { raw, db, paths } = site;
    const write = async (
      type: "posts" | "pages",
      fields: Record<string, unknown>,
      id?: string,
    ): Promise<KestrelError | null> => {
      let saved = id ?? "";
      const refused = await saveIn(site, type, async () => {
        const stored =
          id === undefined ? await raw.create(type, { title: "T", ...fields }) : await raw.update(type, id, fields);
        return (saved = expectOk(stored).id);
      });
      if (refused === null && id === undefined) (type === "posts" ? posts : pages).push(saved);
      return refused;
    };
    const slug = (): string => `s-${(named += 1)}`;
    const held = async (type: string, id: string): Promise<boolean> =>
      typeof expectOk(await raw.get(type, id, { locale: "de" }))?.slug === "string";
    const bare = { slug: null, status: "draft" };
    const post = one(posts);
    const page = one(pages);
    const action = pick(9);
    const [isAddressed, refused] = await atOnce(by, async (): Promise<[boolean, KestrelError | null]> => {
      if (action === 0) return [true, await write("posts", { slug: slug(), status: "published" })];
      if (action === 1) return [false, await write(one(["posts", "pages"]), bare)];
      if (action === 2) return [await held("posts", post), await write("posts", { title: slug() }, post)];
      if (action === 3) return [true, await write("posts", { slug: slug() }, post)];
      if (action === 4) return [await held("posts", post), await write("posts", bare, post)];
      if (action === 5) return [true, await write("pages", { slug: slug() }, page)];
      if (action === 6) return [true, await write("pages", { slug: slug(), parent: one([null, page]) })];
      if (action === 7 && posts.length > 3) {
        const isHeld = await held("posts", post);
        const gone = await saveIn(site, "posts", async () => {
          expectOk(await raw.remove("posts", post));
          return post;
        });
        if (gone === null) posts.splice(posts.indexOf(post), 1);
        return [isHeld, gone];
      }
      const before = expectOk(await raw.get("settings"))?.mounts;
      const mounts = { posts: one([null, page]) };
      let refusedMount: KestrelError | null = null;
      const runId = slug();
      await db.scope({ pipeline: "settings", group: 1 }, async () => {
        expectOk(await raw.set("settings", { mounts }));
        const indexed = await paths.indexMounts(runId);
        if (isErr(indexed)) refusedMount = indexed.error;
        return refusedMount === null ? "commit" : "rollback";
      });
      return [JSON.stringify(before) !== JSON.stringify(mounts), refusedMount];
    });
    const hash = await storedHash(by);
    const isOwn = hash === routesHash(CONFIG[release], MODEL);
    const reason = refused?.details?.reason;
    const outcome: Outcome =
      refused === null
        ? isAddressed
          ? "stored"
          : "none"
        : reason === "site-paths-building"
          ? "building"
          : reason === "site-routes-differ"
            ? "other routes"
            : "invalid";
    const said = `seed ${seed}, ${release}, action ${action}: ${outcome}, ${refused?.message ?? ""}`;
    if (outcome === "stored") expect(isOwn, said).toBe(true);
    if (outcome === "other routes") expect(hash !== null && !isOwn && isAddressed, said).toBe(true);
    if (outcome === "invalid") expect(refused?.code, said).not.toBe("TRANSIENT");
    const key = `${isOwn ? "own" : "other"}: ${outcome}`;
    outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
  };

  const first = await start("earlier");
  await until(() => isIdle(first));
  for (const fields of [{ slug: "blog" }, { slug: "news" }])
    await atOnce(first, async () => {
      let id = "";
      const create = async () =>
        (id = expectOk(await first.parts.raw.create("pages", { title: "P", status: "published", ...fields })).id);
      expect(await saveIn(first.site!, "pages", create)).toBeNull();
      pages.push(id);
    });
  for (const name of ["a", "b", "c"])
    await atOnce(first, async () => {
      let id = "";
      const create = async () =>
        (id = expectOk(await first.parts.raw.create("posts", { title: "P", status: "published", slug: name })).id);
      expect(await saveIn(first.site!, "posts", create)).toBeNull();
      posts.push(id);
    });
  expectOk(await first.parts.raw.set("settings", { mounts: { posts: pages[0] } }));

  for (let turn = 0; turn < TURNS; turn += 1) {
    const by = one([...processes]);
    const action = pick(60);
    if (action < 2 && processes.size < 4) await start(one(["earlier", "next"] as const));
    else if (action === 2 && processes.size > 1) processes.delete(by);
    else if (action < 9) await save(by);
    else if (action === 9) void by.site?.paths.resume();
    else await step();
  }
  await until(() => [...processes].every(isIdle));

  const stored = await storedHash(first);
  const keeping: Release = stored === routesHash(CONFIG.next, MODEL) ? "next" : "earlier";
  for (const release of [keeping, keeping === "next" ? "earlier" : "next"] as const) {
    processes.clear();
    const last = await start(release);
    await until(() => isIdle(last));
    await atOnce(last, () => expectComplete(last.site!));
    const added = await atOnce(last, () =>
      saveIn(
        last.site!,
        "posts",
        async () =>
          expectOk(await last.parts.raw.create("posts", { title: "L", slug: `last-${release}`, status: "published" }))
            .id,
      ),
    );
    expect(added, `seed ${seed}: the last process saves`).toBeNull();
    await atOnce(last, () => expectComplete(last.site!));
  }
  for (const db of opened) db.close();
}

describe("site/default: processes of two releases with other routes that start, save and stop in any order", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("store an address only with the routes of the stored ones, and the last start leaves the paths a fresh derivation gives", async () => {
    const outcomes = new Map<string, number>();
    for (let seed = 0; seed < RUNS; seed += 1) await run(seed, outcomes);
    for (const reached of ["own: stored", "own: none", "other: none", "other: other routes", "other: building"])
      expect(outcomes.get(reached), reached).toBeGreaterThan(10);
  }, 120_000);
});
