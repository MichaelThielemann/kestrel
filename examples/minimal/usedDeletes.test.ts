import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import contentModule from "@michaelthielemann/kestrel-content-default";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import revisionsModule from "@michaelthielemann/kestrel-revisions-default";
import siteModule from "@michaelthielemann/kestrel-site-default";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const INDEX = ["references.index:pages", "revisions.record:pages", "site.indexPath:pages"];
const PIPELINES = [
  definePipeline({
    name: "createPage",
    steps: [{ atomic: ["references.check:pages", "content.create:pages", ...INDEX] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "updatePage",
    steps: [{ atomic: ["references.check:pages", "content.update:pages", ...INDEX] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "deletePage",
    steps: [
      {
        atomic: [
          "references.guard:pages",
          "content.trash:pages",
          "content.remove:pages",
          "references.unindex:pages",
          "site.indexPath:pages",
        ],
      },
      "site.announcePaths",
    ],
  }),
  definePipeline({
    name: "pageReferrers",
    steps: ["references.referrers:pages?deletedBy=deletePage", "site.refusals:pages?deletedBy=deletePage"],
  }),
  definePipeline({
    name: "restorePage",
    steps: [
      "content.loadTrash:pages?kind=document",
      "content.planImport:pages",
      "site.planImport:pages",
      "content.requireRestorable:pages?liveField=status&live=published",
      {
        atomic: [
          "references.check:pages?origin=trash",
          "content.createWithId:pages?origin=trash",
          "content.dropTrash:pages",
          ...INDEX,
        ],
      },
      "site.announcePaths",
    ],
  }),
  definePipeline({
    name: "restorePageRevision",
    steps: [
      "revisions.restore:pages",
      {
        atomic: [
          "references.check:pages?origin=revision",
          "content.update:pages",
          "revisions.record:pages",
          "references.index:pages",
          "site.indexPath:pages?origin=revision",
        ],
      },
      "site.announcePaths",
    ],
  }),
  definePipeline({ name: "pageRevisions", steps: ["revisions.list:pages"] }),
  definePipeline({ name: "listPagesTrash", steps: ["content.listTrash:pages"] }),
  definePipeline({
    name: "purgePages",
    steps: ["content.selectTrash:pages", "references.dropReferenced:pages", "content.purgeTrash:pages"],
  }),
  definePipeline({
    name: "emptyPagesTrash",
    steps: ["content.selectAllTrash:pages", "references.dropReferenced:pages", "content.purgeTrash:pages"],
  }),
  definePipeline({
    name: "createPost",
    steps: [{ atomic: ["content.create:posts", "site.indexPath:posts"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "setSettings",
    steps: [{ atomic: ["content.set:settings", "site.indexMounts"] }, "site.announcePaths"],
  }),
  definePipeline({ name: "resolvePost", steps: ["site.resolve:posts"] }),
  definePipeline({ name: "resolvePage", steps: ["site.resolve:pages?status=published"] }),
];

interface Input {
  params?: Record<string, string>;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
}

const sites: Array<{ kestrel: Kestrel; dir: string }> = [];
afterEach(async () => {
  for (const { kestrel, dir } of sites.splice(0)) {
    await kestrel.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

const answered = (result: RunResult): Record<string, unknown> => {
  expect(result.status, `${result.error ?? ""} ${JSON.stringify(result.details ?? {})}`).toBe(200);
  return boundaryCast<Record<string, unknown>>(result.result, "json");
};

async function site(maxCascade = 1000) {
  const dir = tempDir("kestrel-used-deletes-");
  const localized = { localized: true, required: true } as const;
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: { file: join(dir, "site.db") } },
        {
          use: "content",
          config: {
            locales: ["de", "en"],
            defaultLocale: "de",
            trashRetentionDays: 30,
            types: {
              pages: {
                kind: "multi",
                fields: {
                  title: { type: "text", ...localized },
                  slug: { type: "slug", ...localized },
                  status: { type: "enum", options: ["draft", "published"], ...localized },
                  parent: { type: "ref", to: "pages" },
                  related: { type: "ref", to: "pages" },
                },
              },
              posts: { kind: "multi", fields: { slug: { type: "slug", ...localized } } },
              settings: { kind: "single", fields: { mounts: { type: "json" } } },
            },
          },
        },
        { use: "references", config: { targets: { pages: { content: "pages" } } } },
        { use: "revisions", config: { keep: 10, liveStatuses: ["published"] } },
        {
          use: "site",
          config: {
            maxCascade,
            routes: { pages: { liveWhen: { status: "published" }, parentField: "parent" }, posts: { mount: true } },
            mounts: { type: "settings", field: "mounts" },
          },
        },
        { use: "events", config: {} },
        { use: "delivery", config: {} },
      ],
      triggers: [],
      http: null,
    },
    modules: {
      persistence: persistenceModule,
      content: contentModule,
      references: referencesModule,
      revisions: revisionsModule,
      site: siteModule,
      events: eventsInmemory,
      delivery: eventsDirect,
    },
    pipelines: PIPELINES,
    logger: silentLogger,
    validateOutput: true,
  });
  sites.push({ kestrel, dir });
  await kestrel.start();
  const run = (pipeline: string, { params = {}, body = {}, query = {} }: Input = {}) =>
    kestrel.run(pipeline, {
      trigger: { kind: "http", name: "test" },
      params,
      body,
      query,
      payload: { ...query, ...body },
    });
  const page = async (slug: string, more: Record<string, unknown> = {}): Promise<string> => {
    const { id } = answered(
      await run("createPage", { body: { slug, title: slug, status: "published", locale: "de", ...more } }),
    );
    answered(
      await run("updatePage", {
        params: { id: String(id) },
        body: { slug: `${slug}-en`, title: slug, status: "published", locale: "en" },
      }),
    );
    return String(id);
  };
  const reached = async (path: string, by = "resolvePage"): Promise<number> =>
    (await run(by, { params: { path } })).status;
  const trash = async (): Promise<Array<{ id: string; documentId: string; translations: Array<{ id: string }> }>> =>
    boundaryCast<{ items: Array<{ id: string; documentId: string; translations: Array<{ id: string }> }> }>(
      answered(await run("listPagesTrash")),
      "json",
    ).items;
  return { run, page, reached, trash };
}

describe("a used entry with two languages in the trash", () => {
  async function trashed() {
    const s = await site();
    const used = await s.page("used");
    const unused = await s.page("unused");
    await s.page("referring", { related: used });
    answered(await s.run("deletePage", { params: { id: used }, query: { breakReferences: "1" } }));
    answered(await s.run("deletePage", { params: { id: unused } }));
    const listed = await s.trash();
    const entry = listed.find(({ documentId }) => documentId === used)!;
    return { ...s, used, entry, other: listed.find(({ documentId }) => documentId === unused)! };
  }

  it("is purged with both languages by the consent for the entry the list shows", async () => {
    const s = await trashed();
    const purged = answered(
      await s.run("purgePages", { body: { ids: [s.entry.id], breakReferences: { [s.entry.id]: 1 } } }),
    );
    expect(purged).toEqual({
      ids: expect.arrayContaining([s.entry.id, s.entry.translations[0]!.id]) as unknown,
      skipped: [],
    });
    expect((await s.trash()).map(({ id }) => id)).toEqual([s.other.id]);
    expect((await s.run("restorePage", { params: { entry: s.entry.translations[0]!.id } })).status).toBe(404);
  });

  it("keeps both languages without a consent, and is reported once", async () => {
    const s = await trashed();
    const emptied = answered(await s.run("emptyPagesTrash"));
    expect(emptied).toEqual({
      ids: expect.arrayContaining([s.other.id, s.other.translations[0]!.id]) as unknown,
      skipped: [{ id: s.entry.id, reason: "referenced", total: 1 }],
    });
    expect(await s.trash()).toEqual([s.entry]);
  });
});

describe("the delete of a page with pages below it", () => {
  async function tree(maxCascade?: number) {
    const s = await site(maxCascade);
    const top = await s.page("top");
    const child = await s.page("child", { parent: top });
    const grandchild = await s.page("grandchild", { parent: child });
    return { ...s, top, child, grandchild };
  }

  it("rolls everything back without enough consent, and gives the addresses back with the restore", async () => {
    const s = await tree();
    const found = answered(await s.run("pageReferrers", { params: { id: s.top } }));
    expect(found).toMatchObject({
      total: 1,
      losingAddress: 2,
      refusals: [
        { reason: "reference", consent: "breakReferences" },
        { reason: "child", id: s.child, consent: "breakAddresses" },
      ],
    });

    for (const breakAddresses of [undefined, "1"]) {
      const refused = await s.run("deletePage", {
        params: { id: s.top },
        query: { breakReferences: "1", ...(breakAddresses === undefined ? {} : { breakAddresses }) },
      });
      expect(refused).toMatchObject({
        status: 409,
        details: { reason: "addressesLost", consent: "breakAddresses", total: 2 },
      });
    }
    expect(
      (await s.run("deletePage", { params: { id: s.top }, query: { breakReferences: "1", breakAddresses: "two" } }))
        .status,
    ).toBe(400);
    expect(await s.trash()).toEqual([]);
    expect(await s.reached("top/child/grandchild")).toBe(200);

    answered(
      await s.run("deletePage", { params: { id: s.top }, query: { breakReferences: "1", breakAddresses: "2" } }),
    );
    expect([await s.reached("top"), await s.reached("top/child"), await s.reached("top/child/grandchild")]).toEqual([
      404, 404, 404,
    ]);

    const [entry] = await s.trash();
    answered(await s.run("restorePage", { params: { entry: entry!.id }, query: { confirmed: "true" } }));
    expect(await s.reached("top/child/grandchild")).toBe(200);
  });

  it("is refused for good ahead of time when it would move more paths than maxCascade", async () => {
    const s = await tree(4);
    const found = answered(await s.run("pageReferrers", { params: { id: s.top } }));
    expect(found.refusals).toContainEqual({
      reason: "cascadeTooLarge",
      step: "site.indexPath:pages",
      type: "pages",
      cost: 6,
      maxCascade: 4,
    });
    expect(
      (await s.run("deletePage", { params: { id: s.top }, query: { breakReferences: "1", breakAddresses: "2" } }))
        .status,
    ).toBe(400);
  });

  it("is restored with its addresses also when more entries were added below than maxCascade lets a save move", async () => {
    const s = await site(4);
    const blog = await s.page("blog");
    answered(await s.run("setSettings", { body: { mounts: { posts: blog } } }));
    answered(await s.run("deletePage", { params: { id: blog }, query: { breakAddresses: "0" } }));
    for (const slug of ["one", "two", "three", "four", "five"]) answered(await s.run("createPost", { body: { slug } }));
    const [entry] = await s.trash();
    answered(await s.run("restorePage", { params: { entry: entry!.id }, query: { confirmed: "true" } }));
    expect(await s.reached("blog/five", "resolvePost")).toBe(200);
    expect((await s.run("updatePage", { params: { id: blog }, body: { slug: "news", locale: "de" } })).status).toBe(
      400,
    );
  });
});

describe("an older version of a page whose parent was deleted", () => {
  it("is restored under the missing parent, which no save may choose anew", async () => {
    const s = await site();
    const top = await s.page("top");
    const child = await s.page("child", { parent: top });
    answered(await s.run("updatePage", { params: { id: child }, body: { parent: null, locale: "de" } }));
    answered(await s.run("deletePage", { params: { id: top } }));
    const versions = boundaryCast<{ items: Array<{ id: string }> }>(
      answered(await s.run("pageRevisions", { params: { id: child } })),
      "json",
    ).items;

    const refused = await s.run("updatePage", { params: { id: child }, body: { parent: top, locale: "de" } });
    expect(refused.status).toBe(400);

    const back = answered(
      await s.run("restorePageRevision", { params: { id: child, revisionId: versions.at(-1)!.id } }),
    );
    expect(back.parent).toBe(top);
    expect(await s.reached("child")).toBe(404);
  });
});
