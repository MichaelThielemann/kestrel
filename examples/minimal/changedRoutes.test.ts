import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import blobstore from "@michaelthielemann/kestrel-blobstore-filesystem";
import content from "@michaelthielemann/kestrel-content-default";
import delivery from "@michaelthielemann/kestrel-delivery-static";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import events from "@michaelthielemann/kestrel-events-inmemory";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import redirects from "@michaelthielemann/kestrel-redirects-default";
import renderer from "@michaelthielemann/kestrel-renderer-plain";
import siteModule from "@michaelthielemann/kestrel-site-default";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { withStandingWalk } from "./__fixtures__/standingContent.ts";

const FIELDS = {
  slug: { type: "slug", required: true },
  title: { type: "text", required: true },
  status: { type: "enum", options: ["draft", "published"] },
  body: { type: "richtext" },
};
const TYPES = {
  pages: { kind: "multi", fields: FIELDS },
  posts: { kind: "multi", fields: FIELDS },
  settings: { kind: "single", fields: { title: "text", mounts: { type: "json" } } },
  redirects: { kind: "single", fields: { rules: { type: "json" } } },
};
const PUBLISHED = { status: "published" };

const pipelines = [
  ...["pages", "posts"].flatMap((type) => [
    definePipeline({
      name: `create.${type}`,
      steps: [
        { atomic: [`content.create:${type}`, `site.indexPath:${type}`] },
        "site.announcePaths",
        `delivery.publish:${type}`,
      ],
    }),
    definePipeline({
      name: `update.${type}`,
      steps: [
        { atomic: [`content.update:${type}`, `site.indexPath:${type}`] },
        "site.announcePaths",
        `delivery.publish:${type}`,
      ],
    }),
    definePipeline({ name: `publish.${type}`, steps: [`delivery.publish:${type}`] }),
    definePipeline({ name: `publishAll.${type}`, steps: [`delivery.publishAll:${type}`] }),
    definePipeline({ name: `resolve.${type}`, steps: [`site.resolve:${type}?status=published`] }),
  ]),
  definePipeline({ name: "resumePaths", steps: ["site.resumePaths"] }),
  definePipeline({ name: "pathsMovedDelivery", steps: ["delivery.markMoved"] }),
  definePipeline({ name: "pathsMovedRedirects", steps: ["redirects.recordMoves"] }),
  definePipeline({ name: "exportRedirects", steps: ["redirects.export"] }),
  definePipeline({ name: "exportIndexes", steps: ["delivery.exportIndexes"] }),
  definePipeline({ name: "resumeStale", steps: ["delivery.resumeStale"] }),
  definePipeline({ name: "checkBuild", steps: ["delivery.checkBuild"] }),
];

let open = (): void => {};

const running: Kestrel[] = [];
afterEach(async () => {
  open();
  for (const kestrel of running.splice(0)) await kestrel.stop();
});

async function booted(dir: string, mount: boolean, site: ModuleDefinition = siteModule): Promise<Kestrel> {
  const modules: Array<[string, ModuleDefinition, Record<string, unknown>]> = [
    ["store", persistence, { file: join(dir, "site.db") }],
    ["blobs", blobstore, { root: join(dir, "blobs") }],
    ["events", events, {}],
    ["direct", eventsDirect, {}],
    ["content", content, { types: TYPES }],
    [
      "site",
      site,
      {
        routes: { pages: { liveWhen: PUBLISHED }, posts: { liveWhen: PUBLISHED, ...(mount ? { mount } : {}) } },
        ...(mount ? { mounts: { type: "settings", field: "mounts" } } : {}),
      },
    ],
    ["renderer", renderer, {}],
    [
      "delivery",
      delivery,
      {
        types: { pages: {}, posts: {} },
        siteUrl: "https://site.example",
        movedFilesSeconds: 0,
        llms: { full: true },
        precompress: false,
      },
    ],
    ["redirects", redirects, {}],
  ];
  const kestrel = await boot({
    config: {
      modules: modules.map(([use, , config]) => ({ use, config })),
      triggers: [
        { event: "site.pathsMoved", pipeline: "pathsMovedDelivery" },
        { event: "site.pathsMoved", pipeline: "pathsMovedRedirects" },
      ],
      http: null,
    },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: [
      ...pipelines,
      definePipeline({
        name: "setMounts",
        steps: mount
          ? [{ atomic: ["content.set:settings", "site.indexMounts"] }, "site.announcePaths"]
          : ["content.set:settings"],
      }),
    ],
    logger: silentLogger,
  });
  running.push(kestrel);
  await kestrel.start();
  return kestrel;
}

const run = (
  kestrel: Kestrel,
  name: string,
  input: { id?: string; path?: string; payload?: Record<string, unknown> } = {},
) =>
  kestrel.run(name, {
    trigger: { kind: "http", name },
    params: {
      ...(input.id === undefined ? {} : { id: input.id }),
      ...(input.path === undefined ? {} : { path: input.path }),
    },
    payload: input.payload ?? {},
    body: input.payload ?? {},
  });

async function done<T>(kestrel: Kestrel, name: string, input?: Parameters<typeof run>[2]): Promise<T> {
  const answer = await run(kestrel, name, input);
  expect(answer.status, `${name}: ${answer.error ?? ""}`).toBe(200);
  return boundaryCast<T>(answer.result, "json");
}

function pagesIn(dir: string): string[] {
  const blobs = join(dir, "blobs");
  if (!existsSync(blobs)) return [];
  return readdirSync(blobs, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name === "index.html")
    .map((entry) => relative(blobs, entry.parentPath))
    .sort();
}

const file = (dir: string, name: string): string => readFileSync(join(dir, "blobs", name), "utf8");
const isBuilding = (kestrel: Kestrel): boolean =>
  kestrel.health().modules.some((module) => module.ok && module.progress !== undefined);
const listed = (text: string): string[] =>
  [...text.matchAll(/https:\/\/site\.example(\/[\w/-]*)/g)].map(([, path]) => path ?? "").sort();

it("delivers and removes nothing by half of the new paths after a change of the routes, and everything by them afterwards", async () => {
  const dir = tempDir("kestrel-changed-routes-");
  const before = await booted(dir, false);
  const blog = await done<{ id: string }>(before, "create.pages", {
    payload: { slug: "blog", title: "Blog", status: "published" },
  });
  const posts: string[] = [];
  for (const slug of ["one", "two"])
    posts.push(
      (await done<{ id: string }>(before, "create.posts", { payload: { slug, title: slug, status: "published" } })).id,
    );
  const linking = await done<{ id: string }>(before, "create.pages", {
    payload: {
      slug: "start",
      title: "Start",
      status: "published",
      body: `<p><a href="kestrel:posts:${posts[0]}">One</a></p>`,
    },
  });
  await done(before, "setMounts", { payload: { mounts: { posts: blog.id } } });
  await done(before, "exportIndexes");
  await done(before, "exportRedirects");
  await before.stop();
  running.splice(0);
  const old = ["blog", "one", "start", "two"];
  expect(pagesIn(dir)).toEqual(old);
  expect(file(dir, "start/index.html")).toContain("&quot;path&quot;: &quot;/one&quot;");

  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const after = await booted(dir, true, withStandingWalk(siteModule, { type: "posts", moment: "after", opened }));
  expect(isBuilding(after)).toBe(true);
  await done(after, "checkBuild", { payload: { build: "next" } });
  await done(after, "resumeStale");
  for (const id of posts) await done(after, "publish.posts", { payload: { id } });
  await done(after, "publish.pages", { payload: { id: linking.id } });
  await done(after, "exportIndexes");
  await done(after, "exportRedirects");
  await done(after, "resumePaths");
  expect(pagesIn(dir)).toEqual(old);
  expect(file(dir, "start/index.html")).toContain("&quot;path&quot;: &quot;/one&quot;");
  expect(listed(file(dir, "sitemap.xml"))).toEqual(["/blog", "/one", "/start", "/two"]);
  expect(file(dir, "llms.txt")).toContain("/one");
  expect(JSON.parse(file(dir, "redirects.json"))).toEqual([]);
  expect(await done(after, "resolve.posts", { path: "one" })).toMatchObject({ id: posts[0] });
  const refused = await run(after, "update.posts", { id: posts[0]!, payload: { title: "Changed" } });
  expect(refused).toMatchObject({ status: 503, details: { reason: "site-paths-building", retryAfterSeconds: 5 } });
  expect(await done(after, "resolve.posts", { path: "one" })).toMatchObject({ title: "one" });

  open();
  await expect.poll(() => isBuilding(after)).toBe(false);
  await done(after, "resumePaths");
  await expect
    .poll(async () => {
      await done(after, "resumeStale");
      return pagesIn(dir);
    })
    .toEqual(["blog", "blog/one", "blog/two", "start"]);
  await done(after, "exportIndexes");
  await done(after, "exportRedirects");
  expect(file(dir, "start/index.html")).toContain("&quot;path&quot;: &quot;/blog/one&quot;");
  expect(listed(file(dir, "sitemap.xml"))).toEqual(["/blog", "/blog/one", "/blog/two", "/start"]);
  expect(file(dir, "llms.txt")).toContain("/blog/one");
  expect(
    boundaryCast<Array<{ from: string; target: string }>>(JSON.parse(file(dir, "redirects.json")), "json")
      .map(({ from, target }) => `${from} ${target}`)
      .sort(),
  ).toEqual(["/one /blog/one", "/two /blog/two"]);
  expect((await run(after, "update.posts", { id: posts[0]!, payload: { title: "Changed" } })).status).toBe(200);
});

it("renders every page at its new address for a process that starts after a change of the routes, exports and stops", async () => {
  const dir = tempDir("kestrel-export-script-");
  const before = await booted(dir, false);
  const blog = await done<{ id: string }>(before, "create.pages", {
    payload: { slug: "blog", title: "Blog", status: "published" },
  });
  await done(before, "create.posts", { payload: { slug: "one", title: "One", status: "published" } });
  await done(before, "setMounts", { payload: { mounts: { posts: blog.id } } });
  await before.stop();
  running.splice(0);

  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const script = await booted(dir, true, withStandingWalk(siteModule, { type: "posts", moment: "after", opened }));
  expect(isBuilding(script)).toBe(true);
  const exported = Promise.all(["pages", "posts"].map((type) => done(script, `publishAll.${type}`)));
  setTimeout(open, 150);
  await exported;
  await script.stop();
  running.splice(0);
  expect(pagesIn(dir)).toContain("blog/one");
});

it("ends an export that waits for the addresses when the process stops", async () => {
  const dir = tempDir("kestrel-export-stopped-");
  const before = await booted(dir, false);
  await done(before, "create.posts", { payload: { slug: "one", title: "One", status: "published" } });
  await before.stop();
  running.splice(0);

  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const script = await booted(dir, true, withStandingWalk(siteModule, { type: "posts", moment: "after", opened }));
  const exported = run(script, "publishAll.posts");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stopped = script.stop();
  expect(await exported).toMatchObject({ status: 503, details: { reason: "paths-stopping" } });
  open();
  await stopped;
  running.splice(0);
  expect(pagesIn(dir)).toEqual(["one"]);
});

it("names the comparison of a restart with unchanged routes in its health and refuses no save meanwhile", async () => {
  const dir = tempDir("kestrel-unchanged-routes-");
  const before = await booted(dir, false);
  const post = await done<{ id: string }>(before, "create.posts", {
    payload: { slug: "one", title: "One", status: "published" },
  });
  await before.stop();
  running.splice(0);

  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const again = await booted(dir, false, withStandingWalk(siteModule, { type: "posts", moment: "after", opened }));
  const site = () => again.health().modules.find(({ module }) => module === "site/default");
  expect(site()).toEqual({
    module: "site/default",
    ok: true,
    note: "the stored paths are being compared with the entries",
    progress: { what: "path index", done: 0, total: 0, checking: true },
  });
  await done(again, "update.posts", { id: post.id, payload: { title: "Changed" } });
  open();
  await expect.poll(site).toEqual({ module: "site/default", ok: true });
});
