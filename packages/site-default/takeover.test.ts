import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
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
import { routesHash, type RoutesConfig } from "./routes.ts";
import { DOCS, META, PATHS, RUNS, type MetaRow } from "./table.ts";

const MODEL = modelOf(["de", "en"]);
const LEASE_MS = 200;
const POSTS = 1_100;

let dir = "";
let opened: PersistenceSqlite[] = [];
let running: SiteProcess[] = [];

beforeEach(() => {
  dir = tempDir("kestrel-site-takeover-");
});
afterEach(async () => {
  for (const { paths } of running) await paths.end();
  for (const db of opened) db.close();
  opened = [];
  running = [];
});

const starting = (config: RoutesConfig, wrap?: (db: Persistence) => Persistence): Promise<Starting> =>
  startingProcess(
    {
      file: join(dir, "site.db"),
      model: MODEL,
      config,
      shared: true,
      leaseMs: LEASE_MS,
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
