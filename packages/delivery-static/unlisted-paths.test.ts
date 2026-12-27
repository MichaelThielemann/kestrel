import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { renderFailed } from "@michaelthielemann/kestrel-contracts/helpers/renderer";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, INDEXES_STALE, type Delivery } from "./impl.ts";
import { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        parent: { type: "ref", to: "pages" },
      },
    },
  },
};

const FILES = ["sitemap.xml", "llms.txt", "llms-full.txt", "_search/de.json"];
const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

async function site(options: { config?: Record<string, unknown>; render?: "events" | "background" } = {}) {
  const db = createFakePersistence();
  const content = await createContentDefault(model, db);
  const files = new Map<string, Uint8Array>();
  const failPut = new Set<string>();
  const blobs: Blobstore = {
    async put(key, data) {
      if (failPut.has(key)) return err(failure("TRANSIENT", `cannot write ${key}`));
      puts.push(key);
      files.set(key, data);
      return ok();
    },
    get: async (key) => ok(files.get(key) ?? null),
    async remove(key) {
      files.delete(key);
      return ok();
    },
    move: () => Promise.reject(new Error("n/a")),
    list: async (prefix) =>
      ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  const state = { held: undefined as Promise<void> | undefined, renders: 0, down: false, offset: 0 };
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ document }) {
      state.renders += 1;
      if (state.held !== undefined) await state.held;
      if (state.down) return err(renderFailed("renderer unavailable"));
      return ok({
        kind: "rendered",
        data: `<main><h1>${String(document.title)}</h1><p>Text von ${String(document.title)}</p></main>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const flat = createSiteDefault(content);
  const paths: Site = {
    ...flat,
    pathOf: (type, document, rules) => flat.pathOf(type, document, rules)?.replace("-unter-", "/") ?? null,
  };
  const emitted: string[] = [];
  const puts: string[] = [];
  const warnings: Array<{ message: string; data?: unknown }> = [];
  const logger: Logger = {
    step() {},
    info() {},
    error() {},
    warn: (message, data) => void warnings.push({ message, data }),
  };
  const start = async (unlistedPaths: string[], more: Record<string, unknown> = {}): Promise<Delivery> => {
    const config = configSchema.parse({
      types: { pages: {} },
      prefix: "site/",
      siteUrl: "https://example.org",
      robots: { policy: "allow" },
      precompress: true,
      llms: { full: true },
      search: { enabled: true },
      unlistedPaths,
      dependencies: { render: options.render ?? "events" },
      ...options.config,
      ...more,
    });
    const delivery = await createDeliveryStatic(
      config,
      {
        content,
        site: paths,
        renderer,
        blobs,
        db,
        logger,
        events: {
          async emit(name) {
            emitted.push(name);
          },
          on: () => () => {},
        },
      },
      () => Date.now() + state.offset,
    );
    instances.push(delivery);
    return delivery;
  };
  const first = await start([]);
  const page = async (slug: string, title: string, en?: string): Promise<string> => {
    const id = expectOk(await content.create("pages", { slug, title, status: "published" }, { locale: "de" })).id;
    if (en !== undefined)
      expectOk(
        await content.update("pages", id, { slug: en, title: `${title} EN`, status: "published" }, { locale: "en" }),
      );
    expectOk(await first.publish("pages", id));
    return id;
  };
  const text = (name: string): string => {
    const data = files.get(`site/${name}`);
    return data === undefined ? "" : new TextDecoder().decode(name.endsWith(".gz") ? gunzipSync(data) : data);
  };
  const naming = (word: string): string[] =>
    FILES.flatMap((file) => [file, `${file}.gz`]).filter((file) => text(file).includes(word));
  return { db, files, failPut, state, emitted, puts, warnings, content, start, first, page, text, naming };
}

const EVERY = FILES.flatMap((file) => [file, `${file}.gz`]);

const exportAll = async (delivery: Delivery): Promise<void> => {
  expectOk(await delivery.exportIndexes());
  expectOk(await delivery.exportLlmsFull());
  expectOk(await delivery.exportSearchIndex());
};

describe("unlistedPaths", () => {
  it("keeps a page at or below a listed path out of sitemap.xml, llms.txt, llms-full.txt and the search index, and delivers it as before", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft");
    await s.page("intern-unter-gehalt", "Lohnzettel");
    await s.page("internet", "Glasfaser");
    const listed = await s.start(["/intern"]);
    await exportAll(listed);
    for (const word of ["Belegschaft", "Lohnzettel", "/intern/", "/intern<", '/intern"', "/intern)"])
      expect(s.naming(word), word).toEqual([]);
    expect(s.naming("/internet")).toEqual(EVERY);
    expect(s.text("intern/gehalt/index.html")).toContain("Lohnzettel");
    expect(s.text("intern/index.html")).toContain("Belegschaft");
    expect(s.text("robots.txt")).not.toContain("intern");
  });

  it("matches whole segments of the path as it is served, the locale prefix included", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft", "staff");
    const german = await s.start(["/intern"]);
    await exportAll(german);
    expect(s.text("sitemap.xml")).toContain("https://example.org/en/staff");
    expect(s.text("sitemap.xml")).not.toContain('hreflang="de"');
    const english = await s.start(["/en"]);
    await exportAll(english);
    expect(s.text("sitemap.xml")).toContain("https://example.org/intern");
    expect(s.text("sitemap.xml")).not.toContain("/en/staff");
    expect(s.text("_search/en.json")).not.toContain("staff");
    await exportAll(await s.start(["/staff", "/Intern", "/int"]));
    expect(s.text("sitemap.xml")).toContain("https://example.org/intern");
    expect(s.text("sitemap.xml")).toContain("https://example.org/en/staff");
  });

  it("takes any spelling a delivered path can have, and nothing by default", () => {
    const parsed = configSchema.parse({ types: {}, unlistedPaths: ["/intern", "/de-CH/v1.2/Ämter_a~b"] });
    expect(parsed.unlistedPaths).toEqual(["/intern", "/de-CH/v1.2/Ämter_a~b"]);
    expect(configSchema.parse({ types: {} }).unlistedPaths).toEqual([]);
  });

  it("refuses an entry that no delivered path can match, saying what to write", () => {
    const refused: Record<string, string> = {
      "/": "would leave out every page",
      "": "must start with /",
      intern: "must start with /",
      "https://example.org/intern": "must start with /",
      "/intern/": '"/intern" covers the page and everything below it',
      "/intern?x=1": "without a query or a fragment",
      "/intern#x": "without a query or a fragment",
      "//intern": "empty segment",
      "/a//b": "empty segment",
      "/a/../b": '".."',
      "/./a": '"."',
      "/%C3%A4mter": "not percent-encoded",
      "/intern/*": "covers everything below it",
      "/in tern": "must not contain spaces",
      "/a\\b": "backslashes",
    };
    for (const [entry, says] of Object.entries(refused)) {
      const parsed = configSchema.safeParse({ types: {}, unlistedPaths: [entry] });
      expect(parsed.success, entry).toBe(false);
      expect(parsed.error?.issues[0]?.message, entry).toContain(says);
      expect(parsed.error?.issues[0]?.message, entry).toContain(JSON.stringify(entry));
    }
  });

  it("takes effect with the first index export after a start, in both directions, without a save", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft");
    await s.page("offen", "Rathaus");
    await exportAll(s.first);
    expect(s.naming("/intern")).toEqual(EVERY);
    const renders = s.state.renders;
    expectOk(await (await s.start(["/intern"])).exportIndexes());
    expect(s.naming("/intern")).toEqual([]);
    expect(s.naming("/offen")).toEqual(EVERY);
    expectOk(await (await s.start([])).exportIndexes());
    expect(s.naming("/intern")).toEqual(EVERY);
    expect(s.state.renders).toBe(renders);
  });

  it("does so in the background loop while a render backlog waits", async () => {
    const s = await site({
      render: "background",
      config: { dependencies: { render: "background", indexesDelayMs: 0 } },
    });
    await s.page("intern", "Belegschaft");
    for (let i = 0; i < 8; i++) await s.page(`seite-${i}`, `Seite ${i}`);
    await exportAll(s.first);
    await s.first.close();
    for (const [unlisted, expected] of [
      [["/intern"], []],
      [[], EVERY],
    ] as const) {
      const next = await s.start([...unlisted]);
      let open = (): void => {};
      s.state.held = new Promise<void>((resolve) => (open = resolve));
      expectOk(await next.requestIndexes());
      expectOk(await next.markAll("pages"));
      const deadline = Date.now() + 5000;
      const done = async (): Promise<boolean> =>
        s.naming("/intern").length === expected.length &&
        expectOk(await next.readStaleStatus()).exports.indexes !== null;
      while (!(await done()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(s.naming("/intern")).toEqual(expected);
      expect(expectOk(await next.readStaleStatus()).stale).toBeGreaterThan(8);
      s.state.held = undefined;
      open();
      await next.close();
    }
  });

  it("starts the export by itself about a second after a start in the background loop, and only for a changed list", async () => {
    const s = await site({ render: "background" });
    await s.page("intern", "Belegschaft");
    await exportAll(s.first);
    await s.first.close();
    const same = await s.start([]);
    same.exportChangedOptions();
    s.puts.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(s.puts).toEqual([]);
    await same.close();
    const next = await s.start(["/intern"]);
    next.exportChangedOptions();
    const deadline = Date.now() + 4000;
    while (s.naming("/intern").length > 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(s.naming("/intern")).toEqual([]);
  });

  it("is brought about by the recovery pass alone, long after the last save, and an unchanged list is not", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft");
    s.state.offset = 3_600_000;
    await exportAll(s.first);
    s.state.offset = 7_200_000;
    for (const [list, expected] of [
      [[], false],
      [["/intern"], true],
    ] as const) {
      const next = await s.start([...list]);
      s.emitted.length = 0;
      expectOk(await next.resumeStale());
      expect(s.emitted.includes(INDEXES_STALE), JSON.stringify(list)).toBe(expected);
    }
  });

  it("stays due when an export was skipped because no page has a rendered output yet", async () => {
    const s = await site();
    await s.page("offen", "Rathaus");
    await exportAll(s.first);
    s.files.set(
      "site/llms-full.txt",
      new TextEncoder().encode("### Belegschaft\n\nSource: https://example.org/intern"),
    );
    for (const collection of ["delivery_publish_status", "delivery_state"])
      expectOk(await s.db.deleteMany(collection, {}));
    const next = await s.start(["/intern"]);
    await exportAll(next);
    expect(s.naming("/intern")).toEqual([]);
    const [page] = expectOk(await s.content.list("pages", {}, { locale: "de" })).items;
    expectOk(await next.publish("pages", page?.id ?? ""));
    expectOk(await next.exportIndexes());
    expect(s.naming("/intern")).toEqual([]);
    expect(s.naming("/offen")).toEqual(EVERY);
  });

  it("takes the gzip copies of an earlier configuration along when precompress is turned off with it", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft");
    await s.page("offen", "Rathaus");
    await exportAll(s.first);
    s.files.set("site/eigene.txt.gz", new Uint8Array([1]));
    expectOk(await (await s.start(["/intern"], { precompress: false })).exportIndexes());
    expect(s.naming("/intern")).toEqual([]);
    expect(FILES.filter((file) => s.files.has(`site/${file}.gz`))).toEqual([]);
    expect(s.files.has("site/eigene.txt.gz")).toBe(true);
    const off = await s.start([], { precompress: false, sitemap: false, llms: { full: false }, search: {} });
    expectOk(await off.exportIndexes());
    expect(FILES.filter((file) => s.files.has(`site/${file}`) || s.files.has(`site/${file}.gz`))).toEqual(["llms.txt"]);
  });

  it("leaves a gzip copy of the site's own alone when precompress was never on", async () => {
    const s = await site({ config: { precompress: false } });
    await s.page("offen", "Rathaus");
    s.files.set("site/llms.txt.gz", new Uint8Array([1]));
    expectOk(await s.first.exportIndexes());
    expect(s.files.get("site/llms.txt.gz")).toEqual(new Uint8Array([1]));
  });

  it("warns once about entries that match no delivered page, naming them", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft");
    const next = await s.start(["/intern", "/Intern", "/intren"]);
    const named = (): unknown[] =>
      s.warnings.filter(({ message }) => message.includes("unlistedPaths")).map(({ data }) => data);
    expectOk(await next.exportIndexes());
    expectOk(await next.exportIndexes());
    expect(named()).toEqual([{ unlistedPaths: ["/Intern", "/intren"] }]);
    s.warnings.length = 0;
    expectOk(await (await s.start(["/intern"])).exportIndexes());
    expect(named()).toEqual([]);
  });

  it("warns at the start about an entry that starts with the base path of siteUrl, and still takes it", async () => {
    const warned = async (siteUrl: string, entry: string): Promise<string[]> => {
      const s = await site();
      s.warnings.length = 0;
      await s.start([entry], { siteUrl, prefixPrimary: true });
      return s.warnings.map(({ message }) => message).filter((message) => message.includes("unlistedPaths"));
    };
    expect(await warned("https://example.org/verein/", "/verein/intern")).toEqual([
      expect.stringContaining('write "/intern"'),
    ]);
    expect(await warned("https://example.org/verein", "/verein")).toEqual([
      expect.stringContaining('write "/<folder>"'),
    ]);
    expect(await warned("https://example.org/verein", "/vereinsheim")).toEqual([]);
    expect(await warned("https://example.org", "/verein")).toEqual([]);

    const s = await site({ config: { siteUrl: "https://example.org/de", prefixPrimary: true } });
    await s.page("intern", "Belegschaft");
    await exportAll(await s.start(["/de/intern"]));
    expect(s.naming("Belegschaft")).toEqual([]);
    expect(s.text("de/intern/index.html")).toContain("Belegschaft");
  });

  it("is brought about by the recovery pass when nothing asks for an export at the start", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft");
    await exportAll(s.first);
    const next = await s.start(["/intern"]);
    const asked = async (): Promise<boolean> => {
      s.emitted.length = 0;
      expectOk(await next.resumeStale());
      return s.emitted.includes(INDEXES_STALE);
    };
    const rows = async (): Promise<string[]> =>
      expectOk(await s.db.findMany("delivery_state", { id: { like: "applied:%" } }))
        .items.map((row) => row.id)
        .sort();
    expect(await asked()).toBe(true);
    expectOk(await next.exportIndexes());
    expect(await rows()).toEqual(["applied:export:indexes", "applied:export:llmsFull", "applied:export:search"]);
  });

  it("is tried again when a file could not be written", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft");
    await exportAll(s.first);
    const next = await s.start(["/intern"]);
    s.failPut.add("site/llms-full.txt");
    expect(expectErr(await next.exportIndexes(), "TRANSIENT").message).toContain("llms-full.txt");
    expect(s.naming("/intern")).toEqual(["llms-full.txt"]);
    s.failPut.clear();
    expectOk(await next.exportIndexes());
    expect(s.naming("/intern")).toEqual([]);
  });

  it("brings the pages back when the list is taken back after a run that was cut off", async () => {
    const s = await site();
    await s.page("intern", "Belegschaft");
    await exportAll(s.first);
    const cut = await s.start(["/intern"]);
    s.failPut.add("site/llms-full.txt");
    s.failPut.add("site/_search/en.json");
    expectErr(await cut.exportIndexes(), "TRANSIENT");
    s.failPut.clear();
    expect(s.naming("/intern")).toEqual(["llms-full.txt"]);
    expectOk(await (await s.start([])).exportIndexes());
    expect(s.naming("/intern")).toEqual(EVERY);
  });

  it("turning the search on writes its files with the first index export after the start, also after it was off", async () => {
    const s = await site({ config: { search: {} } });
    await s.page("offen", "Rathaus");
    await exportAll(s.first);
    expect(s.text("_search/de.json")).toBe("");
    const on = { search: { enabled: true } };
    expectOk(await (await s.start([], on)).exportIndexes());
    expect(s.text("_search/de.json")).toContain("Rathaus");
    expectOk(await (await s.start([])).exportIndexes());
    expect(s.text("_search/de.json")).toBe("");
    expectOk(await (await s.start([], on)).exportIndexes());
    expect(s.text("_search/de.json")).toContain("Rathaus");
  });
});
