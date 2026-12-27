import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type {
  Content,
  ContentDocument,
  ContentError,
  ContentModel,
} from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { renderFailed } from "@michaelthielemann/kestrel-contracts/helpers/renderer";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createSiteDefault, createSitePaths, routesConfig } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, keyFor, STATE, STATUS, type Delivery, type StatusRow } from "./impl.ts";
import { statusIdOf } from "./keys.ts";
import { parseHtml } from "./html.ts";
import { buildLlmsFullTxt, type LlmsFullPage } from "./llms.ts";
import { markdownOf } from "./markdown.ts";
import { configSchema } from "./module.ts";

const GOLDEN = join(import.meta.dirname, "__fixtures__", "index-files");

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        seo: { type: "json", localized: true },
        body: { type: "richtext", localized: true },
        parent: { type: "ref", to: "pages" },
      },
    },
    posts: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        seo: { type: "json", localized: true },
        body: { type: "richtext", localized: true },
      },
    },
    events: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        visibility: { type: "enum", options: ["hidden", "public"], localized: true },
        seo: { type: "json", localized: true },
        body: { type: "richtext", localized: true },
      },
    },
    settings: {
      kind: "single",
      fields: {
        title: { type: "text", localized: true },
        description: { type: "text", localized: true },
        mounts: { type: "json" },
      },
    },
  },
};

const instances: Delivery[] = [];
const databases: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
  for (const database of databases.splice(0)) database.close();
});

function memoryBlobs(options: { readTurn?: boolean } = {}): Blobstore & {
  files: Map<string, string>;
  lastReadAt: () => number;
  putAt: Map<string, number>;
  bytesRead: () => number;
} {
  const files = new Map<string, string>();
  const putAt = new Map<string, number>();
  let lastReadAt = 0;
  let bytesRead = 0;
  return {
    files,
    putAt,
    lastReadAt: () => lastReadAt,
    bytesRead: () => bytesRead,
    async put(key, data) {
      putAt.set(key, performance.now());
      files.set(key, typeof data === "string" ? data : new TextDecoder().decode(data));
      return ok();
    },
    async get(key) {
      if (options.readTurn === true) await new Promise((resolve) => setImmediate(resolve));
      lastReadAt = performance.now();
      const file = files.get(key);
      bytesRead += file === undefined ? 0 : Buffer.byteLength(file);
      return ok(file === undefined ? null : new TextEncoder().encode(file));
    },
    async remove(key) {
      files.delete(key);
      return ok();
    },
    async move() {
      throw new Error("not used");
    },
    async list(prefix) {
      return ok([...files].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, size: v.length })));
    },
  };
}

const quietEvents: Events = { emit: async () => {}, on: () => () => {} };

const pageRenderer = (failing: ReadonlySet<string>): Renderer => ({
  formats: () => ["html"],
  async render(input) {
    if (failing.has(input.id)) return err(renderFailed("renderer unavailable"));
    const body = typeof input.document.body === "string" ? input.document.body : "";
    return ok({
      kind: "rendered",
      data: `<html><body><nav>Menü</nav><main><h1>${String(input.document.title)}</h1>${body}</main></body></html>`,
      contentType: "text/html",
      extension: "html",
    });
  },
});

function indexFiles(blobs: { files: Map<string, string> }): Record<string, string> {
  return Object.fromEntries(
    [...blobs.files].filter(([key]) => /^site\/[^/]+\.(txt|xml)$/.test(key)).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

async function routedSite(options: { fallback: boolean }) {
  const db = createFakePersistence();
  let clock = Date.UTC(2026, 9, 1, 8);
  const raw = await createContentDefault(model, db, () => (clock += 60_000));
  const paths = await createSitePaths(
    routesConfig({
      routes: {
        pages: { home: "home", liveWhen: { status: "published" }, parentField: "parent" },
        posts: { liveWhen: { status: "published" }, mount: true },
        events: { liveWhen: { visibility: "public" }, mount: true },
      },
      mounts: { type: "settings", field: "mounts" },
    }),
    { content: raw, db, events: quietEvents, logger: silentLogger },
  );
  const grouped = async (
    write: () => Promise<Result<ContentDocument, ContentError>>,
    index: (doc: ContentDocument, runId: string) => Promise<Result<unknown, ContentError>>,
  ): Promise<Result<ContentDocument, ContentError>> => {
    const runId = randomUUID();
    let answer: Result<ContentDocument, ContentError> = err(failure("TRANSIENT", "not written"));
    const outcome = await db.scope({ pipeline: "test", group: 1 }, async () => {
      answer = await write();
      if (isErr(answer)) return "rollback";
      const indexed = await index(answer.value, runId);
      return isErr(indexed) ? "rollback" : "commit";
    });
    expect(outcome).toEqual({ kind: "settled", verdict: "commit" });
    await paths.announce(runId);
    return answer;
  };
  const content: Content = {
    ...raw,
    create: (type, data, opts) =>
      grouped(
        () => raw.create(type, data, opts),
        (doc, runId) => paths.index(type, doc.id, runId, opts?.locale),
      ),
    update: (type, id, patch, opts) =>
      grouped(
        () => raw.update(type, id, patch, opts),
        (_doc, runId) => paths.index(type, id, runId, opts?.locale),
      ),
    set: (type, data, opts) =>
      grouped(
        () => raw.set(type, data, opts),
        (_doc, runId) => paths.indexMounts(runId),
      ),
  };
  const blobs = memoryBlobs();
  const failing = new Set<string>();
  const config = configSchema.parse({
    types: { pages: { home: "home" }, posts: {}, events: { statusField: "visibility", publishedValue: "public" } },
    prefix: "site/",
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    fallback: options.fallback,
    llms: { full: true, headings: { pages: "Seiten", posts: "Beiträge", events: "Termine" } },
    dependencies: { render: "events" },
  });
  const delivery = await createDeliveryStatic(config, {
    content,
    site: createSiteDefault(raw, paths),
    renderer: pageRenderer(failing),
    blobs,
    db,
    logger: silentLogger,
    events: quietEvents,
  });
  instances.push(delivery);

  const save = async (type: string, de: Record<string, unknown>, en?: Record<string, unknown>): Promise<string> => {
    const id = expectOk(await content.create(type, de, { locale: "de" })).id;
    if (en !== undefined) expectOk(await content.update(type, id, en, { locale: "en" }));
    expectOk(await delivery.publish(type, id));
    return id;
  };
  const saveUntitled = async (
    type: string,
    de: Record<string, unknown>,
    en: Record<string, unknown>,
  ): Promise<string> => {
    const id = expectOk(await content.create(type, de, { locale: "de" })).id;
    expectOk(await raw.update(type, id, en, { locale: "en" }));
    const plan = expectOk(await paths.planRebuild());
    const runId = randomUUID();
    expectOk(await paths.applyRebuild(plan, runId));
    await paths.announce(runId);
    expectOk(await delivery.publish(type, id));
    return id;
  };
  return { content, raw, delivery, failing, save, saveUntitled, files: () => indexFiles(blobs) };
}

async function seedRouted(s: Awaited<ReturnType<typeof routedSite>>): Promise<void> {
  await s.save(
    "pages",
    {
      slug: "home",
      title: "Start",
      status: "published",
      body: '<p>Willkommen auf der <a href="/kontakt">Startseite</a></p>',
    },
    { slug: "home", title: "Home", status: "published", body: "<p>Welcome</p>" },
  );
  await s.save(
    "pages",
    {
      slug: "kontakt",
      title: "Kontakt",
      status: "published",
      seo: { description: "So erreichen Sie uns" },
      body: "<p>Telefon und E-Mail</p>",
    },
    { slug: "contact", title: "Contact", status: "published" },
  );
  await s.save(
    "pages",
    { slug: "intern", title: "Intern", status: "published", seo: { noindex: true } },
    { slug: "internal", title: "Internal", status: "published" },
  );
  await s.save(
    "pages",
    {
      slug: "angebot",
      title: "Angebot",
      status: "published",
      seo: { title: "Unser Angebot", description: "Preise <und> Leistungen" },
    },
    { slug: "offer", title: "Offer", status: "published", seo: { description: "Prices" } },
  );
  await s.save(
    "pages",
    { slug: "leistungen", title: "Leistungen", status: "published", seo: { title: "Alle Leistungen" } },
    { slug: "services", title: "Services", status: "published" },
  );
  await s.saveUntitled(
    "pages",
    { slug: "preise", title: "Preise", status: "published" },
    { slug: "prices", status: "published" },
  );
  await s.saveUntitled("pages", { slug: "neu", title: "Neu", status: "draft" }, { slug: "new", status: "published" });
  await s.save(
    "pages",
    {
      slug: "nur-englisch",
      title: "Nur Englisch",
      status: "draft",
      seo: { description: "Noch ein Entwurf" },
      body: "<p>Entwurf</p>",
    },
    { slug: "english-only", title: "English only", status: "published" },
  );
  const about = await s.save(
    "pages",
    { slug: "ueber-uns", title: "Über uns", status: "published" },
    { slug: "about", title: "About", status: "published", seo: { noindex: false } },
  );
  await s.save(
    "pages",
    {
      slug: "team",
      title: "Team",
      status: "published",
      parent: about,
      body: "<h2>Wer wir sind</h2><p>Ein kleines Team</p>",
    },
    { slug: "team", title: "Our team", status: "draft" },
  );
  await s.save(
    "pages",
    { slug: "geschichte", title: "Geschichte", status: "published", parent: about },
    { slug: "history", title: "History", status: "published" },
  );
  const stale = await s.save("pages", { slug: "alt", title: "Alt", status: "published" });
  expectOk(await s.content.update("pages", stale, { status: "draft" }, { locale: "de" }));
  const removed = await s.save(
    "pages",
    { slug: "weg", title: "Weg", status: "published" },
    { slug: "gone", title: "Gone", status: "published" },
  );
  expectOk(await s.raw.remove("pages", removed));
  const broken = await s.save(
    "pages",
    { slug: "kaputt", title: "Kaputt", status: "published" },
    { slug: "broken", title: "Broken", status: "published" },
  );
  s.failing.add(broken);
  expectOk(await s.delivery.publish("pages", broken));
  const blog = await s.save(
    "pages",
    { slug: "blog", title: "Blog", status: "published" },
    { slug: "news", title: "News", status: "published" },
  );
  const calendar = await s.save(
    "pages",
    { slug: "termine", title: "Termine", status: "published" },
    { slug: "events", title: "Events", status: "published" },
  );
  expectOk(
    await s.content.set(
      "settings",
      {
        title: "Beispiel & Partner",
        description: "Alles über das Beispiel",
        mounts: { posts: blog, events: calendar },
      },
      { locale: "de" },
    ),
  );
  await s.save(
    "posts",
    {
      slug: "hallo",
      title: "Hallo Welt",
      status: "published",
      seo: { description: "Ein erster Beitrag" },
      body: "<p>Der erste Beitrag</p>",
    },
    { slug: "hello", title: "Hello world", status: "published" },
  );
  await s.save("posts", { slug: "nur-deutsch", title: "Nur Deutsch", status: "published" });
  await s.save(
    "posts",
    { slug: "geplant", title: "Geplant", status: "draft" },
    { slug: "planned", title: "Planned", status: "draft" },
  );
  await s.save(
    "events",
    { slug: "sommerfest", title: "Sommerfest", visibility: "public", seo: { description: "Im Garten" } },
    { slug: "summer-party", title: "Summer party", visibility: "hidden" },
  );
  await s.save(
    "events",
    { slug: "herbstmarkt", title: "Herbstmarkt", visibility: "hidden", seo: { description: "Noch nicht öffentlich" } },
    { slug: "autumn-fair", title: "Autumn fair", visibility: "public" },
  );
  await s.save(
    "events",
    { slug: "winterkonzert", title: "Winterkonzert", visibility: "public" },
    { slug: "winter-concert", title: "Winter concert", visibility: "public" },
  );
}

function golden(variant: string): Record<string, string> {
  const dir = join(GOLDEN, variant);
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [`site/${name}`, readFileSync(join(dir, name), "utf8")]),
  );
}

describe("index files of a multi-locale site", () => {
  for (const [variant, fallback] of [
    ["fallback", true],
    ["no-fallback", false],
  ] as const) {
    it(`writes the same sitemap.xml, robots.txt, llms.txt and llms-full.txt for pages, subpages, posts and a collection with its own status field, ${fallback ? "filling empty fields from the default locale only where it is published" : "without filling empty fields"}`, async () => {
      const s = await routedSite({ fallback });
      await seedRouted(s);
      expect(expectOk(await s.delivery.exportIndexes()).entries).toBe(fallback ? 30 : 31);
      expect(expectOk(await s.delivery.exportLlmsFull()).entries).toBe(fallback ? 30 : 31);
      expect(s.files()).toEqual(golden(variant));
    });
  }
});

const plainModel: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: { type: "text", required: true },
        status: { type: "enum", options: ["draft", "published"] },
        seo: { type: "json" },
      },
    },
  },
};

describe("index files of a site without locales", () => {
  it("lists the published pages that are not noindex and skips drafts, rows behind a later draft save and deleted documents", async () => {
    const db = createFakePersistence();
    let clock = Date.UTC(2026, 9, 1, 8);
    const content = await createContentDefault(plainModel, db, () => (clock += 60_000));
    const blobs = memoryBlobs();
    const config = configSchema.parse({
      types: { pages: { home: "home" } },
      prefix: "site/",
      siteUrl: "https://example.org",
      robots: { policy: "allow" },
      dependencies: { render: "events" },
    });
    const delivery = await createDeliveryStatic(config, {
      content,
      site: createSiteDefault(content),
      renderer: pageRenderer(new Set()),
      blobs,
      db,
      logger: silentLogger,
      events: quietEvents,
    });
    instances.push(delivery);
    const save = async (fields: Record<string, unknown>): Promise<string> => {
      const id = expectOk(await content.create("pages", fields)).id;
      expectOk(await delivery.publish("pages", id));
      return id;
    };
    await save({ slug: "home", title: "Start", status: "published" });
    await save({
      slug: "kontakt",
      title: "Kontakt",
      status: "published",
      seo: { title: "Schreiben Sie uns", description: "Adresse & Anfahrt" },
    });
    await save({ slug: "intern", title: "Intern", status: "published", seo: { noindex: true } });
    await save({ slug: "entwurf", title: "Entwurf", status: "draft" });
    const stale = await save({ slug: "alt", title: "Alt", status: "published" });
    expectOk(await content.update("pages", stale, { status: "draft" }));
    const removed = await save({ slug: "weg", title: "Weg", status: "published" });
    expectOk(await content.remove("pages", removed));
    expect(expectOk(await delivery.exportIndexes())).toEqual({ entries: 2 });
    expect(indexFiles(blobs)).toEqual({
      "site/llms.txt":
        "# example.org\n\n## pages\n\n- [Start](https://example.org/)\n- [Schreiben Sie uns](https://example.org/kontakt): Adresse & Anfahrt\n",
      "site/robots.txt": "User-agent: *\nAllow: /\n\nSitemap: https://example.org/sitemap.xml\n",
      "site/sitemap.xml": [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
        "  <url>",
        "    <loc>https://example.org/</loc>",
        "    <lastmod>2026-10-01T08:01:00.000Z</lastmod>",
        "  </url>",
        "  <url>",
        "    <loc>https://example.org/kontakt</loc>",
        "    <lastmod>2026-10-01T08:02:00.000Z</lastmod>",
        "  </url>",
        "</urlset>",
        "",
      ].join("\n"),
    });
  });
});

const singleModel: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        seo: { type: "json", localized: true },
      },
    },
    imprint: {
      kind: "single",
      fields: {
        slug: { type: "slug", localized: true },
        title: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        seo: { type: "json", localized: true },
      },
    },
  },
};

describe("index files with a delivered single type", () => {
  it("lists each published locale of the single document next to the pages, each with its own texts", async () => {
    const db = createFakePersistence();
    let clock = Date.UTC(2026, 9, 1, 8);
    const content = await createContentDefault(singleModel, db, () => (clock += 60_000));
    const blobs = memoryBlobs();
    const config = configSchema.parse({
      types: { pages: { home: "home" }, imprint: {} },
      prefix: "site/",
      siteUrl: "https://example.org",
      robots: { policy: "allow" },
      dependencies: { render: "events" },
    });
    const delivery = await createDeliveryStatic(config, {
      content,
      site: createSiteDefault(content),
      renderer: pageRenderer(new Set()),
      blobs,
      db,
      logger: silentLogger,
      events: quietEvents,
    });
    instances.push(delivery);
    const home = expectOk(
      await content.create("pages", { slug: "home", title: "Start", status: "published" }, { locale: "de" }),
    ).id;
    expectOk(
      await content.update("pages", home, { slug: "home", title: "Home", status: "published" }, { locale: "en" }),
    );
    expectOk(await delivery.publish("pages", home));
    const imprint = expectOk(
      await content.set(
        "imprint",
        { slug: "impressum", title: "Impressum", status: "published", seo: { description: "Angaben zum Anbieter" } },
        { locale: "de" },
      ),
    ).id;
    expectOk(
      await content.set("imprint", { slug: "imprint", title: "Imprint", status: "published" }, { locale: "en" }),
    );
    expectOk(await delivery.publish("imprint", imprint));
    expect(expectOk(await delivery.exportIndexes())).toEqual({ entries: 4 });
    expect(indexFiles(blobs)).toEqual({
      "site/llms.txt":
        "# example.org\n\n## pages\n\n- [Start](https://example.org/)\n- [Home](https://example.org/en)\n\n## imprint\n\n- [Imprint](https://example.org/en/imprint)\n- [Impressum](https://example.org/impressum): Angaben zum Anbieter\n",
      "site/robots.txt": "User-agent: *\nAllow: /\n\nSitemap: https://example.org/sitemap.xml\n",
      "site/sitemap.xml": [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
        "  <url>",
        "    <loc>https://example.org/</loc>",
        "    <lastmod>2026-10-01T08:02:00.000Z</lastmod>",
        '    <xhtml:link rel="alternate" hreflang="de" href="https://example.org/"/>',
        '    <xhtml:link rel="alternate" hreflang="en" href="https://example.org/en"/>',
        '    <xhtml:link rel="alternate" hreflang="x-default" href="https://example.org/"/>',
        "  </url>",
        "  <url>",
        "    <loc>https://example.org/en</loc>",
        "    <lastmod>2026-10-01T08:02:00.000Z</lastmod>",
        '    <xhtml:link rel="alternate" hreflang="de" href="https://example.org/"/>',
        '    <xhtml:link rel="alternate" hreflang="en" href="https://example.org/en"/>',
        '    <xhtml:link rel="alternate" hreflang="x-default" href="https://example.org/"/>',
        "  </url>",
        "  <url>",
        "    <loc>https://example.org/en/imprint</loc>",
        "    <lastmod>2026-10-01T08:04:00.000Z</lastmod>",
        '    <xhtml:link rel="alternate" hreflang="de" href="https://example.org/impressum"/>',
        '    <xhtml:link rel="alternate" hreflang="en" href="https://example.org/en/imprint"/>',
        '    <xhtml:link rel="alternate" hreflang="x-default" href="https://example.org/impressum"/>',
        "  </url>",
        "  <url>",
        "    <loc>https://example.org/impressum</loc>",
        "    <lastmod>2026-10-01T08:04:00.000Z</lastmod>",
        '    <xhtml:link rel="alternate" hreflang="de" href="https://example.org/impressum"/>',
        '    <xhtml:link rel="alternate" hreflang="en" href="https://example.org/en/imprint"/>',
        '    <xhtml:link rel="alternate" hreflang="x-default" href="https://example.org/impressum"/>',
        "  </url>",
        "</urlset>",
        "",
      ].join("\n"),
    });
  });
});

describe("a single type removed and stored again", () => {
  it("delivers the recreated document under the same id, and no tombstone of the removed one hides it", async () => {
    const db = createFakePersistence();
    let clock = Date.UTC(2026, 9, 1, 8);
    const now = () => clock;
    const content = await createContentDefault(singleModel, db, () => (clock += 60_000));
    const blobs = memoryBlobs();
    const config = configSchema.parse({
      types: { pages: { home: "home" }, imprint: {} },
      prefix: "site/",
      siteUrl: "https://example.org",
      dependencies: { render: "events" },
    });
    const delivery = await createDeliveryStatic(
      config,
      {
        content,
        site: createSiteDefault(content),
        renderer: pageRenderer(new Set()),
        blobs,
        db,
        logger: silentLogger,
        events: quietEvents,
      },
      now,
    );
    instances.push(delivery);
    const html = (): string | null => blobs.files.get(keyFor("site/", "/impressum", "html")) ?? null;
    const first = expectOk(
      await content.set("imprint", { slug: "impressum", title: "Impressum", status: "published" }, { locale: "de" }),
    ).id;
    expectOk(await delivery.publish("imprint", first));
    expect(html()).toContain("Impressum");

    expectOk(await content.remove("imprint", first));
    expectOk(await delivery.unpublish("imprint", first));
    expect(html()).toBeNull();
    const tombstones = expectOk(await db.findMany<StatusRow>(STATUS, { type: "imprint", docId: first })).items;
    expect(tombstones.length).toBeGreaterThan(0);
    expect(tombstones.every((row) => row.state === "deleted")).toBe(true);

    const again = expectOk(
      await content.set(
        "imprint",
        { slug: "impressum", title: "Impressum neu", status: "published" },
        { locale: "de" },
      ),
    ).id;
    expect(again).toBe(first);
    expect(expectOk(await delivery.publish("imprint", again)).map((status) => status.state)).toEqual(["live"]);
    expect(html()).toContain("Impressum neu");

    clock += 3_600_000;
    expectOk(await delivery.resumeStale());
    expect(html()).toContain("Impressum neu");
    expect(
      expectOk(await delivery.status("imprint", again)).map((status) => ({
        locale: status.locale,
        state: status.state,
      })),
    ).toEqual([{ locale: "de", state: "live" }]);
  });
});

const largeModel: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        seo: { type: "json", localized: true },
        body: { type: "richtext", localized: true },
      },
    },
    news: { kind: "multi", fields: { page: { type: "ref", to: "pages" } } },
  },
};

function rowsOf(result: unknown): number {
  if (typeof result !== "object" || result === null || !("ok" in result) || result.ok !== true || !("value" in result))
    return 0;
  const { value } = result;
  if (Array.isArray(value)) return value.length;
  return typeof value === "object" && value !== null && "items" in value && Array.isArray(value.items)
    ? value.items.length
    : 0;
}

function counted(db: Persistence): { db: Persistence; calls: () => number; rows: () => number } {
  let calls = 0;
  let rows = 0;
  const handler: ProxyHandler<Persistence> = {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        calls += 1;
        const result: unknown = Reflect.apply(value, target, args);
        if (!(result instanceof Promise)) return result;
        return result.then((resolved: unknown) => {
          rows += rowsOf(resolved);
          return resolved;
        });
      };
    },
  };
  return { db: new Proxy(db, handler), calls: () => calls, rows: () => rows };
}

async function largeSite(pages: number, options: { main?: string; lastWaits?: boolean; news?: boolean } = {}) {
  const sqlite = createPersistenceSqlite({ file: ":memory:" });
  databases.push(sqlite);
  const { db, calls, rows: rowCount } = counted(sqlite);
  const content = await createContentDefault(largeModel, db);
  const blobs = memoryBlobs({ readTurn: options.main !== undefined });
  const config = configSchema.parse({
    types: { pages: { home: "home" } },
    prefix: "site/",
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    ...(options.main === undefined ? {} : { llms: { full: true } }),
    ...(options.news === true ? { data: { collections: { news: { liveWhen: {}, fields: ["page"] } } } } : {}),
    dependencies: { render: "events" },
  });
  const delivery = await createDeliveryStatic(config, {
    content,
    site: createSiteDefault(content),
    renderer: pageRenderer(new Set()),
    blobs,
    db,
    logger: silentLogger,
    events: quietEvents,
  });
  instances.push(delivery);
  const body = `<p>${"Ein Absatz mit etwas Text, damit jede Seite ein wenig wiegt. ".repeat(20)}</p>`;
  const rows: StatusRow[] = [];
  let published = 0;
  const row = (docId: string, locale: string, path: string): StatusRow => ({
    id: statusIdOf("pages", docId, locale),
    type: "pages",
    docId,
    locale,
    state: "live",
    path,
    writtenKeys: null,
    error: null,
    publishedAt: 1,
    updatedAt: 1,
    version: 0,
    depSet: null,
    depCount: null,
    staleAt: null,
    staleToken: null,
    staleRetryAt: null,
    staleAttempts: 0,
    staleError: null,
    claimedBy: null,
    claimedAt: null,
  });
  for (let i = 0; i < pages; i++) {
    const de = i % 7 === 0 ? "draft" : "published";
    const en = i % 10 === 0 ? "draft" : "published";
    published += [de, en].filter((status) => status === "published").length;
    const id = expectOk(
      await content.create(
        "pages",
        { slug: `seite-${i}`, title: `Seite ${i}`, status: de, seo: { description: `Beschreibung ${i}` }, body },
        { locale: "de" },
      ),
    ).id;
    expectOk(
      await content.update("pages", id, { slug: `page-${i}`, title: `Page ${i}`, status: en, body }, { locale: "en" }),
    );
    if (options.news === true) expectOk(await content.create("news", { page: id }));
    rows.push(row(id, "de", `/seite-${i}`), row(id, "en", `/en/page-${i}`));
  }
  expectOk(await db.createMany<StatusRow>(STATUS, options.lastWaits === true ? rows.slice(0, -1) : rows));
  if (options.main !== undefined || options.lastWaits === true)
    for (const { path } of rows)
      blobs.files.set(
        keyFor("site/", path ?? "/", "html"),
        `<html><body><nav>Menü</nav><main>${options.main ?? body}</main></body></html>`,
      );
  return { delivery, db, blobs, calls, rows: rowCount, candidates: rows.length, published };
}

function largeSiteLlmsFull(pages: number, main: string): string {
  const body = markdownOf(parseHtml(main), { siteUrl: "https://example.org", headingOffset: 3 }) ?? "";
  const listed: LlmsFullPage[] = [];
  for (let i = 0; i < pages; i++) {
    if (i % 7 !== 0)
      listed.push({
        title: `Seite ${i}`,
        url: `https://example.org/seite-${i}`,
        description: `Beschreibung ${i}`,
        body,
      });
    if (i % 10 !== 0) listed.push({ title: `Page ${i}`, url: `https://example.org/en/page-${i}`, body });
  }
  listed.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  return buildLlmsFullTxt({ siteName: "example.org", sections: [{ heading: "pages", pages: listed }] });
}

function watchTurns(bytesRead: () => number): { stop(): Array<{ at: number; read: number }> } {
  const turns: Array<{ at: number; read: number }> = [];
  let running = true;
  const tick = (): void => {
    turns.push({ at: performance.now(), read: bytesRead() });
    if (running) setImmediate(tick);
  };
  tick();
  return {
    stop() {
      running = false;
      tick();
      return turns;
    },
  };
}

describe("index exports over a large site", () => {
  it("reads the documents of one export in batches, with far fewer persistence calls than candidates", async () => {
    const s = await largeSite(1000);
    const before = s.calls();
    expect(expectOk(await s.delivery.exportIndexes())).toEqual({ entries: s.published });
    const calls = s.calls() - before;
    expect(calls).toBeLessThanOrEqual(s.candidates / 20);
  }, 60_000);

  it.each<[string, { lastWaits?: boolean }]>([
    ["it reads a few thousand pages", {}],
    ["it looks for the one page of a few thousand that waits for its first render", { lastWaits: true }],
  ])(
    "gives the event loop a turn after every few persistence calls while %s",
    async (_what, options) => {
      const s = await largeSite(3000, options);
      const turns: Array<{ calls: number; rows: number }> = [];
      let running = true;
      const tick = (): void => {
        turns.push({ calls: s.calls(), rows: s.rows() });
        if (running) setImmediate(tick);
      };
      tick();
      expect(expectOk(await s.delivery.exportIndexes())).toMatchObject({ entries: s.published });
      running = false;
      tick();
      const between = turns.slice(1).map((turn, i) => ({
        calls: turn.calls - (turns[i]?.calls ?? turn.calls),
        rows: turn.rows - (turns[i]?.rows ?? turn.rows),
      }));
      expect(turns.length).toBeGreaterThan(s.candidates / 100);
      expect(Math.max(...between.map((b) => b.calls))).toBeLessThanOrEqual(10);
      expect(Math.max(...between.map((b) => b.rows))).toBeLessThanOrEqual(600);
    },
    60_000,
  );

  it("reads the addresses of the rendered pages once for each file whose entries refer to many pages, while one page waits", async () => {
    const s = await largeSite(1100, { lastWaits: true, news: true });
    const reads = vi.spyOn(s.db, "findMany");
    expect(expectOk(await s.delivery.exportData())).toEqual({ entries: 2 * 1100 });
    let addresses = 0;
    for (const [index, [collection, filter]] of reads.mock.calls.entries())
      if (collection === STATUS && !("type" in filter)) addresses += rowsOf(await reads.mock.results[index]?.value);
    const seenAndFiles = 1 + 2;
    expect(addresses).toBe(seenAndFiles * (s.candidates - 1));
  }, 60_000);

  it("gives the event loop a turn for every few hundred kilobytes while it assembles a large llms-full.txt, and writes the same file", async () => {
    const main = `<h2>Abschnitt</h2><p>${"Ein Absatz mit etwas Text, damit jede Seite ein wenig wiegt. ".repeat(400)}</p>`;
    const s = await largeSite(600, { main });
    const watch = watchTurns(s.blobs.bytesRead);
    const exported = await s.delivery.exportLlmsFull();
    const turns = watch.stop();
    expect(expectOk(exported)).toEqual({ entries: s.published });
    const file = s.blobs.files.get("site/llms-full.txt") ?? "";
    const bytes = Buffer.byteLength(file);
    expect(bytes).toBeGreaterThan(16 * 2 ** 20);
    const expected = largeSiteLlmsFull(600, main);
    expect(file.length).toBe(expected.length);
    expect(file === expected).toBe(true);
    const owned = expectOk(await s.db.findOne<{ id: string; value: string }>(STATE, { id: "llmsFull" }));
    expect(JSON.parse(owned?.value ?? "null")).toEqual([
      { hash: createHash("sha256").update(file).digest("hex"), owners: "", write: expect.any(String) as unknown },
    ]);
    const writtenAt = s.blobs.putAt.get("site/llms-full.txt") ?? 0;
    const assembling = turns.filter(({ at }) => at > s.blobs.lastReadAt() && at < writtenAt);
    const readPerTurn = turns.slice(1).map((turn, i) => turn.read - (turns[i]?.read ?? turn.read));
    expect(Math.max(...readPerTurn)).toBeLessThanOrEqual(2 * Buffer.byteLength(main));
    expect(assembling.length).toBeGreaterThanOrEqual(Math.floor(bytes / 2 ** 20));
  }, 60_000);
});
