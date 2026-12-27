import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import contentModule from "@michaelthielemann/kestrel-content-default";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceSqlite from "@michaelthielemann/kestrel-persistence-sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { routedSite } from "./__fixtures__/routed.ts";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import siteModule, { configSchema } from "./module.ts";
import { routesConfig, routesHash, type Move } from "./routes.ts";
import { WRITE } from "./wiring.ts";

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
      },
    },
  },
};

const ROUTES = { pages: { home: "home", liveWhen: { status: "published" } } };

function recorder(moves: Move[][]) {
  return defineModule({
    name: "test/recorder",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return moves;
    },
    steps: (seen) => ({
      record: async (ctx: Context) => {
        seen.push(boundaryCast<Move[]>(ctx.payload.moves, "json"));
        return ok(ctx);
      },
      finish: async (ctx: Context) => ctx.done({ finished: true }),
      keep: async (ctx: Context) => ok({ ...ctx, keptFields: { except: ["title", "status"] } }),
      see: async (ctx: Context) => ok({ ...ctx, keptFields: { except: ["title", "slug", "status"] } }),
      stateless: async (ctx: Context) => ok({ ...ctx, keptFields: { except: ["title", "summary", "slug", "parent"] } }),
    }),
    describe: () => ({
      record: { summary: "record", reads: ["payload"], writes: [] },
      finish: {
        summary: "finish",
        reads: [],
        writes: ["result"],
        terminalOutput: { type: "object" },
        atomicSafe: true,
      },
      keep: { summary: "keep", reads: [], writes: ["keptFields"] },
      see: { summary: "see", reads: [], writes: ["keptFields"] },
      stateless: { summary: "stateless", reads: [], writes: ["keptFields"] },
    }),
  });
}

const WRITES = [
  definePipeline({
    name: "createPage",
    steps: [{ atomic: ["content.create:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "updatePage",
    steps: [{ atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  }),
  definePipeline({ name: "resolvePage", steps: ["site.resolve:pages?home=home&status=published&fallback=true"] }),
  definePipeline({ name: "listAllPages", steps: ["content.list:pages", "site.attachPaths:pages"] }),
  definePipeline({
    name: "listPages",
    steps: ["content.list:pages?status=published", "site.attachPaths:pages?reachable"],
  }),
  definePipeline({ name: "previewPagePath", steps: ["site.previewPath:pages"] }),
  definePipeline({ name: "resumePaths", steps: ["site.resumePaths"] }),
  definePipeline({
    name: "rebuildPaths",
    steps: ["site.planRebuild", { atomic: ["site.applyRebuild"] }, "site.announcePaths"],
  }),
  definePipeline({ name: "pathsMoved", steps: ["test.record"] }),
];

interface BootOptions {
  model?: ContentModel;
  pipelines?: PipelineDefinition[];
  events?: boolean;
  persistence?: boolean;
  site?: Record<string, unknown>;
}

async function bootRouted(options: BootOptions = {}): Promise<{ kestrel: Kestrel; moves: Move[][] }> {
  const moves: Move[][] = [];
  const events = options.events ?? true;
  const persistence = options.persistence ?? true;
  const modules = [
    ...(persistence ? [{ use: "persistence", config: { file: ":memory:" } }] : []),
    { use: "content", config: options.model ?? MODEL },
    { use: "site", config: options.site ?? { routes: ROUTES } },
    ...(events
      ? [
          { use: "events", config: {} },
          { use: "direct", config: {} },
        ]
      : []),
    { use: "test", config: {} },
  ];
  const kestrel = await boot({
    config: {
      modules,
      triggers: events ? [{ event: "site.pathsMoved", pipeline: "pathsMoved" }] : [],
      http: { port: 0 },
    },
    modules: {
      ...(persistence ? { persistence: persistenceSqlite } : {}),
      content: contentModule,
      site: siteModule,
      ...(events ? { events: eventsInmemory, direct: eventsDirect } : {}),
      test: recorder(moves),
    },
    pipelines: [
      ...(options.pipelines ?? WRITES.filter((p) => p.name !== "pathsMoved")),
      ...(events ? [WRITES.find((p) => p.name === "pathsMoved")!] : []),
    ],
    logger: silentLogger,
    validateOutput: true,
  });
  await kestrel.start();
  return { kestrel, moves };
}

const http = { kind: "http", name: "test" } as const;

describe("site/default routed: a save by a caller that does not see the slug", () => {
  it("is refused for the address without a word about the slug", async () => {
    const pipelines = [
      ...WRITES.filter((p) => p.name !== "pathsMoved"),
      definePipeline({
        name: "editPage",
        steps: ["test.keep", { atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths"],
      }),
    ];
    const { kestrel } = await bootRouted({ pipelines });
    const run = async (name: string, body: Record<string, unknown>, params: Record<string, string> = {}) =>
      kestrel.run(name, { trigger: http, payload: body, params });
    const { id } = boundaryCast<{ id: string }>(
      (await run("createPage", { slug: "team", title: "Team", status: "published" })).result,
      "json",
    );
    const english = { locale: "en", title: "Team", status: "published" };
    expect(await run("updatePage", english, { id })).toMatchObject({
      status: 400,
      details: { fields: [{ field: "slug", reason: "ownSlugMissing" }] },
    });
    const refused = await run("editPage", english, { id });
    expect(refused).toMatchObject({ status: 400, details: { reason: "kept-invalid" } });
    expect(`${refused.error ?? ""} ${JSON.stringify(refused.details)}`).not.toMatch(/slug|publish/i);
    expect((await run("editPage", { title: "Neuer Titel" }, { id })).status).toBe(200);
    await kestrel.stop();
  });

  const localized = { type: "text", localized: true } as const;
  const EDIT = definePipeline({
    name: "editPage",
    steps: ["test.see", { atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  });
  const pagesWith = (fields: Record<string, FieldDefinition>): ContentModel => ({
    ...MODEL,
    types: { pages: { kind: "multi", fields: { ...MODEL.types.pages!.fields, ...fields } } },
  });
  const said = (answer: { error?: string; details?: unknown }) =>
    `${answer.error ?? ""} ${JSON.stringify(answer.details ?? {})}`;

  it.each([
    [
      "a required text",
      pagesWith({ secret: { ...localized, required: true } }),
      "incomplete",
      "published",
      { locale: "en", slug: "team", title: "Team", status: "published" },
    ],
    [
      "every text, none of them required",
      {
        ...MODEL,
        types: {
          pages: {
            kind: "multi",
            fields: {
              slug: { type: "slug" },
              title: localized,
              secret: localized,
              status: { type: "enum", options: ["draft", "published"] },
            },
          },
        },
      } satisfies ContentModel,
      "translationFieldsEmpty",
      "draft",
      { status: "published" },
    ],
  ])("names no hidden field where a translation lacks %s to go live", async (_name, model, reason, state, english) => {
    const { kestrel } = await bootRouted({
      model,
      pipelines: [...WRITES.filter((p) => p.name !== "pathsMoved"), EDIT],
    });
    const run = async (name: string, body: Record<string, unknown>, params: Record<string, string> = {}) =>
      kestrel.run(name, { trigger: http, payload: body, params });
    const { id } = boundaryCast<{ id: string }>(
      (await run("createPage", { slug: "team", title: "Team", secret: "Beleg", status: state })).result,
      "json",
    );
    const whole = await run("updatePage", english, { id });
    expect(whole).toMatchObject({ status: 400, details: { reason } });
    expect(said(whole)).toContain("secret");
    const refused = await run("editPage", english, { id });
    expect(refused).toMatchObject({ status: 400, details: { reason: "kept-required" } });
    expect(said(refused)).not.toContain("secret");
    await kestrel.stop();
  });

  it("names no part of an address the hidden parent gives it, and keeps the reason", async () => {
    const model = pagesWith({ parent: { type: "ref", to: "pages" } });
    const { kestrel } = await bootRouted({
      model,
      pipelines: [...WRITES.filter((p) => p.name !== "pathsMoved"), EDIT],
      site: { routes: { pages: { ...ROUTES.pages, parentField: "parent" } }, reservedPaths: ["/hidden-parent/api"] },
    });
    const run = async (name: string, body: Record<string, unknown>, params: Record<string, string> = {}) =>
      kestrel.run(name, { trigger: http, payload: body, params });
    const create = async (body: Record<string, unknown>) =>
      boundaryCast<{ id: string }>(
        (await run("createPage", { title: "Seite", status: "published", ...body })).result,
        "json",
      ).id;
    const parent = await create({ slug: "hidden-parent" });
    const holder = await create({ slug: "one", parent });
    const id = await create({ slug: "two", parent });
    for (const [slug, status, reason] of [
      ["one", 409, "taken"],
      ["api", 400, "reserved"],
    ] as const) {
      const whole = await run("updatePage", { slug }, { id });
      expect(whole).toMatchObject({
        status,
        details: { fields: [{ field: "slug", reason, path: `/hidden-parent/${slug}` }] },
      });
      const refused = await run("editPage", { slug }, { id });
      expect(refused).toMatchObject({ status, details: { fields: [{ field: "slug", reason, locale: "de" }] } });
      expect(said(refused)).not.toContain("hidden-parent");
      expect(said(refused)).not.toContain(parent);
    }
    expect(await run("editPage", { slug: "one" }, { id })).toMatchObject({
      details: {
        conflicts: [{ locale: "de", type: "pages", id: holder, label: "Seite", moving: { type: "pages", id } }],
      },
    });
    await kestrel.stop();
  });

  const status: FieldDefinition = { type: "enum", options: ["draft", "published"] };
  const ownSlug = { type: "slug", localized: true } as const;
  const required = { ...localized, required: true } as const;
  const parent = { type: "ref", to: "pages" } as const;
  const DE = { slug: "team", title: "Team", summary: "Kurz", secret: "Beleg", status: "draft" };
  it.each<[string, string, Record<string, FieldDefinition>, Record<string, unknown>, Record<string, unknown>]>([
    ["has no slug", "ownSlugMissing", { slug: ownSlug, title: localized, status }, {}, { title: "Team" }],
    [
      "lacks a required text",
      "incomplete",
      { slug: ownSlug, title: required, summary: required, status },
      {},
      { slug: "team", title: "Team" },
    ],
    [
      "loses its texts under the shared address",
      "translationIncomplete",
      { slug: { type: "slug" }, title: required, status },
      { title: "Team" },
      { title: null },
    ],
    [
      "lacks a required text the account may not see",
      "kept-required",
      { slug: ownSlug, title: localized, secret: required, status },
      {},
      { slug: "team", title: "Team" },
    ],
    [
      "stands below a page without a slug",
      "parentWithoutSlug",
      { slug: ownSlug, title: localized, parent, status },
      {},
      { slug: "team", title: "Team" },
    ],
    [
      "takes the slug from a page with others below",
      "publishedBelowLosePath",
      { slug: ownSlug, title: localized, parent, status },
      { slug: "team", title: "Team" },
      { slug: null, title: null },
    ],
  ])(
    "does not say that the entry is live where the state is hidden and a translation %s",
    async (_name, reason, fields, before, change) => {
      const BLIND = definePipeline({
        name: "editPage",
        steps: ["test.stateless", { atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths"],
      });
      const model: ContentModel = { ...MODEL, types: { pages: { kind: "multi", fields } } };
      const parentField = "parent" in fields ? { parentField: "parent" } : {};
      const { kestrel } = await bootRouted({
        model,
        pipelines: [...WRITES.filter((p) => p.name !== "pathsMoved"), BLIND],
        site: { routes: { pages: { ...ROUTES.pages, ...parentField } } },
      });
      const run = async (name: string, body: Record<string, unknown>, params: Record<string, string> = {}) =>
        kestrel.run(name, { trigger: http, payload: body, params });
      const create = async (body: Record<string, unknown>) => {
        const created = await run(
          "createPage",
          Object.fromEntries(Object.entries({ ...DE, ...body }).filter(([name]) => name in fields)),
        );
        expect(created.status, created.error).toBe(200);
        return boundaryCast<{ id: string }>(created.result, "json").id;
      };
      const above = await create({ slug: "above" });
      const id = await create({ parent: above });
      const target = reason === "publishedBelowLosePath" ? above : id;
      for (const page of [above, id]) {
        for (const body of [{ locale: "en", ...before }, { status: "published" }])
          expect((await run("updatePage", body, { id: page })).error).toBeUndefined();
      }
      const whole = await run("updatePage", { locale: "en", ...change }, { id: target });
      expect(whole.status).toBe(400);
      expect(whole.error).toMatch(/publish|live/);
      const refused = await run("editPage", { locale: "en", ...change }, { id: target });
      expect(refused.status).toBe(400);
      expect(said(refused)).toContain(reason);
      expect(said(refused).replaceAll("publishedBelowLosePath", "")).not.toMatch(/publish|live|status/i);
      await kestrel.stop();
    },
  );

  it("names the entry that holds the address by its id where its label is hidden", async () => {
    const { kestrel } = await bootRouted({
      model: pagesWith({ secret: localized }),
      pipelines: [...WRITES.filter((p) => p.name !== "pathsMoved"), EDIT],
      site: { routes: { pages: { ...ROUTES.pages, labelField: "secret" } } },
    });
    const run = async (name: string, body: Record<string, unknown>, params: Record<string, string> = {}) =>
      kestrel.run(name, { trigger: http, payload: body, params });
    const holder = boundaryCast<{ id: string }>(
      (await run("createPage", { slug: "team", title: "Team", secret: "Beleg", status: "published" })).result,
      "json",
    ).id;
    const { id } = boundaryCast<{ id: string }>(
      (await run("createPage", { slug: "about", title: "About", status: "published" })).result,
      "json",
    );
    expect(await run("updatePage", { slug: "team" }, { id })).toMatchObject({
      status: 409,
      details: { conflicts: [{ id: holder, label: "Beleg" }] },
    });
    expect(await run("editPage", { slug: "team" }, { id })).toMatchObject({
      status: 409,
      details: { conflicts: [{ id: holder, label: holder }] },
    });
    await kestrel.stop();
  });
});

describe("site/default routed: boot", () => {
  it("routes need persistence@2 and events@1", async () => {
    const content = await createContentDefault(MODEL, createFakePersistence());
    const deps = (providers: Record<string, unknown>): Deps => ({
      get<T>(contract: Contract<T>): T {
        if (!(contract.name in providers)) throw new Error(`no provider for "${contract.name}"`);
        return boundaryCast<T>(providers[contract.name], "host");
      },
      find: <T>(contract: Contract<T>): T | undefined => boundaryCast<T | undefined>(providers[contract.name], "host"),
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    });
    const config = configSchema.parse({ routes: ROUTES });
    await expect(siteModule.setup(config, deps({ [CONTENT.name]: content }))).rejects.toThrow(
      /routes need a persistence@2 provider/,
    );
    await expect(
      siteModule.setup(config, deps({ [CONTENT.name]: content, [PERSISTENCE.name]: createFakePersistence() })),
    ).rejects.toThrow(/routes need an events@1 provider/);
  });

  it("without routes it needs neither", async () => {
    const { kestrel } = await bootRouted({
      events: false,
      site: {},
      pipelines: [definePipeline({ name: "resolvePage", steps: ["site.resolve:pages?home=home"] })],
    });
    await kestrel.stop();
  });

  it("fails when a write to a routed type does not end its group with site.indexPath", async () => {
    await expect(
      bootRouted({
        pipelines: [definePipeline({ name: "updatePage", steps: [{ atomic: ["content.update:pages"] }] })],
      }),
    ).rejects.toThrow(
      /the atomic group with content.update:pages must end with site.indexPath:pages \(it ends with content.update:pages\)/,
    );
    await expect(
      bootRouted({ pipelines: [definePipeline({ name: "updatePage", steps: ["content.update:pages"] })] }),
    ).rejects.toThrow(/content.update:pages must run in an atomic group/);
    await expect(
      bootRouted({
        pipelines: [
          definePipeline({
            name: "updatePage",
            steps: [
              { atomic: ["content.update:pages", "site.indexPath:pages", "content.validate:pages"] },
              "site.announcePaths",
            ],
          }),
        ],
      }),
    ).rejects.toThrow(/must end with site.indexPath:pages/);
    await expect(
      bootRouted({
        pipelines: [
          definePipeline({ name: "updatePage", steps: [{ atomic: ["content.update:pages", "site.indexPath:pages"] }] }),
        ],
      }),
    ).rejects.toThrow(/site.announcePaths must follow/);
    await expect(
      bootRouted({ pipelines: [definePipeline({ name: "importPage", steps: ["content.createWithId:pages"] })] }),
    ).rejects.toThrow(/content.createWithId:pages must run in an atomic group/);
    const { kestrel } = await bootRouted({
      pipelines: [
        definePipeline({
          name: "importPage",
          steps: [{ atomic: ["content.createWithId:pages", "site.indexPath:pages"] }, "site.announcePaths"],
        }),
      ],
    });
    await kestrel.stop();
  });

  it("assigns every step of content-default to the write check, the separately checked set, or a read", async () => {
    const { kestrel } = await bootRouted();
    const names = kestrel
      .describe()
      .steps.filter((step) => step.module === "content/default")
      .map((step) => step.name)
      .sort();
    await kestrel.stop();
    const writes = [
      "content.create",
      "content.createWithId",
      "content.update",
      "content.remove",
      "content.removeTranslation",
    ];
    const separate = ["content.set"];
    const reads = [
      "content.validate",
      "content.dropUndeclared",
      "content.complete",
      "content.planComplete",
      "content.planImport",
      "content.get",
      "content.expect",
      "content.list",
      "content.describeModel",
      "content.translationRefusals",
      "content.translationState",
      "content.translationStates",
      "content.markTranslationCurrent",
      "content.trash",
      "content.trashTranslation",
      "content.listTrash",
      "content.loadTrash",
      "content.requireRestorable",
      "content.dropTrash",
      "content.anonymizeTrashActor",
      "content.selectTrash",
      "content.selectAllTrash",
      "content.selectExpiredTrash",
      "content.purgeTrash",
    ];
    expect(names).toEqual([...writes, ...separate, ...reads].sort());
    for (const name of writes) expect(WRITE.test(`${name}:pages`), name).toBe(true);
    for (const name of [...separate, ...reads]) expect(WRITE.test(`${name}:pages`), name).toBe(false);
  });

  it("fails when a read names a home or slug field the route does not have", async () => {
    await expect(
      bootRouted({ pipelines: [definePipeline({ name: "resolvePage", steps: ["site.resolve:pages?home=start"] })] }),
    ).rejects.toThrow(/names home "start", but routes.pages.home is "home"/);
  });

  it("fails for a parent field that is not a non-localized ref to the same type, and for a unique slug under parents", async () => {
    const withParent = (parent: FieldDefinition, unique = false): ContentModel => ({
      ...MODEL,
      types: {
        pages: {
          ...MODEL.types.pages!,
          fields: {
            ...MODEL.types.pages!.fields,
            slug: { type: "slug" as const, required: true, localized: true, unique },
            parent,
          },
        },
      },
    });
    const boot = (model: ContentModel) =>
      bootRouted({ model, site: { routes: { pages: { home: "home", parentField: "parent" } } }, pipelines: [] });
    await expect(boot(withParent({ type: "ref", to: "pages", localized: true }))).rejects.toThrow(
      /"pages.parent" must be a non-localized ref to pages/,
    );
    await expect(boot(withParent({ type: "text" }))).rejects.toThrow(/must be a non-localized ref/);
    await expect(boot(withParent({ type: "ref", to: "pages" }, true))).rejects.toThrow(
      /"pages.slug" must not be unique/,
    );
    const { kestrel } = await boot(withParent({ type: "ref", to: "pages" }));
    await kestrel.stop();
  });

  it("fails for a routed type the model does not have or whose slug field is no slug", async () => {
    await expect(bootRouted({ site: { routes: { events: {} } }, pipelines: [] })).rejects.toThrow(
      /the content model has no type "events"/,
    );
    await expect(bootRouted({ site: { routes: { pages: { slugField: "title" } } }, pipelines: [] })).rejects.toThrow(
      /"pages.title" must be a slug field/,
    );
  });
});

describe("site/default routed: requireTranslatedFields", () => {
  const save = (
    kestrel: Kestrel,
    pipeline: string,
    payload: Record<string, unknown>,
    params: Record<string, string> = {},
  ) => kestrel.run(pipeline, { trigger: http, payload, params });

  it("is a boolean route option that defaults to true", () => {
    expect(configSchema.parse({ routes: { pages: {} } }).routes.pages?.requireTranslatedFields).toBe(true);
    expect(
      configSchema.parse({ routes: { pages: { requireTranslatedFields: false } } }).routes.pages
        ?.requireTranslatedFields,
    ).toBe(false);
    expect(() => configSchema.parse({ routes: { pages: { requireTranslatedFields: "yes" } } })).toThrow();
  });

  it("does not change the hash of the stored paths", () => {
    const base = routesConfig({ routes: { pages: { home: "home" } } });
    const strict = routesConfig({ routes: { pages: { home: "home", requireTranslatedFields: true } } });
    expect(routesHash(strict, MODEL)).toBe(routesHash(base, MODEL));
  });

  it("refuses a title-less live translation with its own slug unless the route switches it off", async () => {
    for (const [requireTranslatedFields, accepted] of [
      [false, true],
      [true, false],
    ] as const) {
      const { kestrel } = await bootRouted({
        site: { routes: { pages: { ...ROUTES.pages, requireTranslatedFields } } },
      });
      const created = await save(kestrel, "createPage", { slug: "seite", title: "Seite", status: "published" });
      const id = boundaryCast<{ id: string }>(created.result, "json").id;
      const updated = await save(kestrel, "updatePage", { locale: "en", slug: "page", status: "published" }, { id });
      expect(updated.status).toBe(accepted ? 200 : 400);
      await kestrel.stop();
    }
  });
});

describe("site/default routed: pipelines", () => {
  it("two concurrent saves onto one path: exactly one succeeds, the other answers 409", async () => {
    const { kestrel } = await bootRouted();
    const results = await Promise.all([
      kestrel.run("createPage", { trigger: http, payload: { slug: "x", title: "A", status: "published" } }),
      kestrel.run("createPage", { trigger: http, payload: { slug: "x", title: "B", status: "published" } }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const listed = await kestrel.run("listAllPages", { trigger: http });
    expect(boundaryCast<{ total: number }>(listed.result, "json").total).toBe(1);
    await kestrel.stop();
  });

  it("interleaved saves of different pages each announce, and the table ends with both", async () => {
    const { kestrel, moves } = await bootRouted();
    const ids: string[] = [];
    for (const slug of ["a", "b"])
      ids.push(
        boundaryCast<{ id: string }>(
          (await kestrel.run("createPage", { trigger: http, payload: { slug, title: slug, status: "published" } }))
            .result,
          "json",
        ).id,
      );
    moves.length = 0;
    const results = await Promise.all([
      kestrel.run("updatePage", { trigger: http, params: { id: ids[0]! }, payload: { slug: "a2" } }),
      kestrel.run("updatePage", { trigger: http, params: { id: ids[1]! }, payload: { slug: "b2" } }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(
      moves
        .flat()
        .map(({ from, to }) => `${from}->${to}`)
        .sort(),
    ).toEqual(["/a->/a2", "/b->/b2"]);
    for (const [path, id] of [
      ["a2", ids[0]],
      ["b2", ids[1]],
    ] as const)
      expect((await kestrel.run("resolvePage", { trigger: http, params: { path } })).result).toMatchObject({ id });
    await kestrel.stop();
  });

  it("a save raises site.pathsMoved to the subscribed pipeline and attaches paths to lists", async () => {
    const { kestrel, moves } = await bootRouted();
    const created = await kestrel.run("createPage", {
      trigger: http,
      payload: { slug: "a", title: "A", status: "published" },
    });
    const id = boundaryCast<{ id: string }>(created.result, "json").id;
    const draft = await kestrel.run("createPage", {
      trigger: http,
      payload: { slug: "d", title: "D", status: "draft" },
    });
    const draftId = boundaryCast<{ id: string }>(draft.result, "json").id;
    moves.length = 0;
    expect((await kestrel.run("updatePage", { trigger: http, params: { id }, payload: { slug: "b" } })).status).toBe(
      200,
    );
    expect(moves.flat().map(({ locale, from, to }) => ({ locale, from, to }))).toEqual([
      { locale: "de", from: "/a", to: "/b" },
    ]);
    const resolved = await kestrel.run("resolvePage", { trigger: http, params: { path: "b" } });
    expect(resolved.result).toMatchObject({ id, _paths: { de: "/b", en: null } });
    const admin = boundaryCast<{ items: Array<{ id: string; _paths: unknown }> }>(
      (await kestrel.run("listAllPages", { trigger: http })).result,
      "json",
    );
    expect(admin.items.find((d) => d.id === draftId)?._paths).toEqual({ de: "/d", en: null });
    const anonymous = boundaryCast<{ items: Array<{ id: string; _paths: unknown }> }>(
      (await kestrel.run("listPages", { trigger: http })).result,
      "json",
    );
    expect(anonymous.items).toEqual([expect.objectContaining({ id, _paths: { de: "/b", en: null } })]);
    await kestrel.stop();
  });

  it("a group that ends early commits its rows but leaves memory unchanged until a resume", async () => {
    let clock = 1_000_000;
    const { raw, site, db, emitted } = await routedSite({ now: () => clock });
    const page = expectOk(await raw.create("pages", { slug: "a", title: "A", status: "published" }));
    expectOk(await site.paths!.index("pages", page.id, "seed"));
    await site.paths!.announce("seed");
    emitted.length = 0;
    const pipeline = definePipeline({
      name: "finishEarly",
      steps: [{ atomic: ["content.update:pages", "site.indexPath:pages", "test.finish"] }, "site.announcePaths"],
    });
    const res = await runPipeline(
      pipeline,
      { params: { id: page.id }, payload: { slug: "b" } },
      {
        modules: [
          { module: contentModule, instance: raw },
          { module: siteModule, instance: site },
          { module: recorder([]), instance: [] },
        ],
        atomicScope: (info, body) => db.scope(info, body),
      },
    );
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(expectOk(await site.resolve("pages", "a", { rules: { home: "home" } }))).toMatchObject({ id: page.id });
    expect(emitted).toEqual([]);
    clock += 6_000;
    expect(expectOk(await site.paths!.resume()).announced).toBe(1);
    expect(expectOk(await site.resolve("pages", "b", { rules: { home: "home" } }))).toMatchObject({ id: page.id });
    expect(emitted.flat().map(({ from, to }) => ({ from, to }))).toEqual([{ from: "/a", to: "/b" }]);
  });

  it("a rebuild pipeline reports the index and is idempotent", async () => {
    const { kestrel } = await bootRouted();
    await kestrel.run("createPage", { trigger: http, payload: { slug: "a", title: "A", status: "published" } });
    const rebuilt = await kestrel.run("rebuildPaths", { trigger: http });
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.result).toEqual({ indexed: 1, conflicts: [] });
    expect((await kestrel.run("resumePaths", { trigger: http })).result).toEqual({ announced: 0, pruned: 0 });
    await kestrel.stop();
  });

  it("the preview takes a slug of 255 characters, as the content model does, and refuses one more", async () => {
    const { kestrel } = await bootRouted();
    const status = async (slug: string) =>
      (await kestrel.run("previewPagePath", { trigger: http, payload: { slug } })).status;
    expect(await status("a".repeat(255))).toBe(200);
    expect(await status("a".repeat(256))).toBe(400);
    await kestrel.stop();
  });

  it("the preview names the occupant of a taken path", async () => {
    const { kestrel } = await bootRouted();
    await kestrel.run("createPage", { trigger: http, payload: { slug: "a", title: "A", status: "published" } });
    const preview = await kestrel.run("previewPagePath", { trigger: http, payload: { slug: "a" } });
    expect(preview.result).toMatchObject({
      path: "/a",
      reachable: false,
      conflict: { path: "/a", locale: "de", label: "A" },
    });
    await kestrel.stop();
  });
});
