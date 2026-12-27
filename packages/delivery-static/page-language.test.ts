import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, type Delivery } from "./impl.ts";
import { configSchema } from "./module.ts";

const page: ContentModel["types"][string] = {
  kind: "multi",
  fields: {
    slug: { type: "slug", required: true, localized: true },
    title: { type: "text", required: true, localized: true },
    status: { type: "enum", options: ["draft", "published"], localized: true },
    teaser: { type: "text", localized: true },
    body: { type: "richtext", localized: true },
    seo: { type: "json", localized: true },
    accent: { type: "text" },
  },
};

const model: ContentModel = { locales: ["de", "en"], defaultLocale: "de", types: { pages: page, posts: page } };

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

function memoryBlobs(): Blobstore & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    async put(key, data) {
      files.set(key, typeof data === "string" ? data : new TextDecoder().decode(data));
      return ok();
    },
    async get(key) {
      const file = files.get(key);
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
      return ok(
        [...files].filter(([key]) => key.startsWith(prefix)).map(([key, file]) => ({ key, size: file.length })),
      );
    },
  };
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const GERMAN = /Unser Büro|Neuigkeiten|Suchtitel|Suchtext/;

async function site(options: { fallback?: boolean } = {}) {
  const db = createFakePersistence();
  const content = await createContentDefault(model, db, () => Date.UTC(2026, 9, 1));
  const blobs = memoryBlobs();
  const rendered = new Map<string, Record<string, unknown>>();
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ path, document }) {
      rendered.set(path, document);
      const robots =
        isRecord(document.seo) && document.seo.noindex === true ? '<meta name="robots" content="noindex">' : "";
      return ok({
        kind: "rendered",
        data: `<html><head>${robots}</head><body><main><h1>${text(document.title)}</h1><p>${text(document.teaser)}</p>${text(document.body)}</main></body></html>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const config = configSchema.parse({
    types: { pages: {}, posts: {} },
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    llms: { full: true },
    search: { enabled: true },
    dependencies: { render: "events" },
    ...options,
  });
  const delivery = await createDeliveryStatic(config, {
    content,
    site: createSiteDefault(content),
    renderer,
    blobs,
    db,
    logger: silentLogger,
    events: { emit: async () => {}, on: () => () => {} },
  });
  instances.push(delivery);
  for (const type of ["pages", "posts"]) {
    const german = {
      slug: `${type}-buero`,
      title: "Büro",
      status: "published",
      teaser: "Neuigkeiten",
      body: "<p>Unser Büro</p>",
      accent: "green",
      seo: { title: "Suchtitel", description: "Suchtext", noindex: true },
    };
    const { id } = expectOk(await content.create(type, german, { locale: "de" }));
    expectOk(
      await content.update(
        type,
        id,
        { slug: `${type}-office`, title: "Office", status: "published" },
        { locale: "en" },
      ),
    );
    expectOk(await delivery.publish(type, id));
  }
  expectOk(await delivery.exportIndexes());
  expectOk(await delivery.exportLlmsFull());
  expectOk(await delivery.exportSearchIndex());
  return { files: blobs.files, rendered };
}

describe("a page in one language", () => {
  it.each(["pages", "posts"])(
    "is rendered with its own values and those all languages share, never with the default language's (%s)",
    async (type) => {
      const { files, rendered } = await site();
      expect(rendered.get(`/en/${type}-office`)).toMatchObject({
        title: "Office",
        teaser: null,
        body: null,
        seo: null,
        accent: "green",
      });
      const html = files.get(`en/${type}-office/index.html`);
      expect(html).toContain("<h1>Office</h1>");
      expect(html).not.toMatch(GERMAN);
      expect(html).not.toContain("noindex");
      expect(files.get(`${type}-buero/index.html`)).toContain("noindex");
    },
  );

  it("stands in the index files with its own texts, also where the default language is hidden from search engines", async () => {
    const { files } = await site();
    const listed = [...(files.get("sitemap.xml") ?? "").matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, address]) => address);
    expect(listed).toEqual(["https://example.org/en/pages-office", "https://example.org/en/posts-office"]);
    for (const name of ["llms.txt", "llms-full.txt", "_search/en.json"]) {
      expect(files.get(name), name).toContain("Office");
      expect(files.get(name), name).not.toMatch(GERMAN);
    }
  });

  it("takes them from the default language where the config asks for the fallback", async () => {
    const { files, rendered } = await site({ fallback: true });
    expect(rendered.get("/en/pages-office")).toMatchObject({
      title: "Office",
      teaser: "Neuigkeiten",
      _locales: { title: "en", teaser: "de" },
    });
    expect(files.get("en/pages-office/index.html")).toContain("noindex");
    expect(files.has("sitemap.xml")).toBe(false);
  });
});
