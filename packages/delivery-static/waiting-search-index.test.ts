import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { err, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { CHANGES } from "./constants.ts";
import { createDeliveryStatic, DATA_STALE, DEPENDENCIES, DEPENDENCY_SETS, INDEXES_STALE, LLMS_STALE, SEARCH_STALE, STATE, STATUS, type Delivery } from "./impl.ts";
import { configSchema } from "./module.ts";
import type { SearchIndex } from "./search-format.ts";

const HOUR = 3_600_000;
const FIELDS: Record<string, FieldDefinition> = {
  slug: { type: "slug", required: true, localized: true },
  title: { type: "text", localized: true },
  text: { type: "text", localized: true },
  seo: { type: "json", localized: true },
  status: { type: "enum", options: ["draft", "published"], localized: true },
};
const plain = (fields: Record<string, FieldDefinition>): Record<string, FieldDefinition> => Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, { ...field, localized: false }]));
const TEAM: Record<string, FieldDefinition> = { name: { type: "text" }, bio: { type: "text" }, status: { type: "enum", options: ["draft", "published"] } };
const localized: ContentModel = { locales: ["de", "en"], defaultLocale: "de", types: { pages: { kind: "multi", fields: FIELDS }, team: { kind: "multi", fields: TEAM } } };
const single: ContentModel = { types: { pages: { kind: "multi", fields: plain(FIELDS) }, team: { kind: "multi", fields: TEAM } } };

interface Options {
  model?: ContentModel;
  config?: Record<string, unknown>;
}

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

async function site({ model = localized, config: more = {} }: Options = {}) {
  const db = createFakePersistence();
  const content = await createContentDefault(model, db);
  const files = new Map<string, Uint8Array>();
  const puts: string[] = [];
  const refused = new Set<string>();
  const blobs: Blobstore = {
    async put(key, data) {
      puts.push(key);
      files.set(key, data);
      return ok();
    },
    get: async (key) => ok(files.get(key) ?? null),
    async remove(key) {
      if (refused.has(key)) return err(storageFailure("cannot remove a file", Object.assign(new Error("denied"), { code: "EACCES" })));
      files.delete(key);
      return ok();
    },
    move: () => Promise.reject(new Error("n/a")),
    list: async (prefix) => ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  const state = { down: false };
  const redirected = new Set<string>();
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ path, document }) {
      if (redirected.has(path)) return ok({ kind: "withheld", reason: "redirected", target: "/ziel" });
      if (state.down) throw new Error("renderer unavailable");
      return ok({ kind: "rendered", data: `<html><body><main>${typeof document.text === "string" ? document.text : ""}</main></body></html>`, contentType: "text/html", extension: "html" });
    },
  };
  const asked = new Set<string>();
  const lines: string[] = [];
  const logger: Logger = { step() {}, info() {}, warn: (message) => void lines.push(message), error: (message) => void lines.push(message) };
  let offset = 0;
  const start = async (changed: Record<string, unknown> = {}): Promise<Delivery> => {
    const config = configSchema.parse({ types: { pages: {} }, prefix: "site/", siteUrl: "https://example.org", precompress: true, search: { enabled: true }, dependencies: { render: "events" }, ...more, ...changed });
    const delivery = await createDeliveryStatic(config, { content, site: createSiteDefault(content), renderer, blobs, db, logger, events: { emit: async (name) => void asked.add(name), on: () => () => {} } }, () => Date.now() + offset);
    instances.push(delivery);
    return delivery;
  };
  let delivery = await start();
  const text = (name: string): string | undefined => {
    const data = files.get(`site/_search/${name}`);
    return data === undefined ? undefined : new TextDecoder().decode(name.endsWith(".gz") ? gunzipSync(data) : data);
  };
  const read = (locale = "de"): SearchIndex => boundaryCast<SearchIndex>(JSON.parse(text(`${locale}.json`) ?? '{"entries":[]}'), "json");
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
    files,
    puts,
    refused,
    state,
    redirected,
    asked,
    lines,
    text,
    recover,
    exportAll,
    now: () => delivery,
    restart: async (changed?: Record<string, unknown>) => void (delivery = await start(changed)),
    read,
    urls: (locale = "de"): string[] => read(locale).entries.map(({ url }) => url),
    stored: (): Record<string, string | undefined> => Object.fromEntries([...files.keys()].filter((key) => key.startsWith("site/_search/")).sort().map((key) => [key, text(key.slice("site/_search/".length))])),
    publish: async (id: string): Promise<void> => void expectOk(await delivery.publish("pages", id)),
    async page(slug: string, values: Record<string, unknown> = {}): Promise<string> {
      const { id } = expectOk(await content.create("pages", { slug, title: `Titel ${slug}`, text: `Text ${slug}`, status: "published", ...values }, first));
      expectOk(await delivery.publish("pages", id));
      return id;
    },
    save: async (id: string, values: Record<string, unknown>, locale = model.defaultLocale): Promise<void> => {
      expectOk(await content.update("pages", id, values, locale === undefined ? {} : { locale }));
      expectOk(await delivery.publish("pages", id));
    },
    async lose(changed?: Record<string, unknown>): Promise<void> {
      await delivery.close();
      for (const collection of [STATUS, STATE, DEPENDENCIES, DEPENDENCY_SETS, CHANGES]) expectOk(await db.deleteMany(collection, {}));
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
    for (const step of [() => s.recover(), () => s.exportAll(), () => s.publish(a), () => s.publish(b), () => s.recover(), () => s.exportAll(), () => s.restart(), () => s.recover(), () => s.exportAll()]) {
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
      const files = ["site/_search/de.json", "site/_search/de.json.gz", "site/_search/en.json", "site/_search/en.json.gz"];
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

  it("is named in the log with the reason", async () => {
    const { s } = await twoPages();
    await s.lose();
    await s.exportAll();
    expect(s.lines).toContain("delivery/static: published documents exist but none has a rendered output yet; sitemap.xml and llms.txt are left as they are, and the search index keeps the entries of the published pages");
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
    ["loses its address", async (s, id) => s.save(id, { slug: null }).catch(async () => s.save(id, { status: "draft" }))],
    ["gets another title, so that the entry cannot be told to be its own", (s, id) => s.save(id, { title: "Anderer Titel" })],
    ["is left out by unlistedPaths", (s) => s.restart({ unlistedPaths: ["/b"] })],
    ["lies below a reserved path", (s) => s.restart({ reservedPaths: ["/b"] })],
  ];

  for (const exported of [false, true]) {
    it.each(GOES.filter(([what]) => !exported || !what.startsWith("gets another title")))(`leaves the search index when it %s ${exported ? "after" : "before"} the first export`, async (_what, go) => {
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
    });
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
    search: { enabled: true, collections: { pages: { label: { de: "Seiten", en: "Pages" } }, team: { label: { de: "Team", en: "Team" }, title: "name", text: ["bio"], page: "/b", anchor: "team-{id}" } } },
  };

  async function withTeam() {
    const s = await site({ config: COLLECTIONS });
    await s.page("a");
    const b = await s.page("b", { text: '<p id="team-7">Text b</p>' });
    await s.exportAll();
    expect(s.read().collections?.[1]?.source).toMatchObject({ page: "/b", anchored: ["7"] });
    return { s, b };
  }

  it("stay with the page a hit leads to", async () => {
    const { s } = await withTeam();
    const before = s.stored();
    await s.lose();
    await s.recover();
    await s.exportAll();
    expect(s.stored()).toEqual(before);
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
