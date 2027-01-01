import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { isErr, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import module from "./module.ts";
import { createSiteDefault } from "./impl.ts";
import { modelOf, MOUNTED, TOP_LEVEL } from "./__fixtures__/mounted.ts";
import {
  expectComplete,
  gate,
  rowsOf,
  saveIn,
  startingProcess,
  type ProcessOptions,
  type SiteProcess,
} from "./__fixtures__/processes.ts";
import { routesConfig, routesHash, type RoutesConfig } from "./routes.ts";
import { DOCS, META, type DocRow, type MetaRow } from "./table.ts";

const MODEL = modelOf(["de", "en"]);
const PAGES = { parentField: "parent" };
const POSTS = {};
const POST_FIELDS = MODEL.types.posts?.fields ?? {};
const REFUSED = { code: "TRANSIENT", status: 503, details: { reason: "site-routes-differ", retryAfterSeconds: 60 } };

let dir = "";
let opened: PersistenceSqlite[] = [];
let running: SiteProcess[] = [];

beforeEach(() => {
  dir = tempDir("kestrel-site-other-routes-");
});
afterEach(async () => {
  for (const { paths } of running) await paths.end();
  for (const db of opened) db.close();
  opened = [];
  running = [];
});

async function start(
  config: RoutesConfig,
  { isSettled = true, ...options }: Partial<ProcessOptions> & { isSettled?: boolean } = {},
): Promise<SiteProcess> {
  const { started } = await startingProcess(
    { file: join(dir, "site.db"), model: MODEL, config, shared: true, ...options },
    opened,
  );
  const p = await started;
  running.push(p);
  if (isSettled) expectOk(await p.paths.planRebuild());
  return p;
}

const create = async (p: SiteProcess, type: string, fields: Record<string, unknown>) => {
  let id = "";
  const refused = await saveIn(
    p,
    type,
    async () => (id = expectOk(await p.raw.create(type, { title: "T", status: "published", ...fields })).id),
  );
  return { id, refused };
};
const change = (p: SiteProcess, type: string, id: string, fields: Record<string, unknown>, locale?: string) =>
  saveIn(
    p,
    type,
    async () => expectOk(await p.raw.update(type, id, fields, locale === undefined ? {} : { locale })).id,
    locale,
  );
const remove = (p: SiteProcess, type: string, id: string) =>
  saveIn(p, type, async () => {
    expectOk(await p.raw.remove(type, id));
    return id;
  });
async function mount(p: SiteProcess, mounts: Record<string, unknown>): Promise<KestrelError | null> {
  let refused: KestrelError | null = null;
  await p.db.scope({ pipeline: "settings", group: 1 }, async () => {
    expectOk(await p.raw.set("settings", { mounts }));
    const indexed = await p.paths.indexMounts("settings");
    if (isErr(indexed)) refused = indexed.error;
    return refused === null ? "commit" : "rollback";
  });
  return refused;
}
const storedHash = async ({ db }: SiteProcess) =>
  expectOk(await db.findOne<MetaRow>(META, { id: "routes" }))?.hash ?? null;
const addressOf = (p: SiteProcess, id: string) => p.paths.pathsOf("posts", id, "reachable").de;
const healthOf = (p: SiteProcess) => module.health?.(createSiteDefault(p.raw, p.paths));

async function overlap() {
  const earlier = await start(TOP_LEVEL);
  const { id: blog } = await create(earlier, "pages", { slug: "blog" });
  const { id: post } = await create(earlier, "posts", { slug: "p" });
  const { id: bare } = await create(earlier, "posts", { slug: null, status: "draft" });
  expectOk(await earlier.raw.set("settings", { mounts: { posts: blog } }));
  const next = await start(MOUNTED);
  expect(addressOf(next, post)).toBe("/blog/p");
  return { earlier, next, blog, post, bare };
}

describe("site/default: a process whose routes are not those of the stored paths", () => {
  it.each<[string, (p: SiteProcess, ids: { blog: string; post: string }) => Promise<KestrelError | null>]>([
    ["of an entry with an address", (p, { post }) => change(p, "posts", post, { title: "Other" })],
    ["that changes an address", (p, { post }) => change(p, "posts", post, { slug: "q" })],
    ["that takes an address away", (p, { post }) => change(p, "posts", post, { slug: null, status: "draft" })],
    ["that gives an address in another language", (p, { post }) => change(p, "posts", post, { slug: "p-en" }, "en")],
    ["of a new entry with an address", async (p) => (await create(p, "posts", { slug: "new" })).refused],
    ["of a page others get their address from", (p, { blog }) => change(p, "pages", blog, { slug: "news" })],
    ["that deletes an entry with an address", (p, { post }) => remove(p, "posts", post)],
    ["that assigns a collection to another page", (p) => mount(p, { posts: null })],
  ])("refuses a save %s and stores nothing of it", async (_name, save) => {
    const { earlier, next, blog, post } = await overlap();
    const before = await rowsOf<DocRow>(next.db, DOCS);
    const refused = await save(earlier, { blog, post });
    expect(refused).toMatchObject(REFUSED);
    expect(refused?.message).toContain("runs with other routes than the one that stored the paths");
    expect(refused?.hint).toMatch(/finish the update.*restart it/);
    expect(earlier.emitted.flat().filter(({ from }) => from === "/blog/p")).toEqual([]);
    expect(await rowsOf<DocRow>(next.db, DOCS)).toEqual(before);
    await expectComplete(await start(MOUNTED));
  });

  it("stores an entry without an address, which the next start computes again with its own routes", async () => {
    const { earlier, next, blog, bare } = await overlap();
    expect(await change(earlier, "posts", bare, { title: "Other" })).toBeNull();
    const { id: page, refused } = await create(earlier, "pages", { slug: null, status: "draft", parent: blog });
    expect(refused).toBeNull();
    const { id: gone } = await create(earlier, "posts", { slug: null, status: "draft" });
    expect(await remove(earlier, "posts", gone)).toBeNull();
    expect(await mount(earlier, { posts: blog })).toBeNull();

    expectOk(await next.paths.resume());
    expect((await create(next, "pages", { slug: "below", parent: page, status: "draft" })).refused).toBeNull();
    expect(await change(next, "posts", bare, { slug: "bare", status: "published" })).toBeNull();
    expect(addressOf(next, bare)).toBe("/blog/bare");

    const restarted = await start(MOUNTED);
    expect(restarted.log.map(({ message }) => message)).toEqual(["site/default: paths rebuilt"]);
    await expectComplete(restarted);
    expect((await start(MOUNTED)).log).toEqual([]);
  });

  it("refuses an entry whose only address is in a language it does not know", async () => {
    const earlier = await start(TOP_LEVEL);
    const { id } = await create(earlier, "posts", { slug: null, status: "draft" });
    const next = await start(TOP_LEVEL, { model: modelOf(["de", "en", "fr"]) });
    expect(await change(next, "posts", id, { slug: "un", title: "F" }, "fr")).toBeNull();
    expect(await change(earlier, "posts", id, { title: "Other" })).toMatchObject(REFUSED);
  });

  it("computes no path anew", async () => {
    const { earlier, next } = await overlap();
    const plan = expectOk(await next.paths.planRebuild());
    expect(expectErr(await earlier.paths.planRebuild(), "TRANSIENT")).toMatchObject(REFUSED);
    expect(expectErr(await earlier.paths.applyRebuild(plan, null), "TRANSIENT")).toMatchObject(REFUSED);
    expect(await storedHash(next)).toBe(routesHash(MOUNTED, MODEL));
  });

  it("says so in its health, with cause and fix, and the other one does not", async () => {
    const { earlier, next, post } = await overlap();
    await change(earlier, "posts", post, { title: "Other" });
    expect(healthOf(earlier)).toEqual({
      ok: true,
      note: expect.stringMatching(/runs with other routes.*finish the update.*restart this process/) as unknown,
    });
    expect(healthOf(next)).toEqual({ ok: true });
  });

  it("notices it without a save, with the next run of site.resumePaths", async () => {
    const { earlier } = await overlap();
    expectOk(await earlier.paths.resume());
    expect(earlier.paths.hasOtherRoutes()).toBe(true);
  });
});

describe("site/default: the earlier routes after the next ones", () => {
  it("are stored by a start, so a rollback ends in a process that saves, and the next release refuses", async () => {
    const { next, post } = await overlap();
    const rolledBack = await start(TOP_LEVEL);
    expect(addressOf(rolledBack, post)).toBe("/p");
    expect(await change(rolledBack, "posts", post, { title: "Other" })).toBeNull();
    expect(healthOf(rolledBack)).toEqual({ ok: true });
    await expectComplete(rolledBack);
    expect(await change(next, "posts", post, { title: "Third" })).toMatchObject(REFUSED);
    const again = await start(MOUNTED);
    expect(await change(again, "posts", post, { title: "Third" })).toBeNull();
    expect(addressOf(again, post)).toBe("/blog/p");
    await expectComplete(again);
  });

  it("are not stored by a process that only compares the paths it had found to be its own", async () => {
    const seeded = await start(TOP_LEVEL);
    const { id: blog } = await create(seeded, "pages", { slug: "blog" });
    const { id: post } = await create(seeded, "posts", { slug: "p" });
    expectOk(await seeded.raw.set("settings", { mounts: { posts: blog } }));

    const held = gate();
    let isHeld = false;
    const earlier = await start(TOP_LEVEL, {
      isSettled: false,
      read: (content) => ({
        ...content,
        async list(type, filter, options) {
          if (!isHeld && options?.limit !== 1) {
            isHeld = true;
            await held.stand();
          }
          return content.list(type, filter, options);
        },
      }),
    });
    await held.reached;
    const next = await start(MOUNTED);
    expectOk(await next.raw.update("posts", post, { title: "Past the index" }));
    held.open();
    await expect.poll(() => earlier.paths.comparing() ?? earlier.paths.building()).toBeNull();
    expect(await storedHash(next)).toBe(routesHash(MOUNTED, MODEL));
    expect(await change(earlier, "posts", post, { title: "Other" })).toMatchObject(REFUSED);
    expectOk(await next.paths.resume());
    expect(addressOf(next, post)).toBe("/blog/p");
  });
});

describe("site/default: what makes the routes of two processes differ", () => {
  const ROUTES = { pages: PAGES, posts: POSTS };
  const withSlug = (slug: Record<string, unknown>): ContentModel => ({
    ...MODEL,
    types: { ...MODEL.types, posts: { kind: "multi", fields: { ...POST_FIELDS, slug: { type: "slug", ...slug } } } },
  });
  const hash = (config: Partial<Parameters<typeof routesConfig>[0]> = {}, model: ContentModel = MODEL): string =>
    routesHash(routesConfig({ routes: ROUTES, ...config }), model);

  it.each<[string, string]>([
    ["the order of the routes", hash({ routes: { posts: POSTS, pages: PAGES } })],
    ["the field a conflict message names an entry by", hash({ routes: { ...ROUTES, posts: { labelField: "slug" } } })],
    ["a reserved path", hash({ reservedPaths: ["/api"] })],
    ["the depth of a parent chain", hash({ maxDepth: 3 })],
    ["a language", hash({}, modelOf(["de", "en", "fr"]))],
    ["a slug field that becomes required", hash({}, withSlug({ localized: true, required: true }))],
  ])("counts %s", (_name, other) => {
    expect(other).not.toBe(hash());
  });

  it.each<[string, string]>([
    ["the limit of a cascade", hash({ maxCascade: 5 })],
    ["the field that assigns the mounts", hash({ mounts: { type: "settings", field: "mounts" } })],
    [
      "whether a translation must be complete",
      hash({ routes: { ...ROUTES, posts: { requireTranslatedFields: false } } }),
    ],
    ["the same slug field again", hash({}, withSlug({ localized: true }))],
  ])("does not count %s", (_name, other) => {
    expect(other).toBe(hash());
  });
});
