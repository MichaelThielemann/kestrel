import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, STATE, STATUS, type Delivery, type StatusRow } from "./impl.ts";
import { copyKeyOf, isCompressible } from "./compress.ts";
import { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
      },
    },
  },
};

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

interface Store extends Blobstore {
  files: Map<string, Uint8Array>;
  ops: string[];
  failPut: Set<string>;
  failRemove: { on: boolean };
}

function store(): Store {
  const files = new Map<string, Uint8Array>();
  const ops: string[] = [];
  const failPut = new Set<string>();
  const failRemove = { on: false };
  const raw = (data: Uint8Array | string): Uint8Array =>
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  return {
    files,
    ops,
    failPut,
    failRemove,
    async put(key, data) {
      ops.push(`put ${key}`);
      if (failPut.has(key)) return err(failure("TRANSIENT", `cannot write ${key}`));
      files.set(key, raw(data));
      return ok();
    },
    async get(key) {
      return ok(files.get(key) ?? null);
    },
    async remove(key) {
      ops.push(`remove ${key}`);
      if (failRemove.on) return err(failure("TRANSIENT", `cannot remove ${key}`));
      files.delete(key);
      return ok();
    },
    async move(from, to) {
      const file = files.get(from);
      if (file !== undefined) files.set(to, file);
      files.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok(
        [...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.length })),
      );
    },
  };
}

function rendererWith(script: string): Renderer {
  return {
    formats: () => ["html", "pdf"],
    async render(input) {
      const html = input.format === "html";
      return ok({
        kind: "rendered",
        data: html ? `<h1>${String(input.document.title)}</h1>` : "pdf bytes",
        contentType: html ? "text/html" : "application/pdf",
        extension: input.format,
        assets: html
          ? [
              { path: "/_app/app.js", data: script, contentType: "text/javascript" },
              { path: "/_app/logo.png", data: "png bytes", contentType: "image/png" },
            ]
          : [],
      });
    },
  };
}

interface Options {
  precompress: boolean;
  formats?: string[];
  asset?: string;
  db?: Persistence;
  content?: Content;
  blobs?: Store;
  now?: () => number;
  reservedPaths?: string[];
}

async function setup(options: Options) {
  const db = options.db ?? createFakePersistence();
  const content = options.content ?? (await createContentDefault(model, db));
  const blobs = options.blobs ?? store();
  const config = configSchema.parse({
    movedFilesSeconds: 0,
    types: { pages: { home: "home" } },
    prefix: "site/",
    formats: options.formats ?? ["html"],
    precompress: options.precompress,
    reservedPaths: options.reservedPaths ?? [],
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
  });
  const delivery = await createDeliveryStatic(
    config,
    {
      content,
      site: createSiteDefault(content),
      renderer: rendererWith(options.asset ?? "console.log(1)"),
      blobs,
      db,
      logger: silentLogger,
    },
    options.now,
  );
  instances.push(delivery);
  const create = async (slug: string): Promise<string> =>
    expectOk(await content.create("pages", { slug, title: slug, status: "published" })).id;
  const text = (key: string): string | undefined => {
    const file = blobs.files.get(key);
    return file === undefined ? undefined : new TextDecoder().decode(file);
  };
  const unzipped = (key: string): string | undefined => {
    const file = blobs.files.get(key);
    return file === undefined ? undefined : new TextDecoder().decode(gunzipSync(file));
  };
  return { db, content, blobs, delivery, create, text, unzipped };
}

describe("delivery/static: precompress", () => {
  it("is off by default and then writes no copy", async () => {
    expect(configSchema.parse({ types: { pages: {} } }).precompress).toBe(false);
    const h = await setup({ precompress: false });
    expectOk(await h.delivery.publish("pages", await h.create("seite")));
    expectOk(await h.delivery.exportIndexes());
    expect([...h.blobs.files.keys()].filter((key) => key.endsWith(".gz"))).toEqual([]);
  });

  it("writes a gzip copy of the page, of the text asset and of every text index file, and none of images or other formats", async () => {
    const h = await setup({ precompress: true, formats: ["html", "pdf"] });
    expectOk(await h.delivery.publish("pages", await h.create("seite")));
    expectOk(await h.delivery.exportIndexes());
    const copies = [...h.blobs.files.keys()].filter((key) => key.endsWith(".gz")).sort();
    expect(copies).toEqual([
      "site/_app/app.js.gz",
      "site/llms.txt.gz",
      "site/robots.txt.gz",
      "site/seite/index.html.gz",
      "site/sitemap.xml.gz",
    ]);
    expect(h.unzipped("site/seite/index.html.gz")).toBe(h.text("site/seite/index.html"));
    expect(h.unzipped("site/_app/app.js.gz")).toBe("console.log(1)");
    expect(h.unzipped("site/sitemap.xml.gz")).toBe(h.text("site/sitemap.xml"));
    expect(h.unzipped("site/robots.txt.gz")).toBe(h.text("site/robots.txt"));
  });

  it("removes the copy before it writes the source and writes the copy last", async () => {
    const h = await setup({ precompress: true });
    const id = await h.create("seite");
    expectOk(await h.delivery.publish("pages", id));
    h.blobs.ops.length = 0;
    expectOk(await h.content.update("pages", id, { title: "Neu" }));
    expectOk(await h.delivery.publish("pages", id));
    const page = h.blobs.ops.filter((op) => op.endsWith("seite/index.html") || op.endsWith("seite/index.html.gz"));
    expect(page.slice(0, 3)).toEqual([
      "remove site/seite/index.html.gz",
      "put site/seite/index.html",
      "put site/seite/index.html.gz",
    ]);
    expect(h.unzipped("site/seite/index.html.gz")).toBe("<h1>Neu</h1>");
  });

  it("reports a render as failed when the copy cannot be written, and leaves no copy", async () => {
    const h = await setup({ precompress: true });
    const id = await h.create("seite");
    expectOk(await h.delivery.publish("pages", id));
    h.blobs.failPut.add("site/seite/index.html.gz");
    expectOk(await h.content.update("pages", id, { title: "Neu" }));
    const status = expectOk(await h.delivery.publish("pages", id));
    expect(status[0]).toMatchObject({ state: "error", path: "/seite" });
    expect(status[0]?.error).toMatch(/^could not write the compressed copy of the page: /);
    expect(h.blobs.files.has("site/seite/index.html.gz")).toBe(false);
  });

  it("records the copies as written keys and takes them along when the page moves or is unpublished", async () => {
    const h = await setup({ precompress: true });
    const id = await h.create("alt");
    expectOk(await h.delivery.publish("pages", id));
    const row = expectOk(await h.db.findOne<StatusRow>(STATUS, { docId: id }));
    expect(row?.writtenKeys).toEqual({ html: "site/alt/index.html", "html.gz": "site/alt/index.html.gz" });
    expectOk(await h.content.update("pages", id, { slug: "neu" }));
    expectOk(await h.delivery.publish("pages", id));
    expect(h.blobs.files.has("site/alt/index.html.gz")).toBe(false);
    expect(h.blobs.files.has("site/neu/index.html.gz")).toBe(true);
    expect(expectOk(await h.delivery.unpublish("pages", id))).toBe(1);
    expect([...h.blobs.files.keys()].filter((key) => key.includes("/index.html"))).toEqual([]);
  });

  it("removes the copy a page records before it writes the source while the option is off", async () => {
    const first = await setup({ precompress: true });
    const id = await first.create("seite");
    expectOk(await first.delivery.publish("pages", id));
    await first.delivery.close();
    const second = await setup({ precompress: false, db: first.db, content: first.content, blobs: first.blobs });
    expectOk(await second.content.update("pages", id, { title: "Neu" }));
    second.blobs.ops.length = 0;
    expectOk(await second.delivery.publish("pages", id));
    expect(second.blobs.ops.filter((op) => op.includes("seite/index.html"))).toEqual([
      "remove site/seite/index.html.gz",
      "put site/seite/index.html",
      "remove site/seite/index.html.gz",
    ]);
    expect(second.blobs.files.has("site/seite/index.html.gz")).toBe(false);
    expect(second.text("site/seite/index.html")).toBe("<h1>Neu</h1>");
  });

  it("sends no remove for a copy while the option has always been off, and a failing remove never fails a render", async () => {
    const h = await setup({ precompress: false });
    h.blobs.failRemove.on = true;
    const id = await h.create("seite");
    expect(expectOk(await h.delivery.publish("pages", id))[0]).toMatchObject({ state: "live" });
    expectOk(await h.content.update("pages", id, { title: "Neu" }));
    expect(expectOk(await h.delivery.publish("pages", id))[0]).toMatchObject({ state: "live", error: null });
    expectOk(await h.delivery.exportIndexes());
    expectOk(await h.delivery.resumeStale());
    expect(h.blobs.ops.filter((op) => op.startsWith("remove"))).toEqual([]);
  });

  it("sweeps the copies in the recovery pass, not at start, and stops once the option has not been refreshed for claimTtlSeconds", async () => {
    const clock = { t: 1_000_000 };
    const first = await setup({ precompress: true, now: () => clock.t });
    const id = await first.create("seite");
    expectOk(await first.delivery.publish("pages", id));
    expectOk(await first.delivery.exportIndexes());
    expect([...first.blobs.files.keys()].filter((key) => key.endsWith(".gz")).length).toBe(5);
    await first.delivery.close();
    const second = await setup({
      precompress: false,
      db: first.db,
      content: first.content,
      blobs: first.blobs,
      now: () => clock.t,
    });
    expect([...second.blobs.files.keys()].filter((key) => key.endsWith(".gz")).length).toBe(5);
    expectOk(await second.delivery.resumeStale());
    expect([...second.blobs.files.keys()].filter((key) => key.endsWith(".gz"))).toEqual([]);
    expect(expectOk(await second.db.count(STATE, { id: "precompress" }))).toBe(1);
    expect(second.text("site/seite/index.html")).toBe("<h1>seite</h1>");
    clock.t += 301_000;
    expectOk(await second.delivery.resumeStale());
    expect(expectOk(await second.db.count(STATE, { id: "precompress" }))).toBe(0);
    second.blobs.ops.length = 0;
    expectOk(await second.delivery.resumeStale());
    expect(second.blobs.ops).toEqual([]);
  });

  it("keeps sweeping while an instance with the option on still refreshes the record, as in a rolling deploy", async () => {
    const clock = { t: 1_000_000 };
    const on = await setup({ precompress: true, now: () => clock.t });
    const off = await setup({
      precompress: false,
      db: on.db,
      content: on.content,
      blobs: on.blobs,
      now: () => clock.t,
    });
    const first = await on.create("eins");
    expectOk(await on.delivery.publish("pages", first));
    expectOk(await off.delivery.resumeStale());
    expect(on.blobs.files.has("site/eins/index.html.gz")).toBe(false);
    clock.t += 200_000;
    const second = await on.create("zwei");
    expectOk(await on.delivery.publish("pages", second));
    expectOk(await on.delivery.resumeStale());
    clock.t += 200_000;
    expectOk(await off.delivery.resumeStale());
    expect([...on.blobs.files.keys()].filter((key) => key.endsWith(".gz"))).toEqual([]);
    expect(expectOk(await off.db.count(STATE, { id: "precompress" }))).toBe(1);
    clock.t += 301_000;
    expectOk(await off.delivery.resumeStale());
    expect(expectOk(await off.db.count(STATE, { id: "precompress" }))).toBe(0);
  });

  it("keeps the record when a sweep fails, and the next pass finishes it", async () => {
    const clock = { t: 1_000_000 };
    const first = await setup({ precompress: true, now: () => clock.t });
    expectOk(await first.delivery.publish("pages", await first.create("seite")));
    await first.delivery.close();
    clock.t += 301_000;
    const second = await setup({
      precompress: false,
      db: first.db,
      content: first.content,
      blobs: first.blobs,
      now: () => clock.t,
    });
    first.blobs.failRemove.on = true;
    expect(expectOk(await second.delivery.resumeStale())).toBeDefined();
    expect(first.blobs.files.has("site/seite/index.html.gz")).toBe(true);
    expect(expectOk(await second.db.count(STATE, { id: "precompress" }))).toBe(1);
    first.blobs.failRemove.on = false;
    expectOk(await second.delivery.resumeStale());
    expect([...first.blobs.files.keys()].filter((key) => key.endsWith(".gz"))).toEqual([]);
    expect(expectOk(await second.db.count(STATE, { id: "precompress" }))).toBe(0);
  });

  it("removes the copy of an asset that a new build writes after the sweep", async () => {
    const first = await setup({ precompress: true, asset: "console.log(1)" });
    expectOk(await first.delivery.publish("pages", await first.create("seite")));
    expect(first.unzipped("site/_app/app.js.gz")).toBe("console.log(1)");
    await first.delivery.close();
    const second = await setup({
      precompress: false,
      asset: "console.log(2)",
      db: first.db,
      content: first.content,
      blobs: first.blobs,
    });
    expectOk(await second.delivery.resumeStale());
    expectOk(await second.delivery.publishAll("pages"));
    expect(second.text("site/_app/app.js")).toBe("console.log(2)");
    expect(second.blobs.files.has("site/_app/app.js.gz")).toBe(false);
  });

  it("leaves a .gz file this module did not write: under a reserved path, in another site, or next to a source it never compresses", async () => {
    const first = await setup({ precompress: true, reservedPaths: ["/media"] });
    expectOk(await first.delivery.publish("pages", await first.create("seite")));
    await first.delivery.close();
    const foreign = [
      "site/media/docs/a.pdf.gz",
      "site/media/x.svg.gz",
      "site/other/index.html.gz",
      "site/other/robots.txt.gz",
      "site/files/archive.tar.gz",
    ];
    for (const key of [
      "site/media/docs/a.pdf",
      "site/media/x.svg",
      "site/other/index.html",
      "site/other/robots.txt",
      "site/files/archive.tar",
      ...foreign,
    ])
      first.blobs.files.set(key, new TextEncoder().encode("x"));
    const second = await setup({
      precompress: false,
      reservedPaths: ["/media"],
      db: first.db,
      content: first.content,
      blobs: first.blobs,
    });
    expectOk(await second.delivery.resumeStale());
    for (const key of foreign) expect(second.blobs.files.has(key), key).toBe(true);
    expect(second.blobs.files.has("site/seite/index.html.gz")).toBe(false);
  });

  it("does not write a copy when the option cannot be recorded", async () => {
    const real = createFakePersistence();
    const failing = { on: true };
    const db: Persistence = {
      ...real,
      updateMany: (collection, filter, patch) =>
        failing.on && collection === STATE && JSON.stringify(filter).includes("precompress")
          ? Promise.resolve(err(failure("TRANSIENT", "state busy")))
          : real.updateMany(collection, filter, patch),
    };
    const h = await setup({ precompress: true, db });
    const id = await h.create("seite");
    expect(expectOk(await h.delivery.publish("pages", id))[0]).toMatchObject({ state: "error" });
    expect([...h.blobs.files.keys()].filter((key) => key.endsWith(".gz"))).toEqual([]);
    expect(h.blobs.ops.filter((op) => op.endsWith(".gz"))).toEqual([]);
    expect(await h.delivery.exportIndexes()).toMatchObject({ ok: false });
    expect([...h.blobs.files.keys()].filter((key) => key.endsWith(".gz"))).toEqual([]);
    failing.on = false;
    expectOk(await h.delivery.publish("pages", id));
    expect(h.blobs.files.has("site/seite/index.html.gz")).toBe(true);
    expect(expectOk(await h.db.count(STATE, { id: "precompress" }))).toBe(1);
  });

  it("records that the option is on with the first copy, and keeps no record when it never was", async () => {
    const on = await setup({ precompress: true });
    expect(expectOk(await on.db.count(STATE, { id: "precompress" }))).toBe(0);
    expectOk(await on.delivery.publish("pages", await on.create("seite")));
    expect(expectOk(await on.db.count(STATE, { id: "precompress" }))).toBe(1);
    const off = await setup({ precompress: false });
    expectOk(await off.delivery.publish("pages", await off.create("seite")));
    expectOk(await off.delivery.resumeStale());
    expect(expectOk(await off.db.count(STATE, { id: "precompress" }))).toBe(0);
  });

  it("removes the copy of an orphaned page together with the page", async () => {
    const clock = { t: 1_000_000 };
    const first = await setup({ precompress: true, now: () => clock.t });
    expectOk(await first.delivery.publish("pages", await first.create("seite")));
    await first.delivery.close();
    expectOk(await first.db.deleteMany(STATE, { id: "orphans" }));
    expectOk(await first.db.createOne(STATE, { id: "build", value: "b1", seq: null, updatedAt: 0 }));
    const second = await setup({
      precompress: true,
      db: first.db,
      content: first.content,
      blobs: first.blobs,
      now: () => clock.t,
    });
    expectOk(await second.delivery.checkBuild("b1"));
    for (const key of ["site/alt/index.html", "site/alt/index.html.gz"])
      second.blobs.files.set(key, new TextEncoder().encode("x"));
    expectOk(await second.delivery.resumeStale());
    clock.t += 301_000;
    expect(expectOk(await second.delivery.resumeStale()).orphans).toBe(2);
    expect([...second.blobs.files.keys()].filter((key) => key.startsWith("site/alt/"))).toEqual([]);
    expect(second.blobs.files.has("site/seite/index.html.gz")).toBe(true);
  });
});

describe("delivery/static: which files get a copy", () => {
  it("names the key of a copy and the content types that are compressed", () => {
    expect(copyKeyOf("site/index.html")).toBe("site/index.html.gz");
    for (const type of [
      "text/html",
      "text/html; charset=utf-8",
      "text/plain",
      "application/json",
      "application/xml",
      "application/javascript",
      "image/svg+xml",
      "application/ld+json",
      "text/javascript",
    ])
      expect(isCompressible(type), type).toBe(true);
    for (const type of [
      "image/png",
      "application/pdf",
      "application/octet-stream",
      "video/mp4",
      "application/gzip",
      "application/jsonx",
    ])
      expect(isCompressible(type), type).toBe(false);
  });
});
