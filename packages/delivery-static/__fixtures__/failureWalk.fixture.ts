import { gunzipSync } from "node:zlib";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { walkFailures, type FailureWalk, type WalkReport } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { FaultKind, StoreFaults } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { DEPENDENCIES, DEPENDENCY_SETS, STATE } from "../constants.ts";
import {
  createDeliveryStatic,
  DATA_STALE,
  INDEXES_STALE,
  LLMS_STALE,
  OUTPUT_STALE,
  SEARCH_STALE,
  STATUS,
  type Delivery,
  type StatusRow,
} from "../impl.ts";
import { configSchema } from "../module.ts";
import type { DependencyRow, DependencySet } from "../types.ts";

const MODEL: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true },
        title: { type: "text" },
        body: { type: "richtext" },
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
  },
};
const CONFIG = configSchema.parse({
  types: { pages: {} },
  prefix: "site/",
  siteUrl: "https://example.org",
  robots: { policy: "allow" },
  precompress: true,
  llms: { full: true },
  search: { enabled: true },
  data: { collections: { pages: { liveWhen: { status: "published" }, fields: ["title"] } } },
  dependencies: { render: "events" },
});
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const RUNS: readonly number[] = [...Array<number>(8).fill(20 * MINUTE), DAY, DAY, DAY];
const TITLES = ["Page A", "Changed", "Moved", "New", "Successor"];

/** What a problem starts with when rows are left that no page needs and no visitor sees. */
export const LEFT_ROWS = "left rows: ";

interface Job {
  name: string;
  data: Record<string, unknown>;
}
type Listener = (delivery: Delivery) => Promise<Result<unknown, KestrelError>>;

async function inOrder(steps: Array<() => Promise<Result<unknown, KestrelError>>>): Promise<Result<unknown, KestrelError>> {
  for (const step of steps) {
    const done = await step();
    if (isErr(done)) return done;
  }
  return ok();
}

const publishing =
  (...ids: string[]): Listener =>
  (delivery) =>
    inOrder([
      ...ids.map((id) => () => delivery.publish("pages", id)),
      () => delivery.markDependents("pages", ids),
      () => delivery.requestIndexes(),
    ]);

async function createSite(faults: StoreFaults) {
  const clock = { offset: 0 };
  const now = (): number => Date.now() + clock.offset;
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  const content = await createContentDefault(MODEL, db, now);
  const build = { value: "1" };
  let jobs: Job[] = [];
  const renderer: Renderer = {
    formats: () => ["html"],
    render: async ({ document }) =>
      ok({
        kind: "rendered",
        data: `<html><body><main><h1>${String(document.title)}</h1>${typeof document.body === "string" ? document.body : ""}</main><!-- build ${build.value} --></body></html>`,
        contentType: "text/html",
        extension: "html",
      }),
  };
  const start = (stores: { db: typeof db; blobs: typeof blobs } = { db, blobs }, isOver = () => false) =>
    createDeliveryStatic(
      CONFIG,
      {
        content,
        site: createSiteDefault(content),
        renderer,
        ...stores,
        logger: silentLogger,
        events: {
          async emit(name, data) {
            if (!isOver()) jobs.push({ name, data });
          },
          on: () => () => {},
        },
      },
      now,
    );
  const carryOut = async (delivery: Delivery, { name, data }: Job): Promise<void> => {
    if (name === OUTPUT_STALE)
      await delivery.republishOutput({ type: String(data.type), docId: String(data.docId), locale: String(data.locale) });
    if (name === INDEXES_STALE) await delivery.exportIndexes();
    if (name === LLMS_STALE) await delivery.exportLlmsFull();
    if (name === SEARCH_STALE) await delivery.exportSearchIndex();
    if (name === DATA_STALE) await delivery.exportData(String(data.type));
  };
  const work = async (delivery: Delivery): Promise<void> => {
    for (let turn = 0; jobs.length > 0; turn++) {
      if (turn > 300) throw new Error(`the jobs do not end: ${JSON.stringify(jobs.slice(0, 3))}`);
      const batch = new Map(jobs.map((job) => [`${job.name} ${String(job.data.coalesceKey)}`, job]));
      jobs = [];
      for (const job of batch.values()) await carryOut(delivery, job);
    }
  };
  let pages = 0;
  const create = async (slug: string, title: string, body?: string): Promise<string> => {
    const id = `00000000-0000-4000-8000-${String((pages += 1)).padStart(12, "0")}`;
    const fields = { slug, title, status: "published", ...(body === undefined ? {} : { body }) };
    return expectOk(await content.imports.createWithId("pages", id, fields)).id;
  };
  const running = await start({ db: faults.persistence(db), blobs: faults.blobstore(blobs) }, () => faults.dead);
  const id = await create("a", "Page A");
  const other = await create("other", "Other");
  const linker = await create("linker", "Linker", `<p><a href="kestrel:pages:${id}">A</a></p>`);
  expectOk(await running.checkBuild("1"));
  expectOk(await publishing(id, other, linker)(running));
  await work(running);
  clock.offset += MINUTE;
  return { clock, build, db, blobs, content, start, work, create, running, id, dropJobs: () => void (jobs = []) };
}

type Site = Awaited<ReturnType<typeof createSite>>;

/** The change of the contents for each operation, and what brings it into the delivery. */
export const OPERATIONS = {
  "a new build": async ({ build }) => {
    build.value = "2";
    return (delivery) => inOrder([() => delivery.checkBuild("2"), () => delivery.requestIndexes()]);
  },
  "a mark on every page": async () => (delivery) =>
    inOrder([() => delivery.markAll("pages"), () => delivery.requestIndexes()]),
  "a change of a page": async ({ content, id }) => {
    expectOk(await content.update("pages", id, { title: "Changed" }));
    return publishing(id);
  },
  "a new page": async ({ create }) => publishing(await create("new", "New")),
  "a withdrawal of a page": async ({ content, id }) => {
    expectOk(await content.update("pages", id, { status: "draft" }));
    return publishing(id);
  },
  "a move of a page": async ({ content, id }) => {
    expectOk(await content.update("pages", id, { slug: "b", title: "Moved" }));
    return publishing(id);
  },
  "a deletion of a page": async ({ content, id }) => {
    expectOk(await content.remove("pages", id));
    return (delivery) =>
      inOrder([
        () => delivery.unpublish("pages", id),
        () => delivery.markDependents("pages", [id]),
        () => delivery.requestIndexes(),
      ]);
  },
  "a move of a page whose address another one takes": async ({ content, create, id }) => {
    expectOk(await content.update("pages", id, { slug: "b", title: "Moved" }));
    return publishing(await create("a", "Successor"), id);
  },
} satisfies Record<string, (site: Site) => Promise<Listener>>;

async function problemsOf({ blobs, build, content, db }: Site): Promise<string[]> {
  const out = new Set<string>();
  const note = (isWrong: boolean, problem: string): void => void (isWrong && out.add(problem));
  const read = async (key: string): Promise<string | null> => {
    const stored = expectOk(await blobs.get(key));
    return stored === null ? null : new TextDecoder().decode(key.endsWith(".gz") ? gunzipSync(stored) : stored);
  };
  const pages = expectOk(await content.list("pages", { status: "published" }, { limit: 100 })).items;
  const pathOf = new Map(pages.map((page) => [page.id, `/${String(page.slug)}`]));
  const wanted = new Set<string>();
  for (const page of pages)
    for (const suffix of ["", ".gz"]) {
      const key = `site${pathOf.get(page.id)}/index.html${suffix}`;
      wanted.add(key);
      const html = await read(key);
      if (html === null) {
        out.add(`a published page has no ${suffix === "" ? "file" : "compressed copy"}`);
        continue;
      }
      note(!html.includes(`build ${build.value} `), "a published page is of an earlier build");
      note(!html.includes(`<h1>${String(page.title)}</h1>`), "a published page shows other contents");
      const target = /kestrel:pages:([^"]+)/.exec(typeof page.body === "string" ? page.body : "")?.[1];
      if (target === undefined) continue;
      const path = pathOf.get(target);
      note(path === undefined ? html.includes('href="/') : !html.includes(`href="${path}"`), "a link leads elsewhere");
    }
  for (const { key } of expectOk(await blobs.list("site/")))
    note(/index\.html(\.gz)?$/.test(key) && !wanted.has(key), "a page that is not published is online");
  const paths = [...pathOf.values()].sort();
  const titles = pages.map((page) => String(page.title));
  const sitemap = [...((await read("site/sitemap.xml")) ?? "").matchAll(/<loc>https:\/\/example\.org([^<]*)</g)].map(([, path]) => path);
  note(JSON.stringify(sitemap.sort()) !== JSON.stringify(paths), "the sitemap lists other pages");
  for (const name of ["site/llms.txt", "site/llms-full.txt", "site/_search/und.json", "site/_data/pages/und.json"]) {
    const text = (await read(name)) ?? "";
    note(titles.some((title) => !text.includes(title)), `${name} misses a page`);
    note(paths.some((path) => !text.includes(path)), `${name} misses an address`);
    note(TITLES.some((title) => !titles.includes(title) && text.includes(title)), `${name} shows a page that is gone`);
    note(text !== (await read(`${name}.gz`)), `${name} has another compressed copy`);
  }
  const rows = expectOk(await db.findMany<StatusRow>(STATUS, {}, { limit: 100 })).items;
  for (const row of rows) {
    note(row.state !== "draft" && (row.state !== "live" || row.path !== pathOf.get(row.docId)), `a row says ${row.state}`);
    note(row.pendingRemoval != null, "a row still has files to remove");
    note(row.staleToken !== null, "a row is still marked");
  }
  note(pages.some((page) => !rows.some((row) => row.docId === page.id)), "a published page has no row");
  const sets = expectOk(await db.findMany<DependencySet>(DEPENDENCY_SETS, {}, { limit: 100 })).items;
  const owned = new Set(rows.map((row) => row.depSet));
  note(rows.some((row) => row.depSet !== null && !sets.some((set) => set.id === row.depSet)), "a row names a dependency set that is gone");
  note(sets.some((set) => !owned.has(set.id)), `${LEFT_ROWS}a dependency set without a page`);
  const keys = new Set(sets.flatMap((set) => set.keys));
  const dependencies = expectOk(await db.findMany<DependencyRow>(DEPENDENCIES, {}, { limit: 500 })).items;
  note(dependencies.some((row) => !keys.has(row.id)), `${LEFT_ROWS}a dependency without a set`);
  note(expectOk(await db.count(STATE, { id: { like: "lost-render:%" } })) > 0, `${LEFT_ROWS}a note of a render`);
  return [...out];
}

export type Change = (site: Site) => Promise<Listener>;

/**
 * Fails each call to a store once while `change` is delivered. The repair delivers the event again when it failed or the
 * process ended, then `next`, and then runs the cron job until nothing is due and the stored files were compared.
 *
 * The state right after the operation succeeded is not judged: the answer covers the event alone, and a job that fails
 * behind it is made up for by the next run of the cron job.
 */
export function walkDelivery(change: Change, kinds: readonly FaultKind[], more: { next?: Change; only?: FailureWalk<never>["only"] } = {}): Promise<WalkReport> {
  return walkFailures({
    kinds,
    ...(more.only === undefined ? {} : { only: more.only }),
    setUp: async (faults) => {
      const site = await createSite(faults);
      const pending: { listener: Listener | null; next: Change | null } = { listener: await change(site), next: more.next ?? null };
      return { site, pending, isSettled: false };
    },
    operation: async ({ site, pending }) => {
      const answer = await pending.listener?.(site.running) ?? ok();
      await site.work(site.running);
      if (!isErr(answer)) pending.listener = null;
      return answer;
    },
    repair: async (s, { dead }) => {
      const { site, pending } = s;
      const delivery = dead ? await site.start() : site.running;
      if (dead) site.dropJobs();
      if (pending.listener !== null) expectOk(await pending.listener(delivery));
      if (pending.next !== null) expectOk(await (await pending.next(site))(delivery));
      Object.assign(pending, { listener: null, next: null });
      for (const pause of RUNS) {
        site.clock.offset += pause;
        expectOk(await delivery.resumeStale());
        await site.work(delivery);
      }
      s.isSettled = true;
    },
    problems: async ({ site, isSettled }) => (isSettled ? problemsOf(site) : []),
  });
}
