import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { CHANGES } from "./constants.ts";
import {
  createDeliveryStatic,
  DEPENDENCIES,
  DEPENDENCY_SETS,
  INDEXES_STALE,
  STATE,
  STATUS,
  type Delivery,
  type PublishStatus,
  type StatusRow,
} from "./impl.ts";
import { configSchema } from "./module.ts";

const HOUR = 3_600_000;
const FIELDS: Record<string, FieldDefinition> = {
  slug: { type: "slug", required: true, localized: true },
  title: { type: "text", localized: true },
  status: { type: "enum", options: ["draft", "published"], localized: true },
};
const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: FIELDS }, news: { kind: "multi", fields: FIELDS } },
};

const instances: Delivery[] = [];
const databases: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
  for (const database of databases.splice(0)) database.close();
});

async function site(more: Record<string, unknown> = {}, db: Persistence = createFakePersistence()) {
  const content = await createContentDefault(model, db);
  const files = new Map<string, string | Uint8Array>();
  const refused = new Set<string>();
  const state = { down: false, unlisted: false };
  const reads = { listings: 0, documents: 0 };
  const list = content.list.bind(content);
  content.list = async (...args) => {
    const page = await list(...args);
    if (page.ok) reads.documents += page.value.items.length;
    return page;
  };
  const blobs: Blobstore = {
    async put(key, data) {
      if (refused.has(`put ${key}`))
        return err(storageFailure("cannot write a file", Object.assign(new Error("full"), { code: "ENOSPC" })));
      files.set(key, data);
      return ok();
    },
    async get(key) {
      const data = files.get(key);
      return ok(data === undefined ? null : typeof data === "string" ? new TextEncoder().encode(data) : data);
    },
    async remove(key) {
      if (refused.has(key))
        return err(storageFailure("cannot remove a file", Object.assign(new Error("denied"), { code: "EACCES" })));
      files.delete(key);
      return ok();
    },
    move: () => Promise.reject(new Error("n/a")),
    async list(prefix) {
      reads.listings += 1;
      if (state.unlisted) return err(failure("TRANSIENT", "the store does not answer"));
      return ok(
        [...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.length })),
      );
    },
  };
  const hooks: { render?: (path: string) => Promise<void> } = {};
  const redirected = new Set<string>();
  const gone = new Set<string>();
  const renderer: Renderer = {
    formats: () => ["html", "pdf"],
    async render({ path, format }) {
      await hooks.render?.(path);
      if (state.down) throw new Error("renderer unavailable");
      if (gone.has(path)) return ok({ kind: "withheld", reason: "gone" });
      if (redirected.has(path)) return ok({ kind: "withheld", reason: "redirected", target: "/ziel" });
      return ok({
        kind: "rendered",
        data: `${format} of ${path}`,
        contentType: format === "pdf" ? "application/pdf" : "text/html",
        extension: format,
      });
    },
  };
  const lines: Array<{ message: string; data: unknown }> = [];
  const note = (message: string, data?: unknown): void => void lines.push({ message, data });
  const logger: Logger = { step() {}, info() {}, warn: note, error: note };
  const asked: string[] = [];
  let offset = 0;
  const start = async (changed: Record<string, unknown> = {}): Promise<Delivery> => {
    const config = configSchema.parse({
      movedFilesSeconds: 0,
      types: { pages: {}, news: {} },
      prefix: "site/",
      siteUrl: "https://example.org",
      precompress: true,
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
        events: { emit: async (name) => void asked.push(name), on: () => () => {} },
      },
      () => Date.now() + offset,
    );
    instances.push(delivery);
    return delivery;
  };
  let delivery = await start();
  const publish = async (id: string, type = "pages"): Promise<void> => void expectOk(await delivery.publish(type, id));
  const lose = async (drop: () => Promise<void>, changed?: Record<string, unknown>): Promise<void> => {
    await delivery.close();
    await drop();
    state.down = true;
    delivery = await start(changed);
  };
  return {
    db,
    content,
    files,
    refused,
    state,
    reads,
    lines,
    told: () => lines.filter(({ message }) => message.includes("no status row names")),
    redirected,
    gone,
    asked,
    now: () => delivery,
    another: () => start(),
    text: (key: string): string => Buffer.from(files.get(key) ?? "").toString(),
    holdRender(at: string) {
      let reach = (): void => {};
      let release = (): void => {};
      const reached = new Promise<void>((resolve) => (reach = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      hooks.render = async (path) => {
        if (path !== at) return;
        reach();
        await released;
      };
      return { reached, release: () => release() };
    },
    publish,
    pages: (): string[] => [...files.keys()].filter((key) => /index\.(html|pdf)(\.gz)?$/.test(key)).sort(),
    row: async (docId: string, locale = "de"): Promise<StatusRow | null> =>
      expectOk(await db.findOne<StatusRow>(STATUS, { type: "pages", docId, locale })),
    status: async (id: string, locale = "de"): Promise<PublishStatus | undefined> =>
      expectOk(await delivery.status("pages", id)).find((one) => one.locale === locale),
    async page(slug: string, type = "pages"): Promise<string> {
      const { id } = expectOk(await content.create(type, { slug, title: slug, status: "published" }, { locale: "de" }));
      await publish(id, type);
      return id;
    },
    async save(id: string, values: Record<string, unknown>, locale = "de"): Promise<void> {
      expectOk(await content.update("pages", id, values, { locale }));
      await publish(id);
    },
    async remove(id: string): Promise<void> {
      expectOk(await content.remove("pages", id));
      expectOk(await delivery.unpublish("pages", id));
    },
    async pass(): Promise<void> {
      offset += HOUR;
      expectOk(await delivery.resumeStale());
    },
    async restart(changed?: Record<string, unknown>): Promise<void> {
      await lose(async () => {}, changed);
    },
    loseAll: (changed?: Record<string, unknown>): Promise<void> =>
      lose(async () => {
        for (const collection of [STATUS, STATE, DEPENDENCIES, DEPENDENCY_SETS, CHANGES])
          expectOk(await db.deleteMany(collection, {}));
      }, changed),
    loseRows: (docId?: string): Promise<void> =>
      lose(async () => void expectOk(await db.deleteMany(STATUS, docId === undefined ? {} : { docId }))),
  };
}

type Site = Awaited<ReturnType<typeof site>>;

const at = (...paths: string[]): string[] =>
  paths.flatMap((path) => [`site${path}/index.html`, `site${path}/index.html.gz`]).sort();
const online = (s: Site, path: string): string[] => s.pages().filter((key) => at(path).includes(key));

async function twoPages(more?: Record<string, unknown>, db?: Persistence) {
  const s = await site(more, db);
  const [a, b] = [await s.page("a"), await s.page("b")];
  await s.save(b, { slug: "b", title: "b", status: "published" }, "en");
  expectOk(await s.now().exportIndexes());
  return { s, a, b };
}

const LOST: Array<[string, (s: Site, b: string) => Promise<void>]> = [
  ["the delivery state was lost", (s) => s.loseAll()],
  ["the database was restored without the rows of the page", (s, b) => s.loseRows(b)],
];

const BETWEEN: Array<[string, (s: Site, a: string, b: string) => Promise<void>]> = [
  ["right after the start", async () => {}],
  ["after the pages were marked for their render", async (s) => void expectOk(await s.now().checkBuild("next"))],
  ["after another start", (s) => s.restart()],
  ["after its render failed", (s, _a, b) => s.publish(b)],
  [
    "after its render failed for the last time",
    async (s, _a, b) => {
      for (let i = 0; i < 6; i++) await s.now().republishOutput({ type: "pages", docId: b, locale: "de" });
    },
  ],
  [
    "after another page was rendered and exported",
    async (s, a) => {
      s.state.down = false;
      await s.publish(a);
      s.state.down = true;
      expectOk(await s.now().exportIndexes());
      await s.pass();
    },
  ],
];

const GOES: Array<[string, (s: Site, b: string) => Promise<void>, string[]]> = [
  ["set to draft in one language", (s, b) => s.save(b, { status: "draft" }), ["/a", "/en/b"]],
  [
    "set to draft in every language",
    async (s, b) => {
      await s.save(b, { status: "draft" });
      await s.save(b, { status: "draft" }, "en");
    },
    ["/a"],
  ],
  ["deleted", (s, b) => s.remove(b), ["/a"]],
  ["taken offline by the delivery alone", async (s, b) => void expectOk(await s.now().unpublish("pages", b)), ["/a"]],
];

describe.each(LOST)("a page after %s", (_lost, lose) => {
  describe.each(BETWEEN)("%s", (_when, between) => {
    it.each(GOES)("goes offline when it is %s", async (_what, go, left) => {
      const { s, a, b } = await twoPages();
      expect(s.pages()).toEqual(at("/a", "/b", "/en/b"));
      await lose(s, b);
      await between(s, a, b);
      await go(s, b);
      expect(s.pages()).toEqual(at(...left));
      await s.pass();
      expect(s.pages()).toEqual(at(...left));
      expect((await s.status(b))?.state ?? "draft").toBe("draft");
    });

    it("leaves its old address with the first render at another one, and not before", async () => {
      const { s, a, b } = await twoPages();
      await lose(s, b);
      await between(s, a, b);
      await s.save(b, { slug: "neu" });
      expect(s.pages()).toEqual(at("/a", "/b", "/en/b"));
      s.state.down = false;
      await s.publish(b);
      expect(s.pages()).toEqual(at("/a", "/en/b", "/neu"));
    });

    it.each(GOES.filter(([what]) => !what.includes("language")))(
      "is shown as online with the reason while the store refuses to delete its file: %s",
      async (_what, go) => {
        const { s, a, b } = await twoPages();
        await lose(s, b);
        await between(s, a, b);
        s.refused.add("site/b/index.html");
        await go(s, b);
        expect(online(s, "/b")).toEqual(["site/b/index.html"]);
        expect(await s.status(b)).toMatchObject({
          state: "error",
          path: "/b",
          error: expect.stringContaining(
            "the withdrawn page could not be deleted from the storage and is still online",
          ) as unknown,
        });
        s.refused.clear();
        await s.pass();
        expect(online(s, "/b")).toEqual([]);
        expect(await s.status(b)).toBeUndefined();
      },
    );
  });

  it("is replaced by its own render", async () => {
    const { s, b } = await twoPages();
    await lose(s, b);
    s.state.down = false;
    await s.publish(b);
    expect(s.pages()).toEqual(at("/a", "/b", "/en/b"));
    expect(await s.row(b)).toMatchObject({ state: "live", path: "/b", pendingRemoval: null });
    expect(s.files.get("site/b/index.html")).toEqual(new TextEncoder().encode("html of /b"));
  });

  it("goes also after a render that stored a part of its files", async () => {
    const { s, b } = await twoPages();
    await lose(s, b);
    s.state.down = false;
    s.refused.add("put site/b/index.html.gz");
    await s.publish(b);
    expect(online(s, "/b")).toEqual(["site/b/index.html"]);
    expect(await s.status(b)).toMatchObject({ state: "error" });
    await s.remove(b);
    expect(s.pages()).toEqual(at("/a"));
  });

  it("goes with the files of every configured format", async () => {
    const { s, b } = await twoPages({ formats: ["html", "pdf"] });
    expect(s.pages()).toContain("site/b/index.pdf");
    await lose(s, b);
    await s.remove(b);
    expect(s.pages()).toEqual([...at("/a"), "site/a/index.pdf"].sort());
  });

  it("goes when its address is redirected and redirectedFiles is remove", async () => {
    const { s, b } = await twoPages({ redirectedFiles: "remove" });
    await lose(s, b);
    s.state.down = false;
    s.redirected.add("/b");
    await s.publish(b);
    expect(s.pages()).toEqual(at("/a", "/en/b"));
  });

  it("stays when its address is redirected and redirectedFiles is keep", async () => {
    const { s, b } = await twoPages({ redirectedFiles: "keep" });
    await lose(s, b);
    s.state.down = false;
    s.redirected.add("/b");
    await s.publish(b);
    expect(online(s, "/b")).toEqual(at("/b"));
    expect(await s.status(b)).toMatchObject({ state: "withheld", path: "/b", withheld: { filesKept: true } });
    await s.remove(b);
    expect(online(s, "/b")).toEqual([]);
  });

  it("goes also when the store did not list its files at the start", async () => {
    for (const late of ["failing", "empty"]) {
      const { s, b } = await twoPages();
      const stored = new Map(s.files);
      if (late === "failing") s.state.unlisted = true;
      else s.files.clear();
      await lose(s, b);
      s.state.unlisted = false;
      for (const [key, data] of stored) s.files.set(key, data);
      if (late === "empty") expectOk(await s.now().checkBuild("next"));
      await s.pass();
      await s.remove(b);
      expect(s.pages(), late).toEqual(at("/a"));
    }
  });
});

describe("a file that is not the withdrawn page's", () => {
  it.each(LOST)(
    "stays after %s: a page of the site's own, another site, the address of a draft, an asset and a reserved path",
    async (_lost, lose) => {
      const reserved = { reservedPaths: ["/_data"] };
      const { s, b } = await twoPages(reserved);
      const { id: draft } = expectOk(
        await s.content.create("pages", { slug: "eigene", title: "Entwurf", status: "draft" }, { locale: "de" }),
      );
      const own = [
        "site/eigene/index.html",
        "site/hand/index.html",
        "site/b/unten/index.html",
        "site/shop/index.html",
        "site/shop/robots.txt",
        "site/b/bild.png",
        "site/b/index.md",
        "site/_data/index.html",
      ];
      for (const key of own) s.files.set(key, "own");
      await lose(s, b);
      await s.publish(draft);
      await s.save(b, { status: "draft" });
      await s.remove(b);
      await s.remove(draft);
      await s.pass();
      expect(own.filter((key) => s.files.get(key) !== "own")).toEqual([]);
      expect(s.pages().filter((key) => at("/b", "/en/b").includes(key))).toEqual([]);
    },
  );

  it.each<[string, Record<string, unknown>, ((s: Site) => Set<string>)?]>([
    ["redirected, with redirectedFiles remove", { redirectedFiles: "remove" }, (s) => s.redirected],
    ["redirected, with redirectedFiles keep", { redirectedFiles: "keep" }, (s) => s.redirected],
    ["gone", {}, (s) => s.gone],
    ["not rendered yet", {}],
  ])(
    "stays when it is the home page of another site at the address of a page that is %s",
    async (_what, config, answered) => {
      for (const file of ["robots.txt", "sitemap.xml", "llms.txt"]) {
        const { s } = await twoPages(config);
        const { id: shop } = expectOk(
          await s.content.create("pages", { slug: "shop", title: "shop", status: "published" }, { locale: "de" }),
        );
        const own = [
          `site/shop/${file}`,
          "site/shop/index.html",
          "site/shop/index.html.gz",
          "site/shop/kasse/index.html",
        ];
        for (const key of own) s.files.set(key, "own");
        await s.loseAll();
        if (answered !== undefined) {
          s.state.down = false;
          answered(s).add("/shop");
          await s.publish(shop);
        }
        await s.pass();
        expect(
          own.filter((key) => s.files.get(key) !== "own"),
          file,
        ).toEqual([]);
        await s.remove(shop);
        await s.pass();
        expect(
          own.filter((key) => s.files.get(key) !== "own"),
          file,
        ).toEqual([]);
      }
    },
  );

  it("stays when it lies below the directory of another site", async () => {
    const { s, b } = await twoPages();
    s.files.set("site/en/robots.txt", "own");
    await s.loseAll();
    await s.remove(b);
    expect(s.pages()).toEqual(at("/a", "/en/b"));
  });

  it("stays when another published page was rendered at the address", async () => {
    const { s, b } = await twoPages();
    const { id: twin } = expectOk(
      await s.content.create("news", { slug: "b", title: "Zwilling", status: "published" }, { locale: "de" }),
    );
    await s.loseAll();
    s.state.down = false;
    await s.publish(twin, "news");
    s.state.down = true;
    await s.save(b, { status: "draft" });
    await s.pass();
    expect(online(s, "/b")).toEqual(at("/b"));
  });

  it("goes with the page while another published page at the address is not rendered yet, which is rendered next", async () => {
    const { s, b } = await twoPages();
    const { id: twin } = expectOk(
      await s.content.create("news", { slug: "b", title: "Zwilling", status: "published" }, { locale: "de" }),
    );
    await s.loseAll();
    await s.save(b, { status: "draft" });
    expect(online(s, "/b")).toEqual([]);
    s.state.down = false;
    expect(expectOk(await s.now().republishOutput({ type: "news", docId: twin, locale: "de" }))).toEqual({
      rendered: true,
      state: "live",
    });
    expect(online(s, "/b")).toEqual(at("/b"));
  });

  it("is listed while its first render runs, and is recorded by a process that starts meanwhile", async () => {
    const { s, a, b } = await twoPages();
    await s.loseAll();
    s.state.down = false;
    await s.publish(a);
    expectOk(await s.db.deleteMany(STATUS, { docId: b }));
    const held = s.holdRender("/b");
    const late = s.now().publish("pages", b);
    await held.reached;
    expect(await s.row(b)).toMatchObject({ state: "draft", writtenKeys: null, staleToken: null });
    expectOk(await s.now().exportIndexes());
    expect(s.text("site/sitemap.xml")).toContain("<loc>https://example.org/b</loc>");
    await s.another();
    expect(await s.row(b)).toMatchObject({
      state: "draft",
      writtenKeys: { html: "site/b/index.html" },
      staleToken: expect.any(String) as unknown,
    });
    held.release();
    expectOk(await late);
    expectOk(await s.now().republishOutput({ type: "pages", docId: b, locale: "de" }));
    expect(await s.row(b)).toMatchObject({ state: "live", path: "/b", staleToken: null });
    expect(online(s, "/b")).toEqual(at("/b"));
  });

  it.each(["has no status row", "has a status row that names no file"])(
    "goes when the page is withdrawn after a process recorded it during a render that fails, and the page %s",
    async (which) => {
      const { s, b } = await twoPages();
      await s.loseAll();
      if (which === "has no status row") expectOk(await s.db.deleteMany(STATUS, { docId: b }));
      else {
        await s.publish(b);
        expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: b, locale: "de" }, { writtenKeys: {} }));
      }
      const held = s.holdRender("/b");
      const late = s.now().publish("pages", b);
      await held.reached;
      await s.another();
      held.release();
      expectOk(await late);
      await s.save(b, { status: "draft" });
      expect(online(s, "/b")).toEqual([]);
      expect(await s.row(b)).toMatchObject({ state: "draft", writtenKeys: {}, pendingRemoval: null });
    },
  );

  it("goes when a process records it while the page is withdrawn after its first render was cut off", async () => {
    const { s, b } = await twoPages();
    await s.loseAll();
    expectOk(await s.db.deleteMany(STATUS, { docId: b }));
    s.holdRender("/b");
    void s.now().publish("pages", b);
    await expect.poll(() => s.row(b)).toMatchObject({ state: "draft", writtenKeys: null });
    const updateMany = s.db.updateMany.bind(s.db);
    s.db.updateMany = async (...args: Parameters<typeof updateMany>) => {
      if (args[0] === STATUS && Reflect.get(args[2], "state") === "draft") {
        s.db.updateMany = updateMany;
        expectOk(await s.content.update("pages", b, { status: "published" }, { locale: "de" }));
        await s.another();
        expectOk(await s.content.update("pages", b, { status: "draft" }, { locale: "de" }));
      }
      return updateMany(...args);
    };
    await s.save(b, { status: "draft" });
    expect(online(s, "/b")).toEqual([]);
  });

  it("goes when a process records it while the page is unpublished after its first render was cut off", async () => {
    const { s, b } = await twoPages();
    await s.loseAll();
    expectOk(await s.db.deleteMany(STATUS, { docId: b }));
    s.holdRender("/b");
    void s.now().publish("pages", b);
    await expect.poll(() => s.row(b)).toMatchObject({ state: "draft", writtenKeys: null });
    const updateMany = s.db.updateMany.bind(s.db);
    s.db.updateMany = async (...args: Parameters<typeof updateMany>) => {
      if (args[0] === STATUS && Reflect.get(args[2], "state") === "deleted") {
        s.db.updateMany = updateMany;
        await s.another();
      }
      return updateMany(...args);
    };
    expectOk(await s.now().unpublish("pages", b));
    expect(online(s, "/b")).toEqual([]);
  });

  it("is recorded on the row of a failed render, whose status still names the reason", async () => {
    const { s, b } = await twoPages();
    await s.loseAll();
    await s.publish(b);
    expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: b, locale: "de" }, { writtenKeys: {} }));
    await s.another();
    expect(await s.row(b)).toMatchObject({ state: "error", writtenKeys: { html: "site/b/index.html" } });
    expect(await s.status(b)).toMatchObject({ state: "error", reason: "render-threw" });
  });

  it("goes in the other languages when the status of one keeps changing while the page is withdrawn", async () => {
    const { s, b } = await twoPages();
    for (const locale of ["de", "en"]) expectOk(await s.content.update("pages", b, { status: "draft" }, { locale }));
    const updateMany = s.db.updateMany.bind(s.db);
    s.db.updateMany = async (...args: Parameters<typeof updateMany>) => {
      const row = await s.row(b, "de");
      if (args[0] === STATUS && args[1].id === row?.id && Reflect.get(args[2], "state") === "draft")
        expectOk(await updateMany<StatusRow>(STATUS, { docId: b, locale: "de" }, { version: (row?.version ?? 0) + 1 }));
      return updateMany(...args);
    };
    expect(expectErr(await s.now().publish("pages", b), "TRANSIENT").details).toEqual({ reason: "output-contended" });
    expect([...online(s, "/b"), ...online(s, "/en/b")]).toEqual(at("/b"));
  });

  it("is answered as a draft when an earlier release stored the row without the keys of its files", async () => {
    const { s, a } = await twoPages();
    expectOk(
      await s.db.updateMany<StatusRow>(
        STATUS,
        { docId: a, locale: "de" },
        { state: "draft", path: null, writtenKeys: null, sourceRowVersion: null },
      ),
    );
    expect(await s.status(a)).toMatchObject({ state: "draft", stale: false });
  });

  it("stays when the page is published again before the store deleted it", async () => {
    const { s, b } = await twoPages();
    await s.loseAll();
    s.refused.add("site/b/index.html");
    await s.save(b, { status: "draft" });
    s.state.down = false;
    s.refused.clear();
    await s.save(b, { status: "published" });
    await s.pass();
    expect(s.pages()).toEqual(at("/a", "/b", "/en/b"));
  });
});

describe("the start", () => {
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
  ])("records the files of 101 pages on %s once and marks the pages for their render", async (_which, open) => {
    const s = await site({}, open());
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) ids.push(await s.page(`p${i}`));
    await s.loseAll();
    const rows = async (): Promise<StatusRow[]> =>
      expectOk(await s.db.findMany<StatusRow>(STATUS, {}, { sort: { id: "asc" } })).items;
    const recorded = await rows();
    expect(recorded).toHaveLength(101);
    expect(await s.row(ids[100] ?? "")).toMatchObject({
      state: "draft",
      path: null,
      error: null,
      writtenKeys: { html: "site/p100/index.html", "html.gz": "site/p100/index.html.gz" },
      staleAttempts: 0,
      staleToken: expect.any(String) as unknown,
      pendingRemoval: null,
    });
    expect(s.told()).toEqual([
      {
        message:
          "delivery/static: 101 published pages are online, but no status row names the stored files, as after a lost or restored database; they are recorded now, and the pages are rendered again",
        data: { code: "status-rows-missing", count: 101 },
      },
    ]);
    await s.restart();
    await s.pass();
    expect(await rows()).toEqual(recorded);
    expect(s.told()).toHaveLength(1);
  });

  it("neither lists the store nor reads the pages while every published page has a row", async () => {
    const { s, a, b } = await twoPages();
    await s.save(a, { status: "draft" });
    await s.restart();
    await s.restart();
    Object.assign(s.reads, { listings: 0, documents: 0 });
    await s.restart();
    expect(s.reads.listings).toBe(0);
    expect(s.reads.documents).toBeLessThanOrEqual(2);
    expect(await s.row(b)).toMatchObject({ state: "live" });
  });

  it("looks once for the file of a published page that was never published by the delivery, and again when more rows are missing", async () => {
    const { s, b } = await twoPages();
    const { id: saved } = expectOk(
      await s.content.create(
        "pages",
        { slug: "gespeichert", title: "Gespeichert", status: "published" },
        { locale: "de" },
      ),
    );
    const starts = async (): Promise<{ listings: number; exports: number }> => {
      Object.assign(s.reads, { listings: 0 });
      s.asked.length = 0;
      await s.restart();
      const { listings } = s.reads;
      await s.pass();
      expectOk(await s.now().exportIndexes());
      return { listings, exports: s.asked.filter((name) => name === INDEXES_STALE).length };
    };
    await starts();
    expect(await starts()).toEqual({ listings: 0, exports: 0 });
    expect(await starts()).toEqual({ listings: 0, exports: 0 });
    await s.loseRows(b);
    await s.remove(b);
    expect(s.pages()).toEqual(at("/a"));
    await s.pass();
    expectOk(await s.now().exportIndexes());
    s.state.down = false;
    await s.publish(saved);
    await starts();
    await s.loseRows(saved);
    await s.remove(saved);
    expect(s.pages()).toEqual(at("/a"));
  });

  const renderAll = async (s: Site, ...ids: string[]): Promise<void> => {
    s.state.down = false;
    for (const id of ids) await s.publish(id);
    expectOk(await s.now().exportIndexes());
  };

  it("finds the file of another page when as many rows are lost a second time", async () => {
    const { s, a, b } = await twoPages();
    const c = await s.page("c");
    await s.loseRows(a);
    await renderAll(s, a);
    await s.loseRows(c);
    expect(s.told()).toHaveLength(2);
    await s.remove(c);
    await s.remove(b);
    expect(s.pages()).toEqual(at("/a"));
  });

  it("finds the files again when every status row is lost a second time and the rest of the delivery state is kept", async () => {
    const { s, a, b } = await twoPages();
    await s.loseRows();
    await renderAll(s, a, b);
    await s.loseRows();
    expect(s.told()).toHaveLength(2);
    await s.remove(b);
    expect(s.pages()).toEqual(at("/a"));
  });

  it("finds the file of another page after a search that found nothing and a later pass that found a copied file", async () => {
    const { s, a, b } = await twoPages();
    const c = await s.page("c");
    const copied = new Map([...s.files].filter(([key]) => key.startsWith("site/a/")));
    for (const key of copied.keys()) s.files.delete(key);
    await s.loseRows(a);
    expect(s.told()).toHaveLength(0);
    for (const [key, data] of copied) s.files.set(key, data);
    await s.pass();
    expect(s.told()).toHaveLength(1);
    await renderAll(s, a);
    await s.loseRows(c);
    expect(s.told()).toHaveLength(2);
    await s.remove(c);
    await s.remove(b);
    expect(s.pages()).toEqual(at("/a"));
  });

  it.each(["deleteMany", "updateMany"] as const)(
    "looks again with the next pass when the database refuses %s on the delivery state at the start",
    async (call) => {
      const real = createFakePersistence();
      let refuses = false;
      const db: Persistence = {
        ...real,
        [call]: async (collection: string, ...rest: [never, never]) =>
          refuses && collection === STATE
            ? err(failure("TRANSIENT", "the database is locked"))
            : real[call](collection, ...rest),
      };
      const { s, b } = await twoPages({}, db);
      refuses = true;
      await s.loseRows(b);
      expect(await s.row(b)).toBeNull();
      refuses = false;
      await s.pass();
      expect(await s.row(b)).not.toBeNull();
      await s.remove(b);
      expect(s.pages()).toEqual(at("/a"));
    },
  );

  it("looks again at every start while the store lists no page at all", async () => {
    const { s, b } = await twoPages();
    const stored = new Map(s.files);
    s.files.clear();
    await s.loseRows(b);
    for (let starts = 0; starts < 2; starts++) {
      await s.restart();
      expectOk(await s.now().exportIndexes());
    }
    for (const [key, data] of stored) s.files.set(key, data);
    await s.restart();
    await s.remove(b);
    expect(s.pages()).toEqual(at("/a"));
  });

  it("looks for the files again when the restore of the database is reported, also when no row is missing by number", async () => {
    const { s, b } = await twoPages();
    const c = await s.page("c");
    expectOk(await s.now().checkBuild("one"));
    const row = await s.row(b);
    expectOk(await s.db.deleteMany(STATUS, { docId: b, locale: "de" }));
    expectOk(await s.db.createOne(STATUS, { ...row, id: "gone", docId: "gone", path: "/gone" }));
    await s.restart();
    expect(await s.row(b)).toBeNull();
    expectOk(await s.now().checkBuild("one", 42));
    await s.save(b, { status: "draft" });
    await s.remove(c);
    expect(s.pages()).toEqual(at("/a", "/en/b"));
  });

  it("records nothing for a page without a stored file", async () => {
    const s = await site();
    s.state.down = true;
    const a = await s.page("a");
    await s.loseAll();
    expect(await s.row(a)).toBeNull();
    await s.remove(a);
    expect(expectOk(await s.now().readStaleStatus()).failed).toBe(0);
    expect(s.told()).toEqual([]);
  });

  it("leaves a page that was withdrawn while no process ran to the orphan scan, which names its address", async () => {
    const { s, a, b } = await twoPages();
    expectOk(await s.content.update("pages", b, { status: "draft" }, { locale: "de" }));
    await s.loseAll();
    s.state.down = false;
    expectOk(await s.now().checkBuild("next"));
    for (const docId of [a, b])
      for (const locale of ["de", "en"]) await s.now().republishOutput({ type: "pages", docId, locale });
    await s.pass();
    expect(online(s, "/b")).toEqual(at("/b"));
    expect(s.lines).toContainEqual({
      message: expect.stringContaining("have no status row") as unknown,
      data: expect.objectContaining({ code: "orphaned-files", paths: ["/b"] }) as unknown,
    });
  });

  it("goes on without the files while the store does not answer, and says so", async () => {
    const { s } = await twoPages();
    s.state.unlisted = true;
    await s.loseAll();
    expect(s.told()).toEqual([
      {
        message:
          "delivery/static: could not look for the stored files of published pages that no status row names, so such a page stays online when it is withdrawn; the next recovery pass looks again",
        data: expect.anything() as unknown,
      },
    ]);
  });
});
