import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import {
  createDeliveryStatic,
  DATA_STALE,
  INDEXES_STALE,
  LLMS_STALE,
  SEARCH_STALE,
  STATE,
  STATUS,
  type Delivery,
} from "./impl.ts";
import { configSchema } from "./module.ts";
import { processOn, type Interruption, type Process } from "./process.fixture.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SECRET = "Zugvogelbeobachtung";
const FILES = ["sitemap.xml", "robots.txt", "llms.txt", "llms-full.txt"];

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        text: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true, required: true },
        seo: { type: "json", localized: true },
      },
    },
    settings: { kind: "single", fields: { title: "text", description: "text" } },
  },
};

interface Files extends Blobstore {
  files: Map<string, Uint8Array>;
  gets: string[];
  refused: Set<string>;
  waiting: Map<string, Promise<void>>;
}

function memoryBlobs(): Files {
  const files = new Map<string, Uint8Array>();
  const gets: string[] = [];
  const refused = new Set<string>();
  const waiting = new Map<string, Promise<void>>();
  return {
    files,
    gets,
    refused,
    waiting,
    async put(key, data) {
      files.set(key, data);
      return ok();
    },
    async get(key) {
      gets.push(key);
      await waiting.get(key);
      return refused.has(key) ? err(failure("TRANSIENT", `the store refuses ${key}`)) : ok(files.get(key) ?? null);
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
}

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

interface Options {
  config?: Record<string, unknown>;
  db?: Persistence;
  blobs?: Files;
  through?: Pick<Process, "db" | "blobs"> | undefined;
}

async function harness(options: Options = {}) {
  const db = options.db ?? createFakePersistence();
  const content: Content = await createContentDefault(model, db);
  const blobs = options.blobs ?? memoryBlobs();
  const state = { down: false };
  const renderer: Renderer = {
    formats: () => ["html"],
    render: async ({ document }) => {
      if (state.down) throw new Error("renderer unavailable");
      return ok({
        kind: "rendered",
        data: `<html><body><main><p>${typeof document.text === "string" ? document.text : ""}</p></main></body></html>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const asked = new Set<string>();
  const events: Events = { emit: async (name) => void asked.add(name), on: () => () => {} };
  const lines: string[] = [];
  const logger: Logger = {
    step() {},
    info() {},
    warn: (message) => void lines.push(message),
    error: (message) => void lines.push(message),
  };
  let offset = 0;
  const config = configSchema.parse({
    types: { pages: {} },
    prefix: "site/",
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    precompress: true,
    llms: { full: true },
    search: { enabled: true },
    dependencies: { render: "events" },
    ...options.config,
  });
  const delivery = await createDeliveryStatic(
    config,
    { content, site: createSiteDefault(content), renderer, blobs, db, logger, events, ...options.through },
    () => Date.now() + offset,
  );
  instances.push(delivery);
  const text = (name: string): string | undefined => {
    const data = blobs.files.get(`site/${name}`);
    return data === undefined ? undefined : new TextDecoder().decode(name.endsWith(".gz") ? gunzipSync(data) : data);
  };
  return {
    db,
    content,
    blobs,
    delivery,
    asked,
    lines,
    state,
    text,
    stored: (): Record<string, string | undefined> =>
      Object.fromEntries(FILES.flatMap((name) => [name, `${name}.gz`]).map((name) => [name, text(name)])),
    advance: (ms: number) => void (offset += ms),
    restart: (more: Options = {}) => harness({ ...options, db, blobs, ...more }),
    async page(slug: string, values: Record<string, unknown> = {}): Promise<string> {
      const { id } = expectOk(
        await content.create(
          "pages",
          { slug, title: `Titel ${slug}`, text: `Text ${slug}`, status: "published", ...values },
          { locale: "de" },
        ),
      );
      expectOk(await delivery.publish("pages", id));
      return id;
    },
    async withdraw(id: string): Promise<void> {
      expectOk(await content.update("pages", id, { status: "draft" }, { locale: "de" }));
      expectOk(await delivery.publish("pages", id));
    },
    async exportAll(): Promise<void> {
      expectOk(await delivery.exportIndexes());
      expectOk(await delivery.exportSearchIndex());
      expectOk(await delivery.exportLlmsFull());
    },
  };
}

type Site = Awaited<ReturnType<typeof harness>>;

async function recover(h: Site): Promise<string[]> {
  h.asked.clear();
  expectOk(await h.delivery.resumeStale());
  const asked = [...h.asked].filter((name) => name !== DATA_STALE).sort();
  if (asked.includes(INDEXES_STALE)) expectOk(await h.delivery.exportIndexes());
  if (asked.includes(SEARCH_STALE)) expectOk(await h.delivery.exportSearchIndex());
  if (asked.includes(LLMS_STALE)) expectOk(await h.delivery.exportLlmsFull());
  return asked;
}

describe("an index file another process writes late", () => {
  interface Late {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    run: "exportIndexes" | "exportLlmsFull";
    meanwhile?: (h: Site, id: string) => Promise<void>;
    only?: boolean;
  }

  async function overlap(
    { before, after, run, meanwhile, only = false }: Late,
    at: Interruption,
  ): Promise<{ newer: Site; writes: number; wanted: Record<string, string | undefined> }> {
    const db = createFakePersistence();
    const blobs = memoryBlobs();
    const process = processOn(db, blobs);
    const older = await harness({ db, blobs, through: process, ...(before === undefined ? {} : { config: before }) });
    if (!only) await older.page("offen");
    await older.exportAll();
    const id = await older.page("intern", { title: SECRET, text: SECRET });
    const newer = await older.restart({ through: undefined, ...(after === undefined ? {} : { config: after }) });
    for (const h of [older, newer]) h.advance(HOUR);
    if (meanwhile === undefined) await newer.exportAll();
    process.interrupt(at);
    const writing = older.delivery[run]();
    if (at.holdBefore !== undefined) {
      await Promise.race([process.held, writing]);
      await meanwhile?.(newer, id);
      await newer.exportAll();
    }
    const wanted = newer.stored();
    process.resume();
    await Promise.race([process.died, writing]);
    return { newer, writes: process.writes(), wanted };
  }

  const withdraw = async (h: Site, id: string): Promise<void> => h.withdraw(id);
  const cases: Array<[string, Late]> = [
    [
      "the index files, with an unlisted path it does not know",
      { after: { unlistedPaths: ["/intern"] }, run: "exportIndexes" },
    ],
    [
      "llms-full.txt, with an unlisted path it does not know",
      { after: { unlistedPaths: ["/intern"] }, run: "exportLlmsFull" },
    ],
    [
      "the index files, with another site address and robots policy",
      {
        before: { siteUrl: "https://old.example.org", robots: { policy: "allow" } },
        after: { robots: { policy: "disallow" } },
        run: "exportIndexes",
      },
    ],
    ["the index files, with a sitemap that is turned off", { after: { sitemap: false }, run: "exportIndexes" }],
    ["llms-full.txt, which is turned off", { after: { llms: { full: false } }, run: "exportLlmsFull" }],
    ["the index files, with a page that was withdrawn meanwhile", { run: "exportIndexes", meanwhile: withdraw }],
    ["llms-full.txt, with a page that was withdrawn meanwhile", { run: "exportLlmsFull", meanwhile: withdraw }],
    [
      "the index files, with the only page, which was withdrawn meanwhile",
      { run: "exportIndexes", meanwhile: withdraw, only: true },
    ],
    [
      "the index files, without a page that was published meanwhile",
      { run: "exportIndexes", meanwhile: async (h) => void (await h.page("neu")) },
    ],
    [
      "llms-full.txt, without a page that was published meanwhile",
      { run: "exportLlmsFull", meanwhile: async (h) => void (await h.page("neu")) },
    ],
  ];

  describe.each(cases)("%s", (_name, late) => {
    it("is put right by the next recovery pass, whichever write came last and wherever the other process was closed", async () => {
      const { writes } = await overlap(late, late.meanwhile === undefined ? {} : { holdBefore: 1 });
      expect(writes).toBeGreaterThan(3);
      const left: string[] = [];
      const check = (
        { newer, wanted }: { newer: Site; wanted: Record<string, string | undefined> },
        at: Interruption,
        when: string,
      ): void => {
        const stored = newer.stored();
        for (const name of Object.keys(wanted))
          if (stored[name] !== wanted[name]) left.push(`${JSON.stringify(at)} ${when}: ${name}`);
      };
      for (let hold = late.meanwhile === undefined ? 0 : 1; hold <= writes; hold++) {
        const first = Math.max(1, hold);
        for (const last of new Set([first, first + 1, first + 2, first + 4, writes + 1])) {
          const at: Interruption = {
            ...(hold === 0 ? {} : { holdBefore: hold }),
            ...(last > writes ? {} : { dieAfter: last }),
          };
          const site = await overlap(late, at);
          await recover(site.newer);
          check(site, at, "after one pass");
          for (let pass = 0; pass < 2; pass++) {
            site.newer.advance(HOUR);
            await recover(site.newer);
          }
          check(site, at, "later");
          for (const name of await recover(site.newer)) left.push(`${JSON.stringify(at)}: still asks for ${name}`);
        }
      }
      expect(left).toEqual([]);
    }, 60_000);
  });
});

const collections = { pages: { liveWhen: {}, fields: ["title"] } };

function kept(h: Site): Record<string, string | undefined> {
  return Object.fromEntries(
    [...h.blobs.files.keys()]
      .map((key) => key.slice("site/".length))
      .filter((name) => !name.includes("index.html"))
      .sort()
      .map((name) => [name, h.text(name)]),
  );
}

async function recoverAll(h: Site): Promise<string[]> {
  const asked = await recover(h);
  const data = h.asked.has(DATA_STALE);
  if (data) expectOk(await h.delivery.exportData());
  return data ? [...asked, DATA_STALE].sort() : asked;
}

describe("a file one process removes while another writes it", () => {
  const live = {
    data: { collections: { pages: { liveWhen: { status: "published" }, fields: ["title"], itemsPerFile: 1 } } },
  };
  type Removal = [name: string, older: Record<string, unknown>, remove: (h: Site) => Promise<unknown>];
  const removals: Removal[] = [
    ["sitemap.xml, from a list without a page", {}, (h) => h.delivery.exportIndexes()],
    ["a data file, from a list with one entry less", {}, (h) => h.delivery.exportData()],
    ["sitemap.xml, which it has turned off", { sitemap: false }, (h) => h.delivery.exportIndexes()],
    ["llms-full.txt, which it has turned off", { llms: { full: false } }, (h) => h.delivery.exportIndexes()],
    ["the search index, which it has turned off", { search: {} }, (h) => h.delivery.exportIndexes()],
    ["the data files, which it does not list", { data: { collections: {} } }, (h) => h.delivery.exportData()],
  ];

  it.each(removals)(
    "is there after the next recovery pass wherever the first one was closed: %s",
    async (_name, before, remove) => {
      const removed = async (at: Interruption): Promise<{ left: string[]; writes: number }> => {
        const db = createFakePersistence();
        const blobs = memoryBlobs();
        const process = processOn(db, blobs);
        const older = await harness({ db, blobs, through: process, config: { ...live, ...before } });
        const newer = await older.restart({ through: undefined, config: live });
        const ids = [await newer.page("intern", { title: SECRET }), await newer.page("geheim", { title: SECRET })];
        const exportAll = async (): Promise<void> => {
          await newer.exportAll();
          expectOk(await newer.delivery.exportData());
        };
        await exportAll();
        expectOk(await newer.delivery.resumeStale());
        for (const id of ids) await newer.withdraw(id);
        process.interrupt(at);
        const removing = remove(older);
        await Promise.race([process.held, removing]);
        await newer.page("offen");
        await newer.page("neu");
        await exportAll();
        const wanted = kept(newer);
        process.resume();
        await Promise.race([process.died, removing]);
        await recoverAll(newer);
        const found = kept(newer);
        return {
          left: Object.keys(wanted)
            .filter((name) => found[name] !== wanted[name])
            .map((name) => `${JSON.stringify(at)}: ${name}`),
          writes: process.writes(),
        };
      };
      const { writes } = await removed({ holdBefore: 1 });
      expect(writes).toBeGreaterThan(2);
      const left: string[] = [];
      for (let hold = 1; hold <= writes; hold++)
        for (let last = hold; last <= Math.min(writes, hold + 5); last++)
          left.push(...(await removed({ holdBefore: hold, dieAfter: last })).left);
      expect(left).toEqual([]);
    },
    60_000,
  );
});

describe("a write that lands after its claim has run out", () => {
  async function settled(config: Record<string, unknown> = {}): Promise<{ h: Site; id: string }> {
    const h = await harness({ config: { data: { collections }, ...config } });
    await h.page("offen");
    const id = await h.page("intern", { title: SECRET, text: SECRET });
    await h.exportAll();
    expectOk(await h.delivery.exportData());
    return { h, id };
  }

  const late = new TextEncoder().encode(`spät ${SECRET}`);
  const everyFile = [
    "sitemap.xml",
    "robots.txt",
    "llms.txt",
    "llms-full.txt",
    "_search/de.json",
    "_search/en.json",
    "_data/pages/de.json",
    "_data/pages/en.json",
  ];

  it.each([...everyFile, "_data/pages/de.7.json"])(
    "is found once the process starts again, also in the gzip copy: %s",
    async (name) => {
      const { h } = await settled();
      const wanted = kept(h);
      for (const damage of [
        () => void h.blobs.files.set(`site/${name}`, late),
        () => void h.blobs.files.set(`site/${name}.gz`, gzipSync(late)),
        () => void h.blobs.files.delete(`site/${name}`),
        () => void h.blobs.files.delete(`site/${name}.gz`),
      ]) {
        damage();
        const next = await h.restart();
        await recoverAll(next);
        expect(kept(next)).toEqual(wanted);
        await recoverAll(next);
        expect(await recoverAll(next)).toEqual([]);
      }
    },
  );

  it("is found for the sitemap of a site without a page left", async () => {
    const { h } = await settled();
    const sitemap = h.blobs.files.get("site/sitemap.xml") ?? new Uint8Array();
    for (const row of expectOk(await h.content.list("pages", {}, { locale: "de" })).items) await h.withdraw(row.id);
    await h.exportAll();
    expect(h.text("sitemap.xml")).toBeUndefined();
    h.blobs.files.set("site/sitemap.xml", sitemap);
    await recoverAll(await h.restart());
    expect(h.text("sitemap.xml")).toBeUndefined();
  });

  it("is removed from a search index that is turned off and a collection that is not listed, recorded or not", async () => {
    const { h } = await settled();
    const before = new Map([...h.blobs.files].filter(([key]) => key.includes("/_")));
    const older = new Map(
      [...before].map(([key, body]) => [
        key,
        key.endsWith(".gz")
          ? gzipSync(gunzipSync(body).toString().replace("offen", "alt"))
          : new TextEncoder().encode(new TextDecoder().decode(body).replace("offen", "alt")),
      ]),
    );
    const off = { search: {}, data: { collections: {} } };
    for (const body of [older, before]) {
      for (const [key, data] of body) h.blobs.files.set(key, data);
      const next = await h.restart({ config: off });
      expectOk(await next.delivery.resumeStale());
      expect(Object.keys(kept(next)).filter((name) => name.startsWith("_"))).toEqual([]);
      expect(next.lines.filter((line) => line.includes("no longer written"))).toEqual([]);
    }
  });

  it("stays, with a warning, where the file could be the site's own", async () => {
    const { h } = await settled();
    h.blobs.files.set("site/sitemap.xml", late);
    h.blobs.files.set("site/_search/de.json", late);
    const next = await h.restart({ config: { sitemap: false, search: {}, data: { collections } } });
    expectOk(await next.delivery.resumeStale());
    expect([next.text("sitemap.xml"), next.text("_search/de.json")]).toEqual([`spät ${SECRET}`, `spät ${SECRET}`]);
    expect(
      next.lines
        .filter((line) => line.includes("no longer written"))
        .map((line) => line.split(" ")[1])
        .sort(),
    ).toEqual(["site/_search/de.json", "site/sitemap.xml"]);
  });

  it.each([
    ["sitemap.xml", { sitemap: false }],
    ["llms-full.txt", { llms: {} }],
  ])(
    "is removed when the store had reported the write as failed and the file has been turned off since: %s",
    async (name, off) => {
      const h = await harness();
      await h.page("offen");
      const id = await h.page("intern", { title: SECRET, text: SECRET });
      const put = h.blobs.put.bind(h.blobs);
      const failed: Uint8Array[] = [];
      h.blobs.put = async (key, data, options) => {
        if (key !== `site/${name}`) return put(key, data, options);
        failed.push(data);
        return err(failure("TRANSIENT", "the store did not answer in time"));
      };
      await h.delivery.exportIndexes();
      await h.delivery.exportLlmsFull();
      h.blobs.put = put;
      const body = failed[0] ?? new Uint8Array();
      expect(new TextDecoder().decode(body)).toContain("intern");
      await h.withdraw(id);
      await h.exportAll();

      const next = await h.restart({ config: off });
      await recoverAll(next);
      expect(next.text(name)).toBeUndefined();
      h.blobs.files.set(`site/${name}`, body);
      for (let hour = 0; hour < 27; hour += 1) {
        next.advance(HOUR);
        await recoverAll(next);
      }
      expect(next.text(name)).toBeUndefined();
    },
  );

  it("is found without gzip copies too, where a copy of the site's own is left alone", async () => {
    const { h } = await settled({ precompress: false });
    h.blobs.files.set("site/llms.txt.gz", gzipSync("own copy"));
    const wanted = kept(h);
    expect(await recoverAll(await h.restart())).toEqual([DATA_STALE]);
    h.blobs.files.set("site/llms.txt", late);
    expect(await recoverAll(await h.restart())).toEqual([DATA_STALE, INDEXES_STALE].sort());
    expect(kept(h)).toEqual(wanted);
  });

  it("costs one read per file and copy, at the start without the data files that are written then, some minutes later and once a day", async () => {
    const { h } = await settled();
    const next = await h.restart();
    const reads = async (): Promise<string[]> => {
      h.blobs.gets.length = 0;
      expectOk(await next.delivery.resumeStale());
      return [...h.blobs.gets].sort();
    };
    const all = everyFile.flatMap((name) => [`site/${name}`, `site/${name}.gz`]).sort();
    expect(await reads()).toEqual(all.filter((key) => !key.includes("_data/")));
    next.advance(5 * MINUTE);
    expect(await reads()).toEqual([]);
    next.advance(5 * MINUTE);
    expect(await reads()).toEqual(all);
    next.advance(23 * HOUR);
    expect(await reads()).toEqual([]);
    next.advance(HOUR);
    expect(await reads()).toEqual(all);
    expect(await reads()).toEqual([]);
  });

  const oneDay = async (h: Site): Promise<void> => {
    for (let passed = 0; passed <= DAY; passed += HOUR) {
      h.advance(HOUR);
      await recoverAll(h);
    }
  };

  it.each<[string, "exportIndexes" | "exportLlmsFull" | "exportSearchIndex" | "exportData", Record<string, unknown>]>([
    ["sitemap.xml", "exportIndexes", {}],
    ["llms-full.txt", "exportLlmsFull", {}],
    ["_search/de.json", "exportSearchIndex", {}],
    ["_data/pages/de.json", "exportData", {}],
    ["sitemap.xml", "exportIndexes", { sitemap: false }],
    ["llms-full.txt", "exportLlmsFull", { llms: { full: false } }],
    ["_search/de.json", "exportSearchIndex", { search: {} }],
    ["_data/pages/de.json", "exportData", { data: { collections: {} } }],
  ])(
    "is put right within a day when a process that has long compared the files is the only one left: %s, %s, then %j",
    async (name, run, after) => {
      const live = { pages: { liveWhen: { status: "published" }, fields: ["title"] } };
      for (const restarts of [false, true]) {
        const db = createFakePersistence();
        const blobs = memoryBlobs();
        let land = (): void => {};
        const landed = new Promise<void>((resolve) => (land = resolve));
        let begun = (): void => {};
        const started = new Promise<void>((resolve) => (begun = resolve));
        const cut = { armed: false, dead: false };
        const never = new Promise<never>(() => {});
        const cutOff: Blobstore = {
          ...blobs,
          put: async (key, data, options) => {
            if (cut.armed && key === `site/${name}`) {
              begun();
              await landed;
              cut.dead = true;
              await blobs.put(key, data, options);
              return never;
            }
            return cut.dead ? never : blobs.put(key, data, options);
          },
        };
        const older = await harness({
          db,
          blobs,
          through: { db, blobs: cutOff },
          config: { data: { collections: live } },
        });
        await older.page("offen");
        await older.exportAll();
        expectOk(await older.delivery.exportData());
        const id = await older.page("intern", { title: SECRET, text: SECRET });
        cut.armed = true;
        void older.delivery[run]();
        await started;
        let newer = await older.restart({ through: undefined, config: { data: { collections: live }, ...after } });
        newer.advance(HOUR);
        await newer.withdraw(id);
        await newer.exportAll();
        expectOk(await newer.delivery.exportData());
        for (let pass = 0; pass < 3; pass++) {
          await recoverAll(newer);
          newer.advance(HOUR);
        }
        const wanted = kept(newer);
        land();
        await expect.poll(() => cut.dead && newer.text(name) !== wanted[name]).toBe(true);
        if (restarts) {
          newer = await newer.restart();
          newer.advance(4 * HOUR);
          await recoverAll(newer);
        } else await oneDay(newer);
        expect(kept(newer)).toEqual(wanted);
      }
    },
  );

  it("is put right some minutes after the start for files a process of an earlier release wrote without a record", async () => {
    const { h } = await settled();
    const wanted = kept(h);
    const next = await h.restart();
    await recoverAll(next);
    for (const name of ["llms.txt", "robots.txt"]) h.blobs.files.set(`site/${name}`, late);
    for (let minutes = 0; minutes < 15; minutes += 5) {
      next.advance(5 * MINUTE);
      await recoverAll(next);
    }
    expect(kept(next)).toEqual(wanted);
  });

  it("does not keep other repairs waiting while the store answers slowly", async () => {
    const { h } = await settled();
    await h.page("neu");
    const next = await h.restart();
    let answer = (): void => {};
    h.blobs.waiting.set("site/robots.txt", new Promise((resolve) => (answer = resolve)));
    const pass = next.delivery.resumeStale();
    await expect
      .poll(() => [...next.asked].sort())
      .toEqual([DATA_STALE, INDEXES_STALE, LLMS_STALE, SEARCH_STALE].sort());
    answer();
    expectOk(await pass);
  });

  it("is found in every other file when the store refuses one, which alone is read again", async () => {
    const { h } = await settled();
    const wanted = kept(h);
    h.blobs.refused.add("site/sitemap.xml");
    for (const name of ["llms-full.txt", "_search/en.json"]) h.blobs.files.set(`site/${name}`, late);
    const next = await h.restart();
    await recoverAll(next);
    expect(kept(next)).toEqual(wanted);
    expect(next.lines.filter((line) => line.includes("compare")).length).toBe(1);
    h.blobs.gets.length = 0;
    expectOk(await next.delivery.resumeStale());
    expect(h.blobs.gets).toEqual(["site/sitemap.xml"]);
    h.blobs.refused.clear();
    h.blobs.files.set("site/sitemap.xml", late);
    await recoverAll(next);
    expect(kept(next)).toEqual(wanted);
  });

  it("is looked for again when the file was written while it was compared", async () => {
    const { h } = await settled();
    const next = await h.restart();
    let answer = (): void => {};
    h.blobs.waiting.set("site/llms.txt.gz", new Promise((resolve) => (answer = resolve)));
    h.blobs.files.set("site/llms.txt", late);
    const pass = next.delivery.resumeStale();
    await expect.poll(() => h.blobs.gets.at(-1)).toBe("site/llms.txt.gz");
    await h.page("neu");
    expectOk(await h.delivery.exportIndexes());
    const wanted = h.text("llms.txt");
    answer();
    expectOk(await pass);
    h.blobs.files.set("site/llms.txt", late);
    await recoverAll(next);
    expect(next.text("llms.txt")).toBe(wanted);
  });

  it("is not looked for under a name the module does not write", async () => {
    const { h } = await settled();
    const foreign = [
      "_search/index.wasm",
      "_search/fr.json",
      "_search/tool/de.json",
      "_data/pages/photos.json",
      "_data/pages/de.old.json",
      "_data/export/de.json",
      "_data/dump.json",
    ];
    for (const name of foreign) h.blobs.files.set(`site/${name}`, late);
    for (const config of [{ data: { collections } }, { search: {}, data: { collections: {} } }]) {
      const next = await h.restart({ config });
      h.blobs.gets.length = 0;
      await oneDay(next);
      expect(h.blobs.gets.filter((key) => foreign.some((name) => key.startsWith(`site/${name}`)))).toEqual([]);
    }
  });

  type Run = "exportIndexes" | "exportLlmsFull" | "exportSearchIndex" | "exportData";
  it.each<[Run, Record<string, unknown>]>([
    ["exportIndexes", {}],
    ["exportLlmsFull", {}],
    ["exportSearchIndex", {}],
    ["exportData", {}],
    ["exportSearchIndex", { search: {} }],
    ["exportData", { data: { collections: {} } }],
  ])(
    "is put right after the next start wherever the other process was closed: %s, then %j",
    async (run, after) => {
      const overtaken = async (at: Interruption): Promise<{ left: string[]; writes: number }> => {
        const db = createFakePersistence();
        const blobs = memoryBlobs();
        const process = processOn(db, blobs);
        const older = await harness({ db, blobs, through: process, config: { data: { collections } } });
        await older.page("offen");
        const id = await older.page("intern", { title: SECRET, text: SECRET });
        const newer = await older.restart({ through: undefined, config: { data: { collections }, ...after } });
        process.interrupt(at);
        const writing = older.delivery[run]();
        await Promise.race([process.held, writing]);
        newer.advance(HOUR);
        await newer.withdraw(id);
        await newer.exportAll();
        expectOk(await newer.delivery.exportData());
        const wanted = kept(newer);
        process.resume();
        await Promise.race([process.died, writing]);
        const next = await newer.restart();
        next.advance(HOUR);
        await recoverAll(next);
        const found = kept(next);
        return {
          left: [...new Set([...Object.keys(wanted), ...Object.keys(found)])]
            .filter((name) => found[name] !== wanted[name])
            .map((name) => `${JSON.stringify(at)}: ${name}`),
          writes: process.writes(),
        };
      };
      const { writes } = await overtaken({ holdBefore: 1 });
      expect(writes).toBeGreaterThan(3);
      const left: string[] = [];
      for (let hold = 1; hold <= writes; hold++)
        for (const last of new Set([hold, hold + 1, hold + 2, writes + 1]))
          left.push(...(await overtaken({ holdBefore: hold, ...(last > writes ? {} : { dieAfter: last }) })).left);
      expect(left).toEqual([]);
    },
    60_000,
  );
});

describe("an export that was lost with its process", () => {
  const every = [INDEXES_STALE, LLMS_STALE, SEARCH_STALE].sort();
  const lost: Array<[string, (h: Site, id: string) => Promise<void>, string]> = [
    ["a page that was published", async (h) => void (await h.page("neu")), "neu"],
    [
      "a page that was changed",
      async (h, id) => {
        expectOk(await h.content.update("pages", id, { title: "Anders", text: "Anders" }, { locale: "de" }));
        expectOk(await h.delivery.publish("pages", id));
      },
      "Anders",
    ],
    [
      "a request after the settings were saved",
      async (h) => {
        expectOk(await h.content.set("settings", { title: "Firma" }));
        expectOk(await h.delivery.requestIndexes());
      },
      "Firma",
    ],
  ];

  it.each(lost)("is asked for once by the next recovery pass: %s", async (_name, change, shown) => {
    const h = await harness();
    const id = await h.page("offen");
    await h.exportAll();
    h.advance(HOUR);
    await change(h, id);
    const next = await h.restart();
    next.advance(HOUR);
    expect(await recover(next)).toEqual(every);
    for (const name of ["llms.txt", "llms-full.txt"]) expect(next.text(name)).toContain(shown);
    if (shown !== "Firma") expect(next.text("_search/de.json")).toContain(shown);
    expect(await recover(next)).toEqual([]);
  });

  it("is asked for when no export has run yet", async () => {
    const h = await harness();
    await h.page("offen");
    expect(await recover(h)).toEqual(every);
    expect(await recover(h)).toEqual([]);
  });

  it("is asked for after the row of a deleted page is gone, also by a process that starts later", async () => {
    const h = await harness();
    await h.page("offen");
    const id = await h.page("intern", { title: SECRET, text: SECRET });
    await h.exportAll();
    expectOk(await h.content.remove("pages", id));
    expectOk(await h.delivery.unpublish("pages", id));
    h.advance(HOUR);
    expectOk(await h.delivery.resumeStale());
    expect(expectOk(await h.db.count(STATUS, { docId: id }))).toBe(0);
    const next = await h.restart();
    next.advance(2 * HOUR);
    expect(await recover(next)).toEqual(every);
    expect(Object.values(next.stored()).join("")).not.toContain(SECRET);
    expect(await recover(next)).toEqual([]);
  });

  it("is not asked for after an export that saw every change", async () => {
    const h = await harness();
    const id = await h.page("offen");
    await h.exportAll();
    expect(await recover(h)).toEqual([]);
    await h.withdraw(id);
    await h.page("neu");
    expectOk(await h.delivery.requestIndexes());
    await h.exportAll();
    expect(await recover(h)).toEqual([]);
    expect(await recover(await h.restart())).toEqual([]);
  });

  it("asks for the files that read the HTML only, after a render that left the page as it was", async () => {
    const h = await harness();
    const id = await h.page("offen");
    await h.exportAll();
    expectOk(await h.delivery.publish("pages", id));
    expect(await recover(h)).toEqual([LLMS_STALE, SEARCH_STALE].sort());
    expect(await recover(h)).toEqual([]);
  });

  it("is asked for with another configuration", async () => {
    const h = await harness();
    await h.page("offen");
    await h.exportAll();
    const moved = await h.restart({ config: { siteUrl: "https://new.example.org" } });
    expect(await recover(moved)).toEqual(expect.arrayContaining([INDEXES_STALE, LLMS_STALE]));
    for (const name of FILES) expect(moved.text(name)).toContain("https://new.example.org/");
    expect(await recover(moved)).toEqual([]);
  });
});

describe("index files recorded by an earlier release", () => {
  it("are still removed once they are turned off, and written again once", async () => {
    const h = await harness();
    await h.page("offen");
    await h.exportAll();
    const hash = async (name: string): Promise<string> => {
      const { createHash } = await import("node:crypto");
      return createHash("sha256")
        .update(h.text(name) ?? "")
        .digest("hex");
    };
    for (const row of expectOk(await h.db.findMany(STATE, {})).items) expectOk(await h.db.deleteOne(STATE, row.id));
    for (const [id, name] of [
      ["sitemap", "sitemap.xml"],
      ["llmsFull", "llms-full.txt"],
    ] as const)
      expectOk(await h.db.createOne(STATE, { id, value: await hash(name), seq: null, updatedAt: 0 }));
    const same = await h.restart();
    expect(await recover(same)).toContain(INDEXES_STALE);
    expect(await recover(same)).toEqual([]);
    for (const [id, name] of [
      ["sitemap", "sitemap.xml"],
      ["llmsFull", "llms-full.txt"],
    ] as const)
      expectOk(await h.db.updateOne(STATE, id, { value: await hash(name) }));
    const off = await h.restart({ config: { sitemap: false, llms: { full: false } } });
    expectOk(await off.delivery.exportIndexes());
    expect(off.text("sitemap.xml")).toBeUndefined();
    expect(off.text("llms-full.txt")).toBeUndefined();
  });
});

describe("the index files of a site whose pages have no output yet", () => {
  it("name the pages that are still online while the renderer fails, and are complete once it works", async () => {
    const h = await harness();
    await h.page("offen");
    await h.exportAll();
    const next = await harness({ blobs: h.blobs });
    next.state.down = true;
    const { id } = expectOk(
      await next.content.create(
        "pages",
        { slug: "offen", title: "Neuer Titel", text: "Neu", status: "published" },
        { locale: "de" },
      ),
    );
    await next.delivery.publish("pages", id);
    expect(await recover(next)).toEqual([INDEXES_STALE, LLMS_STALE, SEARCH_STALE].sort());
    const shown = next.stored();
    expect(shown["sitemap.xml"]).toContain("<loc>https://example.org/offen</loc>");
    expect(shown["llms.txt"]).toContain("[Neuer Titel](https://example.org/offen)");
    expect(shown["llms-full.txt"]).toBeUndefined();
    expect(shown["llms-full.txt.gz"]).toBeUndefined();
    expect(expectOk(await next.delivery.readStaleStatus()).exports).toMatchObject({
      indexes: { skipped: false },
      llmsFull: { skipped: true },
      search: { skipped: true },
    });
    next.advance(HOUR);
    const again = await recover(next);
    expect([LLMS_STALE, SEARCH_STALE].filter((name) => again.includes(name))).toEqual([]);
    expect(next.stored()).toEqual(shown);
    next.state.down = false;
    expectOk(await next.delivery.publish("pages", id));
    await recover(next);
    for (const name of ["llms.txt", "llms-full.txt"]) expect(next.text(name)).toContain("Neuer Titel");
  });

  it("lose a withdrawn page also after an export that failed in between", async () => {
    const h = await harness();
    const id = await h.page("intern", { title: SECRET, text: SECRET });
    await h.exportAll();
    h.state.down = true;
    await h.page("neu");
    const put = h.blobs.put.bind(h.blobs);
    h.blobs.put = async () => err(failure("TRANSIENT", "the store is down"));
    await h.withdraw(id);
    await h.delivery.exportIndexes();
    await h.delivery.exportLlmsFull();
    h.blobs.put = put;
    await h.exportAll();
    expect(Object.values(h.stored()).join("")).not.toContain(SECRET);
    expect(Object.values(h.stored()).join("")).not.toContain("/intern");
  });
});

describe("the index files of a site whose last page was withdrawn", () => {
  it("name no page while another one waits for its first render", async () => {
    const h = await harness();
    const id = await h.page("intern", { title: SECRET, text: SECRET });
    await h.exportAll();
    h.state.down = true;
    await h.page("neu");
    await h.withdraw(id);
    await h.exportAll();
    expect(Object.values(h.stored()).join("")).not.toContain(SECRET);
    expect(h.text("_search/de.json")).not.toContain(SECRET);
    expect(Object.values(h.stored()).join("")).not.toContain("/intern");
  });
});
