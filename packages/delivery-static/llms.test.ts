import { describe, it, expect } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, type Config } from "./impl.ts";
import { configSchema } from "./module.ts";
import { parseHtml } from "./html.ts";
import { buildLlmsFullTxt, buildLlmsTxt } from "./llms.ts";
import { absolutize, markdownOf, type MarkdownOptions } from "./markdown.ts";

const htmlToMarkdown = (html: string, options?: MarkdownOptions) => markdownOf(parseHtml(html), options);

describe("llms builders (pure)", () => {
  it("writes llms.txt with header, blockquote and one section per type", () => {
    const out = buildLlmsTxt({
      siteName: "Example\nSite",
      siteDescription: "# A demo\nsite",
      sections: [
        {
          heading: "pages",
          entries: [
            { title: "Kontakt [DE]", url: "https://example.org/kontakt", description: "Adresse\nund Zeiten" },
            { title: "Home", url: "https://example.org/" },
          ],
        },
        { heading: "empty", entries: [] },
      ],
    });
    expect(out).toBe(
      [
        "# Example Site",
        "",
        "> \\# A demo site",
        "",
        "## pages",
        "",
        "- [Kontakt \\[DE\\]](https://example.org/kontakt): Adresse und Zeiten",
        "- [Home](https://example.org/)",
        "",
      ].join("\n"),
    );
  });

  it("writes llms-full.txt with Source lines and bodies", () => {
    const out = buildLlmsFullTxt({
      siteName: "Site",
      sections: [
        {
          heading: "pages",
          pages: [
            { title: "Home", url: "/", description: "- lead", body: "#### Intro\n\nText" },
            { title: "Empty", url: "/e", body: "" },
          ],
        },
      ],
    });
    expect(out).toBe(
      "# Site\n\n## pages\n\n### Home\n\nSource: /\n\n\\- lead\n\n#### Intro\n\nText\n\n### Empty\n\nSource: /e\n",
    );
  });

  it("absolutizes root-relative URLs only", () => {
    expect(absolutize("/kontakt", "https://example.org")).toBe("https://example.org/kontakt");
    expect(absolutize("/kontakt", undefined)).toBe("/kontakt");
    expect(absolutize("//cdn.example.org/x.js", "https://example.org")).toBe("//cdn.example.org/x.js");
    expect(absolutize("https://other.org/", "https://example.org")).toBe("https://other.org/");
    expect(absolutize("#top", "https://example.org")).toBeNull();
    expect(absolutize("javascript:alert(1)", "https://example.org")).toBeNull();
    expect(absolutize(null, "https://example.org")).toBeNull();
  });

  it("converts HTML to Markdown with heading offset, absolute links and stripped chrome", () => {
    const html =
      '<h1>Titel</h1><script>x()</script><p>Hallo <a href="/kontakt">Kontakt</a> und <a href="#top">oben</a></p><img src="/media/a.jpg" alt="Bild"><ul><li>eins</li><li>zwei</li></ul><h6>Tief</h6><button>Klick</button>';
    expect(htmlToMarkdown(html, { siteUrl: "https://example.org", headingOffset: 3 })).toBe(
      "#### Titel\n\nHallo [Kontakt](https://example.org/kontakt) und oben\n\n![Bild](https://example.org/media/a.jpg)\n\n-   eins\n-   zwei\n\n###### Tief",
    );
  });

  it("converts what nests as people write it, also in a long page", () => {
    const list = `${"<ul><li>a".repeat(12)}${"</li></ul>".repeat(12)}`;
    const page = `${"<div>".repeat(25)}${`<p>${"word ".repeat(60)}<a href="/x">link</a></p>${list}`.repeat(1500)}${"</div>".repeat(25)}`;
    expect(page.length).toBeGreaterThan(750_000);
    expect(htmlToMarkdown(page)?.match(/link/g)).toHaveLength(1500);
    expect(htmlToMarkdown(`${"<div>".repeat(500)}<p>deep</p>`)).toBe("deep");
  });
});

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", localized: true, required: true },
        title: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        seo: { type: "json", localized: true },
      },
    },
    settings: {
      kind: "single",
      fields: { title: { type: "text", localized: true }, description: { type: "text", localized: true } },
    },
  },
};

function fakeContent() {
  const rows = new Map<string, Record<string, unknown>>();
  const fields: Record<string, string[]> = {
    pages: ["slug", "title", "status", "seo"],
    settings: ["title", "description"],
  };
  const resolve = (type: string, row: Record<string, unknown>, locale: string, fallback: boolean): ContentDocument => {
    const pick = (f: string) => row[`${f}__${locale}`] ?? (fallback ? row[`${f}__de`] : undefined) ?? null;
    return {
      id: boundaryCast<string>(row.id, "host"),
      createdAt: 1,
      updatedAt: 1,
      ...Object.fromEntries((fields[type] ?? []).map((f) => [f, pick(f)])),
    };
  };
  const content: Content = {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    async get(type, id, o) {
      const r = rows.get(id ?? type);
      return ok(r ? resolve(type, r, o?.locale ?? "de", o?.fallback ?? false) : null);
    },
    async list(type, filter = {}, o = {}) {
      const all = [...rows.values()]
        .filter((r) => r.type === type)
        .map((r) => resolve(type, r, o.locale ?? "de", false))
        .filter((d) => matchesFilter(d, filter));
      return ok({ items: all.slice(o.offset ?? 0, (o.offset ?? 0) + (o.limit ?? all.length)), total: all.length });
    },
    create: () => Promise.reject(new Error("n/a")),
    set: () => Promise.reject(new Error("n/a")),
    update: () => Promise.reject(new Error("n/a")),
    remove: () => Promise.reject(new Error("n/a")),
    removeTranslation: () => Promise.reject(new Error("n/a")),
  };
  const put = (type: string, id: string, values: Record<string, unknown>) =>
    rows.set(id, { ...(rows.get(id) ?? { id, type }), ...values });
  return { content, put };
}

const site: Site = {
  resolve: () => Promise.reject(new Error("n/a")),
  pathOf(_t, doc, o = {}) {
    const slug = doc.slug;
    if (typeof slug !== "string" || slug === "") return null;
    const prefixed = o.locale !== undefined && o.locale !== model.defaultLocale;
    return `/${[...(prefixed ? [o.locale] : []), ...(slug === (o.rules?.home ?? "home") ? [] : [slug])].join("/")}`;
  },
  resolveLinks: async (_t, doc) => ok(doc),
};

function fakeBlobs(): Blobstore & { text(key: string): string | undefined } {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    text: (key) => {
      const b = blobs.get(key);
      return b ? new TextDecoder().decode(b.data) : undefined;
    },
    async put(k, data, options) {
      blobs.set(k, { data, contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(k) {
      return ok(blobs.get(k)?.data ?? null);
    },
    async remove(k) {
      blobs.delete(k);
      return ok();
    },
    async move() {
      throw new Error("n/a");
    },
    async list(p) {
      return ok([...blobs].filter(([k]) => k.startsWith(p)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
}

const renderer: Renderer = {
  formats: () => ["html"],
  async render(input) {
    return ok({
      kind: "rendered",
      data: `<html><body><nav>Menu</nav><main><h1>${String(input.document.title)}</h1><p>Body of <a href="/kontakt">${input.path}</a></p></main></body></html>`,
      contentType: "text/html",
      extension: "html",
    });
  },
};

function fakeLogger(): Logger & { errors: string[]; infos: string[] } {
  const errors: string[] = [];
  const infos: string[] = [];
  return {
    errors,
    infos,
    step() {},
    info(m) {
      infos.push(m);
    },
    error(m) {
      errors.push(m);
    },
  };
}

const base: Config = configSchema.parse({
  types: { pages: {} },
  prefix: "site/",
  sitemap: false,
  robots: { policy: "allow" },
});
const llms = {
  full: false,
  settings: { type: "settings", titleField: "title", descriptionField: "description" },
  titleField: "title",
  seoField: "seo",
  headings: {},
};

async function setup(config: Config) {
  const { content, put } = fakeContent();
  const blobs = fakeBlobs();
  const logger = fakeLogger();
  const db = createFakePersistence();
  const delivery = await createDeliveryStatic(config, { content, site, renderer, blobs, db, logger }, () => 42);
  put("settings", "settings", { title__de: "Example Site", description__de: "A demo site" });
  put("pages", "p1", {
    slug__de: "home",
    slug__en: "home",
    title__de: "Start",
    title__en: "Home",
    status__de: "published",
    status__en: "published",
    seo__de: { description: "Die Startseite" },
  });
  put("pages", "p2", {
    slug__de: "kontakt",
    slug__en: "contact",
    title__de: "Kontakt",
    title__en: "Contact",
    status__de: "published",
    status__en: "published",
    seo__en: { title: "Contact us" },
  });
  put("pages", "p3", { slug__de: "intern", title__de: "Intern", status__de: "published", seo__de: { noindex: true } });
  put("pages", "p4", { slug__de: "entwurf", title__de: "Entwurf", status__de: "draft" });
  for (const id of ["p1", "p2", "p3", "p4"]) expectOk(await delivery.publish("pages", id));
  return { delivery, blobs, logger, put, db };
}

describe("delivery/static llms export", () => {
  it("validates the llms config against model and formats", async () => {
    const { content } = fakeContent();
    const deps = { content, site, renderer, blobs: fakeBlobs(), db: createFakePersistence(), logger: fakeLogger() };
    await expect(
      createDeliveryStatic({ ...base, llms: { ...llms, settings: { ...llms.settings, type: "nope" } } }, deps),
    ).resolves.toBeDefined();
    await expect(
      createDeliveryStatic({ ...base, llms: { ...llms, settings: { ...llms.settings, type: "pages" } } }, deps),
    ).rejects.toThrow(/single type/);
    await expect(
      createDeliveryStatic({ ...base, llms: { ...llms, settings: { ...llms.settings, titleField: "name" } } }, deps),
    ).rejects.toThrow(/does not exist/);
    await expect(
      createDeliveryStatic(
        { ...base, formats: ["pdf"], llms: { ...llms, full: true } },
        { ...deps, renderer: { formats: () => ["pdf"], render: (input) => renderer.render(input) } },
      ),
    ).rejects.toThrow(/needs "html"/);
  });

  it("is enabled by default with paths only and no full file", () => {
    expect(configSchema.parse({ types: {} }).llms).toEqual({
      full: false,
      settings: { type: "settings", titleField: "title", descriptionField: "description" },
      titleField: "title",
      seoField: "seo",
      headings: {},
    });
  });

  it("falls back to the host or 'Website' when the model has no settings type", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const delivery = await createDeliveryStatic(
      { ...base, siteUrl: "https://example.org", llms: { ...llms, settings: { ...llms.settings, type: "nope" } } },
      { content, site, renderer, blobs, db: createFakePersistence(), logger: fakeLogger() },
    );
    put("pages", "p1", { slug__de: "home", title__de: "Start", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expectOk(await delivery.exportIndexes());
    expect(blobs.text("site/llms.txt")).toBe("# example.org\n\n## pages\n\n- [Start](https://example.org/)\n");
  });

  it("writes llms.txt from live locales, skipping noindex and drafts, with absolute URLs", async () => {
    const { delivery, blobs } = await setup({
      ...base,
      siteUrl: "https://example.org/",
      llms: { ...llms, headings: { pages: "Seiten" } },
    });
    expect(expectOk(await delivery.exportIndexes())).toEqual({ entries: 4 });
    expect(blobs.text("site/llms.txt")).toBe(
      [
        "# Example Site",
        "",
        "> A demo site",
        "",
        "## Seiten",
        "",
        "- [Start](https://example.org/): Die Startseite",
        "- [Home](https://example.org/en)",
        "- [Contact us](https://example.org/en/contact)",
        "- [Kontakt](https://example.org/kontakt)",
        "",
      ].join("\n"),
    );
    expect(blobs.text("site/llms-full.txt")).toBeUndefined();
  });

  it("never fills a page's title or description from a default locale that is only a draft", async () => {
    const { delivery, blobs, put } = await setup({ ...base, fallback: true, siteUrl: "https://example.org", llms });
    put("pages", "p5", {
      slug__de: "versteckt",
      title__de: "Versteckt",
      status__de: "draft",
      seo__de: { title: "DE SEO", description: "DE Beschreibung" },
    });
    put("pages", "p5", { slug__en: "hidden", title__en: "Hidden", status__en: "published" });
    expectOk(await delivery.publish("pages", "p5"));
    expectOk(await delivery.exportIndexes());
    const txt = blobs.text("site/llms.txt")!;
    expect(txt).toContain("[Hidden](https://example.org/en/hidden)");
    expect(txt).not.toContain("DE SEO");
    expect(txt).not.toContain("DE Beschreibung");
  });

  it("re-checks the source locale itself instead of trusting a stale live status row", async () => {
    const { delivery, blobs, put } = await setup({ ...base, siteUrl: "https://example.org", llms });
    put("pages", "p1", { title__en: "EN DRAFT SECRET", status__en: "draft" });
    expectOk(await delivery.exportIndexes());
    const txt = blobs.text("site/llms.txt")!;
    expect(txt).not.toContain("EN DRAFT SECRET");
  });

  it("emits paths without siteUrl and falls back to the type name and 'Website'", async () => {
    const { delivery, blobs, put } = await setup({ ...base, llms });
    put("settings", "settings", { title__de: "", description__de: "" });
    expectOk(await delivery.exportIndexes());
    expect(blobs.text("site/llms.txt")).toBe(
      [
        "# Website",
        "",
        "## pages",
        "",
        "- [Start](/): Die Startseite",
        "- [Home](/en)",
        "- [Contact us](/en/contact)",
        "- [Kontakt](/kontakt)",
        "",
      ].join("\n"),
    );
  });

  it("writes llms-full.txt from the <main> of the stored HTML and removes it once disabled", async () => {
    const { delivery, blobs, logger, db } = await setup({
      ...base,
      siteUrl: "https://example.org",
      llms: { ...llms, full: true },
    });
    expect(expectOk(await delivery.exportLlmsFull())).toEqual({ entries: 4 });
    const full = blobs.text("site/llms-full.txt")!;
    expect(
      full.startsWith(
        "# Example Site\n\n> A demo site\n\n## pages\n\n### Start\n\nSource: https://example.org/\n\nDie Startseite\n\n#### Start\n\nBody of [/](https://example.org/kontakt)\n\n### Home\n\nSource: https://example.org/en\n\n#### Home\n\nBody of",
      ),
    ).toBe(true);
    expect(full).not.toContain("Menu");
    expect(full).not.toContain("Intern");
    expect(logger.errors).toEqual([]);

    expectOk(await blobs.remove("site/en/contact/index.html"));
    expectOk(await delivery.exportLlmsFull());
    expect(logger.errors).toEqual([
      "delivery/static: the stored HTML of /en/contact is missing from the blob store, so llms-full.txt lists the page without its text",
    ]);
    expect(blobs.text("site/llms-full.txt")).toContain(
      "### Contact us\n\nSource: https://example.org/en/contact\n\n### Kontakt",
    );

    const off = await createDeliveryStatic(
      { ...base, llms },
      { content: fakeContent().content, site, renderer, blobs, db, logger },
    );
    expectOk(await off.exportIndexes());
    expect(blobs.text("site/llms-full.txt")).toBeUndefined();
    expect(blobs.text("site/llms.txt")).toBe("# Website\n");
  });

  it("lists a page whose HTML nests too deep to be converted without its text, and says so in the file, in the status and at each export", async () => {
    const deep = `<main>${"<ul><li>".repeat(240)}${"<p>a".repeat(1000)}</main>`;
    const nested: Renderer = {
      formats: () => ["html"],
      render: async (input) =>
        ok({
          kind: "rendered",
          data: String(input.document.title).startsWith("Deep") ? deep : "<main><p>Text</p></main>",
          contentType: "text/html",
          extension: "html",
        }),
    };
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const warnings: unknown[] = [];
    const logger = { ...fakeLogger(), warn: (message: string, data?: unknown) => void warnings.push([message, data]) };
    const delivery = await createDeliveryStatic(
      { ...base, llms: { ...llms, full: true } },
      { content, site, renderer: nested, blobs, db: createFakePersistence(), logger },
    );
    put("pages", "p1", { slug__de: "tief", title__de: "Deep", status__de: "published" });
    put("pages", "p2", { slug__de: "flach", title__de: "Flat", status__de: "published" });
    for (const id of ["p1", "p2"]) expectOk(await delivery.publish("pages", id));
    const status = async () => ({
      llmsFull: expectOk(await delivery.readStaleStatus()).exports.llmsFull,
      pages: expectOk(await delivery.readTypeStatus("pages")).withoutText,
    });
    expect(await status()).toEqual({ llmsFull: null, pages: { total: 0, outputs: [] } });
    warnings.length = 0;
    const said = [
      "delivery/static: the stored HTML of /tief nests its elements so deep that the indents of its Markdown would have more than 1000000 characters, so llms-full.txt lists the page without its text",
      {
        type: "pages",
        id: "p1",
        locale: "de",
        path: "/tief",
        hint: "take out levels of the lists, quotes or formatted texts inside each other, then publish the page again",
      },
    ];
    for (let round = 1; round <= 2; round += 1) {
      expectOk(await delivery.exportLlmsFull());
      expect(warnings).toEqual(Array.from({ length: round }, () => said));
      expect(blobs.text("site/llms-full.txt")?.split("## pages\n\n")[1]).toBe(
        "### Flat\n\nSource: /flach\n\nText\n\n### Deep\n\nSource: /tief\n\n_The text of this page is left out of this file, because its elements nest too deep to be converted to Markdown. The page itself has all of it._\n",
      );
    }
    const listed = { total: 1, outputs: [{ type: "pages", docId: "p1", locale: "de", path: "/tief" }] };
    expect(await status()).toEqual({
      llmsFull: { at: expect.any(Number) as unknown, entries: 2, error: null, skipped: false, withoutText: 1 },
      pages: listed,
    });

    const write = blobs.put.bind(blobs);
    blobs.put = async (key, ...rest) =>
      key.endsWith("llms-full.txt") ? err(failure("TRANSIENT", "the store is away")) : write(key, ...rest);
    put("pages", "p1", { slug__de: "tief", title__de: "Shallow", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expect((await delivery.exportLlmsFull()).ok).toBe(false);
    expect(await status()).toMatchObject({
      llmsFull: { error: expect.any(String) as unknown, withoutText: 1 },
      pages: listed,
    });
    blobs.put = write;
    expectOk(await delivery.exportLlmsFull());
    expect(await status()).toEqual({
      llmsFull: { at: expect.any(Number) as unknown, entries: 2, error: null, skipped: false },
      pages: { total: 0, outputs: [] },
    });
  });

  it("names the first 20 pages without their text and counts all of them", async () => {
    const deep: Renderer = {
      formats: () => ["html"],
      render: async () =>
        ok({
          kind: "rendered",
          data: `<main>${"<ul><li>".repeat(240)}${"<p>a".repeat(1000)}</main>`,
          contentType: "text/html",
          extension: "html",
        }),
    };
    const { content, put } = fakeContent();
    const delivery = await createDeliveryStatic(
      { ...base, llms: { ...llms, full: true } },
      { content, site, renderer: deep, blobs: fakeBlobs(), db: createFakePersistence(), logger: fakeLogger() },
    );
    for (let n = 10; n < 33; n += 1) {
      put("pages", `p${n}`, { slug__de: `seite-${n}`, title__de: `Seite ${n}`, status__de: "published" });
      expectOk(await delivery.publish("pages", `p${n}`));
    }
    expectOk(await delivery.exportLlmsFull());
    const { total, outputs } = expectOk(await delivery.readTypeStatus("pages")).withoutText;
    expect([total, outputs.length, outputs[0]?.path]).toEqual([23, 20, "/seite-10"]);
    expect(expectOk(await delivery.readTypeStatus("settings")).withoutText).toEqual({ total: 0, outputs: [] });
  });

  it("uses the whole body when the renderer emits no <main>", async () => {
    const noMain: Renderer = {
      formats: () => ["html"],
      render: async (input) =>
        ok({
          kind: "rendered",
          data: `<html><body><p>${String(input.document.title)}</p></body></html>`,
          contentType: "text/html",
          extension: "html",
        }),
    };
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const logger = fakeLogger();
    const delivery = await createDeliveryStatic(
      { ...base, llms: { ...llms, full: true } },
      { content, site, renderer: noMain, blobs, db: createFakePersistence(), logger },
    );
    put("pages", "p1", { slug__de: "home", title__de: "Start", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expectOk(await delivery.exportLlmsFull());
    expect(blobs.text("site/llms-full.txt")).toContain("### Start\n\nSource: /\n\nStart\n");
    expect(logger.infos).toEqual([
      "delivery/static: rendered output without <main>, llms-full.txt uses the whole body",
    ]);
  });
});
