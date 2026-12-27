import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import contentModule from "@michaelthielemann/kestrel-content-default";
import type { FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { PERSISTENCE, type Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceSqlite from "@michaelthielemann/kestrel-persistence-sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import siteModule from "./module.ts";

type Fields = Record<string, FieldDefinition>;
type Patch = Record<string, unknown>;

const STATES = ["draft", "finished", "published"];
const OWN_SLUG: FieldDefinition = { type: "slug", localized: true };
const SHARED_SLUG: FieldDefinition = { type: "slug" };
const OWN_STATE: FieldDefinition = { type: "enum", options: STATES, required: true, localized: true };
const SHARED_STATE: FieldDefinition = { type: "enum", options: STATES, required: true };
const REQUIRED: Fields = {
  title: { type: "text", required: true, localized: true },
  summary: { type: "text", localized: true },
};
const OPTIONAL: Fields = { title: { type: "text", localized: true }, summary: { type: "text", localized: true } };
const STATE = "status=published&initial=draft";

const restoring = (address: string) => {
  const question = `content.requireRestorable:pages?liveField=status&live=published&initial=draft${address}`;
  const judge = `content.complete:pages?${STATE}&origin=trash${address}`;
  return [
    definePipeline({
      name: "restorePage",
      steps: [
        "content.loadTrash:pages?kind=document",
        "content.planImport:pages",
        "site.planImport:pages",
        question,
        {
          atomic: [judge, "content.createWithId:pages?origin=trash", "content.dropTrash:pages", "site.indexPath:pages"],
        },
        "site.announcePaths",
      ],
    }),
    definePipeline({
      name: "restoreTranslation",
      steps: [
        "content.loadTrash:pages?kind=translation",
        question,
        { atomic: [judge, "content.update:pages?origin=trash", "content.dropTrash:pages", "site.indexPath:pages"] },
        "site.announcePaths",
      ],
    }),
  ];
};

type Restores = (address: string) => ReturnType<typeof restoring>;

const unjudged: Restores = () => [
  definePipeline({
    name: "restorePage",
    steps: [
      "content.loadTrash:pages?kind=document",
      "content.planImport:pages",
      "site.planImport:pages",
      "content.requireRestorable:pages?liveField=status&live=published",
      { atomic: ["content.createWithId:pages?origin=trash", "content.dropTrash:pages", "site.indexPath:pages"] },
      "site.announcePaths",
    ],
  }),
];

const pipelines = (address: string, restores: Restores = restoring) => [
  definePipeline({
    name: "createPage",
    steps: [{ atomic: ["content.create:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "updatePage",
    steps: [{ atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "deletePage",
    steps: [{ atomic: ["content.trash:pages", "content.remove:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "deleteTranslation",
    steps: [
      { atomic: ["content.trashTranslation:pages", "content.removeTranslation:pages", "site.indexPath:pages"] },
      "site.announcePaths",
    ],
  }),
  definePipeline({ name: "listTrash", steps: ["content.listTrash:pages"] }),
  definePipeline({ name: "getPage", steps: ["content.get:pages"] }),
  ...restores(address),
];

describe("site/default routed: an entry that comes back from the trash", () => {
  let kestrel: Kestrel | undefined;
  let dir = "";

  beforeEach(() => {
    dir = tempDir("kestrel-site-restore-");
  });

  afterEach(async () => {
    await kestrel?.stop();
    kestrel = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(
    fields: Fields,
    {
      requireTranslatedFields = true,
      address = "&address=slug",
      restores = restoring,
      liveWhen = { status: "published" },
      locales = ["de", "en", "fr"],
    }: {
      requireTranslatedFields?: boolean;
      address?: string;
      restores?: Restores;
      liveWhen?: Record<string, string | boolean>;
      locales?: string[];
    } = {},
  ): Promise<void> {
    await kestrel?.stop();
    const model = { locales, defaultLocale: "de", types: { pages: { kind: "multi", fields } }, trashRetentionDays: 30 };
    kestrel = await boot({
      config: {
        modules: [
          { use: "persistence", config: { file: join(dir, "data.db") } },
          { use: "content", config: model },
          { use: "site", config: { routes: { pages: { liveWhen, requireTranslatedFields } } } },
          { use: "events" },
          { use: "direct" },
        ],
        triggers: [],
        http: null,
      },
      modules: {
        persistence: persistenceSqlite,
        content: contentModule,
        site: siteModule,
        events: eventsInmemory,
        direct: eventsDirect,
      },
      pipelines: pipelines(address, restores),
      logger: silentLogger,
      validateOutput: true,
    });
    await kestrel.start();
  }

  function run(
    pipeline: string,
    { params = {}, body = {}, query = {} }: { params?: Record<string, string>; body?: Patch; query?: Patch } = {},
  ): Promise<RunResult> {
    if (kestrel === undefined) throw new Error("not started");
    return kestrel.run(pipeline, {
      trigger: { kind: "http", name: "test" },
      params,
      body,
      query,
      payload: { ...query, ...body },
    });
  }

  async function done(answer: Promise<RunResult>): Promise<Patch> {
    const { status, error, result } = await answer;
    expect(status, error).toBe(200);
    return isRecord(result) ? result : {};
  }

  async function page(languages: Record<string, Patch>): Promise<string> {
    const [[first, fields] = ["de", {}], ...others] = Object.entries(languages);
    const id = String((await done(run("createPage", { body: { ...fields, status: "draft", locale: first } }))).id);
    for (const [locale, patch] of others) await done(run("updatePage", { params: { id }, body: { ...patch, locale } }));
    return id;
  }

  const publish = (id: string, locale = "de"): Promise<RunResult> =>
    run("updatePage", { params: { id }, body: { status: "published", locale } });
  const read = async (id: string, locale = "de"): Promise<Patch> =>
    done(run("getPage", { params: { id }, query: { locale } }));

  async function trashed(): Promise<{
    id: string;
    kind: string;
    locale: string;
    translations: { id: string; locale: string }[];
  }> {
    const { items } = boundaryCast<{
      items: { id: string; kind: string; locale: string; translations: { id: string; locale: string }[] }[];
    }>(await done(run("listTrash")), "json");
    const [entry] = items;
    if (entry === undefined) throw new Error("the trash is empty");
    return entry;
  }

  const restore = (pipeline: string, entry: string, confirmed = true): Promise<RunResult> =>
    run(pipeline, { params: { entry }, query: confirmed ? { confirmed: "true" } : {} });

  it.each([
    ["a required text", REQUIRED, ["/title"]],
    ["only optional texts", OPTIONAL, ["/title", "/summary"]],
  ])(
    "comes back offline when the languages share address and state, with %s, and goes live again once each is back",
    async (_, texts, paths) => {
      await start({ slug: SHARED_SLUG, status: SHARED_STATE, ...texts });
      const id = await page({
        de: { slug: "seite", title: "Seite", summary: "Kurz" },
        en: { title: "Page", summary: "Short" },
        fr: { title: "Page", summary: "Bref" },
      });
      await done(publish(id));
      await done(run("deletePage", { params: { id } }));
      const entry = await trashed();
      const gaps = ["en", "fr"].map((locale) => ({ locale, paths, total: paths.length }));

      const question = await restore("restorePage", entry.id, false);
      expect(question).toMatchObject({ status: 409, details: { reason: "confirm", written: "draft", gaps } });
      const back = await done(restore("restorePage", entry.id));
      expect(back).toMatchObject({
        id,
        status: "draft",
        slug: "seite",
        title: "Seite",
        _incomplete: { locale: "en", gaps, total: 2 * paths.length },
      });

      expect((await publish(id)).status).toBe(400);
      for (const translation of entry.translations) await done(restore("restoreTranslation", translation.id));
      await done(publish(id));
      expect(await read(id, "en")).toMatchObject({ status: "published", title: "Page", summary: "Short" });
    },
  );

  it("comes back offline without the slug the route needs since the delete", async () => {
    const fields = { slug: OWN_SLUG, status: OWN_STATE, ...REQUIRED };
    await start(fields);
    const id = await page({ de: { slug: "seite", title: "Seite" } });
    await done(publish(id));
    await done(run("deletePage", { params: { id } }));
    const { id: entry } = await trashed();
    const store = kestrel?.contracts.find(PERSISTENCE);
    if (store === undefined) throw new Error("no store");
    const row = expectOk(await store.findOne<Document & { fields: Patch }>("content_trash", { id: entry }));
    expectOk(await store.updateOne("content_trash", entry, { fields: { ...row?.fields, slug: null } }));

    const back = await done(restore("restorePage", entry));
    expect(back).toMatchObject({
      status: "draft",
      title: "Seite",
      _incomplete: { gaps: [{ locale: "de", paths: ["/slug"], total: 1 }], total: 1 },
    });
  });

  it.each<[string, Fields, string, Patch]>([
    [
      "offline without the texts the route needs since the delete",
      { ...REQUIRED, summary: { type: "text", required: true, localized: true } },
      "draft",
      { _incomplete: { gaps: [{ locale: "en", paths: ["/summary"], total: 1 }] } },
    ],
    ["live where none of its texts is required", OPTIONAL, "published", { summary: null }],
  ])("brings a translation with a state of its own back %s", async (_, texts, status, rest) => {
    const fields: Fields = { slug: OWN_SLUG, status: { ...OWN_STATE, required: false }, ...texts };
    await start(fields, { requireTranslatedFields: false });
    const id = await page({
      de: { slug: "seite", title: "Seite", summary: "Kurz" },
      en: { slug: "page", title: "Page" },
    });
    await done(publish(id));
    await done(publish(id, "en"));
    await done(run("deletePage", { params: { id } }));
    await start(fields);
    const entry = await trashed();
    await done(restore("restorePage", entry.id));

    const back = await done(restore("restoreTranslation", entry.translations[0]?.id ?? ""));
    expect(back).toMatchObject({ status, title: "Page", ...rest });
    expect(await read(id)).toMatchObject({ status: "published" });
  });

  it.each([
    [
      "each language has an address of its own",
      { slug: OWN_SLUG, status: SHARED_STATE, ...REQUIRED },
      true,
      "&address=slug",
    ],
    [
      "each language has a state of its own",
      { slug: SHARED_SLUG, status: OWN_STATE, ...REQUIRED },
      true,
      "&address=slug",
    ],
    [
      "the route takes a language without its texts",
      { slug: SHARED_SLUG, status: SHARED_STATE, ...REQUIRED },
      false,
      "",
    ],
  ])("comes back live when %s", async (_, fields: Fields, requireTranslatedFields, address) => {
    await start(fields, { requireTranslatedFields, address });
    const id = await page({
      de: { slug: "seite", title: "Seite" },
      en: { title: "Page", ...(fields.slug?.localized === true ? { slug: "page" } : {}) },
    });
    await done(publish(id));
    await done(run("deletePage", { params: { id } }));

    const back = await done(restore("restorePage", (await trashed()).id));
    expect(back).toMatchObject({ status: "published" });
    expect(back).not.toHaveProperty("_incomplete");
  });

  describe("a restore that does not judge the public address", () => {
    const shared: Fields = { slug: SHARED_SLUG, status: SHARED_STATE, ...REQUIRED };
    const warned = () =>
      (kestrel?.warnings ?? []).flatMap((warning) =>
        "check" in warning && warning.check === "restore-without-address" ? [warning] : [],
      );

    it("is named at boot with what happens and what to add, and answers 400", async () => {
      await start(shared, { address: "" });
      const found = warned();
      expect(found.map(({ pipeline }) => pipeline)).toEqual(["restorePage", "restoreTranslation"]);
      expect(found[0]?.message).toBe(
        'pipeline "restorePage" restores entries of pages without judging what their public address needs; site.indexPath refuses an entry that would be live in a language without its translated fields, and what no restore brings back is deleted when its time in the trash is over',
      );
      expect(found[0]?.hint).toBe(
        "run content.complete:pages?status=published&initial=<the state a document starts in>&origin=trash&address=slug before the write, in its atomic group, and give content.requireRestorable:pages the same initial and address; the entry then comes back offline",
      );

      const id = await page({ de: { slug: "seite", title: "Seite" }, en: { title: "Page" }, fr: { title: "Page" } });
      await done(publish(id));
      await done(run("deletePage", { params: { id } }));
      expect((await restore("restorePage", (await trashed()).id)).status).toBe(400);
    });

    it("is named where the pipeline judges nothing at all", async () => {
      await start(shared, { restores: unjudged });
      expect(warned().map(({ pipeline }) => pipeline)).toEqual(["restorePage"]);
    });

    it("is named for a type with an address per language, whose translation can be refused", async () => {
      await start({ slug: OWN_SLUG, status: SHARED_STATE, ...REQUIRED }, { address: "" });
      expect(warned().map(({ pipeline }) => pipeline)).toEqual(["restorePage", "restoreTranslation"]);
    });

    it("is not named in a project with one language, where the entry comes back live", async () => {
      await start(shared, { address: "", locales: ["de"] });
      expect(warned()).toEqual([]);

      const id = await page({ de: { slug: "seite", title: "Seite" } });
      await done(publish(id));
      await done(run("deletePage", { params: { id } }));
      expect(await done(restore("restorePage", (await trashed()).id))).toMatchObject({ status: "published" });
    });

    it("is told to change the route where no state can take the entry offline", async () => {
      await start(
        { slug: SHARED_SLUG, online: { type: "boolean" }, status: SHARED_STATE, ...REQUIRED },
        { address: "", liveWhen: { online: true } },
      );
      expect(warned()[0]?.hint).toBe(
        "set requireTranslatedFields: false on routes.pages, or let an enum field decide its liveWhen; only such a field has a state in which content.complete can bring the entry back offline",
      );
    });

    it.each<[string, Fields, Parameters<typeof start>[1]]>([
      ["judges it", shared, {}],
      [
        "restores to a route that takes a language without its texts",
        shared,
        { requireTranslatedFields: false, address: "" },
      ],
      [
        "restores a type that is always live",
        { slug: OWN_SLUG, ...REQUIRED, status: { type: "enum", options: STATES } },
        { address: "", liveWhen: {} },
      ],
      [
        "restores a type without translated fields",
        { slug: SHARED_SLUG, status: SHARED_STATE, title: { type: "text" } },
        { address: "" },
      ],
    ])("is not named where it %s", async (_, fields, options) => {
      await start(fields, options);
      expect(warned()).toEqual([]);
    });
  });

  it("comes back as the draft it was and names nothing", async () => {
    await start({ slug: SHARED_SLUG, status: SHARED_STATE, ...REQUIRED });
    const id = await page({ de: { title: "Seite" }, en: { title: "Page" } });
    await done(run("updatePage", { params: { id }, body: { status: "finished", locale: "de" } }));
    await done(run("deletePage", { params: { id } }));

    const back = await done(restore("restorePage", (await trashed()).id, false));
    expect(back).toMatchObject({ status: "finished" });
    expect(back).not.toHaveProperty("_incomplete");
  });
});
