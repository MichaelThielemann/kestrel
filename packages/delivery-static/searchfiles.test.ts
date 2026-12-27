import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { EventData, Events } from "@michaelthielemann/kestrel-contracts/events";
import { renderFailed } from "@michaelthielemann/kestrel-contracts/helpers/renderer";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import {
  createDeliveryStatic,
  INDEXES_STALE,
  LLMS_STALE,
  SEARCH_STALE,
  STATE,
  STATUS,
  type Delivery,
  type SearchIndexEntry,
} from "./impl.ts";
import { configSchema } from "./module.ts";
import type { IndexEntry, StoredHtml } from "./indexes.ts";
import { processOn, type Interruption } from "./process.fixture.ts";
import type { OwnedFileRows } from "./ownedfiles.ts";
import { createSearchFiles, SearchTextCache, type SearchFileRecord } from "./searchfiles.ts";
import type { SearchCollectionPlan } from "./searchplan.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true, localized: true },
        title: { type: "text", required: true, localized: true },
        text: { type: "text", localized: true },
        body: { type: "json", localized: true },
        head: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        seo: { type: "json", localized: true },
      },
    },
    notes: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", localized: true },
        text: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
      },
    },
  },
};

interface Files extends Blobstore {
  files: Map<string, Uint8Array>;
  puts: string[];
  htmlReads: string[];
  failPut: Set<string>;
  failRemove: Set<string>;
  beforeGet?: (key: string) => Promise<void>;
  beforePut?: (key: string) => Promise<void>;
}

function memoryBlobs(files = new Map<string, Uint8Array>()): Files {
  const store: Files = {
    files,
    puts: [],
    htmlReads: [],
    failPut: new Set(),
    failRemove: new Set(),
    async put(key, data) {
      await store.beforePut?.(key);
      if (store.failPut.has(key)) return err(failure("TRANSIENT", `cannot write ${key}`));
      store.puts.push(key);
      files.set(key, data);
      return ok();
    },
    async get(key) {
      if (key.endsWith(".html")) store.htmlReads.push(key);
      await store.beforeGet?.(key);
      return ok(files.get(key) ?? null);
    },
    async remove(key) {
      if (store.failRemove.has(key)) return err(failure("TRANSIENT", `cannot remove ${key}`));
      files.delete(key);
      return ok();
    },
    async move() {
      throw new Error("n/a");
    },
    async list(prefix) {
      return ok(
        [...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
  return store;
}

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

interface Options {
  config?: Record<string, unknown>;
  db?: Persistence;
  content?: Content;
  blobs?: Files;
  through?: { db: Persistence; blobs: Blobstore } | undefined;
  render?: "events" | "background";
  model?: ContentModel;
}

const isBlock = (value: unknown): value is { text: string } =>
  typeof value === "object" && value !== null && "text" in value && typeof value.text === "string";

async function harness(options: Options = {}) {
  const db = options.db ?? createFakePersistence();
  const content = options.content ?? (await createContentDefault(options.model ?? model, db));
  const site = createSiteDefault(content);
  const blobs = options.blobs ?? memoryBlobs();
  const state = { down: false, renders: 0, held: undefined as Promise<void> | undefined, withheld: new Set<string>() };
  const renderer: Renderer = {
    formats: () => ["html", "pdf"],
    async render({ path, document }) {
      state.renders += 1;
      if (state.held !== undefined) await state.held;
      if (state.down) return err(renderFailed("renderer unavailable"));
      if (state.withheld.has(path)) return ok({ kind: "withheld", reason: "redirected", target: "/ziel" });
      const blocks = Array.isArray(document.body)
        ? document.body
            .filter(isBlock)
            .map((block) => `<section>${block.text}</section>`)
            .join("")
        : "";
      return ok({
        kind: "rendered",
        data: `<html><head>${typeof document.head === "string" ? document.head : ""}</head><body><nav>Menü</nav><main><h1>${String(document.title)}</h1><p>${typeof document.text === "string" ? document.text : ""}</p>${blocks}</main></body></html>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const emitted: Array<{ name: string; data: EventData }> = [];
  const events: Events = {
    async emit(name, data) {
      emitted.push({ name, data });
    },
    on: () => () => {},
  };
  const lines: Array<{ level: string; message: string; data?: unknown }> = [];
  const logger: Logger = {
    step() {},
    info: (message, data) => void lines.push({ level: "info", message, data }),
    warn: (message, data) => void lines.push({ level: "warn", message, data }),
    error: (message, data) => void lines.push({ level: "error", message, data }),
  };
  let offset = 0;
  const config = configSchema.parse({
    types: { pages: { home: "home", omitHiddenBlocks: ["body"] } },
    prefix: "site/",
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    precompress: true,
    search: { enabled: true },
    dependencies: { render: options.render ?? "events" },
    ...options.config,
  });
  const delivery = await createDeliveryStatic(
    config,
    { content, site, renderer, blobs, db, logger, events, ...options.through },
    () => Date.now() + offset,
  );
  instances.push(delivery);
  const save = async (values: Record<string, unknown>, locale = "de", id?: string): Promise<string> => {
    const saved =
      id === undefined
        ? expectOk(await content.create("pages", { status: "published", title: "Titel", ...values }, { locale })).id
        : id;
    if (id !== undefined) expectOk(await content.update("pages", id, values, { locale }));
    expectOk(await delivery.publish("pages", saved));
    return saved;
  };
  const text = (key: string): string | undefined => {
    const data = blobs.files.get(key);
    return data === undefined ? undefined : new TextDecoder().decode(key.endsWith(".gz") ? gunzipSync(data) : data);
  };
  const entries = (locale = "de"): SearchIndexEntry[] =>
    boundaryCast<{ entries: SearchIndexEntry[] }>(
      JSON.parse(text(`site/_search/${locale}.json`) ?? '{"entries":[]}'),
      "json",
    ).entries;
  const urls = (locale = "de"): string[] => entries(locale).map((entry) => entry.url);
  return {
    db,
    content,
    blobs,
    delivery,
    state,
    emitted,
    lines,
    save,
    text,
    entries,
    urls,
    everywhere: (locale = "de") =>
      `${text(`site/_search/${locale}.json`) ?? ""}${text(`site/_search/${locale}.json.gz`) ?? ""}`,
    logged: () => JSON.stringify(lines),
    advance: (ms: number) => void (offset += ms),
    restart: (more: Options = {}) => harness({ db, content, blobs, ...options, ...more }),
  };
}

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function gate(): { waiting: Promise<void>; opened: Promise<void>; arrive(): void; open(): void } {
  let arrive = (): void => {};
  let open = (): void => {};
  const waiting = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { waiting, opened, arrive: () => arrive(), open: () => open() };
}

const SECRET = "Zugvogelbeobachtung";
const HOUR = 3_600_000;

describe("what a search index file holds", () => {
  it("lists the delivered pages of its locale by path, with title, description, headings and text of the stored HTML, and a gzip copy of the same content", async () => {
    const h = await harness();
    const home = await h.save({ slug: "home", title: "Start", text: "Willkommen" });
    await h.save({ slug: "home", title: "Home", text: "Welcome", status: "published" }, "en", home);
    await h.save({
      slug: "kontakt",
      title: "Kontakt",
      text: "Große Straße 5",
      seo: { title: "Kontakt und Anfahrt", description: "So erreichen Sie uns" },
    });
    expect(expectOk(await h.delivery.exportSearchIndex())).toEqual({ entries: 3 });
    expect(JSON.parse(h.text("site/_search/de.json") ?? "")).toEqual({
      version: 1,
      locale: "de",
      entries: [
        { url: "/", title: "Start", headings: [], text: "Willkommen" },
        {
          url: "/kontakt",
          title: "Kontakt und Anfahrt",
          description: "So erreichen Sie uns",
          headings: ["Kontakt"],
          text: "Große Straße 5",
        },
      ],
    });
    expect(h.entries("en")).toEqual([{ url: "/en", title: "Home", headings: [], text: "Welcome" }]);
    expect(h.everywhere("en")).not.toContain("Willkommen");
    expect(h.everywhere("de")).not.toContain("Welcome");
    for (const locale of ["de", "en"])
      expect(h.text(`site/_search/${locale}.json.gz`)).toBe(h.text(`site/_search/${locale}.json`));
  });

  it("holds and logs no text of a draft, a noindex page, a hidden block, a withheld page, an undelivered type or a page whose delivered head has noindex", async () => {
    const h = await harness();
    await h.save({
      slug: "offen",
      text: "Sichtbar",
      body: [{ text: `${SECRET} im Block`, hidden: true }, { text: "Zweiter Block" }],
    });
    await h.save({ slug: "entwurf", text: SECRET, status: "draft" });
    await h.save({ slug: "intern", text: SECRET, seo: { noindex: true } });
    await h.save({ slug: "gesperrt", text: SECRET, head: '<meta name="robots" content="noindex">' });
    const moved = await h.save({ slug: "umgeleitet", text: SECRET });
    h.state.withheld.add("/umgeleitet");
    expectOk(await h.delivery.publish("pages", moved));
    expectOk(
      await h.content.create(
        "notes",
        { slug: "notiz", title: "Notiz", text: SECRET, status: "published" },
        { locale: "de" },
      ),
    );
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.entries()).toEqual([{ url: "/offen", title: "Titel", headings: [], text: "Sichtbar Zweiter Block" }]);
    expect(h.everywhere()).not.toContain(SECRET);
    expect(h.logged()).not.toContain(SECRET);
    expect(h.logged()).toContain("the delivered page has a robots meta with noindex");
  });

  it("leaves a page whose HTML file is missing out and logs it, and keeps a page whose last render failed", async () => {
    const h = await harness();
    await h.save({ slug: "weg", text: "Weg" });
    const failing = await h.save({ slug: "bleibt", text: "Bleibt" });
    h.state.down = true;
    expectOk(await h.delivery.publish("pages", failing));
    expectOk(await h.blobs.remove("site/weg/index.html"));
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.urls()).toEqual(["/bleibt"]);
    expect(h.lines.filter((line) => line.level === "error").at(-1)).toMatchObject({
      message:
        "delivery/static: the stored HTML of /weg is missing from the blob store, so the search index leaves the page out",
      data: { path: "/weg", hint: "publish the page again, or run delivery.publishAll:pages" },
    });
  });

  it("writes an empty list for a locale without pages, and und.json on a site without locales", async () => {
    const h = await harness();
    await h.save({ slug: "eins" });
    expectOk(await h.delivery.exportSearchIndex());
    expect(JSON.parse(h.text("site/_search/en.json") ?? "")).toEqual({ version: 1, locale: "en", entries: [] });
    const single = await harness({
      model: {
        types: {
          pages: {
            kind: "multi",
            fields: {
              slug: { type: "slug", required: true },
              title: { type: "text" },
              text: { type: "text" },
              body: { type: "json" },
              status: { type: "enum", options: ["draft", "published"] },
            },
          },
        },
      },
    });
    const page = expectOk(
      await single.content.create("pages", { slug: "eins", title: "Eins", text: "Text", status: "published" }),
    ).id;
    expectOk(await single.delivery.publish("pages", page));
    expectOk(await single.delivery.exportSearchIndex());
    expect(JSON.parse(single.text("site/_search/und.json") ?? "")).toEqual({
      version: 1,
      locale: "und",
      entries: [{ url: "/eins", title: "Eins", headings: [], text: "Text" }],
    });
  });

  it("writes nothing while published pages have no rendered output yet, and says so in the outcome", async () => {
    const h = await harness();
    h.state.down = true;
    await h.save({ slug: "eins" });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.text("site/_search/de.json")).toBeUndefined();
    expect(expectOk(await h.delivery.readStaleStatus()).exports.search).toMatchObject({
      entries: 0,
      error: null,
      skipped: true,
    });
  });

  it("cuts the text of a page at maxTextChars and warns about a written file above warnBytes, naming the option", async () => {
    const h = await harness({ config: { search: { enabled: true, maxTextChars: 12, warnBytes: 50 } } });
    await h.save({ slug: "lang", text: `Kurzer Satz und ${SECRET}` });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.entries()[0]?.text).toBe("Kurzer Satz");
    const warnings = h.lines.filter((line) => line.message.includes("search.warnBytes"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("search.maxTextChars");
    expect(h.logged()).not.toContain(SECRET);
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.lines.filter((line) => line.message.includes("search.warnBytes"))).toHaveLength(1);
  });

  it("writes a file again only when its content changed, and reads only the HTML of pages rendered since the last export", async () => {
    const h = await harness();
    const id = await h.save({ slug: "eins", text: "Eins" });
    await h.save({ slug: "zwei", text: "Zwei" });
    expectOk(await h.delivery.exportSearchIndex());
    h.blobs.puts.length = 0;
    h.blobs.htmlReads.length = 0;
    expectOk(await h.delivery.exportSearchIndex());
    expect([h.blobs.puts, h.blobs.htmlReads]).toEqual([[], []]);
    await h.save({ text: "Eins neu" }, "de", id);
    h.blobs.puts.length = 0;
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.blobs.htmlReads).toEqual(["site/eins/index.html"]);
    expect(h.blobs.puts).toEqual(["site/_search/de.json", "site/_search/de.json.gz"]);
    expect(h.entries().map((entry) => entry.text)).toEqual(["Eins neu", "Zwei"]);
  });

  it("writes the file again when another process recorded a different content", async () => {
    const h = await harness();
    const id = await h.save({ slug: "eins", text: "Eins" });
    expectOk(await h.delivery.exportSearchIndex());
    const other = await h.restart();
    await other.save({ text: "Anders" }, "de", id);
    expectOk(await other.delivery.exportSearchIndex());
    await other.save({ text: "Eins" }, "de", id);
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.entries().map((entry) => entry.text)).toEqual(["Eins"]);
  });

  it("writes the gzip copies with the next index export after precompress was turned on", async () => {
    const h = await harness({ config: { precompress: false } });
    await h.save({ slug: "eins", text: "Eins" });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.blobs.files.has("site/_search/de.json.gz")).toBe(false);
    const on = await h.restart({ config: { precompress: true } });
    expectOk(await on.delivery.exportIndexes());
    for (const locale of ["de", "en"])
      expect(on.text(`site/_search/${locale}.json.gz`)).toBe(on.text(`site/_search/${locale}.json`));
  });

  it("refuses to start without the html format", async () => {
    await expect(harness({ config: { formats: ["pdf"] } })).rejects.toThrow(/search\.enabled needs "html"/);
  });
});

describe("a page that is taken offline", () => {
  const ways: Record<string, (h: Awaited<ReturnType<typeof harness>>, id: string) => Promise<unknown>> = {
    "is unpublished": async (h, id) => expectOk(await h.delivery.unpublish("pages", id)),
    "is deleted": async (h, id) => {
      expectOk(await h.content.remove("pages", id));
      expectOk(await h.delivery.unpublish("pages", id));
    },
    "becomes a draft": (h, id) => h.save({ status: "draft" }, "de", id),
    "is saved as a draft, and nothing else ran yet": async (h, id) =>
      expectOk(await h.content.update("pages", id, { status: "draft" }, { locale: "de" })),
    "gets noindex": async (h, id) =>
      expectOk(await h.content.update("pages", id, { seo: { noindex: true } }, { locale: "de" })),
    "moves to another path": (h, id) => h.save({ slug: "umgezogen" }, "de", id),
    "is redirected": async (h, id) => {
      h.state.withheld.add("/geheim");
      expectOk(await h.delivery.publish("pages", id));
    },
  };

  for (const [way, act] of Object.entries(ways)) {
    for (const restarted of [false, true]) {
      it(`is gone from the file and its gzip copy with the next index export when it ${way}${restarted ? ", also after a restart" : ""}`, async () => {
        const first = await harness();
        const id = await first.save({ slug: "geheim", text: SECRET });
        await first.save({ slug: "offen", text: "Bleibt" });
        expectOk(await first.delivery.exportSearchIndex());
        expect(first.everywhere().split(SECRET)).toHaveLength(3);
        await act(first, id);
        const h = restarted ? await first.restart() : first;
        expectOk(await h.delivery.exportIndexes());
        expect(h.everywhere()).not.toContain(SECRET);
        expect(h.entries().map((entry) => entry.text)).toEqual(["Bleibt"]);
        expect(h.text("site/_search/de.json.gz")).toBe(h.text("site/_search/de.json"));
        expect(h.logged()).not.toContain(SECRET);
      });
    }
  }

  it("is gone from the file and its gzip copy while the renders of the backlog still wait", async () => {
    const h = await harness({ render: "background" });
    const id = await h.save({ slug: "geheim", text: SECRET });
    for (let i = 0; i < 12; i++) await h.save({ slug: `seite-${i}`, text: `Seite ${i}` });
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.everywhere()).toContain(SECRET);
    const renderer = gate();
    h.state.held = renderer.opened;
    const before = h.state.renders;
    expectOk(await h.delivery.markAll("pages"));
    expectOk(await h.delivery.unpublish("pages", id));
    expectOk(await h.delivery.exportIndexes());
    expect(h.everywhere()).not.toContain(SECRET);
    expect(h.urls()).toHaveLength(12);
    expect(h.state.renders - before).toBeLessThanOrEqual(1);
    expect(expectOk(await h.delivery.readStaleStatus()).stale).toBeGreaterThan(10);
    h.state.held = undefined;
    renderer.open();
  });

  it("does not leave its text at a path another page took over, also after a restart", async () => {
    for (const restarted of [false, true]) {
      const first = await harness();
      const id = await first.save({ slug: "geheim", text: SECRET });
      await first.save({ slug: "offen", text: "Bleibt" });
      expectOk(await first.delivery.exportSearchIndex());
      expectOk(await first.content.remove("pages", id));
      expectOk(await first.delivery.unpublish("pages", id));
      await first.save({ slug: "geheim", text: "Nachfolger" });
      const h = restarted ? await first.restart() : first;
      h.emitted.length = 0;
      expectOk(await h.delivery.exportIndexes());
      expect(h.everywhere()).not.toContain(SECRET);
      expect(h.urls()).toEqual(["/offen"]);
      expect(h.emitted.map((event) => event.name)).toEqual([SEARCH_STALE]);
      expectOk(await h.delivery.exportSearchIndex());
      expect(h.entries().map((entry) => entry.text)).toEqual(["Nachfolger", "Bleibt"]);
    }
  });

  it("does not come back through an export that is already reading pages", async () => {
    const h = await harness();
    const id = await h.save({ slug: "geheim", text: SECRET });
    await h.save({ slug: "offen", text: "Bleibt" });
    expectOk(await h.delivery.exportSearchIndex());
    const slow = await h.restart();
    const reading = gate();
    slow.blobs.beforeGet = async (key) => {
      if (key !== "site/offen/index.html") return;
      reading.arrive();
      await reading.opened;
    };
    const exporting = slow.delivery.exportSearchIndex();
    await reading.waiting;
    expect(slow.blobs.htmlReads).toContain("site/geheim/index.html");
    expectOk(await slow.delivery.unpublish("pages", id));
    expectOk(await slow.delivery.exportIndexes());
    expect(slow.everywhere()).not.toContain(SECRET);
    reading.open();
    expectOk(await exporting);
    expect(slow.everywhere()).not.toContain(SECRET);
    expect(slow.urls()).toEqual(["/offen"]);
  });

  it("comes back with its new text only when it is published again while an export is reading pages", async () => {
    const h = await harness();
    const id = await h.save({ slug: "geheim", text: SECRET });
    await h.save({ slug: "offen", text: "Bleibt" });
    const reading = gate();
    h.blobs.beforeGet = async (key) => {
      if (key !== "site/offen/index.html") return;
      reading.arrive();
      await reading.opened;
    };
    const exporting = h.delivery.exportSearchIndex();
    await reading.waiting;
    await h.save({ status: "draft" }, "de", id);
    await h.save({ status: "published", text: "Bereinigt" }, "de", id);
    reading.open();
    expectOk(await exporting);
    expect(h.everywhere()).not.toContain(SECRET);
    expect(h.entries().map((entry) => entry.text)).toEqual(["Bereinigt", "Bleibt"]);
  });

  it("is taken out by the index export that waits for an export writing the file at that moment", async () => {
    const h = await harness();
    const id = await h.save({ slug: "geheim", text: SECRET });
    const writing = gate();
    h.blobs.beforePut = async (key) => {
      if (key !== "site/_search/de.json") return;
      writing.arrive();
      await writing.opened;
    };
    const exporting = h.delivery.exportSearchIndex();
    await writing.waiting;
    expectOk(await h.delivery.unpublish("pages", id));
    const pruning = h.delivery.exportIndexes();
    await Promise.race([pruning, new Promise((resolve) => setTimeout(resolve, 50))]);
    writing.open();
    expectOk(await exporting);
    expectOk(await pruning);
    expect(h.everywhere()).not.toContain(SECRET);
    expect(h.urls()).toEqual([]);
  });

  it("is gone although no other page has a rendered output", async () => {
    const h = await harness();
    const id = await h.save({ slug: "geheim", text: SECRET });
    expectOk(await h.delivery.exportSearchIndex());
    expectOk(await h.delivery.unpublish("pages", id));
    h.state.down = true;
    await h.save({ slug: "neu" });
    expectOk(await h.delivery.exportIndexes());
    expect(h.everywhere()).not.toContain(SECRET);
  });

  it("fails the index export when its text cannot be removed, still writes the other index files, and is gone with the next run", async () => {
    const h = await harness();
    const id = await h.save({ slug: "geheim", text: SECRET });
    await h.save({ slug: "offen", text: "Bleibt" });
    expectOk(await h.delivery.exportSearchIndex());
    expectOk(await h.delivery.unpublish("pages", id));
    h.blobs.failPut.add("site/_search/de.json");
    expect(expectErr(await h.delivery.exportIndexes(), "TRANSIENT").message).toContain(
      "cannot write site/_search/de.json",
    );
    expect(h.text("site/sitemap.xml")).toContain("https://example.org/offen");
    expect(expectOk(await h.delivery.readStaleStatus()).exports.indexes?.error).toContain("site/_search/de.json");
    h.blobs.failPut.clear();
    const restarted = await h.restart();
    expectOk(await restarted.delivery.exportIndexes());
    expect(restarted.everywhere()).not.toContain(SECRET);
    expect(restarted.urls()).toEqual(["/offen"]);
  });

  it("takes the gzip copy with it when the copy cannot be written again, and when precompress is off by then", async () => {
    const h = await harness();
    const id = await h.save({ slug: "geheim", text: SECRET });
    await h.save({ slug: "offen", text: "Bleibt" });
    expectOk(await h.delivery.exportSearchIndex());
    expectOk(await h.delivery.unpublish("pages", id));
    h.blobs.failPut.add("site/_search/de.json.gz");
    expectErr(await h.delivery.exportIndexes(), "TRANSIENT");
    expect(h.everywhere()).not.toContain(SECRET);
    expect(h.blobs.files.has("site/_search/de.json.gz")).toBe(false);

    const second = await harness();
    const other = await second.save({ slug: "geheim", text: SECRET });
    expectOk(await second.delivery.exportSearchIndex());
    const plain = await second.restart({ config: { precompress: false } });
    expectOk(await plain.delivery.unpublish("pages", other));
    expectOk(await plain.delivery.exportIndexes());
    expect(plain.everywhere()).not.toContain(SECRET);
    expect(plain.blobs.files.has("site/_search/de.json.gz")).toBe(false);
  });

  it("is taken out although the other index files cannot be written", async () => {
    const h = await harness();
    const id = await h.save({ slug: "geheim", text: SECRET });
    await h.save({ slug: "offen", text: "Bleibt" });
    expectOk(await h.delivery.exportSearchIndex());
    expectOk(await h.delivery.unpublish("pages", id));
    h.blobs.failPut.add("site/llms.txt");
    expectErr(await h.delivery.exportIndexes(), "TRANSIENT");
    expect(h.everywhere()).not.toContain(SECRET);
  });

  it("is taken out when the export that wrote its text failed after the file itself was stored", async () => {
    const h = await harness();
    await h.save({ slug: "offen", text: "Bleibt" });
    expectOk(await h.delivery.exportSearchIndex());
    const id = await h.save({ slug: "geheim", text: SECRET });
    h.blobs.failPut.add("site/_search/de.json.gz");
    expectErr(await h.delivery.exportSearchIndex(), "TRANSIENT");
    expect(h.everywhere()).toContain(SECRET);
    h.blobs.failPut.clear();
    expectOk(await h.delivery.unpublish("pages", id));
    expectOk(await h.delivery.exportIndexes());
    expect(h.everywhere()).not.toContain(SECRET);
    expect(h.urls()).toEqual(["/offen"]);
  });

  it("loses the gzip copy before the file itself is replaced, so no reader gets a copy older than the file", async () => {
    const h = await harness();
    const id = await h.save({ slug: "geheim", text: SECRET });
    expectOk(await h.delivery.exportSearchIndex());
    expectOk(await h.delivery.unpublish("pages", id));
    const copies: boolean[] = [];
    h.blobs.beforePut = async (key) => {
      if (key === "site/_search/de.json") copies.push(h.blobs.files.has("site/_search/de.json.gz"));
    };
    expectOk(await h.delivery.exportIndexes());
    expect(copies).toEqual([false]);
  });

  it("does not stay in the gzip copy when the file beside it is missing or was replaced by the site", async () => {
    for (const replacement of [undefined, "eigene Datei"]) {
      const h = await harness();
      const id = await h.save({ slug: "geheim", text: SECRET });
      expectOk(await h.delivery.exportSearchIndex());
      if (replacement === undefined) h.blobs.files.delete("site/_search/de.json");
      else h.blobs.files.set("site/_search/de.json", new TextEncoder().encode(replacement));
      expectOk(await h.delivery.unpublish("pages", id));
      const next = await h.restart();
      expectOk(await next.delivery.exportIndexes());
      expect(next.blobs.files.has("site/_search/de.json.gz")).toBe(false);
      expect(next.text("site/_search/de.json")).toBe(replacement);
    }
  });

  it("leaves a gzip copy of the site's own beside a file of the site's own", async () => {
    const h = await harness();
    await h.save({ slug: "offen", text: "Bleibt" });
    expectOk(await h.delivery.exportSearchIndex());
    h.blobs.files.set("site/_search/de.json", new TextEncoder().encode("eigene Datei"));
    h.blobs.files.set("site/_search/de.json.gz", gzipSync("eigene Datei"));
    expectOk(await (await h.restart()).delivery.exportIndexes());
    expect(h.text("site/_search/de.json.gz")).toBe("eigene Datei");
  });

  describe("that shared its path with other pages", () => {
    const shared: ContentModel = {
      types: {
        pages: {
          kind: "multi",
          fields: {
            slug: { type: "slug", required: true },
            title: { type: "text" },
            text: { type: "text" },
            body: { type: "json" },
            status: { type: "enum", options: ["draft", "published"] },
          },
        },
      },
    };
    const length = SECRET.length;

    async function threePages() {
      const h = await harness({ model: shared });
      const ids: string[] = [];
      for (let i = 0; i < 3; i++)
        ids.push(expectOk(await h.content.create("pages", { slug: "x", title: "Titel", status: "draft" })).id);
      const [first = "", second = "", third = ""] = ids.sort();
      const publish = async (id: string, text: string): Promise<void> => {
        expectOk(await h.content.update("pages", id, { text, status: "published" }));
        expectOk(await h.delivery.publish("pages", id));
      };
      await publish(first, "a".repeat(length));
      await publish(second, SECRET);
      expectOk(await h.delivery.exportSearchIndex());
      expect(h.everywhere("und")).toContain(SECRET);
      expectOk(await h.delivery.unpublish("pages", second));
      await publish(third, "c".repeat(length));
      return h;
    }

    it("is gone with the next index export, and a full export is asked for", async () => {
      const h = await threePages();
      h.emitted.length = 0;
      expectOk(await h.delivery.exportIndexes());
      expect(h.everywhere("und")).not.toContain(SECRET);
      expect(h.emitted.map((event) => event.name)).toEqual([SEARCH_STALE]);
    });

    it("does not come back from the text kept in memory when the file at the path has the same size", async () => {
      const h = await threePages();
      expectOk(await h.delivery.exportSearchIndex());
      expect(h.entries("und").map((entry) => entry.text)).toEqual(["c".repeat(length)]);
    });
  });

  it("removes the files of a locale that is no longer delivered, and leaves one the site put there", async () => {
    const run = async (replace: boolean) => {
      const h = await harness();
      const id = await h.save({ slug: "offen", text: "Bleibt" });
      await h.save({ slug: "secret", title: "Secret", text: SECRET, status: "published" }, "en", id);
      expectOk(await h.delivery.exportSearchIndex());
      expect(h.everywhere("en")).toContain(SECRET);
      if (replace) h.blobs.files.set("site/_search/en.json", new TextEncoder().encode("{}"));
      const german = await createContentDefault({ ...model, locales: ["de"] }, h.db);
      const next = await h.restart({ content: german });
      expectOk(await next.delivery.exportIndexes());
      expect(next.urls()).toEqual(["/offen"]);
      expect(next.everywhere("en")).not.toContain(SECRET);
      expect(next.blobs.files.has("site/_search/en.json.gz")).toBe(false);
      return next.text("site/_search/en.json");
    };
    expect(await run(false)).toBeUndefined();
    expect(await run(true)).toBe("{}");
  });

  it("empties a file whose pages cannot be told apart any more, and asks for a full export", async () => {
    const h = await harness();
    await h.save({ slug: "offen", text: SECRET });
    expectOk(await h.delivery.exportSearchIndex());
    expectOk(await h.db.deleteMany(STATE, { id: { like: "search-file:%" } }));
    const next = await h.restart();
    expectOk(await next.delivery.exportIndexes());
    expect(next.urls()).toEqual([]);
    expect(next.emitted.map((event) => event.name)).toEqual([SEARCH_STALE]);
  });

  it("reads the file back only once after a start and when a listed page went, and writes nothing when all pages stay", async () => {
    const h = await harness();
    const id = await h.save({ slug: "eins", text: "Eins" });
    await h.save({ slug: "zwei", text: "Zwei" });
    expectOk(await h.delivery.exportSearchIndex());
    const next = await h.restart();
    const reads: string[] = [];
    next.blobs.puts.length = 0;
    next.blobs.beforeGet = async (key) => void reads.push(key);
    expectOk(await next.delivery.exportIndexes());
    expectOk(await next.delivery.exportIndexes());
    expect(reads).toEqual(["site/_search/de.json", "site/_search/en.json"]);
    expect(next.blobs.puts.filter((key) => key.includes("_search"))).toEqual([]);
    await next.save({ text: "Eins neu" }, "de", id);
    expectOk(await next.delivery.exportIndexes());
    expect(reads).toHaveLength(2);
    expect(next.entries().map((entry) => entry.text)).toEqual(["Eins", "Zwei"]);
  });
});

describe("the text kept in memory", () => {
  const html = (text: string): StoredHtml => ({ text: `<main><p>${text}</p></main>`, hash: text });
  const page = (id: string, text: string): IndexEntry => ({
    rowId: id,
    type: "pages",
    docId: id,
    locale: "de",
    path: `/${id}`,
    url: `/${id}`,
    title: id,
    state: "live",
    updatedAt: 0,
    htmlKey: `${id}/index.html`,
    revision: "1",
    version: "1",
    source: "1",
    html: async () => ok(html(text)),
  });

  function setUp(
    pages: IndexEntry[],
    limit?: number,
    maxTextChars: number | null = null,
    collections: SearchCollectionPlan[] = [],
  ) {
    const cache = new SearchTextCache(limit);
    const rows = (): OwnedFileRows => {
      const stored = new Map<string, SearchFileRecord>();
      return {
        all: async () => ok(stored),
        read: async (name) => ok(stored.get(name) ?? []),
        update: async (name, change) => {
          const record = change(stored.get(name) ?? []);
          stored.set(name, record);
          return ok(record);
        },
      };
    };
    const state = { pages, collects: 0, failCollectAt: 0 };
    const blobs = memoryBlobs();
    const files = createSearchFiles(
      {
        enabled: true,
        maxTextChars,
        warnBytes: 1_000_000,
        collections,
        prefix: "",
        precompress: false,
        claimTtlMs: 300_000,
      },
      {
        blobs,
        now: Date.now,
        logger: { step() {}, info() {}, error() {} },
        locales: ["de"],
        defaultLocale: "de",
        async collect() {
          state.collects += 1;
          if (state.collects === state.failCollectAt) return err(failure("TRANSIENT", "database gone"));
          return ok({
            candidates: state.pages.length,
            waiting: 0,
            entries: state.pages,
            seen: { list: "", html: "seen", paths: new Map<string, string>() },
          });
        },
        waitsForRender: async () => ok(false),
        records: { ...rows(), lapsed: rows() },
        stopping: () => false,
        interleave: async () => {},
        onBehind: async () => {},
      },
      cache,
    );
    return {
      cache,
      state,
      files: { ...files, prune: (entries: IndexEntry[]) => files.prune({ waiting: 0, entries }) },
      blobs,
    };
  }

  it("is dropped with the index export after a page was withdrawn", async () => {
    const [secret, open] = [page("geheim", SECRET), page("offen", "Bleibt")];
    const s = setUp([secret, open]);
    expectOk(await s.files.exportAll());
    expect(s.cache.get("geheim")?.text).toBe(SECRET);
    expectOk(await s.files.prune([open]));
    expect(s.cache.get("geheim")).toBeUndefined();
    expect(s.cache.chars).toBe("Bleibt".length);
  });

  it("is dropped with the next search index export as well", async () => {
    const [secret, open] = [page("geheim", SECRET), page("offen", "Bleibt")];
    const s = setUp([secret, open]);
    expectOk(await s.files.exportAll());
    s.state.pages = [open];
    expectOk(await s.files.exportAll());
    expect(s.cache.get("geheim")).toBeUndefined();
  });

  it("is dropped even when the file cannot be written", async () => {
    const [secret, open] = [page("geheim", SECRET), page("offen", "Bleibt")];
    const s = setUp([secret, open]);
    expectOk(await s.files.exportAll());
    s.state.pages = [open];
    s.blobs.failPut.add("_search/de.json");
    expectErr(await s.files.prune([open]), "TRANSIENT");
    expect(s.cache.get("geheim")).toBeUndefined();
  });

  it("does not keep what an export read of a page that was withdrawn before the export wrote, nor what a failed export read", async () => {
    const reading = gate();
    const open = page("offen", "Bleibt");
    const s = setUp([
      page("geheim", SECRET),
      {
        ...open,
        html: async () => {
          reading.arrive();
          await reading.opened;
          return ok(html("Bleibt"));
        },
      },
    ]);
    const exporting = s.files.exportAll();
    await reading.waiting;
    s.state.pages = [open];
    expectOk(await s.files.prune([open]));
    reading.open();
    expectOk(await exporting);
    expect(s.cache.get("geheim")).toBeUndefined();
    expect(s.cache.get("offen")?.text).toBe("Bleibt");

    const failing = setUp([page("geheim", SECRET)]);
    failing.state.failCollectAt = 2;
    expectErr(await failing.files.exportAll(), "TRANSIENT");
    expect(failing.cache.chars).toBe(0);
  });

  it("does not keep the text beyond maxTextChars in memory", async () => {
    setFlagsFromString("--expose_gc");
    const collect = boundaryCast<() => void>(runInNewContext("gc"), "host");
    const pages = Array.from({ length: 100 }, (_, i) => ({
      ...page(`p${i}`, ""),
      html: async () => ok(html(`Anfang von Seite ${i} ${String.fromCharCode(97 + (i % 26)).repeat(400_000)}`)),
    }));
    const s = setUp(pages, undefined, 24);
    collect();
    const before = process.memoryUsage().heapUsed;
    expectOk(await s.files.exportAll());
    collect();
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(10_000_000);
    expect(s.cache.get("p7")?.text).toBe("Anfang von Seite 7");
  });

  it("stays below its bound, and a page beyond the bound is still in the file", async () => {
    const s = setUp([page("a", "x".repeat(8)), page("b", "y".repeat(8))], 10);
    expect(expectOk(await s.files.exportAll())).toEqual({
      entries: 2,
      seen: "seen",
      files: expect.any(String) as unknown,
    });
    expect(s.cache.chars).toBe(8);
    expect(new TextDecoder().decode(s.blobs.files.get("_search/de.json"))).toContain("yyyyyyyy");
  });

  it("is not enough for a page whose elements have to be looked through as well, and counts with the ids found there", async () => {
    const team: SearchCollectionPlan = {
      name: "team",
      labels: { de: "Team" },
      source: { title: null, text: [], page: "/team", pageField: null, anchor: "team-{id}" },
    };
    const text = '<main><p id="team-1234567">Anna</p></main>';
    let reads = 0;
    const shown: IndexEntry = {
      ...page("a", ""),
      html: async () => {
        reads += 1;
        return ok({ text, hash: "a" });
      },
    };
    const s = setUp([shown], undefined, null, [team]);
    s.blobs.files.set("a/index.html", new TextEncoder().encode(text));
    for (const [path, wanted, chars] of [
      ["/a", 1, 4],
      ["/a", 1, 4],
      ["/team", 2, 11],
      ["/team", 2, 11],
    ] as const) {
      s.state.pages = [{ ...shown, path }];
      expectOk(await s.files.exportAll());
      expect([reads, s.cache.chars]).toEqual([wanted, chars]);
    }
    expect(new TextDecoder().decode(s.blobs.files.get("_search/de.json"))).toContain('"anchored":["1234567"]');
  });

  it("keeps a page that was listed only after the index export read its own list", async () => {
    const [first, late] = [page("a", "Erste"), page("b", "Neue")];
    const s = setUp([first, late]);
    expectOk(await s.files.exportAll());
    expectOk(await s.files.prune([first]));
    expect(new TextDecoder().decode(s.blobs.files.get("_search/de.json"))).toContain("Neue");
  });
});

describe("a site with the search turned off", () => {
  it("writes no search index, and removes the files an earlier export wrote with their copies, also after a restart", async () => {
    const h = await harness();
    await h.save({ slug: "eins", text: SECRET });
    expectOk(await h.delivery.exportSearchIndex());
    const off = await h.restart({ config: { search: {} } });
    expect(expectOk(await off.delivery.exportSearchIndex())).toEqual({ entries: 0 });
    expectOk(await off.delivery.exportIndexes());
    expect([...off.blobs.files.keys()].filter((key) => key.includes("_search"))).toEqual([]);
    off.blobs.files.set("site/_search/de.json", new TextEncoder().encode("eigene Datei"));
    expectOk(await (await off.restart({ config: { search: {} } })).delivery.exportIndexes());
    expect(off.text("site/_search/de.json")).toBe("eigene Datei");
  });

  it("never deletes a file or a copy it did not write", async () => {
    const h = await harness({ config: { search: {} } });
    await h.save({ slug: "eins" });
    h.blobs.files.set("site/_search/de.json", new TextEncoder().encode("eigene Datei"));
    h.blobs.files.set("site/_search/de.json.gz", gzipSync("eigene Datei"));
    expectOk(await h.delivery.exportIndexes());
    expect(h.text("site/_search/de.json")).toBe("eigene Datei");

    const on = await harness();
    await on.save({ slug: "eins", text: SECRET });
    expectOk(await on.delivery.exportSearchIndex());
    on.blobs.files.set("site/_search/de.json", new TextEncoder().encode("eigene Datei"));
    on.blobs.files.set("site/_search/en.json", new TextEncoder().encode("own file"));
    on.blobs.files.set("site/_search/en.json.gz", gzipSync("own file"));
    const off = await on.restart({ config: { search: {} } });
    expectOk(await off.delivery.exportIndexes());
    expect(off.text("site/_search/de.json")).toBe("eigene Datei");
    expect(off.blobs.files.has("site/_search/de.json.gz")).toBe(false);
    expect([off.text("site/_search/en.json"), off.text("site/_search/en.json.gz")]).toEqual(["own file", "own file"]);
    expectOk(await off.delivery.resumeStale());
    expect(off.lines.filter((line) => line.message.includes("no longer written")).map((line) => line.message)).toEqual(
      ["de", "en"].map(
        (locale) =>
          `delivery/static: site/_search/${locale}.json is no longer written, but it holds something no export recorded, so it stays; delete it unless it belongs to the site`,
      ),
    );
  });

  it("removes a file whose write was cut off before it was recorded as done", async () => {
    const h = await harness();
    const id = await h.save({ slug: "eins", text: "Eins" });
    expectOk(await h.delivery.exportSearchIndex());
    await h.save({ text: SECRET }, "de", id);
    h.blobs.failPut.add("site/_search/de.json.gz");
    expectErr(await h.delivery.exportSearchIndex(), "TRANSIENT");
    expect(h.everywhere()).toContain(SECRET);
    const off = await h.restart({ config: { search: {} } });
    expectOk(await off.delivery.exportIndexes());
    expect(off.text("site/_search/de.json")).toBeUndefined();
  });
});

describe("a search index file after a run of failed writes", () => {
  async function failedWrites() {
    const h = await harness();
    const id = await h.save({ slug: "eins", text: "Eins" });
    expectOk(await h.delivery.exportSearchIndex());
    await h.save({ text: SECRET }, "de", id);
    h.blobs.failPut.add("site/_search/de.json.gz");
    expectErr(await h.delivery.exportSearchIndex(), "TRANSIENT");
    h.blobs.failPut.add("site/_search/de.json");
    for (let i = 0; i < 8; i++) {
      await h.save({ text: `Fassung ${i}` }, "de", id);
      expectErr(await h.delivery.exportSearchIndex(), "TRANSIENT");
    }
    expect(h.everywhere()).toContain(SECRET);
    h.blobs.failPut.clear();
    expectOk(await h.delivery.unpublish("pages", id));
    return h;
  }

  it("is still removed once the search is turned off", async () => {
    const off = await (await failedWrites()).restart({ config: { search: {} } });
    expectOk(await off.delivery.exportIndexes());
    expect([...off.blobs.files.keys()].filter((key) => key.includes("_search/de"))).toEqual([]);
  });

  it("is still removed once its locale is no longer delivered", async () => {
    const h = await failedWrites();
    const next = await h.restart({
      content: await createContentDefault({ ...model, locales: ["en"], defaultLocale: "en" }, h.db),
    });
    expectOk(await next.delivery.exportIndexes());
    expect([...next.blobs.files.keys()].filter((key) => key.includes("_search/de"))).toEqual([]);
  });

  it("keeps the record of what may be stored short", async () => {
    const h = await failedWrites();
    const row = expectOk(await h.db.findOne(STATE, { id: "search-file:de.json" }));
    expect(boundaryCast<unknown[]>(JSON.parse(String(row?.value)), "json").length).toBeLessThanOrEqual(5);
  });

  it("is removed with the next index export when removing it failed", async () => {
    const h = await harness();
    await h.save({ slug: "eins", text: SECRET });
    expectOk(await h.delivery.exportSearchIndex());
    const off = await h.restart({ config: { search: {} } });
    off.blobs.failRemove.add("site/_search/de.json");
    expectErr(await off.delivery.exportIndexes(), "TRANSIENT");
    off.blobs.failRemove.clear();
    expectOk(await off.delivery.exportIndexes());
    expect([...off.blobs.files.keys()].filter((key) => key.includes("_search"))).toEqual([]);
  });
});

describe("when the search index is exported", () => {
  it("a failed export leaves the last file, records the error, and the recovery pass asks for it again until one succeeds", async () => {
    const h = await harness();
    const id = await h.save({ slug: "eins", text: "Eins" });
    expectOk(await h.delivery.exportSearchIndex());
    h.advance(600_000);
    expectOk(await h.delivery.exportIndexes());
    const resumed = async (): Promise<string[]> => {
      h.emitted.length = 0;
      expectOk(await h.delivery.resumeStale());
      return h.emitted.map((event) => event.name);
    };
    expect(await resumed()).not.toContain(SEARCH_STALE);
    await h.save({ text: "Zwei" }, "de", id);
    h.blobs.failPut.add("site/_search/de.json");
    expectErr(await h.delivery.exportSearchIndex(), "TRANSIENT");
    expect(h.entries().map((entry) => entry.text)).toEqual(["Eins"]);
    expect(expectOk(await h.delivery.readStaleStatus()).exports.search).toMatchObject({
      entries: 0,
      error: "cannot write site/_search/de.json",
    });
    expect(await resumed()).toContain(SEARCH_STALE);
    h.blobs.failPut.clear();
    expectOk(await h.delivery.exportSearchIndex());
    expect(h.entries().map((entry) => entry.text)).toEqual(["Zwei"]);
    expect(expectOk(await h.delivery.readStaleStatus()).exports.search).toMatchObject({
      entries: 1,
      error: null,
      skipped: false,
    });
    expect(await resumed()).not.toContain(SEARCH_STALE);
  });

  it('with render "events" a request and every re-render raise delivery.searchStale, and only while the search is on', async () => {
    const h = await harness({ config: { llms: { full: true } } });
    const id = await h.save({ slug: "eins" });
    h.emitted.length = 0;
    expectOk(await h.delivery.requestIndexes());
    expect(h.emitted).toEqual([
      { name: INDEXES_STALE, data: { coalesceKey: "indexes" } },
      { name: LLMS_STALE, data: { coalesceKey: "llms" } },
      { name: SEARCH_STALE, data: { coalesceKey: "search" } },
    ]);
    expectOk(await h.delivery.markAll("pages"));
    h.emitted.length = 0;
    expectOk(await h.delivery.republishOutput({ type: "pages", docId: id, locale: "de" }));
    expect(h.emitted.map((event) => event.name)).toEqual([LLMS_STALE, SEARCH_STALE]);
    const off = await harness({ config: { search: {} } });
    expectOk(await off.delivery.requestIndexes());
    expect(off.emitted.map((event) => event.name)).toEqual([INDEXES_STALE]);
  });

  it("in the background loop it runs once no render is due, and a failed one is retried after the backoff", async () => {
    const h = await harness({
      render: "background",
      config: { dependencies: { render: "background", indexesDelayMs: 0, backoffSeconds: [60] } },
    });
    for (let i = 0; i < 7; i++) await h.save({ slug: `seite-${i}`, text: `Seite ${i}` });
    let staleAtWrite = -1;
    h.blobs.beforePut = async (key) => {
      if (key === "site/_search/de.json")
        staleAtWrite = expectOk(await h.db.count(STATUS, { staleToken: { ne: null } }));
    };
    h.blobs.failPut.add("site/_search/de.json");
    expectOk(await h.delivery.markAll("pages"));
    expectOk(await h.delivery.requestIndexes());
    await until(() =>
      h.lines.some((line) => line.message === "delivery/static: the search index export failed and is retried"),
    );
    expect(staleAtWrite).toBe(0);
    h.blobs.failPut.clear();
    h.advance(61_000);
    expectOk(await h.delivery.requestIndexes());
    await until(() => h.urls().length === 7);
    await until(async () => expectOk(await h.delivery.readStaleStatus()).exports.search?.error === null);
  });

  it("the background loop sleeps while a retry is due and an index export waits for its window", async () => {
    const DELAY = 3_600_000;
    const h = await harness({
      render: "background",
      config: { dependencies: { render: "background", indexesDelayMs: DELAY, backoffSeconds: [60] } },
    });
    const exportsRun = async (): Promise<void> => {
      expectOk(await h.delivery.requestIndexes());
      h.advance(DELAY);
      expectOk(await h.delivery.requestIndexes());
    };
    await h.save({ slug: "eins", text: "Eins" });
    await exportsRun();
    await until(() => h.urls().length === 1, 25_000);
    await h.save({ slug: "zwei", text: "Zwei" });
    h.blobs.failPut.add("site/_search/de.json");
    await exportsRun();
    await until(
      () => h.lines.some((line) => line.message === "delivery/static: the search index export failed and is retried"),
      25_000,
    );
    h.advance(61_000);
    let passes = 0;
    const updateMany = h.db.updateMany.bind(h.db);
    h.db.updateMany = async (collection, filter, patch) => {
      if (Object.keys(filter).join() === "claimedAt") passes += 1;
      return updateMany(collection, filter, patch);
    };
    expectOk(await h.delivery.requestIndexes());
    for (let tick = 0; tick < 100; tick++) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(passes).toBeLessThan(5);
    h.blobs.failPut.clear();
    h.advance(DELAY);
    expectOk(await h.delivery.requestIndexes());
    await until(() => h.urls().length === 2, 25_000);
  }, 60_000);

  it("answers TRANSIENT once the process is stopping and leaves the file", async () => {
    const h = await harness();
    await h.save({ slug: "eins", text: "Eins" });
    expectOk(await h.delivery.exportSearchIndex());
    await h.delivery.close();
    expectErr(await h.delivery.exportSearchIndex(), "TRANSIENT");
    expect(h.urls()).toEqual(["/eins"]);
  });
});

describe("reading a search index file back", () => {
  it("answers the file of a delivered locale and null for every other name, and for all of them while the search is off", async () => {
    const h = await harness();
    await h.save({ slug: "eins", text: "Eins" });
    expect(expectOk(await h.delivery.readSearchIndex("de.json"))).toBeNull();
    expectOk(await h.delivery.exportSearchIndex());
    h.blobs.files.set("site/_search/fr.json", new TextEncoder().encode("{}"));
    const read = expectOk(await h.delivery.readSearchIndex("de.json"));
    expect(read).toMatchObject({ name: "de.json", contentType: "application/json; charset=utf-8" });
    expect(new TextDecoder().decode(read?.data)).toBe(h.text("site/_search/de.json"));
    for (const name of ["fr.json", "de", "de.json.gz", "../llms.txt", "DE.json", ""])
      expect(expectOk(await h.delivery.readSearchIndex(name)), name).toBeNull();
    const off = await h.restart({ config: { search: {} } });
    expect(expectOk(await off.delivery.readSearchIndex("de.json"))).toBeNull();
  });
});

describe("a write recorded by a process whose clock is ahead", () => {
  it("counts as ended once its time lies further ahead than a write may take, so one export settles the file", async () => {
    const h = await harness();
    await h.save({ slug: "offen", text: "Bleibt" });
    const later = async (ms: number): Promise<number> => {
      const id = "search-file:de.json";
      const row = expectOk(await h.db.findOne<{ id: string; value: string }>(STATE, { id }));
      const record = boundaryCast<SearchFileRecord>(JSON.parse(row?.value ?? "[]"), "json");
      expectOk(
        await h.db.updateOne(STATE, id, {
          value: JSON.stringify([
            { hash: "0".repeat(64), owners: "", write: "other", since: Date.now() + ms },
            ...record,
          ]),
        }),
      );
      let asked = 0;
      for (let pass = 0; pass < 4; pass++) {
        h.emitted.length = 0;
        expectOk(await h.delivery.resumeStale());
        if (!h.emitted.some((event) => event.name === SEARCH_STALE)) return asked;
        asked += 1;
        expectOk(await h.delivery.exportSearchIndex());
      }
      return asked;
    };
    expectOk(await h.delivery.exportIndexes());
    expectOk(await h.delivery.exportSearchIndex());
    expect(await later(HOUR)).toBe(1);
    expect(await later(60_000)).toBe(4);
  });
});

describe("a search index file another process writes late", () => {
  type Site = Awaited<ReturnType<typeof harness>>;

  async function recover(h: Site): Promise<string[]> {
    h.emitted.length = 0;
    expectOk(await h.delivery.resumeStale());
    const asked = h.emitted.map((event) => event.name);
    if (asked.includes(INDEXES_STALE)) expectOk(await h.delivery.exportIndexes());
    if (asked.includes(SEARCH_STALE)) expectOk(await h.delivery.exportSearchIndex());
    return asked;
  }

  const stored = (h: Site): string => ["de", "en"].map((locale) => h.everywhere(locale)).join("");

  interface Late {
    before?: Partial<Options>;
    after: (h: Site) => Promise<Options>;
    run: "exportIndexes" | "exportSearchIndex";
    meanwhile?: (h: Site, secret: string) => Promise<void>;
  }

  const secretPage = { slug: "intern", title: "Intern", text: SECRET };

  async function overlap(
    { before = {}, after, run, meanwhile }: Late,
    at: Interruption,
  ): Promise<{ newer: Site; writes: number }> {
    const db = createFakePersistence();
    const blobs = memoryBlobs();
    const process = processOn(db, blobs);
    const older = await harness({ db, blobs, through: process, ...before });
    const open = await older.save({ slug: "offen", text: "Bleibt" });
    await older.save({ slug: "open", title: "Open", text: "Stays", status: "published" }, "en", open);
    if (meanwhile === undefined) await older.save(secretPage);
    expectOk(await older.delivery.exportIndexes());
    expectOk(await older.delivery.exportSearchIndex());
    const newer = await older.restart({ through: undefined, ...(await after(older)) });
    for (const h of [older, newer]) h.advance(HOUR);
    expectOk(await newer.delivery.exportIndexes());
    expectOk(await newer.delivery.exportSearchIndex());
    expect(stored(newer)).not.toContain(SECRET);
    const secret = meanwhile === undefined ? "" : await newer.save(secretPage);
    process.interrupt(at);
    const writing = older.delivery[run]();
    if (at.holdBefore !== undefined) {
      await Promise.race([process.held, writing]);
      await meanwhile?.(newer, secret);
      expectOk(await newer.delivery.exportIndexes());
      expectOk(await newer.delivery.exportSearchIndex());
      expect(stored(newer)).not.toContain(SECRET);
    }
    process.resume();
    await Promise.race([process.died, writing]);
    return { newer, writes: process.writes() };
  }

  const cases: Array<[string, Late]> = [
    [
      "an option it does not have yet, with a full export",
      { after: async () => ({ config: { unlistedPaths: ["/intern"] } }), run: "exportSearchIndex" },
    ],
    [
      "an option it does not have yet, with an index export",
      { after: async () => ({ config: { unlistedPaths: ["/intern"] } }), run: "exportIndexes" },
    ],
    [
      "a page that was withdrawn meanwhile, with a full export",
      {
        after: async () => ({}),
        run: "exportSearchIndex",
        meanwhile: async (h, id) => {
          expectOk(await h.content.update("pages", id, { status: "draft" }, { locale: "de" }));
          expectOk(await h.delivery.unpublish("pages", id));
        },
      },
    ],
    [
      "the search that is turned off, with a full export",
      { after: async () => ({ config: { search: {} } }), run: "exportSearchIndex" },
    ],
    [
      "a locale that is no longer delivered, with a full export",
      {
        after: async (h) => {
          const content = await createContentDefault({ ...model, locales: ["en"], defaultLocale: "en" }, h.db);
          await createContentDefault(model, h.db);
          return { content };
        },
        run: "exportSearchIndex",
      },
    ],
  ];

  describe.each(cases)("%s", (_name, late) => {
    it(
      "is put right by the next recovery pass, whichever write came last and wherever the other process was closed",
      { timeout: 180_000 },
      async () => {
        const counted = await overlap(late, late.meanwhile === undefined ? {} : { holdBefore: 1 });
        expect(counted.writes).toBeGreaterThan(3);
        const left: string[] = [];
        for (let hold = 0; hold <= counted.writes; hold++) {
          for (let last = Math.max(1, hold); last <= counted.writes + 1; last++) {
            if (hold === 0 && late.meanwhile !== undefined) continue;
            const at: Interruption = {
              ...(hold === 0 ? {} : { holdBefore: hold }),
              ...(last > counted.writes ? {} : { dieAfter: last }),
            };
            const { newer } = await overlap(late, at);
            await recover(newer);
            if (stored(newer).includes(SECRET)) left.push(`${JSON.stringify(at)}: after one pass`);
            for (let pass = 0; pass < 2; pass++) {
              newer.advance(HOUR);
              await recover(newer);
            }
            newer.advance(HOUR);
            if (stored(newer).includes(SECRET)) left.push(`${JSON.stringify(at)}: later`);
            const asked = await recover(newer);
            if (asked.includes(SEARCH_STALE)) left.push(`${JSON.stringify(at)}: still asks for the export`);
          }
        }
        expect(left).toEqual([]);
      },
    );
  });
});
