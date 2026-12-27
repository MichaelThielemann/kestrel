import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { err, ok, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { DataFile } from "./data-format.ts";
import { createDeliveryStatic, SEARCH_STALE, type Delivery } from "./impl.ts";
import { configSchema } from "./module.ts";
import { searchTargetsOf, type SearchCollection, type SearchIndex, type SearchSource } from "./search-format.ts";

const STATUS: FieldDefinition = { type: "enum", options: ["draft", "published"], localized: true };
const PAGE: Record<string, FieldDefinition> = {
  slug: { type: "slug", required: true, localized: true },
  title: { type: "text", localized: true },
  html: { type: "text", localized: true },
  head: { type: "text", localized: true },
  seo: { type: "json", localized: true },
  status: STATUS,
};

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: { kind: "multi", fields: PAGE },
    blog: { kind: "multi", fields: PAGE },
    partners: {
      kind: "multi",
      fields: {
        name: "text",
        bio: { type: "richtext", localized: true },
        profile: { type: "ref", to: "pages" },
        status: STATUS,
      },
    },
    guests: {
      kind: "multi",
      fields: {
        name: "text",
        bio: { type: "richtext", localized: true },
        profile: { type: "ref", to: "pages" },
        status: STATUS,
      },
    },
    team: {
      kind: "multi",
      fields: {
        name: "text",
        bio: { type: "richtext", localized: true },
        phone: "text",
        profile: { type: "ref", to: "pages" },
        status: STATUS,
      },
    },
  },
};

const label = { de: "Team", en: "Our team" };
const team = { label, title: "name", text: ["bio"], page: "/team" };
const DATA = { team: { liveWhen: { status: "published" }, fields: ["name", "bio", "profile"] } };

interface Files extends Blobstore {
  files: Map<string, Uint8Array>;
  puts: string[];
  htmlReads: string[];
  afterHtmlRead: () => void;
  refused: KestrelError<"TRANSIENT"> | null;
}

function memoryBlobs(): Files {
  const files = new Map<string, Uint8Array>();
  const store: Files = {
    files,
    puts: [],
    htmlReads: [],
    afterHtmlRead: () => {},
    refused: null,
    async put(key, data) {
      store.puts.push(key);
      files.set(key, data);
      return ok();
    },
    async get(key) {
      if (store.refused !== null && key.endsWith(".html")) return err(store.refused);
      const data = files.get(key) ?? null;
      if (key.endsWith(".html")) {
        store.htmlReads.push(key);
        store.afterHtmlRead();
      }
      return ok(data);
    },
    async remove(key) {
      files.delete(key);
      return ok();
    },
    async move() {
      throw new Error("n/a");
    },
    list: async (prefix) =>
      ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  return store;
}

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

interface Options {
  collections?: Record<string, unknown>;
  search?: Record<string, unknown>;
  config?: Record<string, unknown>;
  db?: Persistence;
  blobs?: Files;
}

type Line = { level: string; message: string; data?: Record<string, unknown> | undefined };

async function harness(options: Options = {}) {
  const db = options.db ?? createFakePersistence();
  const blobs = options.blobs ?? memoryBlobs();
  const content = await createContentDefault(model, db);
  const withheld = new Set<string>();
  const asked = new Set<string>();
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ path, document }) {
      if (withheld.has(path)) return ok({ kind: "withheld", reason: "gone" });
      const field = (name: string): string => (typeof document[name] === "string" ? document[name] : "");
      return ok({
        kind: "rendered",
        data: `<html><head>${field("head")}</head><body><main><h1>${field("title")}</h1>${field("html")}</main></body></html>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const lines: Line[] = [];
  const write = (level: string) => (message: string, data?: Record<string, unknown>) =>
    void lines.push({ level, message, data });
  const logger: Logger = { step() {}, info: write("info"), warn: write("warn"), error: write("error") };
  const config = configSchema.parse({
    types: { pages: {}, blog: {} },
    prefix: "site/",
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    precompress: true,
    dependencies: { render: "events" },
    data: { collections: DATA },
    search: { enabled: true, collections: options.collections ?? { team }, ...options.search },
    ...options.config,
  });
  const delivery = await createDeliveryStatic(config, {
    content,
    site: createSiteDefault(content),
    renderer,
    blobs,
    db,
    logger,
    events: { emit: async (name) => void asked.add(name), on: () => () => {} },
  });
  instances.push(delivery);
  const text = (key: string): string => {
    const data = blobs.files.get(key);
    return data === undefined ? "" : new TextDecoder().decode(key.endsWith(".gz") ? gunzipSync(data) : data);
  };
  const index = (locale = "de"): SearchIndex =>
    boundaryCast<SearchIndex>(JSON.parse(text(`site/_search/${locale}.json`)), "json");
  const named = (name: string, locale = "de"): SearchCollection | undefined =>
    index(locale).collections?.find((collection) => collection.name === name);
  return {
    db,
    blobs,
    content,
    delivery,
    withheld,
    asked,
    lines,
    text,
    index,
    named,
    source: (locale = "de"): SearchSource | undefined => named("team", locale)?.source,
    warnings: () => lines.filter(({ level, message }) => level === "warn" && message.includes("search.collections")),
    targets(locale = "de"): Record<string, string | null> {
      const { entries } = index(locale);
      const source = named("team", locale)?.source;
      const { items } = boundaryCast<DataFile>(JSON.parse(text(`site/_data/team/${locale}.json`)), "json");
      return Object.fromEntries(
        items.map((item) => [
          typeof item.name === "string" ? item.name : "",
          source === undefined ? null : searchTargetsOf(source, entries)(item),
        ]),
      );
    },
    async page(
      values: Record<string, unknown>,
      { type = "pages", locale = "de", id }: { type?: "pages" | "blog"; locale?: string; id?: string } = {},
    ): Promise<string> {
      const saved =
        id ?? expectOk(await content.create(type, { status: "published", title: "Titel", ...values }, { locale })).id;
      if (id !== undefined) expectOk(await content.update(type, id, values, { locale }));
      expectOk(await delivery.publish(type, saved));
      return saved;
    },
    member: async (values: Record<string, unknown>): Promise<string> =>
      expectOk(await content.create("team", { status: "published", ...values }, { locale: "de" })).id,
    async exportAll(): Promise<void> {
      expectOk(await delivery.exportData());
      expectOk(await delivery.exportIndexes());
      expectOk(await delivery.exportSearchIndex());
    },
    restart: (more: Options = {}) => harness({ ...options, db, blobs, ...more }),
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

describe("the collections a search index file names", () => {
  it("are listed with their names in the language of the file, and a page says which one it belongs to", async () => {
    const h = await harness({ collections: { blog: { label: { de: "Aktuelles", en: "News" } }, team } });
    const page = await h.page({ slug: "team", title: "Das Team" });
    await h.page({ slug: "team", title: "The team", status: "published" }, { locale: "en", id: page });
    await h.page({ slug: "fest", title: "Fest", seo: { description: "Am Samstag" } }, { type: "blog" });
    await h.exportAll();
    const source = {
      data: "/_data/team/de.json",
      title: { path: "name", kind: "text" },
      text: [{ path: "bio", kind: "richtext" }],
      page: "/team",
    };
    expect(h.index()).toEqual({
      version: 1,
      locale: "de",
      collections: [
        { name: "blog", label: "Aktuelles" },
        { name: "team", label: "Team", source },
      ],
      entries: [
        { url: "/fest", title: "Fest", description: "Am Samstag", collection: "blog", headings: [], text: "" },
        { url: "/team", title: "Das Team", headings: [], text: "" },
      ],
    });
    expect(h.index("en").collections).toEqual([
      { name: "blog", label: "News" },
      { name: "team", label: "Our team", source: { ...source, data: "/_data/team/en.json", page: "/en/team" } },
    ]);
    for (const locale of ["de", "en"])
      expect(h.text(`site/_search/${locale}.json.gz`)).toBe(h.text(`site/_search/${locale}.json`));
    expect(h.warnings()).toEqual([]);
  });

  it("change nothing in the files while there are none", async () => {
    const h = await harness({ collections: {} });
    await h.page({ slug: "team" });
    await h.exportAll();
    expect(h.text("site/_search/de.json")).toBe(
      '{"version":1,"locale":"de","entries":[\n{"url":"/team","title":"Titel","headings":[],"text":""}\n]}\n',
    );
  });

  it("leave the recorded options of the export as they are while there are none, so an update reads no page again", async () => {
    const h = await harness({ collections: {} });
    await h.page({ slug: "team" });
    await h.exportAll();
    expect(expectOk(await h.db.findOne("delivery_state", { id: "applied:export:search" }))).toMatchObject({
      value: '{"unlisted":[],"maxTextChars":null}',
    });
  });

  it("put nothing of the entries into the search index file, only where their data file is", async () => {
    const h = await harness({ collections: { team: { ...team, anchor: "team-{id}" } } });
    await h.page({ slug: "team" });
    const anna = await h.member({ name: "Anna", bio: "<p>Leitung</p>", phone: "0123" });
    await h.exportAll();
    expect(h.targets()).toEqual({ Anna: "/team" });
    for (const secret of ["Anna", "Leitung", "phone", "0123", anna])
      expect(h.text("site/_search/de.json"), secret).not.toContain(secret);
  });

  it("take effect with the first index export after a start when a name, a field or a page changed, and only once", async () => {
    const first = await harness({ collections: {} });
    await first.page({ slug: "team" });
    await first.page({ slug: "leute" });
    await first.exportAll();
    const states: Array<[Record<string, unknown>, object]> = [
      [{ team }, { label: "Team", source: { page: "/team" } }],
      [{ team: { ...team, label: { ...label, de: "Mannschaft" } } }, { label: "Mannschaft" }],
      [
        { team: { ...team, text: ["name"], title: "bio" } },
        { label: "Team", source: { title: { path: "bio", kind: "richtext" } } },
      ],
      [{ team: { ...team, page: "/leute" } }, { source: { page: "/leute" } }],
    ];
    for (const [collections, expected] of states) {
      const h = await first.restart({ collections });
      expectOk(await h.delivery.exportIndexes());
      expect(h.named("team"), JSON.stringify(collections)).toMatchObject(expected);
      const puts = h.blobs.puts.length;
      expectOk(await h.delivery.exportIndexes());
      expectOk(await h.delivery.exportSearchIndex());
      expect(h.blobs.puts.slice(puts)).toEqual([]);
    }
    const off = await first.restart({ collections: {} });
    expectOk(await off.delivery.exportIndexes());
    expect(off.index().collections).toBeUndefined();
  });
});

describe("the page the entries of a collection lead to", () => {
  const ways: Record<string, { act: (h: Harness, id: string) => Promise<unknown>; reason: string }> = {
    "is unpublished": {
      act: async (h, id) => expectOk(await h.delivery.unpublish("pages", id)),
      reason: "page-not-delivered",
    },
    "becomes a draft": { act: (h, id) => h.page({ status: "draft" }, { id }), reason: "page-not-delivered" },
    "gets noindex": {
      act: async (h, id) => expectOk(await h.content.update("pages", id, { seo: { noindex: true } }, { locale: "de" })),
      reason: "page-noindex",
    },
    moves: { act: (h, id) => h.page({ slug: "leute" }, { id }), reason: "page-not-delivered" },
    "is gone for the renderer": {
      act: async (h, id) => {
        h.withheld.add("/team");
        expectOk(await h.delivery.publish("pages", id));
      },
      reason: "page-not-delivered",
    },
  };

  for (const [way, { act, reason }] of Object.entries(ways)) {
    for (const restarted of [false, true]) {
      it(`is taken out of the file with the next index export when it ${way}${restarted ? ", also after a restart" : ""}, a warning names the collection, and the data file stays`, async () => {
        const first = await harness();
        const id = await first.page({ slug: "team" });
        await first.page({ slug: "offen" });
        await first.member({ name: "Anna" });
        await first.exportAll();
        expect(first.targets()).toEqual({ Anna: "/team" });
        const data = first.text("site/_data/team/de.json");
        await act(first, id);
        const h = restarted ? await first.restart() : first;
        expectOk(await h.delivery.exportIndexes());
        expect(h.named("team")).toEqual({ name: "team", label: "Team" });
        expect(h.text("site/_search/de.json.gz")).toBe(h.text("site/_search/de.json"));
        expect(h.targets()).toEqual({ Anna: null });
        expect(h.text("site/_data/team/de.json")).toBe(data);
        expect(h.warnings().filter(({ data: about }) => about?.locale === "de")).toEqual([
          {
            level: "warn",
            message: expect.stringMatching(
              /^delivery\/static: search\.collections\.team: .*"\/team".*, so its entries are no hits of the site search in "de"$/,
            ) as unknown,
            data: { collection: "team", locale: "de", page: "/team", reason, hint: expect.any(String) as unknown },
          },
        ]);
        expectOk(await h.delivery.exportSearchIndex());
        expect(h.named("team")).toEqual({ name: "team", label: "Team" });
        expect(h.warnings().filter(({ data: about }) => about?.locale === "de")).toHaveLength(1);
      });
    }
  }

  it("is left out with the next search index export when only the rendered page has noindex or its file is missing", async () => {
    const h = await harness();
    const id = await h.page({ slug: "team" });
    await h.exportAll();
    await h.page({ head: '<meta name="robots" content="noindex">' }, { id });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.source()).toBeUndefined();
    expect(h.warnings().at(-1)?.data).toMatchObject({ locale: "de", reason: "page-noindex" });
    await h.page({ head: "" }, { id });
    expectOk(await h.blobs.remove("site/team/index.html"));
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.source()).toBeUndefined();
    expect(h.warnings().at(-1)?.data).toEqual({
      collection: "team",
      locale: "de",
      page: "/team",
      reason: "page-not-rendered",
    });
  });

  it("does not count below unlistedPaths, and the file never names it", async () => {
    const h = await harness({ config: { unlistedPaths: ["/team"] } });
    await h.page({ slug: "team" });
    await h.exportAll();
    expect(h.text("site/_search/de.json")).not.toContain('"/team"');
    expect(h.warnings()[0]).toMatchObject({
      message:
        'delivery/static: search.collections.team: the page at "/team" lies below unlistedPaths, so its entries are no hits of the site search in "de"',
      data: { reason: "page-unlisted" },
    });
  });

  it("is back with the search index export after it is delivered again, and a second loss warns again", async () => {
    const h = await harness();
    const id = await h.page({ slug: "team" });
    await h.exportAll();
    const before = h.text("site/_search/de.json");
    for (const times of [1, 2]) {
      await h.page({ status: "draft" }, { id });
      expectOk(await h.delivery.exportIndexes());
      expect(h.warnings().filter(({ data }) => data?.locale === "de")).toHaveLength(times);
      await h.page({ status: "published" }, { id });
      expectOk(await h.delivery.exportSearchIndex());
      expect(h.text("site/_search/de.json")).toBe(before);
    }
  });

  it("is the same page in every language, at its path there, and none where that page is not delivered", async () => {
    const h = await harness({ config: { fallback: false } });
    const id = await h.page({ slug: "team" });
    await h.page({ slug: "team", title: "A page of its own", status: "published" }, { locale: "en" });
    await h.exportAll();
    expect(h.source("en")).toBeUndefined();
    expect(h.warnings()).toMatchObject([
      {
        message:
          'delivery/static: search.collections.team: the page at "/team" has no published version that is delivered in "en", so its entries are no hits of the site search in "en"',
        data: { reason: "page-not-delivered" },
      },
    ]);
    await h.page({ slug: "people", title: "Our team", status: "published" }, { locale: "en", id });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.source("en")?.page).toBe("/en/people");
    await h.page({ status: "draft" }, { id });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.source("en")).toBeUndefined();
  });

  it("can be the entry's own page, which counts while it is in the search index", async () => {
    const h = await harness({ collections: { team: { ...team, pageField: "profile" } } });
    const all = await h.page({ slug: "team" });
    const anna = await h.page({ slug: "anna" });
    const bert = await h.page({ slug: "bert" });
    const cora = await h.page({ slug: "cora" });
    await h.member({ name: "Anna", profile: anna });
    await h.member({ name: "Bert", profile: bert });
    await h.member({ name: "Cora", profile: cora });
    await h.member({ name: "Dora" });
    await h.exportAll();
    expect(h.targets()).toEqual({ Anna: "/anna", Bert: "/bert", Cora: "/cora", Dora: "/team" });
    await h.page({ status: "draft" }, { id: bert });
    await h.page({ seo: { noindex: true } }, { id: cora });
    expectOk(await h.delivery.exportData());
    expectOk(await h.delivery.exportIndexes());
    expect(h.targets()).toEqual({ Anna: "/anna", Bert: "/team", Cora: null, Dora: "/team" });
    await h.page({ status: "draft" }, { id: all });
    expectOk(await h.delivery.exportIndexes());
    expect(h.source()).toEqual({
      data: "/_data/team/de.json",
      title: { path: "name", kind: "text" },
      text: [{ path: "bio", kind: "richtext" }],
      pageField: "profile",
    });
    expect(h.targets()).toEqual({ Anna: "/anna", Bert: null, Cora: null, Dora: null });
    expect(
      h
        .warnings()
        .filter(({ data }) => data?.locale === "de")
        .map(({ message }) => message),
    ).toEqual([
      'delivery/static: search.collections.team: no published page is delivered at "/team", so its entries without a page of their own are no hits of the site search in "de"',
    ]);
  });

  it("is not needed when every entry has its own", async () => {
    const h = await harness({ collections: { team: { ...team, page: undefined, pageField: "profile" } } });
    await h.member({ name: "Anna", profile: await h.page({ slug: "anna" }) });
    await h.member({ name: "Dora" });
    await h.exportAll();
    expect(h.targets()).toEqual({ Anna: "/anna", Dora: null });
    expect(h.warnings()).toEqual([]);
  });
});

describe("the place of an entry on the page", () => {
  const anchored = { team: { ...team, anchor: "team-{id}" } };
  const card = (id: string): string => `<article id="team-${id}">x</article>`;

  it("is named for every entry whose id the delivered page has, and the others lead to the page alone", async () => {
    const h = await harness({ collections: anchored });
    const anna = await h.member({ name: "Anna" });
    const bert = await h.member({ name: "Bert" });
    const id = await h.page({
      slug: "team",
      html: `${card(anna)}<p id="team">y</p><p id="team-">z</p><!-- ${card(bert)} -->`,
    });
    await h.exportAll();
    expect(h.source()).toMatchObject({ page: "/team", anchor: "team-{id}", anchored: [anna] });
    expect(h.targets()).toEqual({ Anna: `/team#team-${anna}`, Bert: "/team" });
    await h.page({ html: card(bert) }, { id });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.targets()).toEqual({ Anna: "/team", Bert: `/team#team-${bert}` });
  });

  it("is looked up again only when the page was rendered since", async () => {
    const h = await harness({ collections: anchored });
    const id = await h.page({ slug: "team", html: card("a") });
    await h.exportAll();
    h.blobs.htmlReads.length = 0;
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.blobs.htmlReads).toEqual([]);
    await h.page({ html: card("b") }, { id });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.source()?.anchored).toEqual(["b"]);
  });

  it("comes from the same read of the page as its text, once per export however many collections name the page", async () => {
    const h = await harness({
      collections: {
        team: { ...team, anchor: "team-{id}" },
        partners: { ...team, page: "/team", anchor: "partner-{id}" },
        guests: { ...team, anchor: "team-{id}" },
      },
      config: { data: { collections: { team: DATA.team, partners: DATA.team, guests: DATA.team } } },
    });
    const id = await h.page({ slug: "team", html: `<p>vorher</p>${card("a")}<p id="partner-b">y</p>` });
    await h.page({ slug: "team", html: card("c"), status: "published" }, { locale: "en", id });
    const key = "site/team/index.html";
    h.blobs.htmlReads.length = 0;
    h.blobs.afterHtmlRead = () => {
      if (h.blobs.htmlReads.at(-1) === key)
        h.blobs.files.set(
          key,
          new TextEncoder().encode(`<html><body><main><p>nachher</p>${card("z")}</main></body></html>`),
        );
    };
    expectOk(await h.delivery.exportSearchIndex());
    expect([...h.blobs.htmlReads].sort()).toEqual(["site/en/team/index.html", key]);
    expect(["team", "partners", "guests"].map((name) => h.named(name)?.source?.anchored)).toEqual([
      ["a"],
      ["b"],
      ["a"],
    ]);
    expect(h.index().entries).toMatchObject([{ url: "/team", text: expect.stringContaining("vorher") as unknown }]);
    expect(h.source("en")?.anchored).toEqual(["c"]);
  });

  it("leaves the file as it was when the store refuses the page, and the outcome names the storage reason", async () => {
    const h = await harness({ collections: anchored });
    const id = await h.page({ slug: "team", html: card("a") });
    await h.exportAll();
    const before = h.text("site/_search/de.json");
    await h.page({ html: card("b") }, { id });
    h.blobs.refused = storageFailure(
      "blobstore: could not read the file",
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    expectErr(await h.delivery.exportSearchIndex(), "TRANSIENT");
    h.blobs.refused = null;
    expect(expectOk(await h.delivery.readStaleStatus()).exports.search).toMatchObject({
      error: expect.any(String) as unknown,
      reason: "storage-access-denied",
    });
    expect(h.text("site/_search/de.json")).toBe(before);
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.source()?.anchored).toEqual(["b"]);
    expect(expectOk(await h.delivery.readStaleStatus()).exports.search?.error).toBeNull();
  });

  it("goes with the page when that is withdrawn, and stays when another page is", async () => {
    const h = await harness({ collections: anchored });
    const id = await h.page({ slug: "team", html: card("a") });
    const other = await h.page({ slug: "andere" });
    await h.exportAll();
    await h.page({ status: "draft" }, { id: other });
    expectOk(await h.delivery.exportIndexes());
    expect(h.source()?.anchored).toEqual(["a"]);
    await h.page({ status: "draft" }, { id });
    expectOk(await h.delivery.exportIndexes());
    expect(h.text("site/_search/de.json")).not.toContain("anchor");
  });
});

describe("a search index file with collections that is not the last one written", () => {
  it("loses what another process with older options stores late, with the export the next recovery pass asks for, and before it with an index export", async () => {
    const old = await harness({ collections: { blog: { label }, team: { ...team, pageField: "profile" } } });
    const id = await old.page({ slug: "team" });
    await old.page({ slug: "offen" });
    await old.exportAll();
    const older = new TextEncoder().encode(old.text("site/_search/de.json"));
    const h = await old.restart({ collections: { team } });
    await h.page({ status: "draft" }, { id });
    expectOk(await h.delivery.exportIndexes());
    const wanted = h.text("site/_search/de.json");
    expect(wanted).toContain('"/offen"');
    expectOk(await h.blobs.put("site/_search/de.json", older, { contentType: "application/json; charset=utf-8" }));
    h.asked.clear();
    expectOk(await h.delivery.resumeStale());
    expect([...h.asked]).toContain(SEARCH_STALE);
    expectOk(await h.delivery.exportIndexes());
    expect(h.index()).toEqual({ version: 1, locale: "de", entries: [] });
    expectOk(await h.delivery.exportSearchIndex());
    for (const key of ["site/_search/de.json", "site/_search/de.json.gz"]) expect(h.text(key), key).toBe(wanted);
  });

  it("stops the start when a collection cannot be searched", async () => {
    await expect(harness({ collections: { team: { ...team, title: "phone" } } })).rejects.toThrow(
      /^delivery\/static: search\.collections\.team\.title: "phone" is not among the fields of data\.collections\.team \(fix: [^)]*\)$/,
    );
  });
});
