import { describe, it, expect, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { renderFailed } from "@michaelthielemann/kestrel-contracts/helpers/renderer";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, keyFor, STATUS } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import type { StatusRow } from "./types.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", localized: true, required: true },
        title: { type: "text", localized: true },
        body: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
      },
    },
  },
};

function fakeContent() {
  const rows = new Map<string, Record<string, unknown>>();
  const resolve = (row: Record<string, unknown>, locale: string, fallback: boolean): ContentDocument => {
    const pick = (f: string) => row[`${f}__${locale}`] ?? (fallback ? row[`${f}__de`] : undefined) ?? null;
    return {
      id: String(row.id),
      createdAt: 1,
      updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 1,
      slug: pick("slug"),
      title: pick("title"),
      status: pick("status"),
    };
  };
  const content: Content = {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    async get(_t, id, o) {
      const r = id === undefined ? undefined : rows.get(id);
      return ok(r ? resolve(r, o?.locale ?? "de", o?.fallback ?? false) : null);
    },
    async list(_t, filter = {}, o = {}) {
      const all = [...rows.values()]
        .map((r) => resolve(r, o.locale ?? "de", false))
        .filter((d) => matchesFilter(d, filter));
      return ok({ items: all.slice(o.offset ?? 0, (o.offset ?? 0) + (o.limit ?? all.length)), total: all.length });
    },
    async create() {
      throw new Error("use set()");
    },
    set: () => Promise.reject(new Error("n/a")),
    update: () => Promise.reject(new Error("n/a")),
    remove: () => Promise.reject(new Error("n/a")),
    removeTranslation: () => Promise.reject(new Error("n/a")),
  };
  const put = (id: string, values: Record<string, unknown>) => rows.set(id, { ...(rows.get(id) ?? { id }), ...values });
  return { content, put, rows };
}

const site: Site = {
  resolve: () => Promise.reject(new Error("n/a")),
  pathOf(_t, doc, o = {}) {
    const slug = doc.slug;
    if (typeof slug !== "string" || slug === "") return null;
    const locale = o.locale ?? doc._locale;
    const rules = o.rules ?? {};
    const prefixed = locale !== undefined && (rules.prefixPrimary === true || locale !== model.defaultLocale);
    return `/${[...(prefixed ? [locale] : []), ...(slug === (rules.home ?? "home") ? [] : [slug])].join("/")}`;
  },
  resolveLinks: async (_t, doc) => ok({ ...doc, _links: { resolved: { path: "/x", locale: "de" } } }),
};

function fakeBlobs(): Blobstore & { blobs: Map<string, { data: Uint8Array; contentType: string }> } {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    blobs,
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
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) throw new Error(`${from} not found`);
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(p) {
      return ok([...blobs].filter(([k]) => k.startsWith(p)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
}

function fakeRenderer(
  failFor: Set<string> = new Set(),
): Renderer & { calls: string[]; documents: Record<string, unknown>[] } {
  const calls: string[] = [];
  const documents: Record<string, unknown>[] = [];
  return {
    calls,
    documents,
    formats: () => ["html", "pdf"],
    async render(input) {
      calls.push(`${input.format} ${input.locale ?? "-"} ${input.path}`);
      documents.push(input.document);
      if (failFor.has(input.path)) return err(renderFailed(`boom at ${input.path}`));
      return ok({
        kind: "rendered",
        data: `<h1>${String(input.document.title)}</h1>`,
        contentType: input.format === "pdf" ? "application/pdf" : "text/html",
        extension: input.format,
        assets:
          input.format === "html"
            ? [{ path: "/_app/app.js", data: "console.log(1)", contentType: "text/javascript" }]
            : [],
      });
    },
  };
}

function fakeLogger(): Logger & { errors: Array<{ message: string; data?: Record<string, unknown> }> } {
  const errors: Array<{ message: string; data?: Record<string, unknown> }> = [];
  return {
    errors,
    step() {},
    info() {},
    error(message, data) {
      errors.push(data === undefined ? { message } : { message, data });
    },
  };
}

const pagesType = { slugField: "slug", statusField: "status", publishedValue: "published", home: "home" };
const config = configSchema.parse({ movedFilesSeconds: 0, types: { pages: pagesType }, prefix: "site/" });

describe("delivery/static", () => {
  it("computes blob keys", () => {
    expect(keyFor("site/", "/", "html")).toBe("site/index.html");
    expect(keyFor("", "/en/kontakt", "pdf")).toBe("en/kontakt/index.pdf");
  });

  it("validates config against model and renderer", async () => {
    const { content } = fakeContent();
    const deps = {
      content,
      site,
      renderer: fakeRenderer(),
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: fakeLogger(),
    };
    await expect(createDeliveryStatic({ ...config, types: { posts: pagesType } }, deps)).rejects.toThrow(
      /unknown content type/,
    );
    await expect(
      createDeliveryStatic({ ...config, types: { pages: { ...pagesType, statusField: "nope" } } }, deps),
    ).rejects.toThrow(/does not exist/);
    await expect(createDeliveryStatic({ ...config, formats: ["epub"] }, deps)).rejects.toThrow(
      /does not support format/,
    );
  });

  it("publishes only locales that are published themselves, with the fields the fallback fills", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const renderer = fakeRenderer();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, fallback: true },
      { content, site, renderer, blobs, db, logger: fakeLogger() },
      () => 42,
    );
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published", status__en: "published" });
    const result = expectOk(await delivery.publish("pages", "p1"));
    expect(result.map((s) => [s.locale, s.state, s.path])).toEqual([
      ["de", "live", "/kontakt"],
      ["en", "live", "/en/kontakt"],
    ]);
    expect([...blobs.blobs.keys()].sort()).toEqual([
      "site/_app/app.js",
      "site/en/kontakt/index.html",
      "site/kontakt/index.html",
    ]);
    expect(renderer.calls.filter((c) => c.startsWith("html")).length).toBe(2);
    expect(new TextDecoder().decode(blobs.blobs.get("site/en/kontakt/index.html")?.data)).toBe("<h1>Kontakt</h1>");
    expect(renderer.documents.every((d) => d._links !== undefined)).toBe(true);
    expect(result[0]?.publishedAt).toBe(42);

    put("p1", { status__en: "draft" });
    const again = expectOk(await delivery.publish("pages", "p1"));
    expect(again.map((s) => [s.locale, s.state])).toEqual([
      ["de", "live"],
      ["en", "draft"],
    ]);
    expect([...blobs.blobs.keys()].sort()).toEqual(["site/_app/app.js", "site/kontakt/index.html"]);
    expect(expectOk(await db.count(STATUS, {}))).toBe(2);
  });

  it("records render failures per locale and keeps the last live output", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const good = await createDeliveryStatic(config, {
      content,
      site,
      renderer: fakeRenderer(),
      blobs,
      db,
      logger: fakeLogger(),
    });
    put("p1", { slug__de: "team", title__de: "Team", status__de: "published" });
    expectOk(await good.publish("pages", "p1"));
    const failing = await createDeliveryStatic(config, {
      content,
      site,
      renderer: fakeRenderer(new Set(["/team"])),
      blobs,
      db,
      logger: fakeLogger(),
    });
    const [de] = expectOk(await failing.publish("pages", "p1"));
    expect(de).toMatchObject({ state: "error", error: "boom at /team", path: "/team" });
    expect(blobs.blobs.has("site/team/index.html")).toBe(true);
    expect(expectOk(await failing.status("pages", "p1")).map((s) => s.state)).toEqual(["error", "draft"]);
  });

  it("renders every configured format, moves output on slug change and unpublishes", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "home", title__de: "Start", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expect([...blobs.blobs.keys()].sort()).toEqual(["site/_app/app.js", "site/index.html", "site/index.pdf"]);
    put("p1", { slug__de: "start" });
    expectOk(await delivery.publish("pages", "p1"));
    expect([...blobs.blobs.keys()].sort()).toEqual([
      "site/_app/app.js",
      "site/start/index.html",
      "site/start/index.pdf",
    ]);
    expect(expectOk(await delivery.unpublish("pages", "p1"))).toBe(2);
    expect([...blobs.blobs.keys()]).toEqual(["site/_app/app.js"]);
    expect(expectOk(await delivery.status("pages", "p1"))).toEqual([]);
  });

  it("publishAll walks every document", async () => {
    const { content, put } = fakeContent();
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer: fakeRenderer(new Set(["/p2"])),
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: fakeLogger(),
    });
    put("p1", { slug__de: "p1", title__de: "1", status__de: "published" });
    put("p2", { slug__de: "p2", title__de: "2", status__de: "published" });
    put("p3", { slug__de: "p3", title__de: "3", status__de: "draft" });
    expect(expectOk(await delivery.publishAll("pages"))).toEqual({ documents: 3, live: 1, errors: 1, withheld: 0 });
  });

  it("publishAll lets the server answer between two documents", async () => {
    const { content, put } = fakeContent();
    const renderer = fakeRenderer();
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: fakeLogger(),
    });
    for (const id of ["p1", "p2", "p3", "p4"]) put(id, { slug__de: id, title__de: id, status__de: "published" });
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    let seen = 0;
    let most = 0;
    let watching = true;
    const watch = (): void => {
      most = Math.max(most, renderer.calls.length - seen);
      seen = renderer.calls.length;
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    try {
      expectOk(await delivery.publishAll("pages"));
    } finally {
      watching = false;
      now.mockRestore();
    }
    most = Math.max(most, renderer.calls.length - seen);
    expect(renderer.calls.length).toBeGreaterThanOrEqual(4);
    expect(most).toBe(renderer.calls.length / 4);
  });

  it("answers a transient persistence failure with a retryable TRANSIENT", async () => {
    const { content, put } = fakeContent();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer: fakeRenderer(),
      blobs: fakeBlobs(),
      db,
      logger: fakeLogger(),
    });
    put("p1", { slug__de: "p1", title__de: "1", status__de: "published" });
    db.failNext("TRANSIENT");
    const error = expectErr(await delivery.publish("pages", "p1"), "TRANSIENT");
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
  });
});

describe("delivery/static: the source version of a status", () => {
  const published = { slug__de: "team", title__de: "Team", status__de: "published" };
  const versions = (statuses: Array<{ locale: string; state: string; sourceUpdatedAt: number | null }>) =>
    statuses.map((s) => [s.locale, s.state, s.sourceUpdatedAt]);

  async function setup(renderer: Renderer = fakeRenderer()) {
    const { content, put } = fakeContent();
    const deps = { content, site, renderer, blobs: fakeBlobs(), db: createFakePersistence(), logger: fakeLogger() };
    const delivery = await createDeliveryStatic(config, deps);
    const withRenderer = (next: Renderer) => createDeliveryStatic(config, { ...deps, renderer: next });
    return { delivery, put, db: deps.db, withRenderer };
  }

  it("names the updatedAt of the rendered document, and the same one after a re-render of an unchanged document", async () => {
    const { delivery, put } = await setup();
    put("p1", { ...published, updatedAt: 100 });
    expect(versions(expectOk(await delivery.publish("pages", "p1")))).toEqual([
      ["de", "live", 100],
      ["en", "draft", null],
    ]);
    expect(versions(expectOk(await delivery.publish("pages", "p1")))).toEqual([
      ["de", "live", 100],
      ["en", "draft", null],
    ]);
    put("p1", { title__de: "Crew", updatedAt: 200 });
    expectOk(await delivery.publish("pages", "p1"));
    expect(expectOk(await delivery.status("pages", "p1"))[0]?.sourceUpdatedAt).toBe(200);
  });

  it("names the version handed to the renderer when a save lands during the render", async () => {
    let save = (): void => {};
    const inner = fakeRenderer();
    const { delivery, put } = await setup({
      formats: () => inner.formats(),
      async render(input) {
        save();
        return inner.render(input);
      },
    });
    put("p1", { ...published, updatedAt: 100 });
    save = () => put("p1", { updatedAt: 200 });
    expect(expectOk(await delivery.publish("pages", "p1"))[0]?.sourceUpdatedAt).toBe(100);
  });

  it("keeps the version of the files still served when a render fails, until a retry renders", async () => {
    const { delivery, put, withRenderer } = await setup();
    put("p1", { ...published, updatedAt: 100 });
    expectOk(await delivery.publish("pages", "p1"));
    put("p1", { updatedAt: 200 });
    const failing = await withRenderer(fakeRenderer(new Set(["/team"])));
    expect(expectOk(await failing.publish("pages", "p1"))[0]).toMatchObject({ state: "error", sourceUpdatedAt: 100 });
    expect(expectOk(await delivery.publish("pages", "p1"))[0]).toMatchObject({ state: "live", sourceUpdatedAt: 200 });
  });

  it("names none for a failed render with no files of an earlier one", async () => {
    const { delivery, put, withRenderer } = await setup();
    put("p1", { ...published, updatedAt: 100 });
    expectOk(await delivery.publish("pages", "p1"));
    expectOk(await delivery.unpublish("pages", "p1"));
    const failing = await withRenderer(fakeRenderer(new Set(["/team"])));
    expect(expectOk(await failing.publish("pages", "p1"))[0]).toMatchObject({
      state: "error",
      path: null,
      sourceUpdatedAt: null,
    });
  });

  it("names the version the renderer answered as withheld", async () => {
    const { delivery, put } = await setup({
      formats: () => ["html", "pdf"],
      render: async () => ok({ kind: "withheld", reason: "gone" }),
    });
    put("p1", { ...published, updatedAt: 100 });
    expect(expectOk(await delivery.publish("pages", "p1"))[0]).toMatchObject({
      state: "withheld",
      sourceUpdatedAt: 100,
    });
  });

  it("names none once the locale is no longer published", async () => {
    const { delivery, put } = await setup();
    put("p1", { ...published, updatedAt: 100 });
    expectOk(await delivery.publish("pages", "p1"));
    put("p1", { status__de: "draft", updatedAt: 200 });
    expect(expectOk(await delivery.publish("pages", "p1"))[0]).toMatchObject({ state: "draft", sourceUpdatedAt: null });
  });

  it("answers null once a release without the field rendered the output, also after a failed render on top", async () => {
    const { delivery, put, db, withRenderer } = await setup();
    put("p1", { ...published, updatedAt: 100 });
    const [first] = expectOk(await delivery.publish("pages", "p1"));
    const row = expectOk(await db.findOne<StatusRow>(STATUS, { id: first?.id ?? "" }));
    expectOk(await db.updateMany<StatusRow>(STATUS, { id: row?.id ?? "" }, { version: (row?.version ?? 0) + 1 }));
    expect(expectOk(await delivery.status("pages", "p1"))[0]).toMatchObject({ state: "live", sourceUpdatedAt: null });
    const failing = await withRenderer(fakeRenderer(new Set(["/team"])));
    expect(expectOk(await failing.publish("pages", "p1"))[0]).toMatchObject({ state: "error", sourceUpdatedAt: null });
  });

  it("names none for a failed render after a withheld answer that kept its files", async () => {
    const { delivery, put, withRenderer } = await setup();
    put("p1", { ...published, updatedAt: 100 });
    expectOk(await delivery.publish("pages", "p1"));
    const withholding = await withRenderer({
      formats: () => ["html", "pdf"],
      render: async () => ok({ kind: "withheld", reason: "redirected", target: "/elsewhere" }),
    });
    put("p1", { updatedAt: 200 });
    expect(expectOk(await withholding.publish("pages", "p1"))[0]).toMatchObject({
      state: "withheld",
      withheld: { filesKept: true },
      sourceUpdatedAt: 200,
    });
    const failing = await withRenderer(fakeRenderer(new Set(["/team"])));
    expect(expectOk(await failing.publish("pages", "p1"))[0]).toMatchObject({
      state: "error",
      path: "/team",
      sourceUpdatedAt: null,
    });
  });

  it("answers null for a status stored without a source version", async () => {
    const { delivery, db } = await setup();
    expectOk(
      await db.createOne(STATUS, {
        id: "stored",
        type: "pages",
        docId: "p1",
        locale: "de",
        state: "live",
        path: "/team",
        writtenKeys: {},
        error: null,
        publishedAt: 1,
        updatedAt: 1,
        version: 1,
        depSet: null,
        depCount: null,
        staleAt: null,
        staleToken: null,
        staleRetryAt: null,
        staleAttempts: 0,
        staleError: null,
        claimedBy: null,
        claimedAt: null,
      }),
    );
    expect(expectOk(await delivery.status("pages", "p1"))[0]?.sourceUpdatedAt).toBeNull();
  });
});

describe("delivery/static steps", () => {
  async function steps(db = createFakePersistence()) {
    const { content } = fakeContent();
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer: fakeRenderer(),
      blobs: fakeBlobs(),
      db,
      logger: fakeLogger(),
    });
    return module.steps!(delivery);
  }
  const ctx = (params: Record<string, string> = {}) => createContext({ trigger: { kind: "http", name: "t" }, params });

  it("unpublish and readStatus reject a missing id with VALIDATION", async () => {
    const map = await steps();
    expect(expectErr(await map.unpublish("pages")(ctx()), "VALIDATION").status).toBe(400);
    expect(expectErr(await map.readStatus("pages")(ctx()), "VALIDATION").status).toBe(400);
  });

  it("publish answers VALIDATION when neither the result nor the payload names a document", async () => {
    const map = await steps();
    expect(expectErr(await map.publish("pages")(ctx({ id: "p1" })), "VALIDATION").status).toBe(400);
  });

  it("passes a persistence TRANSIENT failure through as a retryable 503", async () => {
    const db = createFakePersistence();
    const map = await steps(db);
    db.failNext("TRANSIENT");
    const error = expectErr(await map.readStatus("pages")(ctx({ id: "p1" })), "TRANSIENT");
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
  });
});

describe("delivery/static against site/default", () => {
  async function publishInto(prefixPrimary: boolean) {
    const content = await createContentDefault(model, createFakePersistence());
    const home = expectOk(await content.create("pages", { slug: "home", title: "Start", status: "published" }));
    expectOk(
      await content.update("pages", home.id, { slug: "home", title: "Home", status: "published" }, { locale: "en" }),
    );
    const kontakt = expectOk(await content.create("pages", { slug: "kontakt", title: "Kontakt", status: "published" }));
    expectOk(
      await content.update(
        "pages",
        kontakt.id,
        { slug: "contact", title: "Contact", status: "published" },
        { locale: "en" },
      ),
    );
    const blobs = fakeBlobs();
    const delivery = await createDeliveryStatic(
      { ...config, prefixPrimary },
      {
        content,
        site: createSiteDefault(content),
        renderer: fakeRenderer(),
        blobs,
        db: createFakePersistence(),
        logger: fakeLogger(),
      },
    );
    expectOk(await delivery.publish("pages", home.id));
    expectOk(await delivery.publish("pages", kontakt.id));
    return [...blobs.blobs.keys()].filter((k) => k.endsWith("index.html")).sort();
  }

  it("writes the real site paths per locale", async () => {
    expect(await publishInto(false)).toEqual([
      "site/en/contact/index.html",
      "site/en/index.html",
      "site/index.html",
      "site/kontakt/index.html",
    ]);
  });

  it("prefixes every locale with prefixPrimary", async () => {
    expect(await publishInto(true)).toEqual([
      "site/de/index.html",
      "site/de/kontakt/index.html",
      "site/en/contact/index.html",
      "site/en/index.html",
    ]);
  });

  it("drops the static file of a removed translation on the next publish, also for the default locale", async () => {
    const content = await createContentDefault(model, createFakePersistence());
    const kontakt = expectOk(await content.create("pages", { slug: "kontakt", title: "Kontakt", status: "published" }));
    expectOk(
      await content.update(
        "pages",
        kontakt.id,
        { slug: "contact", title: "Contact", status: "published" },
        { locale: "en" },
      ),
    );
    const blobs = fakeBlobs();
    const site = createSiteDefault(content);
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer: fakeRenderer(),
      blobs,
      db: createFakePersistence(),
      logger: fakeLogger(),
    });
    expectOk(await delivery.publish("pages", kontakt.id));
    expect([...blobs.blobs.keys()].filter((k) => k.endsWith("index.html")).sort()).toEqual([
      "site/en/contact/index.html",
      "site/kontakt/index.html",
    ]);

    expectOk(await content.removeTranslation("pages", kontakt.id, "de"));
    const status = expectOk(await delivery.publish("pages", kontakt.id));
    expect(status.map((s) => [s.locale, s.state, s.path])).toEqual([
      ["de", "draft", null],
      ["en", "live", "/en/contact"],
    ]);
    expect([...blobs.blobs.keys()].filter((k) => k.endsWith("index.html"))).toEqual(["site/en/contact/index.html"]);
    expect(expectOk(await site.resolve("pages", "kontakt", { rules: { filter: { status: "published" } } }))).toBeNull();
    expect(
      expectOk(await site.resolve("pages", "en/contact", { rules: { filter: { status: "published" } } })),
    ).toMatchObject({ slug: "contact", _locale: "en", _translations: { de: false, en: true } });
    expect(
      site.pathOf("pages", expectOk(await content.get("pages", kontakt.id, { locale: "en" }))!, { locale: "en" }),
    ).toBe("/en/contact");
    expect(site.pathOf("pages", expectOk(await content.get("pages", kontakt.id))!, { locale: "de" })).toBeNull();
  });

  it("fills an empty field from the default locale with the fallback, and only when the default locale is itself published", async () => {
    const content = await createContentDefault(model, createFakePersistence());
    const withDefault = expectOk(
      await content.create("pages", { slug: "erste", title: "Erste", status: "published", body: "Text DE" }),
    );
    expectOk(
      await content.update(
        "pages",
        withDefault.id,
        { slug: "first", title: "First", status: "published" },
        { locale: "en" },
      ),
    );
    const draftDefault = expectOk(
      await content.create("pages", { slug: "zweite", title: "Zweite", status: "draft", body: "Text DE" }),
    );
    expectOk(
      await content.update(
        "pages",
        draftDefault.id,
        { slug: "second", title: "Second", status: "published" },
        { locale: "en" },
      ),
    );

    const renderer = fakeRenderer();
    const delivery = await createDeliveryStatic(
      { ...config, fallback: true },
      {
        content,
        site: createSiteDefault(content),
        renderer,
        blobs: fakeBlobs(),
        db: createFakePersistence(),
        logger: fakeLogger(),
      },
    );
    expectOk(await delivery.publish("pages", withDefault.id));
    expectOk(await delivery.publish("pages", draftDefault.id));

    const bySlug = new Map(renderer.documents.map((d) => [d.slug, d]));
    expect(bySlug.get("first")).toMatchObject({ body: "Text DE" });
    expect(bySlug.get("second")).toMatchObject({ body: null });
  });

  it("keeps a locale that fails the filter out of _translations, even with complete fields", async () => {
    const content = await createContentDefault(model, createFakePersistence());
    const doc = expectOk(await content.create("pages", { slug: "dritte", title: "Dritte", status: "published" }));
    expectOk(
      await content.update("pages", doc.id, { slug: "third", title: "Third", status: "draft" }, { locale: "en" }),
    );

    const renderer = fakeRenderer();
    const delivery = await createDeliveryStatic(config, {
      content,
      site: createSiteDefault(content),
      renderer,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: fakeLogger(),
    });
    const statuses = expectOk(await delivery.publish("pages", doc.id));
    expect(statuses.map((s) => [s.locale, s.state])).toEqual([
      ["de", "live"],
      ["en", "draft"],
    ]);
    expect(renderer.documents.find((d) => d.slug === "dritte")?._translations).toEqual({ de: true, en: false });
  });

  it("exports no page for a published locale without a slug of its own, even while the default locale is published", async () => {
    const content = await createContentDefault(model, createFakePersistence());
    const doc = expectOk(await content.create("pages", { slug: "erste", title: "Erste DE", status: "published" }));
    expectOk(await content.update("pages", doc.id, { status: "published" }, { locale: "en" }));

    const blobs = fakeBlobs();
    const delivery = await createDeliveryStatic(config, {
      content,
      site: createSiteDefault(content),
      renderer: fakeRenderer(),
      blobs,
      db: createFakePersistence(),
      logger: fakeLogger(),
    });
    const first = expectOk(await delivery.publish("pages", doc.id));
    expect(first.map((s) => [s.locale, s.state, s.path])).toEqual([
      ["de", "live", "/erste"],
      ["en", "error", null],
    ]);
    expect([...blobs.blobs.keys()].filter((k) => k.endsWith("index.html")).sort()).toEqual(["site/erste/index.html"]);

    expectOk(await content.update("pages", doc.id, { status: "draft" }));
    const second = expectOk(await delivery.publish("pages", doc.id));
    expect(second.map((s) => [s.locale, s.state, s.path])).toEqual([
      ["de", "draft", null],
      ["en", "error", null],
    ]);
    expect([...blobs.blobs.keys()].filter((k) => k.endsWith("index.html"))).toEqual([]);
  });

  it("publishes a page that links to a type without the filter's fields instead of failing", async () => {
    const withPosts: ContentModel = {
      locales: ["de", "en"],
      defaultLocale: "de",
      types: {
        ...model.types,
        posts: {
          kind: "multi",
          fields: {
            permalink: { type: "slug", localized: true, required: true },
            title: { type: "text", localized: true, required: true },
          },
        },
      },
    };
    const content = await createContentDefault(withPosts, createFakePersistence());
    const post = expectOk(await content.create("posts", { permalink: "ein-beitrag", title: "Ein Beitrag" }));
    const doc = expectOk(
      await content.create("pages", {
        slug: "mit-fremdlink",
        title: "Mit Fremdlink",
        status: "published",
        body: `<a href="kestrel:posts:${post.id}">Beitrag</a>`,
      }),
    );
    const delivery = await createDeliveryStatic(config, {
      content,
      site: createSiteDefault(content),
      renderer: fakeRenderer(),
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: fakeLogger(),
    });
    const status = expectOk(await delivery.publish("pages", doc.id));
    expect(status.map((s) => [s.locale, s.state])).toEqual([
      ["de", "live"],
      ["en", "draft"],
    ]);
  });
});

function fakeHtmlRenderer(html: string): Renderer {
  return {
    formats: () => ["html"],
    async render() {
      return ok({ kind: "rendered", data: html, contentType: "text/html", extension: "html" });
    },
  };
}

describe("delivery/static: reservedPaths", () => {
  it("rejects a 5.x media config", () => {
    expect(configSchema.safeParse({ ...config, media: { publicPath: "/media" } }).success).toBe(false);
  });

  it("fails a reserved page path without rendering, and keeps the previous live output", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const renderer = fakeRenderer();
    const db = createFakePersistence();
    const reserved = configSchema.parse({ ...config, reservedPaths: ["/media"] });
    const delivery = await createDeliveryStatic(reserved, { content, site, renderer, blobs, db, logger: fakeLogger() });
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published", status__en: "published" });
    put("p2", { slug__de: "media", title__de: "Media", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    const before = renderer.calls.length;
    const status = expectOk(await delivery.publish("pages", "p2"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({
      state: "error",
      error: "path /media is reserved (/media)",
    });
    expect(renderer.calls.length).toBe(before);
  });

  it("does not treat a longer segment as reserved", async () => {
    const { content, put } = fakeContent();
    const db = createFakePersistence();
    const reserved = configSchema.parse({ ...config, reservedPaths: ["/media"] });
    const delivery = await createDeliveryStatic(reserved, {
      content,
      site,
      renderer: fakeRenderer(),
      blobs: fakeBlobs(),
      db,
      logger: fakeLogger(),
    });
    put("p1", { slug__de: "mediax", title__de: "Mediax", status__de: "published" });
    const status = expectOk(await delivery.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "live", path: "/mediax" });
  });

  it("fails a renderer asset under a reserved path", async () => {
    const { content, put } = fakeContent();
    const db = createFakePersistence();
    const renderer: Renderer = {
      formats: () => ["html"],
      async render() {
        return ok({
          kind: "rendered",
          data: "<h1>x</h1>",
          contentType: "text/html",
          extension: "html",
          assets: [{ path: "/media/x.js", data: "1", contentType: "text/javascript" }],
        });
      },
    };
    const reserved = configSchema.parse({ ...config, reservedPaths: ["/media"] });
    const delivery = await createDeliveryStatic(reserved, {
      content,
      site,
      renderer,
      blobs: fakeBlobs(),
      db,
      logger: fakeLogger(),
    });
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    const status = expectOk(await delivery.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({
      state: "error",
      error: "asset /media/x.js lies under the reserved path /media",
    });
  });

  it("a renderer asset under a reserved path leaves the live page as it was, not overwritten", async () => {
    const { content, put } = fakeContent();
    const db = createFakePersistence();
    const blobs = fakeBlobs();
    let reservedAsset = false;
    const renderer: Renderer = {
      formats: () => ["html"],
      async render() {
        return ok({
          kind: "rendered",
          data: reservedAsset ? "<h1>new</h1>" : "<h1>old</h1>",
          contentType: "text/html",
          extension: "html",
          assets: reservedAsset ? [{ path: "/media/x.js", data: "1", contentType: "text/javascript" }] : [],
        });
      },
    };
    const reserved = configSchema.parse({ ...config, reservedPaths: ["/media"] });
    const delivery = await createDeliveryStatic(reserved, { content, site, renderer, blobs, db, logger: fakeLogger() });
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    reservedAsset = true;
    const status = expectOk(await delivery.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "error", path: "/seite" });
    expect(new TextDecoder().decode(blobs.blobs.get("site/seite/index.html")?.data)).toBe("<h1>old</h1>");
    expect(blobs.blobs.has("site/media/x.js")).toBe(false);
  });

  it("a failed asset upload leaves the live page as it was", async () => {
    const { content, put } = fakeContent();
    const db = createFakePersistence();
    const blobs = fakeBlobs();
    let build = 1;
    const renderer: Renderer = {
      formats: () => ["html"],
      async render() {
        return ok({
          kind: "rendered",
          data: `<h1>build ${build}</h1>`,
          contentType: "text/html",
          extension: "html",
          assets: [{ path: `/_app/build-${build}.js`, data: "1", contentType: "text/javascript" }],
        });
      },
    };
    const deps = { content, site, renderer, db, logger: fakeLogger() };
    const first = await createDeliveryStatic(config, { ...deps, blobs });
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await first.publish("pages", "p1"));
    build = 2;
    const failing = await createDeliveryStatic(config, {
      ...deps,
      blobs: failingPutOnce(blobs, (key) => key === "site/_app/build-2.js"),
    });
    const status = expectOk(await failing.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "error", path: "/seite" });
    expect(status.find((s) => s.locale === "de")?.error).toMatch(/^could not write a file of the page: /);
    expect(new TextDecoder().decode(blobs.blobs.get("site/seite/index.html")?.data)).toBe("<h1>build 1</h1>");
    expect(blobs.blobs.has("site/_app/build-2.js")).toBe(false);
  });

  it("a failed asset of a later format leaves the page of an earlier format as it was", async () => {
    const { content, put } = fakeContent();
    const db = createFakePersistence();
    const blobs = fakeBlobs();
    let build = 1;
    const renderer: Renderer = {
      formats: () => ["html", "pdf"],
      async render(input) {
        const html = input.format === "html";
        return ok({
          kind: "rendered",
          data: `${input.format} build ${build}`,
          contentType: html ? "text/html" : "application/pdf",
          extension: input.format,
          assets: [{ path: `/_app/${input.format}-${build}.bin`, data: "1", contentType: "application/octet-stream" }],
        });
      },
    };
    const wide = { ...config, formats: ["html", "pdf"] };
    const deps = { content, site, renderer, db, logger: fakeLogger() };
    const first = await createDeliveryStatic(wide, { ...deps, blobs });
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await first.publish("pages", "p1"));
    build = 2;
    const failing = await createDeliveryStatic(wide, {
      ...deps,
      blobs: failingPutOnce(blobs, (key) => key === "site/_app/pdf-2.bin"),
    });
    const status = expectOk(await failing.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "error", path: "/seite" });
    expect(new TextDecoder().decode(blobs.blobs.get("site/seite/index.html")?.data)).toBe("html build 1");
    expect(new TextDecoder().decode(blobs.blobs.get("site/seite/index.pdf")?.data)).toBe("pdf build 1");
  });

  it("writes every asset of every format before the first page", async () => {
    const { content, put } = fakeContent();
    const db = createFakePersistence();
    const blobs = fakeBlobs();
    const order: string[] = [];
    const recording: Blobstore = {
      ...blobs,
      async put(key, data, options) {
        order.push(key);
        return blobs.put(key, data, options);
      },
    };
    const renderer: Renderer = {
      formats: () => ["html", "pdf"],
      async render(input) {
        return ok({
          kind: "rendered",
          data: input.format,
          contentType: input.format === "html" ? "text/html" : "application/pdf",
          extension: input.format,
          assets: [{ path: `/_app/${input.format}.bin`, data: "1", contentType: "application/octet-stream" }],
        });
      },
    };
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer, blobs: recording, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    const pageKeys = ["site/seite/index.html", "site/seite/index.pdf"];
    const assetAt = ["site/_app/html.bin", "site/_app/pdf.bin"].map((key) => order.indexOf(key));
    const pageAt = pageKeys.map((key) => order.indexOf(key));
    for (const at of [...assetAt, ...pageAt]) expect(at).toBeGreaterThanOrEqual(0);
    expect(Math.min(...pageAt)).toBeGreaterThan(Math.max(...assetAt));
  });
});

describe("delivery/static: rendered output is stored byte for byte, no media rewrite", () => {
  it("stores every spelling of a media reference unchanged", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const id = "11111111-1111-1111-1111-111111111111";
    const html = `<img src="/media/${id}/photo.jpg"><script>var u="\\u002Fmedia\\u002F${id}\\u002Fphoto.jpg";</script><a href="&#x2F;media&#x2F;${id}&#x2F;photo.jpg">x</a>`;
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer: fakeHtmlRenderer(html),
      blobs,
      db,
      logger: fakeLogger(),
    });
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(new TextDecoder().decode(blobs.blobs.get("site/seite/index.html")?.data)).toBe(html);
  });

  it("reads and writes only its own collections, never media_items or images_variants", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const findManySpy = vi.spyOn(db, "findMany");
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer: fakeRenderer(),
      blobs,
      db,
      logger: fakeLogger(),
    });
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expectOk(await delivery.status("pages", "p1"));
    const collections = new Set(findManySpy.mock.calls.map(([collection]) => collection));
    expect(collections.has(STATUS)).toBe(true);
    expect([...collections].every((c) => c.startsWith("delivery_"))).toBe(true);
  });
});

function failingPutOnce(blobs: ReturnType<typeof fakeBlobs>, matches: (key: string) => boolean): Blobstore {
  return {
    ...blobs,
    async put(key, data, options) {
      if (matches(key)) return err(failure("TRANSIENT", "disk full"));
      return blobs.put(key, data, options);
    },
  };
}

function refused(clock: { now: () => number }, how: "withdrawn" | "moved"): { since: number; error: unknown } {
  return {
    since: clock.now(),
    error: expect.stringMatching(
      how === "withdrawn"
        ? /^the withdrawn page could not be deleted from the storage/
        : /^an earlier file of the page could not be deleted from the storage/,
    ),
  };
}

function testClock(): { now: () => number; pass(): void } {
  let at = 1_000_000;
  return {
    now: () => at,
    pass() {
      at += 3_600_000;
    },
  };
}

function switchableRemove(
  blobs: ReturnType<typeof fakeBlobs>,
): Blobstore & { failFor(...keys: string[]): void; heal(): void } {
  const failing = new Set<string>();
  return {
    ...blobs,
    async remove(key) {
      if (failing.has(key)) return err(failure("TRANSIENT", "store unavailable"));
      return blobs.remove(key);
    },
    failFor(...keys) {
      for (const key of keys) failing.add(key);
    },
    heal() {
      failing.clear();
    },
  };
}

type PendingRow = {
  id: string;
  state: string;
  pendingRemoval?: Array<{ path: string; keys: string[]; own: boolean }> | null;
  writtenKeys: Record<string, string> | null;
};

async function rowOf(db: Persistence, docId: string, locale = "de"): Promise<PendingRow | null> {
  return expectOk(await db.findOne<PendingRow>(STATUS, { type: "pages", docId, locale }));
}

async function pendingCount(db: Persistence): Promise<number> {
  return expectOk(await db.count(STATUS, { pendingRemoval: { ne: null } }));
}

function mismatchedRenderer(): Renderer {
  return {
    formats: () => ["html", "pdf"],
    async render(input) {
      const extension = input.format === "html" ? "htm" : "pdf-doc";
      return ok({
        kind: "rendered",
        data: `<h1>${String(input.document.title)}</h1>`,
        contentType: input.format === "pdf" ? "application/pdf" : "text/html",
        extension,
      });
    },
  };
}

describe("delivery/static: removes exactly the keys it wrote", () => {
  it("a renderer whose extension differs from its format name leaves nothing behind on unpublish", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: mismatchedRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", {
      slug__de: "seite",
      title__de: "Seite",
      status__de: "published",
      slug__en: "seite",
      title__en: "Page",
      status__en: "published",
    });
    expectOk(await delivery.publish("pages", "p1"));
    expect([...blobs.blobs.keys()].sort()).toEqual([
      "site/en/seite/index.htm",
      "site/en/seite/index.pdf-doc",
      "site/seite/index.htm",
      "site/seite/index.pdf-doc",
    ]);
    expect(expectOk(await delivery.unpublish("pages", "p1"))).toBe(2);
    expect(blobs.blobs.size).toBe(0);
  });

  it("removes the real files of a path a rename left, even when the renderer's extension differs from the format name", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: mismatchedRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "alt", title__de: "Alt", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(blobs.blobs.has("site/alt/index.htm")).toBe(true);
    put("p1", { slug__de: "neu" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(blobs.blobs.has("site/alt/index.htm")).toBe(false);
    expect(blobs.blobs.has("site/neu/index.htm")).toBe(true);
  });

  it("removes the real files of a locale that stops being published, even when the renderer's extension differs from the format name", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: mismatchedRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", {
      slug__de: "seite",
      title__de: "Seite",
      status__de: "published",
      slug__en: "seite",
      title__en: "Page",
      status__en: "published",
    });
    expectOk(await delivery.publish("pages", "p1"));
    expect(blobs.blobs.has("site/en/seite/index.htm")).toBe(true);
    put("p1", { status__en: "draft" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(blobs.blobs.has("site/en/seite/index.htm")).toBe(false);
    expect(blobs.blobs.has("site/seite/index.htm")).toBe(true);
  });

  it("a republish with a smaller format list removes the keys the previous render wrote but the new one does not", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const wide = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await wide.publish("pages", "p1"));
    expect([...blobs.blobs.keys()].sort()).toEqual([
      "site/_app/app.js",
      "site/seite/index.html",
      "site/seite/index.pdf",
    ]);
    const narrow = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    expectOk(await narrow.publish("pages", "p1"));
    expect([...blobs.blobs.keys()].sort()).toEqual(["site/_app/app.js", "site/seite/index.html"]);
  });

  it("a row published before written keys were recorded still loses every real file on unpublish", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    const before = expectOk(await db.findOne<{ id: string }>(STATUS, { type: "pages", docId: "p1", locale: "de" }));
    expectOk(await db.updateMany(STATUS, { id: before!.id }, { writtenKeys: null }));
    expect(
      expectOk(await db.findOne<{ id: string; writtenKeys: Record<string, string> | null }>(STATUS, { id: before!.id }))
        ?.writtenKeys,
    ).toBeNull();
    expect(expectOk(await delivery.unpublish("pages", "p1"))).toBe(2);
    expect(blobs.blobs.has("site/seite/index.html")).toBe(false);
    expect(blobs.blobs.has("site/seite/index.pdf")).toBe(false);
  });

  it("never removes a key another live output still owns at the same path, even while dropping keys its own re-render no longer writes", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const wide = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "seite", title__de: "Seite Eins", status__de: "published" });
    expectOk(await wide.publish("pages", "p1"));
    put("p2", { slug__de: "seite", title__de: "Seite Zwei", status__de: "published" });
    expectOk(await wide.publish("pages", "p2"));
    expect(blobs.blobs.has("site/seite/index.pdf")).toBe(true);
    const narrow = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    expectOk(await narrow.publish("pages", "p1"));
    expect(blobs.blobs.has("site/seite/index.pdf")).toBe(true);
  });

  it("never deletes another live output's file when a row's recorded keys point at a path it no longer has", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("a", { slug__de: "x", title__de: "A", status__de: "published" });
    expectOk(await delivery.publish("pages", "a"));
    expect(blobs.blobs.has("site/x/index.html")).toBe(true);

    put("a", { slug__de: "y" });
    const rowA = expectOk(await db.findOne<{ id: string }>(STATUS, { type: "pages", docId: "a", locale: "de" }))!;
    expectOk(await db.updateMany(STATUS, { id: rowA.id }, { path: "/y" }));

    put("c", { slug__de: "x", title__de: "C", status__de: "published" });
    expectOk(await delivery.publish("pages", "c"));
    expect(blobs.blobs.has("site/x/index.html")).toBe(true);

    expectOk(await delivery.publish("pages", "a"));
    expect(blobs.blobs.has("site/y/index.html")).toBe(true);
    expect(blobs.blobs.has("site/x/index.html")).toBe(true);
  });

  it("exports llms-full.txt from the real stored file even when the renderer's extension differs from the format name", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const renderer: Renderer = {
      formats: () => ["html"],
      async render() {
        return ok({
          kind: "rendered",
          data: "<main>Rendered body text</main>",
          contentType: "text/html",
          extension: "htm",
        });
      },
    };
    const withFull = configSchema.parse({ ...config, formats: ["html"], llms: { full: true } });
    const delivery = await createDeliveryStatic(withFull, { content, site, renderer, blobs, db, logger: fakeLogger() });
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(blobs.blobs.has("site/seite/index.htm")).toBe(true);
    expectOk(await delivery.exportLlmsFull());
    const full = blobs.blobs.get("site/llms-full.txt");
    expect(full).toBeDefined();
    expect(new TextDecoder().decode(full!.data)).toContain("Rendered body text");
  });

  it("removes a first render's earlier-written files when a later format's write fails", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const failingBlobs = failingPutOnce(blobs, (key) => key.endsWith(".pdf"));
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs: failingBlobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    const status = expectOk(await delivery.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "error" });
    expect(blobs.blobs.has("site/seite/index.html")).toBe(false);
  });

  it("removes a rename's partly written new-path files when a later format's write fails, keeping the old output live", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "alt", title__de: "Alt", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(blobs.blobs.has("site/alt/index.html")).toBe(true);
    expect(blobs.blobs.has("site/alt/index.pdf")).toBe(true);

    const failingBlobs = failingPutOnce(blobs, (key) => key === "site/neu/index.pdf");
    const delivery2 = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs: failingBlobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "neu" });
    const status = expectOk(await delivery2.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "error", path: "/alt" });
    expect(blobs.blobs.has("site/alt/index.html")).toBe(true);
    expect(blobs.blobs.has("site/alt/index.pdf")).toBe(true);
    expect(blobs.blobs.has("site/neu/index.html")).toBe(false);
    expect(blobs.blobs.has("site/neu/index.pdf")).toBe(false);
  });

  it("a same-path format shrink does not mark the page's own output stale", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const wide = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await wide.publish("pages", "p1"));
    const narrow = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    const status = expectOk(await narrow.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "live", stale: false });
  });

  it("keeps its own recorded key after a raw path move and back, so llms-full.txt reads its own body", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const renderer: Renderer = {
      formats: () => ["html"],
      async render() {
        return ok({ kind: "rendered", data: "<main>A's own body</main>", contentType: "text/html", extension: "html" });
      },
    };
    const withFull = configSchema.parse({ ...config, formats: ["html"], llms: { full: true } });
    const delivery = await createDeliveryStatic(withFull, { content, site, renderer, blobs, db, logger: fakeLogger() });
    put("a", { slug__de: "x", title__de: "A", status__de: "published" });
    expectOk(await delivery.publish("pages", "a"));
    expect(blobs.blobs.has("site/x/index.html")).toBe(true);

    const rowA = expectOk(await db.findOne<{ id: string }>(STATUS, { type: "pages", docId: "a", locale: "de" }))!;
    expectOk(await db.updateMany(STATUS, { id: rowA.id }, { path: "/y" }));

    expectOk(await delivery.publish("pages", "a"));
    expect(blobs.blobs.has("site/x/index.html")).toBe(true);

    expectOk(await delivery.exportLlmsFull());
    const full = blobs.blobs.get("site/llms-full.txt");
    expect(full).toBeDefined();
    expect(new TextDecoder().decode(full!.data)).toContain("A's own body");
  });

  it("unpublish of a row moved by an older process removes its files at its current path", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("a", { slug__de: "x", title__de: "A", status__de: "published" });
    expectOk(await delivery.publish("pages", "a"));
    const rowA = expectOk(await db.findOne<{ id: string }>(STATUS, { type: "pages", docId: "a", locale: "de" }))!;
    blobs.blobs.delete("site/x/index.html");
    blobs.blobs.set("site/y/index.html", { data: new TextEncoder().encode("<h1>A</h1>"), contentType: "text/html" });
    expectOk(await db.updateMany(STATUS, { id: rowA.id }, { path: "/y" }));

    expect(expectOk(await delivery.unpublish("pages", "a"))).toBe(2);
    expect(blobs.blobs.has("site/y/index.html")).toBe(false);
  });

  it("removing a path's files never touches a key recorded under a different path, even if it slipped into the same row's map", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("z", { slug__de: "z", title__de: "Z", status__de: "published" });
    expectOk(await delivery.publish("pages", "z"));
    expect(blobs.blobs.has("site/z/index.html")).toBe(true);

    put("a", { slug__de: "x", title__de: "A", status__de: "published" });
    expectOk(await delivery.publish("pages", "a"));
    const rowA = expectOk(await db.findOne<{ id: string }>(STATUS, { type: "pages", docId: "a", locale: "de" }))!;
    expectOk(
      await db.updateMany(
        STATUS,
        { id: rowA.id },
        { writtenKeys: { html: "site/x/index.html", stray: "site/z/index.html" } },
      ),
    );

    expect(expectOk(await delivery.unpublish("pages", "a"))).toBe(2);
    expect(blobs.blobs.has("site/x/index.html")).toBe(false);
    expect(blobs.blobs.has("site/z/index.html")).toBe(true);
  });

  it("a transient failure checking ownership of a failed render's new path is logged, not returned, since the status write already succeeded", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const fake = createFakePersistence();
    let failNextCount = false;
    const db: Persistence = {
      ...fake,
      count: (collection, filter) => {
        if (failNextCount && collection === STATUS) {
          failNextCount = false;
          return Promise.resolve(err(failure("TRANSIENT", "store busy")));
        }
        return fake.count(collection, filter);
      },
    };
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "alt", title__de: "Alt", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    put("p1", { slug__de: "neu" });
    const failingBlobs = failingPutOnce(blobs, (key) => key === "site/neu/index.pdf");
    const delivery2 = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs: failingBlobs, db, logger: fakeLogger() },
    );
    failNextCount = true;
    const status = expectOk(await delivery2.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "error", path: "/alt" });
  });

  it("a switch to draft whose file removal fails records the removal, and the next recovery pass removes the file", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const store = switchableRemove(blobs);
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs: store, db, logger: fakeLogger() },
      clock.now,
    );
    put("p1", { slug__de: "angebot", title__de: "Angebot", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    store.failFor("site/angebot/index.html");
    put("p1", { status__de: "draft" });
    const status = expectOk(await delivery.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({
      state: "error",
      path: "/angebot",
      stale: true,
      error: refused(clock, "withdrawn").error,
    });
    expect(blobs.blobs.has("site/angebot/index.html")).toBe(true);
    expect((await rowOf(db, "p1"))?.pendingRemoval).toEqual([
      { path: "/angebot", keys: ["site/angebot/index.html"], own: false, hashed: true, ...refused(clock, "withdrawn") },
    ]);

    clock.pass();
    expectOk(await delivery.resumeStale());
    expect(blobs.blobs.has("site/angebot/index.html")).toBe(true);
    expect(await pendingCount(db)).toBe(1);

    store.heal();
    clock.pass();
    expectOk(await delivery.resumeStale());
    expect(blobs.blobs.has("site/angebot/index.html")).toBe(false);
    expect((await rowOf(db, "p1"))?.pendingRemoval).toBeNull();
    expect(await pendingCount(db)).toBe(0);
  });

  it("the recovery pass leaves a pending removal younger than claimTtlSeconds to the render that recorded it", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const store = switchableRemove(blobs);
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs: store, db, logger: fakeLogger() },
      clock.now,
    );
    put("p1", { slug__de: "angebot", title__de: "Angebot", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    store.failFor("site/angebot/index.html");
    put("p1", { status__de: "draft" });
    expectOk(await delivery.publish("pages", "p1"));
    store.heal();

    expectOk(await delivery.resumeStale());
    expect(blobs.blobs.has("site/angebot/index.html")).toBe(true);
    expect(await pendingCount(db)).toBe(1);

    clock.pass();
    expectOk(await delivery.resumeStale());
    expect(blobs.blobs.has("site/angebot/index.html")).toBe(false);
    expect(await pendingCount(db)).toBe(0);
  });

  it("a republish to the path a failed draft switch left removes the formats it no longer writes", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const store = switchableRemove(blobs);
    const db = createFakePersistence();
    const deps = { content, site, renderer: fakeRenderer(), blobs: store, db, logger: fakeLogger() };
    const wide = await createDeliveryStatic({ ...config, formats: ["html", "pdf"] }, deps, clock.now);
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await wide.publish("pages", "p1"));
    store.failFor("site/seite/index.html", "site/seite/index.pdf");
    put("p1", { status__de: "draft" });
    expectOk(await wide.publish("pages", "p1"));
    expect((await rowOf(db, "p1"))?.pendingRemoval).toEqual([
      {
        path: "/seite",
        keys: ["site/seite/index.html", "site/seite/index.pdf"],
        own: false,
        hashed: true,
        ...refused(clock, "withdrawn"),
      },
    ]);
    store.heal();

    const narrow = await createDeliveryStatic({ ...config, formats: ["html"] }, deps, clock.now);
    put("p1", { status__de: "published" });
    expectOk(await narrow.publish("pages", "p1"));
    expect(blobs.blobs.has("site/seite/index.html")).toBe(true);
    expect(blobs.blobs.has("site/seite/index.pdf")).toBe(false);
    expect(await pendingCount(db)).toBe(0);
  });

  it("the recovery pass removes the formats a row no longer writes at the path a pending entry names as its current one", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
      clock.now,
    );
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    blobs.blobs.set("site/seite/index.pdf", { data: new TextEncoder().encode("%PDF"), contentType: "application/pdf" });
    const row = (await rowOf(db, "p1"))!;
    expectOk(
      await db.updateMany(
        STATUS,
        { id: row.id },
        { pendingRemoval: [{ path: "/seite", keys: ["site/seite/index.html", "site/seite/index.pdf"], own: false }] },
      ),
    );

    clock.pass();
    expectOk(await delivery.resumeStale());
    expect(blobs.blobs.has("site/seite/index.html")).toBe(true);
    expect(blobs.blobs.has("site/seite/index.pdf")).toBe(false);
    expect(await pendingCount(db)).toBe(0);
  });

  it("a removal that succeeds right away leaves no pending removal on the row", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
    );
    put("p1", { slug__de: "alt", title__de: "Alt", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    put("p1", { slug__de: "neu" });
    expectOk(await delivery.publish("pages", "p1"));
    put("p1", { status__de: "draft" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(blobs.blobs.has("site/alt/index.html")).toBe(false);
    expect(blobs.blobs.has("site/neu/index.html")).toBe(false);
    expect((await rowOf(db, "p1"))?.pendingRemoval).toBeNull();
    expect(await pendingCount(db)).toBe(0);
  });

  it("a rename whose removal of the old path fails is finished by the next recovery pass", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const store = switchableRemove(blobs);
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs: store, db, logger: fakeLogger() },
      clock.now,
    );
    put("p1", { slug__de: "alt", title__de: "Alt", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    store.failFor("site/alt/index.html");
    put("p1", { slug__de: "neu" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(blobs.blobs.has("site/alt/index.html")).toBe(true);
    expect((await rowOf(db, "p1"))?.pendingRemoval).toEqual([
      { path: "/alt", keys: ["site/alt/index.html"], own: false, hashed: true, ...refused(clock, "moved") },
    ]);

    store.heal();
    clock.pass();
    expectOk(await delivery.resumeStale());
    expect(blobs.blobs.has("site/alt/index.html")).toBe(false);
    expect(blobs.blobs.has("site/neu/index.html")).toBe(true);
    expect(await pendingCount(db)).toBe(0);
  });

  it("a rename that fails partway and cannot remove its new-path files leaves them to the next recovery pass", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs, db, logger: fakeLogger() },
      clock.now,
    );
    put("p1", { slug__de: "alt", title__de: "Alt", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));

    const store = switchableRemove(blobs);
    store.failFor("site/neu/index.html");
    const failingPut = failingPutOnce(blobs, (key) => key === "site/neu/index.pdf");
    const failingBlobs: Blobstore = { ...store, put: (key, data, options) => failingPut.put(key, data, options) };
    const delivery2 = await createDeliveryStatic(
      { ...config, formats: ["html", "pdf"] },
      { content, site, renderer: fakeRenderer(), blobs: failingBlobs, db, logger: fakeLogger() },
      clock.now,
    );
    put("p1", { slug__de: "neu" });
    const status = expectOk(await delivery2.publish("pages", "p1"));
    expect(status.find((s) => s.locale === "de")).toMatchObject({ state: "error", path: "/alt" });
    expect(blobs.blobs.has("site/neu/index.html")).toBe(true);
    expect((await rowOf(db, "p1"))?.pendingRemoval).toEqual([
      {
        path: "/neu",
        keys: ["site/neu/index.html", "site/neu/index.pdf"],
        own: false,
        hashed: true,
        ...refused(clock, "moved"),
      },
    ]);

    store.heal();
    clock.pass();
    expectOk(await delivery2.resumeStale());
    expect(blobs.blobs.has("site/neu/index.html")).toBe(false);
    expect(blobs.blobs.has("site/alt/index.html")).toBe(true);
    expect(blobs.blobs.has("site/alt/index.pdf")).toBe(true);
    expect(await pendingCount(db)).toBe(0);
  });

  it("the recovery pass removes nothing at a path another output has taken over since, and settles the pending removal", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const store = switchableRemove(blobs);
    const db = createFakePersistence();
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs: store, db, logger: fakeLogger() },
      clock.now,
    );
    put("p1", { slug__de: "angebot", title__de: "Eins", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    store.failFor("site/angebot/index.html");
    put("p1", { status__de: "draft" });
    expectOk(await delivery.publish("pages", "p1"));
    store.heal();
    put("p2", { slug__de: "angebot", title__de: "Zwei", status__de: "published" });
    expectOk(await delivery.publish("pages", "p2"));
    expect(new TextDecoder().decode(blobs.blobs.get("site/angebot/index.html")!.data)).toContain("Zwei");

    clock.pass();
    expectOk(await delivery.resumeStale());
    expect(new TextDecoder().decode(blobs.blobs.get("site/angebot/index.html")!.data)).toContain("Zwei");
    expect(await pendingCount(db)).toBe(0);
  });

  it("a key a later render writes again is kept, by the render and by the recovery pass", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const store = switchableRemove(blobs);
    const db = createFakePersistence();
    const deps = { content, site, renderer: fakeRenderer(), blobs: store, db, logger: fakeLogger() };
    const wide = await createDeliveryStatic({ ...config, formats: ["html", "pdf"] }, deps, clock.now);
    put("p1", { slug__de: "seite", title__de: "Seite", status__de: "published" });
    expectOk(await wide.publish("pages", "p1"));
    store.failFor("site/seite/index.pdf");
    const narrow = await createDeliveryStatic({ ...config, formats: ["html"] }, deps, clock.now);
    expectOk(await narrow.publish("pages", "p1"));
    expect((await rowOf(db, "p1"))?.pendingRemoval).toEqual([
      { path: "/seite", keys: ["site/seite/index.pdf"], own: true, ...refused(clock, "moved") },
    ]);
    store.heal();

    expectOk(await wide.publish("pages", "p1"));
    expect(blobs.blobs.has("site/seite/index.pdf")).toBe(true);
    expect((await rowOf(db, "p1"))?.pendingRemoval).toBeNull();

    const row = (await rowOf(db, "p1"))!;
    expect(row.writtenKeys).toMatchObject({ pdf: "site/seite/index.pdf" });
    expectOk(
      await db.updateMany(
        STATUS,
        { id: row.id },
        { pendingRemoval: [{ path: "/seite", keys: ["site/seite/index.pdf"], own: true }] },
      ),
    );
    clock.pass();
    expectOk(await wide.resumeStale());
    expect(blobs.blobs.has("site/seite/index.pdf")).toBe(true);
    expect(await pendingCount(db)).toBe(0);
  });

  it("a draft whose removal failed and that is then unpublished keeps its tombstone until the recovery pass has removed the file", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const store = switchableRemove(blobs);
    const db = createFakePersistence();
    let clock = 1_000_000;
    const delivery = await createDeliveryStatic(
      { ...config, formats: ["html"] },
      { content, site, renderer: fakeRenderer(), blobs: store, db, logger: fakeLogger() },
      () => clock,
    );
    put("p1", { slug__de: "angebot", title__de: "Angebot", status__de: "published" });
    expectOk(await delivery.publish("pages", "p1"));
    store.failFor("site/angebot/index.html");
    put("p1", { status__de: "draft" });
    expectOk(await delivery.publish("pages", "p1"));
    expect(expectOk(await delivery.unpublish("pages", "p1"))).toBe(2);
    expect(await rowOf(db, "p1")).toMatchObject({
      state: "deleted",
      pendingRemoval: [{ path: "/angebot", keys: ["site/angebot/index.html"], own: false }],
    });

    clock += 3_600_000;
    expectOk(await delivery.resumeStale());
    expect(blobs.blobs.has("site/angebot/index.html")).toBe(true);
    expect((await rowOf(db, "p1"))?.state).toBe("deleted");

    store.heal();
    expectOk(await delivery.resumeStale());
    expect(blobs.blobs.has("site/angebot/index.html")).toBe(false);
    expect(await rowOf(db, "p1")).toBeNull();
    expect(await pendingCount(db)).toBe(0);
  });

  it("records and resumes a pending removal on a real SQLite store", async () => {
    const clock = testClock();
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const store = switchableRemove(blobs);
    const db = createPersistenceSqlite({ file: ":memory:" });
    try {
      const delivery = await createDeliveryStatic(
        { ...config, formats: ["html"] },
        { content, site, renderer: fakeRenderer(), blobs: store, db, logger: fakeLogger() },
        clock.now,
      );
      put("p1", { slug__de: "angebot", title__de: "Angebot", status__de: "published" });
      expectOk(await delivery.publish("pages", "p1"));
      expect(await pendingCount(db)).toBe(0);
      store.failFor("site/angebot/index.html");
      put("p1", { status__de: "draft" });
      expectOk(await delivery.publish("pages", "p1"));
      expect((await rowOf(db, "p1"))?.pendingRemoval).toEqual([
        {
          path: "/angebot",
          keys: ["site/angebot/index.html"],
          own: false,
          hashed: true,
          ...refused(clock, "withdrawn"),
        },
      ]);
      expect(await pendingCount(db)).toBe(1);
      store.heal();
      clock.pass();
      expectOk(await delivery.resumeStale());
      expect(blobs.blobs.has("site/angebot/index.html")).toBe(false);
      expect((await rowOf(db, "p1"))?.pendingRemoval).toBeNull();
      expect(await pendingCount(db)).toBe(0);
      await delivery.close();
    } finally {
      db.close();
    }
  });
});

describe("rewriteMedia (pure), removed", () => {
  it("rewriteMedia is no longer exported from ./impl", async () => {
    const impl = await import("./impl.ts");
    expect(Reflect.has(impl, "rewriteMedia")).toBe(false);
    expect(Reflect.has(impl, "MediaMatch")).toBe(false);
    expect(Reflect.has(impl, "contentTypeByExtension")).toBe(false);
  });
});
