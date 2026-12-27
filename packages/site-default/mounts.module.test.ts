import { describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import contentModule from "@michaelthielemann/kestrel-content-default";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceSqlite from "@michaelthielemann/kestrel-persistence-sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger, type StepLog } from "@michaelthielemann/kestrel/logger";
import siteModule from "./module.ts";

function model(locales: string[]): ContentModel {
  const localized = {
    slug: { type: "slug" as const, required: true, localized: true },
    title: { type: "text" as const, required: true, localized: true },
    status: { type: "enum" as const, options: ["draft", "published"], localized: true },
  };
  return {
    locales,
    defaultLocale: locales[0]!,
    types: {
      pages: { kind: "multi", fields: { ...localized, parent: { type: "ref", to: "pages" } } },
      posts: { kind: "multi", fields: localized },
      settings: { kind: "single", fields: { mounts: { type: "json" } } },
    },
  };
}

const SITE = {
  routes: {
    pages: { home: "home", liveWhen: { status: "published" }, parentField: "parent" },
    posts: { liveWhen: { status: "published" }, mount: true },
  },
  mounts: { type: "settings", field: "mounts" },
};

const PIPELINES = [
  definePipeline({
    name: "createPage",
    steps: [{ atomic: ["content.create:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "updatePage",
    steps: [{ atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "createPost",
    steps: [{ atomic: ["content.create:posts", "site.indexPath:posts"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "updatePost",
    steps: [{ atomic: ["content.update:posts", "site.indexPath:posts"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "setSettings",
    steps: [{ atomic: ["content.set:settings", "site.indexMounts"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "resolvePage",
    steps: ["site.route:pages", "site.resolve:pages?home=home&status=published&fallback=true"],
  }),
  definePipeline({ name: "resolvePost", steps: ["site.resolve:posts?status=published&fallback=true"] }),
];

async function bootMounted(
  options: { locales?: string[]; pipelines?: PipelineDefinition[]; logger?: Logger } = {},
): Promise<Kestrel> {
  return boot({
    config: {
      modules: [
        { use: "persistence", config: { file: ":memory:" } },
        { use: "content", config: model(options.locales ?? ["de", "en"]) },
        { use: "site", config: SITE },
        { use: "events", config: {} },
        { use: "direct", config: {} },
      ],
      triggers: [],
      http: { port: 0 },
    },
    modules: {
      persistence: persistenceSqlite,
      content: contentModule,
      site: siteModule,
      events: eventsInmemory,
      direct: eventsDirect,
    },
    pipelines: options.pipelines ?? PIPELINES,
    logger: options.logger ?? silentLogger,
  });
}

const trigger = { kind: "http", name: "test" } as const;
const idOf = (result: unknown): string => boundaryCast<{ id: string }>(result, "json").id;

describe("site/default mounted collections in pipelines", () => {
  it("a settings write without site.indexMounts ending its group fails boot", async () => {
    await expect(
      bootMounted({
        pipelines: [definePipeline({ name: "setSettings", steps: [{ atomic: ["content.set:settings"] }] })],
      }),
    ).rejects.toThrow(/content.set:settings must run in an atomic group that ends with site.indexMounts/);
  });

  it("warns for any routed type whose translation removal lacks site.translationRefusals, also one nothing lives below", async () => {
    const warned = async (...after: string[]) => {
      const kestrel = await bootMounted({
        pipelines: [
          ...PIPELINES,
          definePipeline({
            name: "deletePostTranslation",
            steps: [{ atomic: ["content.removeTranslation:posts", "site.indexPath:posts"] }, "site.announcePaths"],
          }),
          definePipeline({
            name: "asks",
            steps: ["content.get:posts", "content.translationRefusals:posts?deletedBy=deletePostTranslation", ...after],
          }),
        ],
      });
      const found = kestrel.warnings.flatMap((warning) => ("check" in warning ? [warning.check] : []));
      await kestrel.stop();
      return found.filter((check) => check === "translation-refusals-without-paths");
    };
    expect(await warned()).toHaveLength(1);
    expect(await warned("site.translationRefusals:posts?deletedBy=deletePostTranslation")).toEqual([]);
  });

  it("site.route:pages hands a reachable document of another collection over with its type, and nothing else", async () => {
    const kestrel = await bootMounted();
    const blog = idOf(
      (await kestrel.run("createPage", { trigger, payload: { slug: "blog", title: "Blog", status: "published" } }))
        .result,
    );
    await kestrel.run("createPost", { trigger, payload: { slug: "hallo", title: "Hallo", status: "published" } });
    await kestrel.run("createPost", { trigger, payload: { slug: "entwurf", title: "Entwurf", status: "draft" } });
    expect((await kestrel.run("setSettings", { trigger, payload: { mounts: { posts: blog } } })).status).toBe(200);
    expect((await kestrel.run("resolvePage", { trigger, params: { path: "blog/hallo" } })).result).toEqual({
      route: { type: "posts" },
    });
    expect((await kestrel.run("resolvePage", { trigger, params: { path: "blog/entwurf" } })).status).toBe(404);
    expect((await kestrel.run("resolvePage", { trigger, params: { path: "blog" } })).result).toMatchObject({
      id: blog,
    });
    expect((await kestrel.run("resolvePost", { trigger, params: { path: "blog/hallo" } })).result).toMatchObject({
      slug: "hallo",
    });
    await kestrel.stop();
  });

  it("moving a collection to another page that moves exactly maxCascade rows (200 documents in 5 locales) finishes its group well under a second; one more document is refused", async () => {
    const steps: StepLog[] = [];
    const kestrel = await bootMounted({
      locales: ["de", "en", "fr", "it", "es"],
      logger: { ...silentLogger, step: (entry) => steps.push(entry) },
    });
    const others = ["en", "fr", "it", "es"];
    const page = async (slug: string): Promise<string> => {
      const id = idOf(
        (await kestrel.run("createPage", { trigger, payload: { slug, title: slug, status: "published" } })).result,
      );
      for (const locale of others)
        expect((await kestrel.run("updatePage", { trigger, params: { id }, payload: { locale, slug } })).status).toBe(
          200,
        );
      return id;
    };
    const [blog, journal, magazin] = [await page("blog"), await page("journal"), await page("magazin")];
    expect((await kestrel.run("setSettings", { trigger, payload: { mounts: { posts: blog } } })).status).toBe(200);
    const post = async (i: number): Promise<void> => {
      const id = idOf(
        (
          await kestrel.run("createPost", {
            trigger,
            payload: { slug: `beitrag-${i}`, title: `Beitrag ${i}`, status: "published" },
          })
        ).result,
      );
      for (const locale of others)
        expect(
          (await kestrel.run("updatePost", { trigger, params: { id }, payload: { locale, slug: `beitrag-${i}` } }))
            .status,
        ).toBe(200);
    };
    for (let i = 0; i < 200; i++) await post(i);

    steps.length = 0;
    const moved = await kestrel.run("setSettings", { trigger, payload: { mounts: { posts: journal } } });
    expect(moved.status).toBe(200);
    const group = steps
      .filter(
        (s) => s.runId === moved.runId && (s.step.startsWith("content.set") || s.step.startsWith("site.indexMounts")),
      )
      .reduce((sum, s) => sum + s.ms, 0);
    expect(group).toBeLessThan(1000);
    expect((await kestrel.run("resolvePost", { trigger, params: { path: "journal/beitrag-7" } })).status).toBe(200);

    await post(200);
    const refused = await kestrel.run("setSettings", { trigger, payload: { mounts: { posts: magazin } } });
    expect(refused.status).toBe(400);
    expect(refused.error).toContain("more than the limit of 1000; a larger change");
    await kestrel.stop();
  }, 120_000);
});
