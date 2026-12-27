import { describe, expect, it, vi } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { observeReads } from "@michaelthielemann/kestrel/reads";
import { routedSite } from "./__fixtures__/routed.ts";
import siteModule from "./module.ts";
import { createContext } from "@michaelthielemann/kestrel/context";
import { routeWith } from "./routes.ts";

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        parent: { type: "ref", to: "pages" },
      },
    },
    posts: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
      },
    },
    events: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
      },
    },
    settings: { kind: "single", fields: { title: { type: "text" }, mounts: { type: "json" } } },
  },
};

const ROUTES = {
  pages: routeWith({ home: "home", liveWhen: { status: "published" }, parentField: "parent" }),
  posts: routeWith({ liveWhen: { status: "published" }, mount: true }),
  events: routeWith({ liveWhen: { status: "published" }, mount: true }),
};
const published = { fallback: true, filter: { status: "published" } };

async function site() {
  const routed = await routedSite({
    model: MODEL,
    routes: ROUTES,
    config: { mounts: { type: "settings", field: "mounts" } },
  });
  const create = async (
    type: string,
    fields: Record<string, unknown>,
    en?: Record<string, unknown>,
  ): Promise<string> => {
    const id = expectOk(
      await routed.content.create(type, { status: "published", title: String(fields.slug), ...fields }),
    ).id;
    if (en)
      expectOk(
        await routed.content.update(
          type,
          id,
          { status: "published", title: `${String(fields.slug)} en`, ...en },
          { locale: "en" },
        ),
      );
    return id;
  };
  const resolve = async (type: string, path: string) =>
    expectOk(
      await routed.site.resolve(type, path, { rules: { ...published, ...(type === "pages" ? { home: "home" } : {}) } }),
    )?.id ?? null;
  const mount = (page: string | null) => routed.content.set("settings", { title: "Site", mounts: { posts: page } });
  const moves = () => routed.emitted.flat().map(({ id, locale, from, to }) => ({ id, locale, from, to }));
  return { ...routed, create, resolve, mount, moves };
}

describe("site/default: what keeps a page from being removed", () => {
  it("answers 200 ids without a read of the path rows, naming child pages and mounted collections", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" });
    const child = await s.create("pages", { slug: "child", parent: blog });
    expectOk(await s.mount(blog));
    const reads = vi.spyOn(s.db, "findMany");
    const blockers = expectOk(
      await s.paths.blockersOf("pages", [blog, child, ...Array.from({ length: 198 }, (_, i) => `id-${i}`)]),
    );
    expect(reads.mock.calls.map(([collection]) => collection)).toEqual(["site_meta", "site_runs"]);
    expect(blockers.size).toBe(200);
    expect(blockers.get(blog)).toEqual({ children: [child], mounted: ["posts"], losing: 1 });
    expect(blockers.get(child)).toEqual({ children: [], mounted: [], losing: 0 });
  });

  it("leaves a referrer answer without refusals as it is, and fails on a result that is no referrer answer", async () => {
    const s = await site();
    const step = siteModule.steps!(s.site).refusals("pages?deletedBy=deletePage");
    const context = (result: unknown) => ({
      ...createContext({ trigger: { kind: "http", name: "t" }, params: { id: "p" } }),
      result,
    });
    expect(expectOk(await step(context({ referrers: [] }))).result).toEqual({ referrers: [] });
    await expect(step(context(undefined))).rejects.toThrow(
      "site/default: site.refusals:pages ran without a referrer answer in result",
    );
  });
});

describe("site/default: what keeps a translation from being removed", () => {
  it("lists the documents that would lose their path by type, in the order of their paths, without removing anything", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" }, { slug: "news" });
    expectOk(await s.mount(blog));
    const child = await s.create("pages", { slug: "kind", parent: blog }, { slug: "child" });
    const late = await s.create("posts", { slug: "z" }, { slug: "z" });
    const early = await s.create("posts", { slug: "a" }, { slug: "a" });
    s.emitted.length = 0;
    const blockers = expectOk(await s.paths.translationBlockers("pages", blog, "en"));
    expect(blockers.ownSlugMissing).toBe(false);
    expect(blockers.losing.sort((a, b) => a.type.localeCompare(b.type))).toEqual([
      { type: "pages", locale: "en", ids: [child] },
      { type: "posts", locale: "en", ids: [early, late] },
    ]);
    expect(s.paths.pathsOf("posts", early, "reachable").en).toBe("/en/news/a");
    expect(s.emitted).toEqual([]);
  });

  it("finds nothing for a page nothing lives below, or a locale it has no path row for", async () => {
    const s = await site();
    const page = await s.create("pages", { slug: "solo" }, { slug: "solo-en" });
    expect(expectOk(await s.paths.translationBlockers("pages", page, "en"))).toEqual({
      ownSlugMissing: false,
      translationIncomplete: false,
      parent: null,
      unusable: [],
      losing: [],
    });
    expect(expectOk(await s.paths.translationBlockers("pages", "unknown", "en"))).toEqual({
      ownSlugMissing: false,
      translationIncomplete: false,
      parent: null,
      unusable: [],
      losing: [],
    });
  });
});

describe("site/default mounted collections", () => {
  it("a collection mounted at a page resolves below that page's path in every locale", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" }, { slug: "news" });
    const post = await s.create("posts", { slug: "hallo" }, { slug: "hallo" });
    expectOk(await s.mount(blog));
    expect(await s.resolve("posts", "blog/hallo")).toBe(post);
    expect(await s.resolve("posts", "en/news/hallo")).toBe(post);
    expect(await s.resolve("posts", "hallo")).toBeNull();
    expect(s.paths.pathsOf("posts", post, "reachable")).toEqual({ de: "/blog/hallo", en: "/en/news/hallo" });
  });

  it("an unassigned collection lives at the top level and collides with pages there", async () => {
    const s = await site();
    const post = await s.create("posts", { slug: "hallo" });
    expect(await s.resolve("posts", "hallo")).toBe(post);
    const error = expectErr(
      await s.content.create("pages", { slug: "hallo", title: "Hallo", status: "published" }),
      "CONFLICT",
    );
    expect(error.details?.conflicts).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "/hallo", type: "posts", id: post })]),
    );
  });

  it("renaming the mount page moves every mounted document", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" });
    const a = await s.create("posts", { slug: "a" });
    const b = await s.create("posts", { slug: "b" });
    expectOk(await s.mount(blog));
    s.emitted.length = 0;
    expectOk(await s.content.update("pages", blog, { slug: "journal" }));
    expect(s.moves()).toEqual(
      expect.arrayContaining([
        { id: blog, locale: "de", from: "/blog", to: "/journal" },
        { id: a, locale: "de", from: "/blog/a", to: "/journal/a" },
        { id: b, locale: "de", from: "/blog/b", to: "/journal/b" },
      ]),
    );
    expect(await s.resolve("posts", "journal/a")).toBe(a);
  });

  it("switching to the top level with a colliding slug rejects the settings save and names the collision", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" });
    const page = await s.create("pages", { slug: "hallo" });
    expectOk(await s.mount(blog));
    await s.create("posts", { slug: "hallo" });
    const error = expectErr(await s.mount(null), "CONFLICT");
    expect(error.details?.fields).toContainEqual({
      field: "mounts",
      message: "/hallo (de) is taken",
      reason: "taken",
      path: "/hallo",
      locale: "de",
    });
    expect(error.details?.conflicts).toEqual(expect.arrayContaining([expect.objectContaining({ id: page })]));
    expect(expectOk(await s.content.get("settings"))?.mounts).toEqual({ posts: blog });
  });

  it("rejects an assignment to a missing page, the home page or an unknown collection", async () => {
    const s = await site();
    const home = await s.create("pages", { slug: "home" });
    const missing = expectErr(await s.mount("missing"), "VALIDATION");
    expect(missing.details).toEqual({
      fields: [
        {
          field: "mounts",
          message: "posts: the page it is assigned to does not exist",
          reason: "mountTargetMissing",
          collection: "posts",
        },
      ],
    });
    expect(missing.message).not.toContain("missing");
    const error = expectErr(await s.mount(home), "VALIDATION");
    expect(error.details).toEqual({
      fields: [
        {
          field: "mounts",
          message: "posts: the home page cannot hold a mounted collection",
          reason: "homeHoldsMount",
          collection: "posts",
        },
      ],
    });
    const unknown = expectErr(
      await s.content.set("settings", { title: "Site", mounts: { pages: home } }),
      "VALIDATION",
    );
    expect(unknown.details).toEqual({
      fields: [
        {
          field: "mounts",
          message: '"pages" is not a mountable collection',
          reason: "notMountable",
          collection: "pages",
        },
      ],
    });
  });

  it("rejects an assignment that is not a page id", async () => {
    const s = await site();
    const error = expectErr(await s.content.set("settings", { title: "Site", mounts: { posts: 5 } }), "VALIDATION");
    expect(error.details).toEqual({
      fields: [
        {
          field: "mounts",
          message: "posts: expected a page id or null",
          reason: "mountNotAPageId",
          collection: "posts",
        },
      ],
    });
  });

  it("rejects one page assigned to two collections, naming both", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" });
    const error = expectErr(
      await s.content.set("settings", { title: "Site", mounts: { posts: blog, events: blog } }),
      "VALIDATION",
    );
    expect(error.details?.fields).toContainEqual({
      field: "mounts",
      message: "one page is assigned to both posts and events",
      reason: "mountTaken",
      collections: ["posts", "events"],
    });
    expect(error.message).not.toContain(blog);
  });

  it("an unpublished mount page answers 404 while its mounted documents stay reachable", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" });
    const post = await s.create("posts", { slug: "a" });
    expectOk(await s.mount(blog));
    s.emitted.length = 0;
    expectOk(await s.content.update("pages", blog, { status: "draft" }));
    expect(await s.resolve("pages", "blog")).toBeNull();
    expect(await s.resolve("posts", "blog/a")).toBe(post);
    expect(s.moves()).toEqual([{ id: blog, locale: "de", from: "/blog", to: null }]);
  });

  it("a mounted collection has no home: its empty path finds nothing and a post slugged like a home page keeps its own path", async () => {
    const s = await site();
    const post = await s.create("posts", { slug: "home" });
    expect(expectOk(await s.site.resolve("posts", "", { rules: { filter: { status: "published" } } }))).toBeNull();
    expect(await s.resolve("posts", "home")).toBe(post);
    const { reads } = await observeReads(() => s.site.resolve("posts", "", { rules: {} }));
    expect(reads).toEqual([{ kind: "query", type: "posts", filter: { slug: "" }, locale: "de" }]);
    const doc = expectOk(await s.content.get("posts", post))!;
    expect(s.site.pathOf("posts", doc, { rules: {} })).toBe("/home");
    expect(() => s.site.pathOf("posts", doc, { rules: { home: "home" } })).toThrow(/routed with home none/);
  });

  it("refuses to remove the mount page", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" });
    expectOk(await s.mount(blog));
    const error = expectErr(await s.content.remove("pages", blog), "CONFLICT");
    expect(error.message).toContain("every posts (mounted here)");
  });

  it("a restart with a mount assignment written past the index rebuilds the mounted paths", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" });
    const post = await s.create("posts", { slug: "a" });
    expectOk(await s.raw.set("settings", { title: "Site", mounts: { posts: blog } }));
    const again = await routedSite({
      model: MODEL,
      routes: ROUTES,
      db: s.db,
      config: { mounts: { type: "settings", field: "mounts" } },
    });
    expect(expectOk(await again.site.resolve("posts", "blog/a", { rules: published }))?.id).toBe(post);
  });
});

describe("site/default mounted collections: segments only from slugs of the same locale", () => {
  it("refuses to publish a document in a locale where its mount page has no slug, naming its type", async () => {
    const s = await site();
    const blog = await s.create("pages", { slug: "blog" });
    expectOk(await s.mount(blog));
    const post = await s.create("posts", { slug: "hallo" });
    const error = expectErr(
      await s.content.update("posts", post, { slug: "hello", title: "Hello", status: "published" }, { locale: "en" }),
      "VALIDATION",
    );
    expect(error.details?.fields).toEqual([
      {
        field: "slug",
        message: expect.stringContaining("the pages document above it") as unknown,
        reason: "parentWithoutSlug",
        locale: "en",
        ancestor: { type: "pages", id: blog },
      },
    ]);
    expect(s.paths.pathsOf("posts", post, "reachable")).toEqual({ de: "/blog/hallo", en: null });
  });

  it("refuses to move a collection to a page without a slug in a locale where its documents are published", async () => {
    const s = await site();
    const news = await s.create("pages", { slug: "news" }, { slug: "news" });
    const archiv = await s.create("pages", { slug: "archiv" });
    expectOk(await s.mount(news));
    await s.create("posts", { slug: "hallo" }, { slug: "hello" });
    const error = expectErr(await s.mount(archiv), "VALIDATION");
    expect(error.details?.fields).toEqual([
      {
        field: "mounts",
        message: expect.stringContaining("posts (en) is published below") as unknown,
        reason: "publishedBelowLosePath",
        affected: [{ type: "posts", locale: "en" }],
      },
    ]);
    expect(await s.resolve("posts", "en/news/hello")).not.toBeNull();
  });
});
