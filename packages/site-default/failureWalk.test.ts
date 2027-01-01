import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { describeFindings, walkFailures } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { FaultKind, StoreFaults } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import type { PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { modelOf, MOUNTED, TOP_LEVEL } from "./__fixtures__/mounted.ts";
import {
  byRow,
  derivedRows,
  rowsOf,
  saveIn,
  startingProcess,
  type ProcessOptions,
  type SiteProcess,
} from "./__fixtures__/processes.ts";
import type { RoutesConfig } from "./routes.ts";
import { DOCS, type DocRow } from "./table.ts";

const MODEL = modelOf(["de"]);
const POSTS = [0, 1, 2];

interface Seeded {
  file: string;
  blog: string;
}

async function seeded(config: RoutesConfig): Promise<Seeded> {
  const file = join(tempDir("kestrel-site-walk-"), "seed.db");
  const opened: PersistenceSqlite[] = [];
  const process = await (await startingProcess({ file, model: MODEL, config }, opened)).started;
  expectOk(await process.paths.planRebuild());
  const create = async (type: string, slug: string): Promise<string> => {
    let id = "";
    const write = async () =>
      (id = expectOk(await process.raw.create(type, { slug, title: "T", status: "published" })).id);
    expect(await saveIn(process, type, write)).toBeNull();
    return id;
  };
  const blog = await create("pages", "blog");
  expectOk(await process.raw.set("settings", { mounts: { posts: blog } }));
  for (const n of POSTS) await create("posts", `p-${n}`);
  await process.paths.end();
  for (const db of opened) db.close();
  return { file, blog };
}

function site(faults: StoreFaults, { file: seed, blog }: Seeded) {
  const file = join(tempDir("kestrel-site-walk-"), "site.db");
  copyFileSync(seed, file);
  const opened: PersistenceSqlite[] = [];
  const running: SiteProcess[] = [];
  const emitted: Array<SiteProcess["emitted"]> = [];
  const start = async (options: Partial<ProcessOptions>): Promise<SiteProcess> => {
    const starting = await startingProcess({ file, model: MODEL, config: MOUNTED, ...options }, opened);
    emitted.push(starting.emitted);
    const started = await starting.started;
    running.push(started);
    return started;
  };
  return {
    blog,
    isRepaired: false,
    start: () => start({ wrap: (db) => faults.persistence(db, { inPlace: true }) }),
    async startLater(): Promise<SiteProcess> {
      const later = await start({ now: () => Date.now() + 60_000, leaseMs: 5 });
      expectOk(await later.paths.planRebuild());
      expectOk(await later.paths.resume());
      this.isRepaired = true;
      return later;
    },
    unannounced(moved: (n: number) => string): string[] {
      if (!this.isRepaired) return [];
      const announced = new Set(emitted.flatMap((runs) => runs.flat()).map(({ from, to }) => `${from} -> ${to}`));
      return POSTS.map(moved)
        .filter((move) => !announced.has(move))
        .map((move) => `${move} was never announced`);
    },
    async close(): Promise<void> {
      if (!faults.dead) for (const { paths } of running) await paths.end();
      for (const db of opened) db.close();
    },
  };
}

async function wrongRows(p: SiteProcess): Promise<string[]> {
  const stored = byRow(await rowsOf<DocRow>(p.db, DOCS));
  const derived = byRow(await derivedRows(p));
  const ids = new Set([...Object.keys(stored), ...Object.keys(derived)]);
  return [...ids]
    .filter((id) => JSON.stringify(stored[id]) !== JSON.stringify(derived[id]))
    .map((id) => `the path row ${id} differs from the content`);
}

const KINDS: FaultKind[] = ["refused", "kept", "dead"];

describe("site/default: each call to the store fails once", () => {
  describe("a start that moves paths", () => {
    const seed = seeded(TOP_LEVEL);

    it.each(KINDS)("is completed by a later one: %s", async (kind) => {
      const { findings } = await walkFailures({
        kinds: [kind],
        throws: "reported",
        setUp: async (faults) => ({ w: site(faults, await seed), current: null as SiteProcess | null }),
        operation: async (s) => {
          s.current = await s.w.start();
          const planned = await s.current.paths.planRebuild();
          const resumed = await s.current.paths.resume();
          await s.current.paths.end();
          return { ok: planned.ok && resumed.ok };
        },
        repair: async (s) => void (s.current = await s.w.startLater()),
        problems: async ({ w, current }) => [
          ...(current === null ? [] : await wrongRows(current)),
          ...w.unannounced((n) => `/p-${n} -> /blog/p-${n}`),
        ],
        tearDown: ({ w }) => w.close(),
      });
      expect(describeFindings(findings)).toEqual([]);
    });
  });

  describe("a save that moves the paths below a page", () => {
    const seed = seeded(MOUNTED);

    it.each(KINDS)("is stored whole or not at all: %s", async (kind) => {
      const { findings } = await walkFailures({
        kinds: [kind],
        throws: "reported",
        setUp: async (faults) => {
          const w = site(faults, await seed);
          const current = await w.start();
          expectOk(await current.paths.planRebuild());
          return { w, current, isAccepted: false };
        },
        operation: async (s) => {
          const rename = async () => expectOk(await s.current.raw.update("pages", s.w.blog, { slug: "news" })).id;
          s.isAccepted = (await saveIn(s.current, "pages", rename)) === null;
          return { ok: s.isAccepted };
        },
        repair: async (s, { dead }) => {
          if (!dead) await s.current.paths.end();
          s.current = await s.w.startLater();
        },
        problems: async ({ w, current, isAccepted }) => {
          const isRenamed = expectOk(await current.raw.get("pages", w.blog))?.slug === "news";
          return [
            ...(await wrongRows(current)),
            ...(isAccepted && !isRenamed ? ["it was accepted and is not stored"] : []),
            ...(isRenamed ? w.unannounced((n) => `/blog/p-${n} -> /news/p-${n}`) : []),
          ];
        },
        tearDown: ({ w }) => w.close(),
      });
      expect(describeFindings(findings)).toEqual([]);
    });
  });
});
