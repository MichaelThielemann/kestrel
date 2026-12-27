import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { CHANGES } from "./constants.ts";
import {
  createDeliveryStatic,
  DATA_STALE,
  DEPENDENCIES,
  DEPENDENCY_SETS,
  INDEXES_STALE,
  LLMS_STALE,
  SEARCH_STALE,
  STATE,
  STATUS,
  type Delivery,
} from "./impl.ts";
import { configSchema } from "./module.ts";
import type { DataItem } from "./data-format.ts";
import type { SearchIndex } from "./search-format.ts";

const HOUR = 3_600_000;
const FIELDS: Record<string, FieldDefinition> = {
  slug: { type: "slug", required: true, localized: true },
  title: { type: "text", localized: true },
  text: { type: "text", localized: true },
  seo: { type: "json", localized: true },
  status: { type: "enum", options: ["draft", "published"], localized: true },
};
const plain = (fields: Record<string, FieldDefinition>): Record<string, FieldDefinition> =>
  Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, { ...field, localized: false }]));
const TEAM: Record<string, FieldDefinition> = {
  name: { type: "text" },
  bio: { type: "text" },
  profile: { type: "ref", to: "pages" },
  status: { type: "enum", options: ["draft", "published"] },
};
const localized: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: FIELDS }, team: { kind: "multi", fields: TEAM } },
};
const single: ContentModel = {
  types: { pages: { kind: "multi", fields: plain(FIELDS) }, team: { kind: "multi", fields: TEAM } },
};

const itemsIn = (file: Uint8Array | undefined): DataItem[] =>
  boundaryCast<{ items: DataItem[] }>(
    JSON.parse(file === undefined ? '{"items":[]}' : new TextDecoder().decode(file)),
    "json",
  ).items;
const urlsIn = (file: string): string[] =>
  boundaryCast<SearchIndex>(JSON.parse(file), "json").entries.map(({ url }) => url);

interface Options {
  db?: Persistence;
  model?: ContentModel;
  config?: Record<string, unknown>;
}

const instances: Delivery[] = [];
const databases: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
  for (const database of databases.splice(0)) database.close();
});

async function site({ db = createFakePersistence(), model = localized, config: more = {} }: Options = {}) {
  const content = await createContentDefault(model, db);
  const failingRead = { id: "", in: 0 };
  const findOne = db.findOne.bind(db);
  db.findOne = async (collection, filter) => {
    if (collection === STATE && filter.id === failingRead.id && --failingRead.in === 0)
      return err(failure("TRANSIENT", "database is locked"));
    return findOne(collection, filter);
  };
  const files = new Map<string, Uint8Array>();
  const puts: string[] = [];
  const refused = new Set<string>();
  const blobs: Blobstore = {
    async put(key, data) {
      puts.push(key);
      files.set(key, data);
      if (key === "site/_search/de.json") written.push(urlsIn(new TextDecoder().decode(data)));
      return ok();
    },
    get: async (key) => ok(files.get(key) ?? null),
    async remove(key) {
      if (refused.has(key))
        return err(storageFailure("cannot remove a file", Object.assign(new Error("denied"), { code: "EACCES" })));
      files.delete(key);
      return ok();
    },
    move: () => Promise.reject(new Error("n/a")),
    list: async (prefix) =>
      ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  const state = { down: false };
  const failing = new Set<string>();
  const written: string[][] = [];
  const redirected = new Set<string>();
  const renderer: Renderer = {
    formats: () => ["html", "pdf"],
    async render({ path, document, format }) {
      if (redirected.has(path)) return ok({ kind: "withheld", reason: "redirected", target: "/ziel" });
      if (state.down || failing.has(path)) throw new Error("renderer unavailable");
      if (format === "pdf")
        return ok({ kind: "rendered", data: `%PDF ${path}`, contentType: "application/pdf", extension: "pdf" });
      return ok({
        kind: "rendered",
        data: `<html><body><main>${typeof document.text === "string" ? document.text : ""}</main></body></html>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const asked = new Set<string>();
  const lines: Array<{ message: string; data: unknown }> = [];
  const note = (message: string, data?: unknown): void => void lines.push({ message, data });
  const logger: Logger = { step() {}, info() {}, warn: note, error: note };
  let offset = 0;
  const start = async (changed: Record<string, unknown> = {}): Promise<Delivery> => {
    const config = configSchema.parse({
      types: { pages: {} },
      prefix: "site/",
      siteUrl: "https://example.org",
      precompress: true,
      search: { enabled: true },
      dependencies: { render: "events" },
      ...more,
      ...changed,
    });
    const delivery = await createDeliveryStatic(
      config,
      {
        content,
        site: createSiteDefault(content),
        renderer,
        blobs,
        db,
        logger,
        events: { emit: async (name) => void asked.add(name), on: () => () => {} },
      },
      () => Date.now() + offset,
    );
    instances.push(delivery);
    return delivery;
  };
  let delivery = await start();
  const text = (name: string): string | undefined => {
    const data = files.get(`site/_search/${name}`);
    return data === undefined ? undefined : new TextDecoder().decode(name.endsWith(".gz") ? gunzipSync(data) : data);
  };
  const textOf = (name: string): string => new TextDecoder().decode(files.get(`site/${name}`));
  const full = (): string | undefined => (files.has("site/llms-full.txt") ? textOf("llms-full.txt") : undefined);
  const read = (locale = "de"): SearchIndex =>
    boundaryCast<SearchIndex>(JSON.parse(text(`${locale}.json`) ?? '{"entries":[]}'), "json");
  const first = model.defaultLocale === undefined ? {} : { locale: model.defaultLocale };
  const recover = async (): Promise<string[]> => {
    asked.clear();
    offset += HOUR;
    expectOk(await delivery.resumeStale());
    const names = [...asked].filter((name) => name !== DATA_STALE).sort();
    if (names.includes(INDEXES_STALE)) expectOk(await delivery.exportIndexes());
    if (names.includes(SEARCH_STALE)) expectOk(await delivery.exportSearchIndex());
    if (names.includes(LLMS_STALE)) expectOk(await delivery.exportLlmsFull());
    return names;
  };
  const exportAll = async (): Promise<void> => {
    expectOk(await delivery.exportIndexes());
    expectOk(await delivery.exportSearchIndex());
  };
  return {
    db,
    content,
    failingRead,
    files,
    puts,
    refused,
    failing,
    written,
    state,
    redirected,
    asked,
    lines,
    text,
    full,
    robots: (): string => textOf("robots.txt"),
    sitemap: (): string[] =>
      [...textOf("sitemap.xml").matchAll(/<loc>https:\/\/example\.org(.*?)<\/loc>/g)].map(([, path = ""]) => path),
    llms: (): string[] =>
      [...textOf("llms.txt").matchAll(/\]\(https:\/\/example\.org(.*?)\)/g)].map(([, path = ""]) => path),
    data: (collection: string, locale = "de"): DataItem[] =>
      itemsIn(files.get(`site/_data/${collection}/${locale}.json`)),
    answered: async (collection: string, locale = "de"): Promise<DataItem[]> =>
      itemsIn(expectOk(await delivery.readData(collection, `${locale}.json`))?.data),
    recover,
    exportAll,
    now: () => delivery,
    restart: async (changed?: Record<string, unknown>) => void (delivery = await start(changed)),
    read,
    urls: (locale = "de"): string[] => read(locale).entries.map(({ url }) => url),
    stored: (): Record<string, string | undefined> =>
      Object.fromEntries(
        [...files.keys()]
          .filter((key) => key.startsWith("site/_search/"))
          .sort()
          .map((key) => [key, text(key.slice("site/_search/".length))]),
      ),
    publish: async (id: string): Promise<void> => void expectOk(await delivery.publish("pages", id)),
    async page(slug: string, values: Record<string, unknown> = {}): Promise<string> {
      const { id } = expectOk(
        await content.create(
          "pages",
          { slug, title: `Titel ${slug}`, text: `Text ${slug}`, status: "published", ...values },
          first,
        ),
      );
      expectOk(await delivery.publish("pages", id));
      return id;
    },
    save: async (id: string, values: Record<string, unknown>, locale = model.defaultLocale): Promise<void> => {
      expectOk(await content.update("pages", id, values, locale === undefined ? {} : { locale }));
      expectOk(await delivery.publish("pages", id));
    },
    async lose(changed?: Record<string, unknown>): Promise<void> {
      await delivery.close();
      for (const collection of [STATUS, STATE, DEPENDENCIES, DEPENDENCY_SETS, CHANGES])
        expectOk(await db.deleteMany(collection, {}));
      state.down = true;
      puts.length = 0;
      lines.length = 0;
      delivery = await start(changed);
    },
  };
}

type Site = Awaited<ReturnType<typeof site>>;

async function twoPages(options: Options = {}) {
  const s = await site(options);
  const ids = { a: await s.page("a"), b: await s.page("b") };
  await s.exportAll();
  return { s, ...ids };
}

describe("the search index while the published pages wait for their first render", () => {
  const SITES: Array<[string, Options]> = [
    ["with languages", {}],
    ["without languages", { model: single }],
    ["without compressed copies", { config: { precompress: false } }],
  ];

  it.each(SITES)("stays as it is on a site %s, and is complete once they are rendered", async (_which, options) => {
    const { s, a, b } = await twoPages(options);
    const locale = options.model === single ? "und" : "de";
    if (locale === "de") {
      await s.save(a, { slug: "a", title: "Page a", text: "Text in English", status: "published" }, "en");
      await s.exportAll();
      expect(s.urls("en")).toEqual(["/en/a"]);
    }
    const before = s.stored();
    await s.lose();
    for (const step of [
      () => s.recover(),
      () => s.exportAll(),
      () => s.publish(a),
      () => s.publish(b),
      () => s.recover(),
      () => s.exportAll(),
      () => s.restart(),
      () => s.recover(),
      () => s.exportAll(),
    ]) {
      await step();
      expect(s.stored()).toEqual(before);
    }
    s.state.down = false;
    const c = await s.page("c");
    for (const id of [a, b, c]) await s.publish(id);
    await s.exportAll();
    expect(s.urls(locale)).toEqual(["/a", "/b", "/c"]);
    expect(s.read(locale).entries[0]).toMatchObject({ title: "Titel a", text: "Text a" });
  });

  it("stays as it is while the pages are only marked for their render", async () => {
    const { s } = await twoPages();
    const before = s.stored();
    await s.lose();
    expectOk(await s.now().markAll("pages"));
    await s.recover();
    await s.exportAll();
    expect(s.stored()).toEqual(before);
  });

  it("is stored at most once, with the first export", async () => {
    for (const recovered of [false, true]) {
      const { s } = await twoPages();
      const files = [
        "site/_search/de.json",
        "site/_search/de.json.gz",
        "site/_search/en.json",
        "site/_search/en.json.gz",
      ];
      await s.lose();
      await (recovered ? s.recover() : s.exportAll());
      for (const file of files) expect(s.puts.filter((key) => key === file).length, file).toBeLessThanOrEqual(1);
      s.puts.length = 0;
      await s.exportAll();
      await s.restart();
      await s.recover();
      await s.exportAll();
      expect(s.puts.filter((key) => files.includes(key))).toEqual([]);
    }
  });

  it("keeps the entries of pages whose title is that of the search engines, runs over two lines or is missing", async () => {
    const s = await site();
    await s.page("a", { seo: { title: "Für Suchmaschinen", description: "Eine\n Beschreibung" } });
    await s.page("b", { title: "Zwei\n  Zeilen" });
    await s.page("c", { title: null });
    await s.exportAll();
    const before = s.stored();
    expect(s.read().entries.map(({ title }) => title)).toEqual(["Für Suchmaschinen", "Zwei Zeilen", "/c"]);
    await s.lose();
    await s.recover();
    await s.exportAll();
    expect(s.stored()).toEqual(before);
  });

  it.each<[string, (s: Site, a: string) => Promise<unknown>, number]>([
    ["is not logged while their files are listed", async () => {}, 0],
    ["is logged with the cause and a fix when none is stored at its address", (s, a) => s.save(a, { slug: "neu" }), 1],
  ])("%s", async (_what, go, warnings) => {
    const s = await site();
    const a = await s.page("a");
    await s.exportAll();
    await s.lose();
    await go(s, a);
    expectOk(await s.now().exportIndexes());
    const told = s.lines.filter(({ message }) => message.includes("rendered output"));
    expect(told).toEqual(
      Array.from({ length: warnings }, () => ({
        message:
          "delivery/static: published pages exist but none has a rendered output yet, so the export listed no pages",
        data: {
          code: "no-page-rendered",
          hint: "fix the error the publish status of the pages shows, or run delivery.checkBuild if they were never rendered",
        },
      })),
    );
  });
});

describe("the pages whose files are copied in after the start with a new database", () => {
  it.each<[string, Options, (key: string) => boolean, string[], string[]]>([
    ["every file of the site", {}, () => true, [], ["/a", "/b"]],
    [
      "the files of every page, whose texts come back with their renders",
      {},
      (key) => key.endsWith("index.html"),
      [],
      [],
    ],
    [
      "the files of one page, whose text comes back with its render",
      {},
      (key) => key === "site/b/index.html",
      ["/a"],
      ["/a"],
    ],
    [
      "the HTML file of a page that has its PDF file",
      { config: { formats: ["html", "pdf"] } },
      (key) => key === "site/b/index.html",
      ["/a", "/b"],
      ["/a", "/b"],
    ],
  ])("are listed from the next recovery pass on: %s", async (_what, options, isLate, early, searched) => {
    const { s, a, b } = await twoPages(options);
    const stored = new Map(s.files);
    await s.lose();
    for (const key of [...s.files.keys()].filter(isLate)) s.files.delete(key);
    expectOk(await s.now().checkBuild("next"));
    await s.recover();
    await s.exportAll();
    expect(s.files.has("site/sitemap.xml") ? s.sitemap() : []).toEqual(early);
    for (const [key, data] of stored) if (isLate(key)) s.files.set(key, data);
    await s.recover();
    expect([s.sitemap(), s.llms(), s.urls()]).toEqual([["/a", "/b"], ["/a", "/b"], searched]);
    s.state.down = false;
    for (const id of [a, b]) await s.publish(id);
    await s.exportAll();
    expect([s.sitemap(), s.llms(), s.urls()]).toEqual([
      ["/a", "/b"],
      ["/a", "/b"],
      ["/a", "/b"],
    ]);
  });
});

describe("a page whose file is copied in after another page was rendered", () => {
  async function late(attempts: number) {
    const { s, a, b } = await twoPages({
      config: { dependencies: { render: "events", maxAttempts: 2, backoffSeconds: [60] } },
    });
    const stored = new Map(s.files);
    await s.lose();
    for (const key of [...s.files.keys()]) if (key.startsWith("site/b/")) s.files.delete(key);
    expectOk(await s.now().checkBuild("next"));
    s.state.down = false;
    s.failing.add("/b");
    const render = (docId: string): Promise<unknown> => s.now().republishOutput({ type: "pages", docId, locale: "de" });
    await render(a);
    for (let i = 0; i < attempts; i++) await render(b);
    await s.recover();
    await s.exportAll();
    expect(s.sitemap()).toEqual(["/a"]);
    for (const [key, data] of stored) if (key.startsWith("site/b/")) s.files.set(key, data);
    await s.recover();
    return s;
  }

  it("is listed as long as it has attempts left", async () => {
    expect((await late(1)).sitemap()).toEqual(["/a", "/b"]);
  });

  it("is not listed once it has none left", async () => {
    expect((await late(2)).sitemap()).toEqual(["/a"]);
  });
});

describe("a page that goes while the others wait for their first render", () => {
  const unpublish = async (s: Site, id: string): Promise<void> => void expectOk(await s.now().unpublish("pages", id));
  const GOES: Array<[string, (s: Site, id: string) => Promise<void>, string[]?]> = [
    ["is set to draft", (s, id) => s.save(id, { status: "draft" })],
    [
      "is deleted",
      async (s, id) => {
        expectOk(await s.content.remove("pages", id));
        await unpublish(s, id);
      },
    ],
    ["is taken offline by the delivery alone", unpublish],
    ["is set to noindex", (s, id) => s.save(id, { seo: { noindex: true } })],
    [
      "is redirected",
      async (s, id) => {
        s.redirected.add("/b");
        await s.publish(id);
      },
    ],
    ["moves to another address", (s, id) => s.save(id, { slug: "neu" })],
    [
      "loses its address",
      async (s, id) => s.save(id, { slug: null }).catch(async () => s.save(id, { status: "draft" })),
    ],
    [
      "gets another title, so that the entry cannot be told to be its own",
      (s, id) => s.save(id, { title: "Anderer Titel" }),
    ],
    ["is left out by unlistedPaths", (s) => s.restart({ unlistedPaths: ["/b"] })],
    ["lies below a reserved path", (s) => s.restart({ reservedPaths: ["/b"] })],
  ];

  for (const exported of [false, true]) {
    it.each(GOES.filter(([what]) => !exported || !what.startsWith("gets another title")))(
      `leaves the search index when it %s ${exported ? "after" : "before"} the first export`,
      async (_what, go) => {
        const { s, b } = await twoPages();
        const kept = s.read().entries[0];
        await s.lose();
        if (exported) {
          await s.recover();
          await s.exportAll();
          expect(s.urls()).toEqual(["/a", "/b"]);
        }
        await go(s, b);
        expectOk(await s.now().exportIndexes());
        expect(s.read().entries).toEqual([kept]);
        expect(s.text("de.json.gz")).toBe(s.text("de.json"));
        await s.recover();
        await s.exportAll();
        expect(s.read().entries).toEqual([kept]);
      },
    );
  }

  it("leaves it although the store refuses to delete its file", async () => {
    const { s, b } = await twoPages();
    await s.lose();
    s.state.down = false;
    await s.publish(b);
    s.state.down = true;
    s.refused.add("site/b/index.html");
    expectOk(await s.content.remove("pages", b));
    expectOk(await s.now().unpublish("pages", b));
    expect(expectOk(await s.now().status("pages", b))[0]).toMatchObject({ state: "error", path: "/b" });
    await s.exportAll();
    expect(s.urls()).toEqual(["/a"]);
  });

  it.each([1, 2, 3, 4, 5, 6])(
    "leaves it also after read %i of the record of the file failed in the first export",
    async (read) => {
      const { s, b } = await twoPages();
      await s.lose();
      expectOk(await s.now().resumeStale());
      Object.assign(s.failingRead, { id: "search-file:de.json", in: read });
      await s.now().exportIndexes();
      s.failingRead.id = "";
      await s.save(b, { status: "draft" });
      expectOk(await s.now().exportIndexes());
      expect(s.urls()).toEqual(["/a"]);
      expect(s.text("de.json.gz")).toBe(s.text("de.json"));
    },
  );

  const lists = async (s: Site): Promise<Record<string, unknown>> => {
    expectOk(await s.now().exportIndexes());
    expectOk(await s.now().exportLlmsFull());
    return { sitemap: s.sitemap(), llms: s.llms(), full: s.full(), line: s.robots().includes("Sitemap:") };
  };
  const FULL: Options = { config: { llms: { full: true } } };

  it.each(GOES.filter(([what]) => !what.startsWith("gets another title")))(
    "leaves the lists when it %s, although no page is rendered",
    async (_what, go) => {
      const { s, b } = await twoPages(FULL);
      expect(await lists(s)).toMatchObject({
        sitemap: ["/a", "/b"],
        full: expect.stringContaining("Text b") as unknown,
      });
      await s.lose();
      expect(await lists(s)).toEqual({ sitemap: ["/a", "/b"], llms: ["/a", "/b"], full: undefined, line: true });
      await go(s, b);
      expect(await lists(s)).toEqual({ sitemap: ["/a"], llms: ["/a"], full: undefined, line: true });
      expect([...s.files.keys()].filter((key) => key.includes("llms-full"))).toEqual([]);
    },
  );

  it("leaves the lists although no other page is stored at its address", async () => {
    const { s, a, b } = await twoPages(FULL);
    await s.lose();
    await s.save(a, { slug: "neu" });
    await s.save(b, { status: "draft" });
    expect(await lists(s)).toEqual({ sitemap: [], llms: [], full: undefined, line: false });
    expect([...s.files.keys()].filter((key) => /sitemap|llms/.test(key))).toEqual([]);
  });

  it("leaves the lists of a site without HTML files, where the others stay", async () => {
    const { s, b } = await twoPages({ config: { formats: ["pdf"], search: { enabled: false } } });
    await s.lose();
    expectOk(await s.now().exportIndexes());
    expect([s.sitemap(), s.llms()]).toEqual([
      ["/a", "/b"],
      ["/a", "/b"],
    ]);
    await s.save(b, { status: "draft" });
    expectOk(await s.now().exportIndexes());
    expect([s.sitemap(), s.llms()]).toEqual([["/a"], ["/a"]]);
  });

  it("comes back in llms-full.txt with its first render, next to no page that still waits", async () => {
    const { s, b } = await twoPages(FULL);
    await s.lose();
    expect((await lists(s)).full).toBeUndefined();
    s.state.down = false;
    await s.publish(b);
    const { full } = await lists(s);
    expect(full).toContain("Text b");
    expect(full).not.toContain("Text a");
  });

  it("asks for no search index export, which would write nothing yet", async () => {
    const { s, b } = await twoPages();
    await s.lose();
    await s.save(b, { title: "Anderer Titel" });
    s.asked.clear();
    expectOk(await s.now().exportIndexes());
    expect(s.urls()).toEqual(["/a"]);
    expect(s.asked.has(SEARCH_STALE)).toBe(false);
  });

  it("leaves an empty search index when it was the last one", async () => {
    const { s, a, b } = await twoPages();
    await s.lose();
    for (const id of [a, b]) await s.save(id, { status: "draft" });
    await s.exportAll();
    expect(s.urls()).toEqual([]);
    expect(s.text("de.json")).toBeDefined();
  });

  it("takes its text along when another page takes its address", async () => {
    for (const exported of [false, true]) {
      const { s, b } = await twoPages();
      await s.lose();
      if (exported) await s.exportAll();
      await s.save(b, { status: "draft" });
      await s.page("b", exported ? { title: "Titel b" } : { title: "Nachfolgerin" });
      await s.exportAll();
      expect(s.urls(), String(exported)).toEqual(["/a"]);
    }
  });

  it("leaves the index of its language alone", async () => {
    const { s, a } = await twoPages();
    await s.save(a, { slug: "a", title: "Page a", text: "Text in English", status: "published" }, "en");
    await s.exportAll();
    await s.lose();
    await s.save(a, { status: "draft" }, "en");
    await s.exportAll();
    expect([s.urls("de"), s.urls("en")]).toEqual([["/a", "/b"], []]);
  });
});

describe("the index files while some of the published pages still wait for their first render", () => {
  const SLUGS = ["a", "b", "c", "d", "e"] as const;
  const ALL = SLUGS.map((slug) => `/${slug}`);
  const without = (...gone: string[]): string[] => ALL.filter((path) => !gone.includes(path));

  async function fivePages(options: Options = {}) {
    const s = await site(options);
    const ids = new Map<string, string>();
    for (const slug of SLUGS) ids.set(slug, await s.page(slug));
    await s.exportAll();
    return { s, idOf: (slug: string): string => ids.get(slug) ?? "" };
  }

  const listed = (s: Site): Record<string, string[]> => ({ search: s.urls(), sitemap: s.sitemap(), llms: s.llms() });
  const every = (paths: string[]): Record<string, string[]> => ({ search: paths, sitemap: paths, llms: paths });
  const texts = (s: Site): string[] => s.read().entries.map(({ text }) => text);

  it("name every page all the time, a rendered one with its new text", async () => {
    const { s, idOf } = await fivePages();
    await s.lose();
    s.written.length = 0;
    for (const slug of SLUGS)
      expectOk(await s.content.update("pages", idOf(slug), { text: `Neu ${slug}` }, { locale: "de" }));
    s.state.down = false;
    for (const [index, slug] of SLUGS.entries()) {
      await s.publish(idOf(slug));
      expectOk(await s.now().exportIndexes());
      expect(listed(s), `${slug}, index export`).toEqual(every(ALL));
      expectOk(await s.now().exportSearchIndex());
      expect(listed(s), `${slug}, search export`).toEqual(every(ALL));
      expect(texts(s)).toEqual(SLUGS.map((other, at) => `${at <= index ? "Neu" : "Text"} ${other}`));
      expect(s.text("de.json.gz")).toBe(s.text("de.json"));
    }
    expect(s.written.filter((urls) => urls.length < SLUGS.length)).toEqual([]);
  });

  it("are complete after the first export when every page is rendered before it", async () => {
    const { s, idOf } = await fivePages();
    await s.lose();
    s.state.down = false;
    for (const slug of SLUGS) await s.publish(idOf(slug));
    expectOk(await s.now().exportIndexes());
    expect(listed(s)).toEqual(every(ALL));
  });

  it("name every page all the time while the background loop renders them", async () => {
    const { s } = await fivePages({ config: { dependencies: { render: "background", indexesDelayMs: 0 } } });
    await s.lose();
    s.written.length = 0;
    s.state.down = false;
    s.failing.add("/c");
    expectOk(await s.now().checkBuild("next"));
    const isRendered = async (): Promise<boolean> =>
      expectOk(await s.db.count(STATUS, { state: "live" })) === SLUGS.length - 1 &&
      expectOk(await s.now().readStaleStatus()).exports.search !== null;
    for (const deadline = Date.now() + 5000; !(await isRendered()) && Date.now() < deadline;)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await isRendered()).toBe(true);
    expect(listed(s)).toEqual(every(ALL));
    expect(s.written.filter((urls) => urls.length < SLUGS.length)).toEqual([]);
  });

  it("name a page that keeps failing until its attempts are used up", async () => {
    const { s, idOf } = await fivePages({
      config: { dependencies: { render: "events", maxAttempts: 3, backoffSeconds: [60] } },
    });
    await s.lose();
    s.state.down = false;
    s.failing.add("/c");
    expectOk(await s.now().checkBuild("next"));
    for (const slug of without("/c"))
      expectOk(await s.now().republishOutput({ type: "pages", docId: idOf(slug.slice(1)), locale: "de" }));
    for (let attempt = 1; attempt < 3; attempt++) {
      await s.now().republishOutput({ type: "pages", docId: idOf("c"), locale: "de" });
      await s.recover();
      await s.exportAll();
      await s.restart();
      expect(listed(s), String(attempt)).toEqual(every(ALL));
    }
    await s.now().republishOutput({ type: "pages", docId: idOf("c"), locale: "de" });
    await s.restart();
    await s.recover();
    expect(listed(s)).toEqual(every(without("/c")));
    const asked = await s.recover();
    expect([INDEXES_STALE, SEARCH_STALE, LLMS_STALE].filter((name) => asked.includes(name))).toEqual([]);
    s.failing.clear();
    await s.publish(idOf("c"));
    await s.exportAll();
    expect(listed(s)).toEqual(every(ALL));
  });

  it("drop a page that goes, and do not bring it back", async () => {
    const { s, idOf } = await fivePages();
    await s.lose();
    s.state.down = false;
    await s.publish(idOf("a"));
    await s.exportAll();
    s.state.down = true;
    await s.save(idOf("b"), { status: "draft" });
    expectOk(await s.now().exportIndexes());
    expect(listed(s)).toEqual(every(without("/b")));
    await s.save(idOf("a"), { status: "draft" });
    expectOk(await s.now().exportIndexes());
    expect(listed(s)).toEqual(every(without("/a", "/b")));
    await s.exportAll();
    await s.recover();
    expect(listed(s)).toEqual(every(without("/a", "/b")));
  });

  it("do not name a waiting page whose file is no longer stored, nor one that never had any", async () => {
    const { s, idOf } = await fivePages();
    await s.lose();
    for (const name of ["index.html", "index.html.gz"]) s.files.delete(`site/c/${name}`);
    await s.page("f");
    s.state.down = false;
    await s.publish(idOf("a"));
    await s.exportAll();
    expect(listed(s)).toEqual(every(without("/c")));
  });

  it("do not name a waiting page at the address of a rendered one", async () => {
    const { s, idOf } = await fivePages();
    await s.lose();
    s.state.down = false;
    await s.publish(idOf("a"));
    const { id } = expectOk(
      await s.content.create("pages", { slug: "a", title: "Doppelt", status: "published" }, { locale: "de" }),
    );
    await s.exportAll();
    expect(listed(s)).toEqual(every(ALL));
    expect(s.read().entries[0]?.title).toBe("Titel a");
    await s.save(idOf("a"), { status: "draft" });
    s.state.down = true;
    await s.publish(id);
    await s.exportAll();
    expect(s.urls()).toEqual(without("/a"));
  });

  it("are written as ever on a new site, whose pages have never been stored", async () => {
    const s = await site();
    s.state.down = true;
    const a = await s.page("a");
    await s.page("b");
    await s.exportAll();
    s.state.down = false;
    await s.publish(a);
    await s.exportAll();
    expect(listed(s)).toEqual(every(["/a"]));
  });
});

describe("a search file that is not the module's own", () => {
  it("is left as it is while the pages wait for their first render", async () => {
    const { s } = await twoPages();
    await s.lose();
    const own = new TextEncoder().encode('{"documents":[]}');
    for (const name of ["de.json", "de.json.gz"]) s.files.set(`site/_search/${name}`, own);
    await s.exportAll();
    await s.recover();
    await s.restart();
    await s.recover();
    await s.exportAll();
    for (const name of ["de.json", "de.json.gz"]) expect(s.files.get(`site/_search/${name}`), name).toBe(own);
  });
});

describe("the collections of the search index while the published pages wait for their first render", () => {
  const COLLECTIONS = {
    data: { collections: { team: { liveWhen: { status: "published" }, fields: ["name", "bio"] } } },
    search: {
      enabled: true,
      collections: {
        pages: { label: { de: "Seiten", en: "Pages" } },
        team: { label: { de: "Team", en: "Team" }, title: "name", text: ["bio"], page: "/b", anchor: "team-{id}" },
      },
    },
  };

  async function withTeam() {
    const s = await site({ config: COLLECTIONS });
    const a = await s.page("a");
    const b = await s.page("b", { text: '<p id="team-7">Text b</p>' });
    await s.exportAll();
    expect(s.read().collections?.[1]?.source).toMatchObject({ page: "/b", anchored: ["7"] });
    return { s, a, b };
  }

  it("stay with the page a hit leads to", async () => {
    const { s } = await withTeam();
    const before = s.stored();
    await s.lose();
    await s.recover();
    await s.exportAll();
    expect(s.stored()).toEqual(before);
  });

  it("stay with that page while it waits and another page is rendered, and show its new anchors once it is", async () => {
    const { s, a, b } = await withTeam();
    const before = s.read().collections;
    await s.lose();
    expectOk(await s.content.update("pages", b, { text: '<p id="team-8">Text b</p>' }, { locale: "de" }));
    s.state.down = false;
    await s.publish(a);
    await s.exportAll();
    expect(s.read().collections).toEqual(before);
    await s.publish(b);
    await s.exportAll();
    expect(s.read().collections?.[1]?.source).toMatchObject({ page: "/b", anchored: ["8"] });
  });

  it("name that page no longer once it goes, before and after the first export", async () => {
    for (const exported of [false, true]) {
      const { s, b } = await withTeam();
      await s.lose();
      if (exported) await s.exportAll();
      await s.save(b, { status: "draft" });
      expectOk(await s.now().exportIndexes());
      expect(s.urls()).toEqual(["/a"]);
      expect(s.text("de.json"), String(exported)).not.toContain('"/b"');
      expect(s.text("de.json")).not.toContain("anchored");
      expect(s.read().collections?.map(({ name }) => name)).toEqual(["pages", "team"]);
    }
  });
});

describe("the data files while the published pages wait for their first render", () => {
  const DATA = {
    collections: {
      pages: { liveWhen: {}, fields: ["title"] },
      team: { liveWhen: { status: "published" }, fields: ["name", "profile"] },
    },
  };

  async function withData(options: Record<string, unknown> = {}) {
    const s = await site({ config: { data: DATA, ...options } });
    const [a, b] = [await s.page("a"), await s.page("b")];
    const { id: ada } = expectOk(await s.content.create("team", { name: "Ada", profile: b, status: "published" }));
    await s.exportAll();
    expectOk(await s.now().exportData());
    const [pageA, pageB] = [
      { id: a, _path: "/a", title: "Titel a" },
      { id: b, _path: "/b", title: "Titel b" },
    ];
    const shown = {
      pages: [pageA, pageB].sort((one, other) => (one.id < other.id ? -1 : 1)),
      team: [{ id: ada, name: "Ada", profile: { id: b, _path: "/b" } }],
    };
    const withoutB = { pages: [pageA], team: [{ id: ada, name: "Ada", profile: null }] };
    expect({ pages: s.data("pages"), team: s.data("team") }).toEqual(shown);
    return { s, a, b, shown, withoutB };
  }

  const dataOf = async (s: Site): Promise<Record<"stored" | "answered", Record<string, DataItem[]>>> => {
    const answered = { pages: await s.answered("pages"), team: await s.answered("team") };
    expectOk(await s.now().exportData());
    return { stored: { pages: s.data("pages"), team: s.data("team") }, answered };
  };

  it("keep the entries with the address their pages will have, and the references to them", async () => {
    const { s, a, b, shown } = await withData();
    await s.lose();
    expect(await dataOf(s)).toEqual({ stored: shown, answered: shown });
    await s.publish(a);
    expect(await dataOf(s)).toEqual({ stored: shown, answered: shown });
    s.state.down = false;
    for (const id of [a, b]) {
      await s.publish(id);
      await s.exportAll();
      expect(await dataOf(s)).toEqual({ stored: shown, answered: shown });
    }
  });

  it.each<[string, (s: Site, id: string) => Promise<unknown>]>([
    ["is set to draft", (s, id) => s.save(id, { status: "draft" })],
    ["is taken offline by the delivery alone", async (s, id) => expectOk(await s.now().unpublish("pages", id))],
    ["is left out by unlistedPaths", (s) => s.restart({ unlistedPaths: ["/b"] })],
    ["lies below a reserved path", (s) => s.restart({ reservedPaths: ["/b"] })],
  ])("lose an entry whose page %s, before and after another page is rendered", async (_what, go) => {
    for (const rendered of [false, true]) {
      const { s, a, b, withoutB } = await withData();
      await s.lose();
      s.state.down = !rendered;
      if (rendered) await s.publish(a);
      s.state.down = true;
      expect((await dataOf(s)).stored.pages).toHaveLength(2);
      await go(s, b);
      expect(await dataOf(s), String(rendered)).toEqual({ stored: withoutB, answered: withoutB });
    }
  });

  it("lose an entry whose page has used up its attempts, and the recovery pass asks for them", async () => {
    const { s, a, b, shown, withoutB } = await withData({
      dependencies: { render: "events", maxAttempts: 2, backoffSeconds: [60] },
    });
    await s.lose();
    s.state.down = false;
    s.failing.add("/b");
    expectOk(await s.now().checkBuild("next"));
    const attempt = (docId: string): Promise<unknown> =>
      s.now().republishOutput({ type: "pages", docId, locale: "de" });
    await attempt(a);
    await attempt(b);
    await s.recover();
    expect(await dataOf(s)).toEqual({ stored: shown, answered: shown });
    await s.recover();
    expect(s.asked.has(DATA_STALE)).toBe(false);
    await attempt(b);
    await s.recover();
    expect(s.asked.has(DATA_STALE)).toBe(true);
    expect(await dataOf(s)).toEqual({ stored: withoutB, answered: withoutB });
  });

  it.each<[string, () => Persistence]>([
    ["the test double", () => createFakePersistence()],
    [
      "SQLite",
      () => {
        const db = createPersistenceSqlite({ file: ":memory:" });
        databases.push(db);
        return db;
      },
    ],
  ])("keep and lose the references to 101 pages on %s", async (_which, open) => {
    const s = await site({ db: open(), config: { data: DATA } });
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) {
      ids.push(await s.page(`p${i}`));
      expectOk(await s.content.create("team", { name: `N${i}`, profile: ids[i] ?? "", status: "published" }));
    }
    await s.exportAll();
    expectOk(await s.now().exportData());
    const before = { pages: s.data("pages"), team: s.data("team") };
    expect(before.team.filter(({ profile }) => profile !== null)).toHaveLength(101);
    await s.lose();
    expect(await dataOf(s)).toEqual({ stored: before, answered: before });
    await s.save(ids[100] ?? "", { status: "draft" });
    const { stored } = await dataOf(s);
    expect(stored.pages).toEqual(before.pages.filter(({ id }) => id !== ids[100]));
    expect((stored.team ?? []).filter(({ profile }) => profile === null).map(({ name }) => name)).toEqual(["N100"]);
  });

  it("have no entry for a page that was never stored", async () => {
    const s = await site({ config: { data: DATA } });
    const a = await s.page("a");
    s.state.down = true;
    await s.page("b");
    expect((await dataOf(s)).stored.pages).toEqual([{ id: a, _path: "/a", title: "Titel a" }]);
  });
});
