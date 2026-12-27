import { afterEach, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import contentModule from "@michaelthielemann/kestrel-content-default";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import persistenceSqlite from "@michaelthielemann/kestrel-persistence-sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createSiteDefault } from "./impl.ts";
import siteModule from "./module.ts";

const MODEL: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: { type: "text", required: true },
        status: { type: "enum", options: ["draft", "published"] },
        body: "json",
        aside: { type: "json" },
      },
    },
    settings: { kind: "single", fields: { title: "text", footer: "json" } },
  },
};

const PUBLISHED = "home=home&status=published";
const READS: PipelineDefinition[] = [
  definePipeline({ name: "createPage", steps: ["content.create:pages"] }),
  definePipeline({ name: "setSettings", steps: ["content.set:settings"] }),
  definePipeline({
    name: "resolvePage",
    steps: [
      `site.resolve:pages?${PUBLISHED}`,
      "site.omitHiddenBlocks:pages?field=body,aside",
      `site.resolveLinks:pages?${PUBLISHED}`,
    ],
  }),
  definePipeline({
    name: "listPages",
    steps: ["content.list:pages?status=published", "site.omitHiddenBlocks:pages?field=body"],
  }),
  definePipeline({ name: "readPage", steps: ["content.get:pages", "site.omitHiddenBlocks:pages?field=body"] }),
  definePipeline({
    name: "getSettings",
    steps: ["content.get:settings", "site.omitHiddenBlocks:settings?field=footer"],
  }),
  definePipeline({ name: "readAnyPage", steps: ["content.get:pages"] }),
];

let running: Kestrel | undefined;
afterEach(async () => {
  await running?.stop();
  running = undefined;
});

async function bootWith(pipelines: PipelineDefinition[], routes?: Record<string, unknown>): Promise<Kestrel> {
  const routed = routes !== undefined;
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: { file: ":memory:" } },
        { use: "content", config: MODEL },
        { use: "site", config: routed ? { routes } : {} },
        ...(routed
          ? [
              { use: "events", config: {} },
              { use: "direct", config: {} },
            ]
          : []),
      ],
      triggers: [],
      http: null,
    },
    modules: {
      persistence: persistenceSqlite,
      content: contentModule,
      site: siteModule,
      ...(routed ? { events: eventsInmemory, direct: eventsDirect } : {}),
    },
    pipelines,
    logger: silentLogger,
    validateOutput: true,
  });
  running = kestrel;
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const text = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: "text", props: { text: id }, ...extra });

async function run(
  kestrel: Kestrel,
  pipeline: string,
  input: { payload?: Record<string, unknown>; params?: Record<string, string> } = {},
) {
  const answer = await kestrel.run(pipeline, { trigger: http, ...input });
  expect(answer.status).toBe(200);
  return boundaryCast<Record<string, unknown>>(answer.result, "json");
}

describe("site/default: site.omitHiddenBlocks", () => {
  it("leaves hidden blocks out of a resolved page, before its links are resolved", async () => {
    const kestrel = await bootWith(READS);
    const target = await run(kestrel, "createPage", { payload: { slug: "ziel", title: "Ziel", status: "published" } });
    const shown = await run(kestrel, "createPage", {
      payload: { slug: "kontakt", title: "Kontakt", status: "published" },
    });
    const body = [
      text("intro"),
      { id: "teaser", type: "link", props: { href: `kestrel:pages:${String(target.id)}` }, hidden: true },
      {
        id: "cols",
        type: "columns",
        slots: {
          left: [text("left", { hidden: true })],
          right: [{ id: "more", type: "link", props: { href: `kestrel:pages:${String(shown.id)}` } }],
        },
      },
    ];
    await run(kestrel, "createPage", {
      payload: { slug: "start", title: "Start", status: "published", body, aside: [text("note", { hidden: true })] },
    });

    const page = await run(kestrel, "resolvePage", { params: { path: "start" } });
    expect(page.body).toEqual([
      text("intro"),
      {
        id: "cols",
        type: "columns",
        slots: { left: [], right: [{ id: "more", type: "link", props: { href: "/kontakt" } }] },
      },
    ]);
    expect(page.aside).toEqual([]);
    expect(page._links).toEqual({ [String(shown.id)]: { path: "/kontakt", locale: "" } });
    expect(page.title).toBe("Start");
  });

  it("filters every item of a list and a single document, and leaves the stored body as it is", async () => {
    const kestrel = await bootWith(READS);
    const created = await run(kestrel, "createPage", {
      payload: {
        slug: "a",
        title: "A",
        status: "published",
        body: [text("x", { hidden: true }), text("y", { hidden: false })],
      },
    });
    await run(kestrel, "createPage", { payload: { slug: "b", title: "B", status: "published", body: [text("z")] } });
    await run(kestrel, "setSettings", {
      payload: { title: "Site", footer: [text("legal"), text("draft", { hidden: true })] },
    });

    const list = await run(kestrel, "listPages");
    const items = boundaryCast<Array<Record<string, unknown>>>(list.items, "json");
    expect(items.map((item) => item.body)).toEqual([[text("y", { hidden: false })], [text("z")]]);
    expect(list.total).toBe(2);
    expect((await run(kestrel, "readPage", { params: { id: String(created.id) } })).body).toEqual([
      text("y", { hidden: false }),
    ]);
    expect((await run(kestrel, "getSettings")).footer).toEqual([text("legal")]);
    expect((await run(kestrel, "readAnyPage", { params: { id: String(created.id) } })).body).toEqual([
      text("x", { hidden: true }),
      text("y", { hidden: false }),
    ]);
  });

  it("filters the same way on a routed site, next to the paths it attaches", async () => {
    const kestrel = await bootWith(
      [
        definePipeline({
          name: "createPage",
          steps: [{ atomic: ["content.create:pages", "site.indexPath:pages"] }, "site.announcePaths"],
        }),
        definePipeline({
          name: "resolvePage",
          steps: [
            `site.resolve:pages?${PUBLISHED}`,
            "site.omitHiddenBlocks:pages?field=body",
            `site.resolveLinks:pages?${PUBLISHED}`,
          ],
        }),
        definePipeline({
          name: "listPages",
          steps: [
            "content.list:pages?status=published",
            "site.omitHiddenBlocks:pages?field=body",
            "site.attachPaths:pages?reachable",
          ],
        }),
      ],
      { pages: { home: "home", liveWhen: { status: "published" } } },
    );
    await kestrel.start();
    await run(kestrel, "createPage", {
      payload: { slug: "start", title: "Start", status: "published", body: [text("a"), text("b", { hidden: true })] },
    });
    expect((await run(kestrel, "resolvePage", { params: { path: "start" } })).body).toEqual([text("a")]);
    const items = boundaryCast<Array<Record<string, unknown>>>((await run(kestrel, "listPages")).items, "json");
    expect(items).toEqual([expect.objectContaining({ body: [text("a")], _paths: { "": "/start" } })]);
  });

  it("takes blocks of any depth", async () => {
    const levels = 100_000;
    const body: unknown = JSON.parse(
      `${'[{"type":"box","slots":{"main":'.repeat(levels)}[{"hidden":true}]${"}}]".repeat(levels)}`,
    );
    const site = createSiteDefault(await createContentDefault(MODEL, createFakePersistence()));
    const step = siteModule.steps!(site).omitHiddenBlocks("pages?field=body");
    const { result } = boundaryCast<{ result: unknown }>(
      expectOk(await step({ ...createContext({ trigger: http }), result: { items: [{ id: "p1", body }], total: 1 } })),
      "host",
    );
    let left = boundaryCast<{ items: { body: unknown }[] }>(result, "json").items[0]?.body;
    for (let level = 0; level < levels; level += 1)
      left = boundaryCast<{ slots: { main: unknown } }[]>(left, "json")[0]?.slots.main;
    expect(left).toEqual([]);
  });

  it("passes a document through whose field holds no array", async () => {
    const kestrel = await bootWith(READS);
    const created = await run(kestrel, "createPage", {
      payload: { slug: "a", title: "A", status: "published", body: { hidden: true } },
    });
    expect((await run(kestrel, "readPage", { params: { id: String(created.id) } })).body).toEqual({ hidden: true });
  });
});

describe("site/default: site.omitHiddenBlocks wiring", () => {
  const wiring = (step: string) => bootWith([definePipeline({ name: "readPage", steps: ["content.get:pages", step] })]);

  it("accepts one json field or several, separated by commas", async () => {
    await (await wiring("site.omitHiddenBlocks:pages?field=body")).stop();
    await (await wiring("site.omitHiddenBlocks:pages?field=body,aside")).stop();
  });

  it("refuses an unknown argument key", async () => {
    await expect(wiring("site.omitHiddenBlocks:pages?field=body&fields=aside")).rejects.toThrow(
      /site\.omitHiddenBlocks:pages\?field=body&fields=aside: unknown argument "fields"; the step takes only field/,
    );
    await expect(wiring("site.omitHiddenBlocks:pages?field=body&status=published")).rejects.toThrow(
      /unknown argument "status"/,
    );
  });

  it("refuses a repeated field key instead of filtering only the last one", async () => {
    await expect(wiring("site.omitHiddenBlocks:pages?field=body&field=aside")).rejects.toThrow(
      /site\.omitHiddenBlocks:pages\?field=body&field=aside: field is given more than once/,
    );
  });

  it("refuses a missing or empty field", async () => {
    for (const step of [
      "site.omitHiddenBlocks:pages",
      "site.omitHiddenBlocks:pages?field=",
      "site.omitHiddenBlocks:pages?field=body,",
    ])
      await expect(wiring(step)).rejects.toThrow(/field must name one or more json fields of "pages"/);
  });

  it("refuses an unknown type, an unknown field and a field that is not json", async () => {
    await expect(wiring("site.omitHiddenBlocks:posts?field=body")).rejects.toThrow(
      /the content model has no type "posts"/,
    );
    await expect(wiring("site.omitHiddenBlocks:pages?field=content")).rejects.toThrow(/"pages" has no field "content"/);
    await expect(wiring("site.omitHiddenBlocks:pages?field=title")).rejects.toThrow(
      /"pages\.title" is not a json field/,
    );
  });

  it("refuses a pipeline where it runs after site.resolveLinks", async () => {
    const late = definePipeline({
      name: "resolvePage",
      steps: [
        `site.resolve:pages?${PUBLISHED}`,
        `site.resolveLinks:pages?${PUBLISHED}`,
        "site.omitHiddenBlocks:pages?field=body",
      ],
    });
    await expect(bootWith([late])).rejects.toThrow(
      /pipeline "resolvePage": site\.omitHiddenBlocks:pages\?field=body must run before site\.resolveLinks:pages\?home=home&status=published/,
    );
  });

  it("takes content.dropUndeclared only between the two, and refuses every other order with the reason", async () => {
    const [omit, drop, links] = [
      "site.omitHiddenBlocks:pages?field=body",
      "content.dropUndeclared:pages",
      `site.resolveLinks:pages?${PUBLISHED}`,
    ];
    const pipeline = (...rest: string[]) =>
      definePipeline({ name: "resolvePage", steps: [`site.resolve:pages?${PUBLISHED}`, ...rest] });
    await expect(bootWith([pipeline(links, drop)])).rejects.toThrow(
      `pipeline "resolvePage": ${drop} must run before ${links}, or _links names targets that only content the site no longer declares links to`,
    );
    await expect(bootWith([pipeline(drop, omit, links)])).rejects.toThrow(
      `pipeline "resolvePage": ${omit} must run before ${drop}, which can take the mark "hidden" off a block`,
    );
    for (const steps of [
      [omit, drop, links],
      [drop, links],
      [omit, links],
    ])
      await (await bootWith([pipeline(...steps)])).stop();
  });

  it("takes the steps of two types in any order", async () => {
    const steps = [
      "content.get:settings",
      "content.dropUndeclared:settings",
      `site.resolveLinks:settings?${PUBLISHED}`,
      `site.resolve:pages?${PUBLISHED}`,
      "site.omitHiddenBlocks:pages?field=body",
      "content.dropUndeclared:pages",
    ];
    await (await bootWith([definePipeline({ name: "resolvePage", steps })])).stop();
  });
});
