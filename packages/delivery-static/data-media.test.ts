import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { ImageVariants, ImageView } from "@michaelthielemann/kestrel-contracts/images";
import type { MediaFile, MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaView, MediaViewItem } from "@michaelthielemann/kestrel-contracts/media-view";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import { observeReads } from "@michaelthielemann/kestrel/reads";
import type { DataFile, DataItem, DataMedia } from "./data-format.ts";
import { DATA_OUTCOME } from "./constants.ts";
import { createDeliveryStatic, DATA_STALE, DEPENDENCIES, publishedDataFields, STATE, type Delivery } from "./impl.ts";
import { configSchema } from "./module.ts";
import { processOn, type Interruption } from "./process.fixture.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const STATUS: FieldDefinition = { type: "enum", options: ["draft", "published"], localized: true, required: true };

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    news: {
      kind: "multi",
      fields: {
        title: "text",
        photo: { type: "ref", to: "media" },
        banner: { type: "ref", to: "media", localized: true },
        author: { type: "ref", to: "people" },
        status: STATUS,
      },
    },
    people: {
      kind: "multi",
      fields: { name: "text", portrait: { type: "ref", to: "media" }, active: { type: "boolean", required: true } },
    },
    places: { kind: "multi", fields: { name: "text" } },
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        photo: { type: "ref", to: "media" },
        status: STATUS,
      },
    },
  },
};

const news = { liveWhen: { status: "published" }, fields: ["title", "photo"] };
const people = { liveWhen: { active: true }, fields: ["name", "portrait"] };
const places = { liveWhen: {}, fields: ["name"] };

interface Medium {
  file: MediaFile;
  texts: Record<string, Partial<Pick<MediaViewItem, "alt" | "title" | "description">>>;
  picture: Omit<ImageView, "id"> | null;
  trashed: boolean;
}

interface Library {
  files: MediaFiles;
  view: MediaView;
  images: ImageVariants;
  stored: Map<string, Medium>;
  asked: Array<{ method: string; ids: number; locale?: string | undefined }>;
  failing: boolean;
  hiding: boolean;
  slowMs: number;
  add(id: string, more?: Partial<Medium>): string;
}

const PICTURE: Omit<ImageView, "id"> = {
  focus: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
  framing: { width: 1000, height: 600 },
  variants: [
    { size: "small", width: 400, height: 240, format: "webp", path: "/media/small.webp", crop: null },
    {
      size: "square",
      width: 300,
      height: 300,
      format: "webp",
      path: "/media/square.webp?v=1",
      crop: { left: 1, top: 2, width: 500, height: 500 },
    },
  ],
};

const MAKER = { tool: "painter", model: "painter-2", at: 1_700_000_000_000 };

function mediaLibrary(languages: readonly string[] = ["de", "en"]): Library {
  const stored = new Map<string, Medium>();
  const found = (ids: readonly string[]): Medium[] => [...new Set(ids)].flatMap((id) => stored.get(id) ?? []);
  const na = async (): Promise<never> => {
    throw new Error("not asked by a data export");
  };
  const library: Library = {
    stored,
    asked: [],
    failing: false,
    hiding: false,
    slowMs: 0,
    add(id, more = {}) {
      const file: MediaFile = {
        id,
        contentType: "image/jpeg",
        publishedType: "image/jpeg",
        size: 1234,
        width: 1000,
        height: 600,
        folder: "internal",
        filename: `${id}.jpg`,
        createdAt: 77,
      };
      stored.set(id, {
        file,
        texts: { de: { alt: `Bild ${id}` }, en: { alt: `Picture ${id}` } },
        picture: PICTURE,
        trashed: false,
        ...more,
      });
      return id;
    },
    files: {
      async files(ids) {
        library.asked.push({ method: "files", ids: ids.length });
        if (library.slowMs > 0) await new Promise((resolve) => setTimeout(resolve, library.slowMs));
        return library.failing
          ? err(failure("TRANSIENT", "the media are locked"))
          : ok(found(ids).map(({ file }) => file));
      },
      file: na,
      load: na,
      scan: na,
      count: na,
    },
    view: {
      checksumsOf: na,
      async viewsOf(ids, { locale = languages[0] ?? "" } = {}) {
        library.asked.push({ method: "viewsOf", ids: ids.length, locale });
        if (languages.length > 0 && !languages.includes(locale))
          return err(failure("VALIDATION", `unknown language ${locale}`));
        if (library.hiding) return err(failure("TRANSIENT", "the media are locked"));
        return ok(
          found(ids)
            .filter(({ trashed }) => !trashed)
            .map(({ file, texts }): MediaViewItem => {
              const { alt = null, title = null, description = null } = texts[locale] ?? {};
              const suggested = (text: string | null): MediaViewItem["textOrigin"]["alt"] =>
                text === null ? null : { kind: "ai", ...MAKER };
              return {
                id: file.id,
                path: `/media/${file.id}/${file.filename}`,
                alt,
                title,
                description,
                provenance: { origin: "ai", ...MAKER },
                textOrigin: { alt: suggested(alt), title: suggested(title), description: suggested(description) },
              };
            }),
        );
      },
    },
    images: {
      async picturesOf(ids) {
        library.asked.push({ method: "picturesOf", ids: ids.length });
        return ok(found(ids).flatMap(({ file, picture }) => (picture === null ? [] : [{ id: file.id, ...picture }])));
      },
    },
  };
  return library;
}

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

interface Options {
  collections?: Record<string, unknown>;
  config?: Record<string, unknown>;
  library?: Library;
  without?: ReadonlyArray<"files" | "view" | "images">;
  render?: "events" | "background";
  model?: ContentModel;
  db?: Persistence;
  blobs?: Blobstore;
}

function mortal<T extends object>(target: T, life: { over: boolean }): T {
  return new Proxy(target, {
    get(of, name) {
      const member: unknown = Reflect.get(of, name);
      if (typeof member !== "function") return member;
      return (...args: unknown[]): unknown => (life.over ? new Promise(() => {}) : Reflect.apply(member, of, args));
    },
  });
}

async function harness(options: Options = {}) {
  const life = { over: false };
  const memory = options.db ?? createFakePersistence();
  const db = mortal(memory, life);
  const stored = await createContentDefault(options.model ?? model, db);
  const lists: Array<{ type: string; filter: unknown; limit: number | undefined }> = [];
  const unreadable = new Set<string>();
  const content: Content = {
    ...stored,
    async list(type, filter, find) {
      lists.push({ type, filter, limit: find?.limit });
      if (unreadable.has(type)) return err(failure("TRANSIENT", `${type} is locked`));
      return stored.list(type, filter, find);
    },
  };
  const library = options.library ?? mediaLibrary();
  const site = options.blobs ?? createFakeBlobstore();
  const store = mortal(site, life);
  const puts: string[] = [];
  const blobs: Blobstore = {
    ...store,
    async put(key, data, more) {
      puts.push(key);
      return store.put(key, data, more);
    },
  };
  const state = {
    renders: [] as string[],
    reads: undefined as (() => Promise<string | void>) | undefined,
    laterMs: 0,
    queueClosed: false,
  };
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ path }) {
      state.renders.push(path);
      const read = await state.reads?.();
      return ok({
        kind: "rendered",
        data: `<html><body><main>${read ?? "x"}</main></body></html>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const emitted: Array<{ name: string; type: unknown }> = [];
  const errors: Array<{ message: string; data: unknown }> = [];
  const logger: Logger = {
    step() {},
    info() {},
    warn() {},
    error: (message, data) => void errors.push({ message, data }),
  };
  const without = new Set(options.without);
  const config = configSchema.parse({
    types: { pages: {} },
    prefix: "site/",
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    precompress: true,
    dependencies: { render: options.render ?? "events", indexesDelayMs: 0 },
    data: { collections: options.collections ?? { news } },
    ...options.config,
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
      events: {
        async emit(name, data) {
          if (state.queueClosed) throw new Error("the queue is closed");
          emitted.push({ name, type: data.type });
        },
        on: () => () => {},
      },
      media: without.has("files") ? undefined : library.files,
      mediaView: without.has("view") ? undefined : library.view,
      images: without.has("images") ? undefined : library.images,
    },
    () => Date.now() + state.laterMs,
  );
  instances.push(delivery);
  const text = async (key: string): Promise<string | null> => {
    const data = expectOk(await store.get(key));
    return data === null ? null : new TextDecoder().decode(key.endsWith(".gz") ? gunzipSync(data) : data);
  };
  const file = async (collection: string, locale = "de"): Promise<DataFile> =>
    boundaryCast<DataFile>(JSON.parse((await text(`site/_data/${collection}/${locale}.json`)) ?? "null"), "json");
  const h = {
    db,
    stored: { db: memory, blobs: site, library },
    kill(): void {
      life.over = true;
      instances.splice(instances.indexOf(delivery), 1);
    },
    content,
    delivery,
    library,
    lists,
    unreadable,
    puts,
    errors,
    state,
    text,
    file,
    requested: (): unknown[] => emitted.splice(0).flatMap(({ name, type }) => (name === DATA_STALE ? [type] : [])),
    events: (): string[] => emitted.splice(0).map(({ name }) => name),
    items: async (collection: string, locale = "de"): Promise<DataItem[]> => (await file(collection, locale)).items,
    async answered(collection: string, locale = "de"): Promise<NewsItem[]> {
      const answer = expectOk(await delivery.readData(collection, `${locale}.json`));
      return boundaryCast<DataFile<NewsItem>>(JSON.parse(new TextDecoder().decode(answer?.data)), "json").items;
    },
    async entry(values: Record<string, unknown>, status = "published"): Promise<string> {
      const { id } = expectOk(await content.create("news", { title: "Titel", status, ...values }, { locale: "de" }));
      expectOk(await content.update("news", id, { status }, { locale: "en" }));
      return id;
    },
    person: async (values: Record<string, unknown>): Promise<string> =>
      expectOk(await content.create("people", { name: "Anna", active: true, ...values }, { locale: "de" })).id,
  };
  return h;
}

type Harness = Awaited<ReturnType<typeof harness>>;

interface NewsItem extends DataItem {
  photo: DataMedia | null;
}

const PUBLISHED: DataMedia = {
  id: "lake",
  path: "/media/lake/lake.jpg",
  filename: "lake.jpg",
  contentType: "image/jpeg",
  size: 1234,
  width: 1000,
  height: 600,
  alt: "Bild lake",
  title: null,
  description: null,
  provenance: { origin: "ai" },
  textOrigin: { alt: { kind: "ai" }, title: null, description: null },
  focus: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
  framing: { width: 1000, height: 600 },
  variants: PICTURE.variants,
};

describe("a file in the media library that an entry names", () => {
  it("is in the data file as its public object and nothing else, for the entry and for one it refers to", async () => {
    const h = await harness({
      collections: { news: { ...news, fields: ["title", "photo", "author.portrait"] }, people },
    });
    const lake = h.library.add("lake");
    const author = await h.person({ portrait: lake });
    const id = await h.entry({ photo: lake, author });
    expectOk(await h.delivery.exportData());
    expect(await h.items("news")).toEqual([
      { id, title: "Titel", photo: PUBLISHED, author: { id: author, portrait: PUBLISHED } },
    ]);
    expect(await h.items("people")).toEqual([{ id: author, name: "Anna", portrait: PUBLISHED }]);
    expect(await h.text("site/_data/news/de.json")).not.toMatch(
      /internal|publishedType|createdAt|painter|1700000000000/,
    );
    expect(await h.answered("news")).toEqual(await h.items("news"));
  });

  it("is null while it is in the trash, once it is gone and when the entry names none, and the entry stays", async () => {
    const h = await harness();
    const lake = h.library.add("lake");
    h.library.add("binned", { trashed: true });
    for (const photo of [lake, "binned", "gone", null]) await h.entry({ photo });
    expectOk(await h.delivery.exportData());
    const photos = (await h.items("news")).map(({ photo }) => photo);
    expect(photos.filter((photo) => photo === null)).toHaveLength(3);
    expect(photos).toContainEqual(PUBLISHED);
    expect(await h.text("site/_data/news/de.json")).not.toMatch(/binned|gone/);
  });

  it("has no variants when it is no picture, and when no module renders any", async () => {
    const none = { focus: null, framing: { width: null, height: null }, variants: [] };
    const h = await harness();
    h.library.add("plan", { picture: null });
    await h.entry({ photo: "plan" });
    expectOk(await h.delivery.exportData());
    expect((await h.items("news"))[0]?.photo).toMatchObject({ id: "plan", size: 1234, ...none });

    const plain = await harness({ without: ["images"] });
    plain.library.add("lake");
    await plain.entry({ photo: "lake" });
    expectOk(await plain.delivery.exportData());
    expect((await plain.items("news"))[0]?.photo).toEqual({ ...PUBLISHED, ...none });
  });

  it("has the texts of the file's own language, never those of another one, also with fallback", async () => {
    const h = await harness({ collections: { news: { ...news, fields: ["banner"], fallback: true } } });
    h.library.add("lake", { texts: { de: { alt: "Ein See", title: "See" }, en: { title: "Lake" } } });
    const id = await h.entry({ banner: "lake" });
    expectOk(await h.delivery.exportData());
    expect(await h.items("news", "de")).toMatchObject([{ id, banner: { alt: "Ein See", title: "See" } }]);
    expect(await h.items("news", "en")).toMatchObject([
      { id, banner: { alt: null, title: "Lake" }, _lang: { banner: "de" } },
    ]);
  });

  it("is read in batches, once per file however many entries name it", async () => {
    const h = await harness({ collections: { news: { ...news, fields: ["photo", "author.portrait"] }, people } });
    const author = await h.person({ portrait: h.library.add("m0") });
    for (let n = 0; n < 250; n++) await h.entry({ photo: h.library.add(`m${n}`), author });
    for (let n = 0; n < 50; n++) await h.entry({ photo: "m1", author });
    h.library.asked.length = 0;
    expectOk(await h.delivery.exportData("news"));
    for (const method of ["files", "viewsOf", "picturesOf"]) {
      const asked = h.library.asked.filter((call) => call.method === method).map(({ ids }) => ids);
      expect(asked, method).toEqual([200, 50, 200, 50]);
    }
  });

  it("keeps the files as they are while the library cannot be read", async () => {
    const h = await harness();
    h.library.add("lake");
    await h.entry({ photo: "lake" });
    expectOk(await h.delivery.exportData());
    const before = await h.text("site/_data/news/de.json");
    h.library.failing = true;
    expect(errorData(expectErr(await h.delivery.exportData(), "TRANSIENT"))).toMatchObject({
      error: "delivery/static: could not read files of the media library (media@1)",
      cause: "the media are locked",
    });
    expect(await h.text("site/_data/news/de.json")).toBe(before);
  });

  it.each([
    ["storage-busy", "storage busy", 5, true],
    ["storage-io-failed", "read or write failed; the stored data may be intact", 778, false],
  ] as const)(
    "names the reason %s in the failure and in the status when the library cannot be read",
    async (reason, text, errcode, retryable) => {
      const h = await harness();
      h.library.add("lake");
      await h.entry({ photo: "lake" });
      h.library.files.files = async () =>
        err(storageFailure("media/default: could not read the files", Object.assign(new Error("sqlite"), { errcode })));
      const error = `delivery/static: could not read files of the media library (media@1): ${text}`;
      expect(expectErr(await h.delivery.exportData(), "TRANSIENT")).toMatchObject({
        message: error,
        retryable,
        details: { reason },
      });
      expect(expectOk(await h.delivery.readStaleStatus()).exports.data).toMatchObject({
        error: `news: ${error}`,
        reason,
      });
    },
  );

  it("keeps the digest of the last files on record when an export throws", async () => {
    const h = await harness();
    h.library.add("lake");
    await h.entry({ photo: "lake" });
    expectOk(await h.delivery.exportData());
    const recorded = async (): Promise<Record<string, unknown>> =>
      boundaryCast<Record<string, unknown>>(
        JSON.parse(
          expectOk(await h.stored.db.findMany<{ id: string; value: string }>(STATE, { id: `${DATA_OUTCOME}news` }))
            .items[0]?.value ?? "{}",
        ),
        "json",
      );
    const { files } = await recorded();
    expect(files).toEqual(expect.any(String));
    h.library.files.files = async () => Promise.reject(new Error("a defect"));
    await expect(h.delivery.exportData()).rejects.toThrow("a defect");
    expect(await recorded()).toMatchObject({
      error: "delivery/static: the export stopped on an unexpected error",
      files,
      ms: expect.any(Number) as unknown,
    });
  });

  it("leaves no read of its own in the scope of a render that reads the data file", async () => {
    const h = await harness();
    h.library.add("lake");
    await h.entry({ photo: "lake" });
    const { reads } = await observeReads(() => h.delivery.readData("news", "de.json"));
    expect(reads.map((read) => [read.kind, read.type])).toEqual([
      ["type", "news"],
      ["type", "_media/news"],
      ["document", "_state/news"],
    ]);
  });
});

describe("a start with a media field in the data files", () => {
  it("is refused without the modules that say what is public, naming the fields, the contracts and the fix", async () => {
    const collections = { news: { ...news, fields: ["photo", "author.portrait"] }, people };
    await expect(harness({ collections, without: ["files"] })).rejects.toThrow(
      'delivery/static: data.collections names files of the media library (news: "photo", "author.portrait"; people: "portrait"), but no module provides media@1; add one that provides it, such as media/default, or take the fields out',
    );
    await expect(harness({ collections, without: ["view"] })).rejects.toThrow("no module provides media-view@1");
    await expect(harness({ collections, without: ["files", "view", "images"] })).rejects.toThrow(
      "no module provides media@1, media-view@1",
    );
    await harness({ collections: { places }, without: ["files", "view", "images"] });
  });

  it("is refused when the library does not know a language the files are written in", async () => {
    await expect(harness({ library: mediaLibrary(["de", "fr"]) })).rejects.toThrow(
      'delivery/static: the media module does not know the language "en", in which data.collections writes files of the media library (news: "photo"): unknown language en; add "en" to its languages, such as locales of media/default, or take the fields out',
    );
    await harness({ library: mediaLibrary(["de"]), collections: { places } });
    const active: FieldDefinition = { type: "boolean", required: true };
    const withoutLocales: ContentModel = {
      types: {
        people: { kind: "multi", fields: { name: "text", portrait: { type: "ref", to: "media" }, active } },
        pages: { kind: "multi", fields: { slug: "slug", title: "text", status: "text" } },
      },
    };
    await harness({ library: mediaLibrary([]), model: withoutLocales, collections: { people } });
  });
});

describe("a change in the media library", () => {
  it("asks for the files of every collection that shows the file, of its own entries or through a reference, and of no other", async () => {
    const h = await harness({
      collections: { news: { ...news, fields: ["photo", "banner", "author.portrait"] }, people, places },
    });
    for (const id of ["shown", "banner", "portrait", "draft", "unused", "retired"]) h.library.add(id);
    const author = await h.person({ portrait: "portrait" });
    await h.person({ portrait: "retired", active: false });
    await h.entry({ photo: "shown", author });
    const other = await h.entry({ photo: null });
    expectOk(await h.content.update("news", other, { banner: "banner" }, { locale: "en" }));
    await h.entry({ photo: "draft" }, "draft");
    const askedAfter = async (...ids: string[]): Promise<unknown[]> => {
      h.requested();
      expectOk(await h.delivery.markDependents("media", ids));
      return h.requested();
    };
    expect(await askedAfter("shown")).toEqual(["news"]);
    expect(await askedAfter("banner")).toEqual(["news"]);
    expect(await askedAfter("portrait")).toEqual(["news", "people"]);
    expect(await askedAfter("draft", "unused", "retired")).toEqual([]);
    expect(await askedAfter("unused", "portrait", "shown")).toEqual(["news", "people"]);
    expect(await askedAfter(...Array.from({ length: 300 }, (_, n) => `unused-${n}`), "shown")).toEqual(["news"]);
  });

  it("reads at most one entry per question, however many show the file", async () => {
    const h = await harness();
    h.library.add("lake");
    for (let n = 0; n < 20; n++) await h.entry({ photo: "lake" });
    h.lists.length = 0;
    expectOk(await h.delivery.markDependents("media", ["lake"]));
    expect(h.lists.map(({ type, limit }) => [type, limit])).toEqual([["news", 1]]);
  });

  it("reaches the answer of the route and a page that read it, once the step has run", async () => {
    const h = await harness();
    h.library.add("lake");
    h.library.add("other");
    await h.entry({ photo: "lake" });
    h.state.reads = async () => {
      await h.answered("news");
    };
    const page = expectOk(
      await h.content.create("pages", { slug: "start", title: "Start", status: "published" }, { locale: "de" }),
    ).id;
    expectOk(await h.delivery.publish("pages", page));
    h.state.renders.length = 0;
    const lake = h.library.stored.get("lake");
    if (lake !== undefined) lake.trashed = true;
    expect(expectOk(await h.delivery.markDependents("media", ["other"])).marked).toBe(0);
    expect(expectOk(await h.delivery.markDependents("media", ["lake"])).marked).toBe(1);
    expect((await h.answered("news")).map(({ photo }) => photo)).toEqual([null]);
  });

  it("takes a file that went into the trash out of the data files and their copies in the background, without a save", async () => {
    const h = await harness({ render: "background" });
    h.library.add("lake");
    await h.entry({ photo: "lake" });
    expectOk(await h.delivery.exportData());
    expect(await h.text("site/_data/news/de.json.gz")).toContain("lake");
    const lake = h.library.stored.get("lake");
    if (lake !== undefined) lake.trashed = true;
    expectOk(await h.delivery.markDependents("media", ["lake"]));
    await expect.poll(() => h.text("site/_data/news/en.json.gz"), { timeout: 5000 }).not.toContain("lake");
    for (const name of ["de.json", "de.json.gz", "en.json"])
      expect(await h.text(`site/_data/news/${name}`)).not.toContain("lake");
  });

  describe("after an export that took long", () => {
    async function rested(ids: readonly string[], options: Options = {}) {
      const h = await harness({ ...options, collections: { news, places } });
      for (const id of ids) await h.entry({ photo: h.library.add(id) });
      h.library.slowMs = 60;
      expectOk(await h.delivery.exportData());
      h.library.slowMs = 0;
      h.requested();
      return h;
    }

    it("is told once with every later one when the rest is over, and at once after a rest without a change", async () => {
      const h = await rested(["a", "b"]);
      const started = Date.now();
      for (const id of ["a", "b", "a"]) expectOk(await h.delivery.markDependents("media", [id]));
      expect(h.requested()).toEqual([]);
      const seen: unknown[] = [];
      await expect.poll(() => seen.push(...h.requested()), { timeout: 10_000, interval: 20 }).toBeGreaterThan(0);
      expect(Date.now() - started).toBeGreaterThan(300);
      expect(seen).toEqual(["news"]);
      h.state.laterMs = 400_000;
      expect(h.requested()).toEqual([]);
      expectOk(await h.delivery.markDependents("media", ["b"]));
      expect(h.requested()).toEqual(["news"]);
    });

    it("waits as long after an export that failed", async () => {
      const h = await rested(["a"]);
      h.state.laterMs = 400_000;
      h.library.slowMs = 60;
      h.library.failing = true;
      expectErr(await h.delivery.exportData("news"), "TRANSIENT");
      h.library.slowMs = 0;
      h.library.failing = false;
      expectOk(await h.delivery.markDependents("media", ["a"]));
      expect(h.requested()).toEqual([]);
    });

    it("is told at once when the public may no longer see the file, and then not a second time", async () => {
      const h = await rested(["a", "b"]);
      expectOk(await h.delivery.markDependents("media", ["a"]));
      const b = h.library.stored.get("b");
      if (b !== undefined) b.trashed = true;
      expectOk(await h.delivery.markDependents("media", ["b"]));
      expect(h.requested()).toEqual(["news"]);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(h.requested()).toEqual([]);
    });

    it.each([
      [
        "a file that went into the trash",
        "news",
        async (h) => {
          const a = h.library.stored.get("a");
          if (a !== undefined) a.trashed = true;
          expectOk(await h.delivery.markDependents("media", ["a"]));
        },
      ],
      [
        "a file that was deleted",
        "news",
        async (h) => {
          h.library.stored.delete("a");
          expectOk(await h.delivery.markDependents("media", ["a"]));
        },
      ],
      [
        "an entry that was withdrawn",
        "news",
        async (h, { entry }) => {
          expectOk(await h.content.update("news", entry, { status: "draft" }, { locale: "de" }));
          expectOk(await h.delivery.markDependents("news", [entry]));
        },
      ],
      [
        "an entry that was deleted or put in the trash",
        "news",
        async (h, { entry }) => {
          expectOk(await h.content.remove("news", entry));
          expectOk(await h.delivery.markDependents("news", [entry]));
        },
      ],
      [
        "an entry that liveWhen no longer covers",
        "people",
        async (h, { person }) => {
          expectOk(await h.content.update("people", person, { active: false }, { locale: "de" }));
          expectOk(await h.delivery.markDependents("people", [person]));
        },
      ],
      [
        "a page that is no longer delivered",
        "pages",
        async (h, { page }) => void expectOk(await h.delivery.unpublish("pages", page)),
      ],
    ] satisfies Array<
      [string, string, (h: Harness, ids: { entry: string; person: string; page: string }) => Promise<unknown>]
    >)(
      "asks at once, also while another change waits, for the files without %s",
      async (_label, collection, takeOut) => {
        const h = await harness({
          collections: { news, people, pages: { liveWhen: { status: "published" }, fields: ["title", "photo"] } },
        });
        const photo = h.library.add("a");
        const waiting = h.library.add("b");
        const entry = await h.entry({ photo });
        await h.entry({ photo: waiting });
        const person = await h.person({ portrait: photo });
        await h.person({ portrait: waiting });
        const page = expectOk(
          await h.content.create(
            "pages",
            { slug: "start", title: "Start", status: "published", photo },
            { locale: "de" },
          ),
        ).id;
        const other = expectOk(
          await h.content.create(
            "pages",
            { slug: "other", title: "Other", status: "published", photo: waiting },
            { locale: "de" },
          ),
        ).id;
        for (const id of [page, other]) expectOk(await h.delivery.publish("pages", id));
        h.library.slowMs = 60;
        expectOk(await h.delivery.exportData());
        h.library.slowMs = 0;
        const shown = (): Promise<number> =>
          h.items(collection).then((items) => items.filter((item) => JSON.stringify(item).includes('"id":"a"')).length);
        expect(await shown()).toBe(1);
        h.requested();
        expectOk(await h.delivery.markDependents("media", [waiting]));
        expect(h.requested()).toEqual([]);
        await takeOut(h, { entry, person, page });
        expect(h.requested()).toContain(collection);
        expectOk(await h.delivery.exportData(collection));
        expect(await shown()).toBe(0);
      },
    );

    it("is told at once for every collection when it cannot be checked whether the public may still see the file, and the step fails with the cause", async () => {
      const h = await harness({ collections: { news, people, places } });
      const photo = h.library.add("a");
      await h.entry({ photo });
      await h.person({ portrait: photo });
      h.library.slowMs = 60;
      expectOk(await h.delivery.exportData());
      h.library.slowMs = 0;
      h.requested();
      h.library.hiding = true;
      expect(errorData(expectErr(await h.delivery.markDependents("media", [photo]), "TRANSIENT"))).toMatchObject({
        error:
          "delivery/static: could not read whether the public may still see the changed files of the media library (media-view@1)",
        cause: "the media are locked",
      });
      expect(h.requested()).toEqual(["news", "people"]);
    });

    it("is told for the other collections when one cannot be asked whether it shows the file, and for that one as well", async () => {
      const h = await harness({ collections: { news, people } });
      const photo = h.library.add("a");
      await h.person({ portrait: photo });
      h.unreadable.add("news");
      expect(errorData(expectErr(await h.delivery.markDependents("media", [photo]), "TRANSIENT"))).toMatchObject({
        error:
          "delivery/static: could not read which entries of news name the changed files of the media library (content@1)",
        cause: "news is locked",
      });
      expect(h.requested()).toEqual(["news", "people"]);
    });

    it("is told when the module closes, so the request outlives the process", async () => {
      const h = await rested(["a"]);
      expectOk(await h.delivery.markDependents("media", ["a"]));
      expect(h.requested()).toEqual([]);
      await h.delivery.close();
      expect(h.requested()).toEqual(["news"]);
    });

    it("leaves a line with the collection and the cause when it could not be told after the rest", async () => {
      const h = await rested(["a"]);
      expectOk(await h.delivery.markDependents("media", ["a"]));
      h.state.queueClosed = true;
      await h.delivery.close();
      expect(h.errors).toEqual([
        {
          message:
            "delivery/static: a change in the media library did not reach the data files, the next delivery.resumeStale exports them",
          data: {
            collection: "news",
            code: "TRANSIENT",
            error: "delivery/static: could not queue the news data export (the queue is closed)",
          },
        },
      ]);
    });
  });

  it("leaves the index files alone when a recovery pass removes the row of a deleted page", async () => {
    const h = await harness();
    h.library.add("lake");
    await h.entry({ photo: "lake" });
    const [page = ""] = await Promise.all(
      ["start", "other"].map(async (slug) => {
        const { id } = expectOk(
          await h.content.create("pages", { slug, title: slug, status: "published" }, { locale: "de" }),
        );
        expectOk(await h.delivery.publish("pages", id));
        return id;
      }),
    );
    expectOk(await h.content.remove("pages", page));
    expectOk(await h.delivery.unpublish("pages", page));
    expectOk(await h.delivery.exportIndexes());
    expectOk(await h.delivery.resumeStale());
    h.state.laterMs = HOUR;
    expect(expectOk(await h.delivery.resumeStale()).swept).toBeGreaterThan(0);
    h.events();
    expectOk(await h.delivery.resumeStale());
    expect(h.events()).toEqual([DATA_STALE]);
  });

  it("whose event was lost is put right by the next recovery pass, which writes nothing and keeps the revision while the files are right", async () => {
    const h = await harness({ collections: { news, places } });
    h.library.add("lake");
    await h.entry({ photo: "lake" });
    expectOk(await h.delivery.exportData());
    expectOk(await h.delivery.resumeStale());
    expectOk(await h.delivery.exportData());
    h.requested();

    const { revision } = await h.file("news");
    h.puts.length = 0;
    expectOk(await h.delivery.resumeStale());
    expect(h.requested()).toEqual(["news"]);
    expectOk(await h.delivery.exportData("news"));
    expect(h.puts).toEqual([]);
    expect((await h.file("news")).revision).toBe(revision);

    const lake = h.library.stored.get("lake");
    if (lake !== undefined) lake.trashed = true;
    expectOk(await h.delivery.resumeStale());
    expect(h.requested()).toEqual(["news"]);
    expectOk(await h.delivery.exportData("news"));
    expect((await h.items("news")).map(({ photo }) => photo)).toEqual([null]);
    expect((await h.file("news")).revision).not.toBe(revision);
  });
});

describe("a page that reads a data file in its render", () => {
  async function paged(options: Options = {}) {
    const h = await harness(options);
    h.state.reads = async () =>
      JSON.stringify((await h.answered("news")).map(({ title, photo }) => [title, photo?.alt ?? null]));
    const pages = expectOk(await h.content.list("pages", {}, { locale: "de" })).items;
    const page =
      pages[0]?.id ??
      expectOk(
        await h.content.create("pages", { slug: "start", title: "Start", status: "published" }, { locale: "de" }),
      ).id;
    const more = {
      ...h,
      page,
      stale: async (): Promise<number> => expectOk(await h.delivery.readStaleStatus()).stale,
      html: async (): Promise<string> =>
        /<main>(.*)<\/main>/.exec((await h.text("site/start/index.html")) ?? "")?.[1] ?? "",
      async render(): Promise<void> {
        expectOk(await h.delivery.publish("pages", page));
      },
      async retitle(id: string, values: Record<string, unknown>): Promise<void> {
        expectOk(await h.content.update("news", id, values, { locale: "de" }));
        expectOk(await h.delivery.markDependents("news", [id]));
      },
      describe(id: string, alt: string): void {
        h.library.add(id, { texts: { de: { alt } } });
      },
      async recover(): Promise<number> {
        h.state.renders.length = 0;
        for (let pass = 0; pass < 2; pass++) {
          h.requested();
          expectOk(await h.delivery.resumeStale());
          if (h.requested().includes("news")) expectOk(await h.delivery.exportData("news"));
          if ((await more.stale()) > 0) await more.render();
        }
        return h.state.renders.length;
      },
      async written(): Promise<Record<string, string | null>> {
        const names = ["de.json", "de.json.gz", "en.json", "en.json.gz"].map((name) => `site/_data/news/${name}`);
        return Object.fromEntries(
          await Promise.all([...names, "site/start/index.html"].map(async (key) => [key, await h.text(key)] as const)),
        );
      },
    };
    return more;
  }

  async function shown(options: Options = {}, exportMs = 60) {
    const h = await paged(options);
    h.describe("a", "alt");
    const news = await h.entry({ title: "Titel", photo: h.library.add("a", { texts: { de: { alt: "alt" } } }) });
    await h.render();
    h.library.slowMs = exportMs;
    expectOk(await h.delivery.exportData());
    h.library.slowMs = 0;
    h.requested();
    expect(await h.html()).toBe('[["Titel","alt"]]');
    expect(await h.stale()).toBe(0);
    return { h, news };
  }

  const restarted = (h: Awaited<ReturnType<typeof paged>>) => {
    h.kill();
    return paged(h.stored);
  };

  it("follows a file that changed after the page had shown a change of the entry, when the process dies before the file's change is told", async () => {
    const { h, news } = await shown();
    await h.retitle(news, { title: "Neuer Titel" });
    await h.render();
    h.describe("a", "neu");
    expectOk(await h.delivery.markDependents("media", ["a"]));
    expect(h.requested()).toEqual(["news"]);
    expectOk(await h.delivery.exportData("news"));
    const next = await restarted(h);
    expect(await next.recover()).toBe(1);
    expect(await next.html()).toBe('[["Neuer Titel","neu"]]');
    expect(await next.recover()).toBe(0);
  });

  it("is not rendered again when it had shown the file's change with that of the entry before the process died", async () => {
    const { h, news } = await shown();
    h.describe("a", "neu");
    expectOk(await h.delivery.markDependents("media", ["a"]));
    expect(h.requested()).toEqual([]);
    await h.retitle(news, { title: "Neuer Titel" });
    await h.render();
    expectOk(await h.delivery.exportData("news"));
    const next = await restarted(h);
    expect(await next.recover()).toBe(0);
    expect(await next.html()).toBe('[["Neuer Titel","neu"]]');
  });

  it("follows a file whose trip into the trash was never told, also after the export of another change has taken it out of the data file", async () => {
    const { h, news } = await shown();
    await h.retitle(news, { title: "Neuer Titel" });
    await h.render();
    const file = h.library.stored.get("a");
    if (file !== undefined) file.trashed = true;
    expectOk(await h.delivery.exportData("news"));
    expect(await h.recover()).toBe(1);
    expect(await h.html()).toBe('[["Neuer Titel",null]]');
  });

  it("follows a file that changed and changed back unnoticed, though the data file is the same before and after", async () => {
    const { h, news } = await shown();
    h.describe("a", "kurz");
    await h.retitle(news, { title: "Titel" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await h.render();
    expect(await h.html()).toBe('[["Titel","kurz"]]');
    h.describe("a", "alt");
    expect((await h.answered("news")).map(({ photo }) => photo?.alt)).toEqual(["kurz"]);
    expect(await h.recover()).toBe(1);
    expect(await h.html()).toBe('[["Titel","alt"]]');
    expect(await h.recover()).toBe(0);
  });

  it("is rendered once for a change that was told: of a file, of an entry, and of the file an entry names", async () => {
    const { h, news } = await shown();
    const once = async (expected: string): Promise<void> => {
      expect(await h.stale()).toBe(1);
      await h.render();
      expectOk(await h.delivery.exportData("news"));
      expect(await h.stale()).toBe(0);
      expect(await h.html()).toBe(expected);
    };
    h.state.laterMs = 400_000;
    h.describe("a", "neu");
    expectOk(await h.delivery.markDependents("media", ["a"]));
    await once('[["Titel","neu"]]');
    await h.retitle(news, { title: "Neuer Titel" });
    await once('[["Neuer Titel","neu"]]');
    h.describe("b", "anders");
    await h.retitle(news, { photo: "b" });
    await once('[["Neuer Titel","anders"]]');
  });

  it("is not marked by an export that failed, nor by the one after it", async () => {
    const { h } = await shown();
    for (let n = 0; n < 2; n++) {
      h.library.failing = true;
      expectErr(await h.delivery.exportData("news"), "TRANSIENT");
      h.library.failing = false;
      h.requested();
      expectOk(await h.delivery.resumeStale());
      expect(h.requested()).toEqual(["news"]);
      expectOk(await h.delivery.exportData("news"));
      expect(await h.stale()).toBe(0);
    }
  });

  it("keeps the answer it reads, in every process, when an export fails", async () => {
    const { h } = await shown();
    const other = await paged(h.stored);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await other.answered("news");
    h.library.failing = true;
    expectErr(await h.delivery.exportData("news"), "TRANSIENT");
    h.library.failing = false;
    h.library.asked.length = 0;
    expect((await other.answered("news")).map(({ photo }) => photo?.alt)).toEqual(["alt"]);
    expect(h.library.asked).toEqual([]);
  });

  it("is marked by the export that finds another state than it had read, and by none after its render", async () => {
    const { h } = await shown();
    h.describe("a", "neu");
    for (const [stale, html] of [
      [1, "alt"],
      [0, "neu"],
    ] as const) {
      for (let n = 0; n < 3; n++) {
        expectOk(await h.delivery.exportData("news"));
        expect(await h.stale()).toBe(stale);
      }
      expect(await h.html()).toBe(`[["Titel","${html}"]]`);
      await h.render();
    }
  });

  it("is not marked when a recovery pass finds a damaged data file and an export writes it again", async () => {
    const { h } = await shown();
    expect(await h.recover()).toBe(0);
    const right = await h.written();
    for (const key of ["site/_data/news/de.json", "site/_data/news/de.json.gz"]) {
      for (const restarts of [false, true]) {
        await h.stored.blobs.put(key, key.endsWith(".gz") ? gzipSync("damaged") : new TextEncoder().encode("damaged"), {
          contentType: "application/json",
        });
        expect(await h.written()).not.toEqual(right);
        const next = restarts ? await paged(h.stored) : h;
        next.state.laterMs = h.state.laterMs += 25 * HOUR;
        expect(await next.recover()).toBe(0);
        expect(await h.written()).toEqual(right);
      }
    }
  });

  it("is marked by the next export when the one that wrote the file could not mark it, which says so", async () => {
    const lock = { on: false };
    const db = new Proxy<Persistence>(createFakePersistence(), {
      get(of, name) {
        const member: unknown = Reflect.get(of, name);
        if (name !== "findMany" || typeof member !== "function") return member;
        return async (...args: unknown[]): Promise<unknown> =>
          lock.on && args[0] === DEPENDENCIES
            ? err(
                storageFailure(
                  "the database did not answer",
                  Object.assign(new Error("database is locked"), { errcode: 5 }),
                ),
              )
            : Reflect.apply(member, of, args);
      },
    });
    const { h } = await shown({ db });
    h.describe("a", "neu");
    lock.on = true;
    expect(errorData(expectErr(await h.delivery.exportData("news"), "TRANSIENT"))).toMatchObject({
      error:
        "delivery/static: wrote the data files of news, but could not mark the pages that show them in another state: storage busy; the next export marks them",
      cause: "the database did not answer: storage busy: database is locked",
      reason: "storage-busy",
    });
    lock.on = false;
    expect((await h.items("news")).map(({ photo }) => boundaryCast<DataMedia>(photo, "json").alt)).toEqual(["neu"]);
    expect(await h.stale()).toBe(0);
    expect(await h.recover()).toBe(1);
    expect(await h.html()).toBe('[["Titel","neu"]]');
  });

  it("is not tried again by an export after its re-render was given up", async () => {
    const { h } = await shown({ config: { dependencies: { render: "events", indexesDelayMs: 0, maxAttempts: 1 } } });
    h.describe("a", "neu");
    h.state.reads = async () => {
      throw new Error("the page cannot be rendered");
    };
    expectOk(await h.delivery.exportData("news"));
    expect(await h.stale()).toBe(1);
    expectErr(await h.delivery.republishOutput({ type: "pages", docId: h.page, locale: "de" }), "TRANSIENT");
    const failed = expectOk(await h.delivery.readStaleStatus());
    expect(failed).toMatchObject({ failed: 1 });
    expectOk(await h.delivery.exportData("news"));
    expect(expectOk(await h.delivery.readStaleStatus())).toMatchObject({ failed: 1 });
  });

  it("reads the state of the file in another process that kept an answer from between a change and the way back, and is not marked again", async () => {
    const { h, news } = await shown();
    const other = await paged(h.stored);
    h.describe("a", "kurz");
    await h.retitle(news, { title: "Titel" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await other.render();
    h.describe("a", "alt");
    expect((await other.answered("news")).map(({ photo }) => photo?.alt)).toEqual(["kurz"]);
    expectOk(await h.delivery.exportData("news"));
    expect(await h.stale()).toBe(1);
    await other.render();
    expect(await other.html()).toBe('[["Titel","alt"]]');
    expectOk(await h.delivery.exportData("news"));
    expect(await h.stale()).toBe(0);
  });

  it("reads the new state in another process that kept an answer from before a change nobody told", async () => {
    const { h } = await shown();
    const other = await paged(h.stored);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await other.answered("news")).map(({ photo }) => photo?.alt)).toEqual(["alt"]);
    h.describe("a", "neu");
    expect((await other.answered("news")).map(({ photo }) => photo?.alt)).toEqual(["alt"]);
    expectOk(await h.delivery.exportData("news"));
    expect((await other.answered("news")).map(({ photo }) => photo?.alt)).toEqual(["neu"]);
  });

  describe("while another process writes that file late", () => {
    const late = { news: { liveWhen: { status: "published" }, fields: ["title", "photo"] } };
    const configurations: Array<[string, Record<string, unknown>, boolean]> = [
      ["the same configuration", late, true],
      ["another list of fields", { news: { ...late.news, fields: ["photo"] } }, true],
      ["no field that names a file", { news: { ...late.news, fields: ["title"] } }, false],
      ["the collection taken out", { places }, false],
    ];

    async function overlap(collections: Record<string, unknown>, at: Interruption) {
      const db = createFakePersistence();
      const blobs = createFakeBlobstore();
      const process = processOn(db, blobs);
      const { h: older } = await shown({ db: process.db, blobs: process.blobs, collections: late }, 0);
      const stored = { db, blobs, library: older.library };
      const newer = await paged({ ...stored, collections });
      older.describe("a", "geheim");
      process.interrupt(at);
      const writing = older.delivery.exportData("news");
      await Promise.race([process.held, writing]);
      const file = older.library.stored.get("a");
      if (file !== undefined) file.trashed = true;
      newer.state.laterMs = HOUR;
      if ("news" in collections) await newer.recover();
      else expectOk(await newer.delivery.resumeStale());
      const right = await newer.written();
      process.resume();
      await Promise.race([process.died, writing]);
      return { newer, right, writes: process.writes(), restart: () => paged({ ...stored, collections }) };
    }

    it.each(configurations)(
      "shows no older state after the next start or a day, wherever that process was closed, and is rendered once at most: %s",
      async (_name, collections, reads) => {
        const { writes, right } = await overlap(collections, { holdBefore: 1 });
        expect(writes).toBeGreaterThan(5);
        expect(JSON.stringify(right)).not.toContain("geheim");
        const left: string[] = [];
        let landed = 0;
        for (let hold = 1; hold <= writes; hold++) {
          for (const last of new Set([hold, hold + 1, hold + 2, writes + 1])) {
            for (const restarts of [true, false]) {
              const site = await overlap(collections, {
                holdBefore: hold,
                ...(last > writes ? {} : { dieAfter: last }),
              });
              if (JSON.stringify(await site.newer.written()).includes("geheim")) landed += 1;
              const next = restarts ? await site.restart() : site.newer;
              const where = `held before write ${hold}, closed after ${last}, ${restarts ? "started again" : "a day later"}`;
              let renders = 0;
              for (const hour of restarts ? [25, 26] : [1, 2, 26]) {
                next.state.laterMs = (hour + 1) * HOUR;
                if (reads) renders += await next.recover();
                else {
                  expectOk(await next.delivery.resumeStale());
                  if (next.requested().includes("news")) expectOk(await next.delivery.exportData("news"));
                }
              }
              const found = await next.written();
              for (const [key, wanted] of Object.entries(site.right))
                if (found[key] !== wanted && (reads || key.includes("_data"))) left.push(`${where}: ${key}`);
              if (renders > 1) left.push(`${where}: ${renders} renders`);
              next.puts.length = 0;
              if (reads && (await next.recover()) + next.puts.length > 0) left.push(`${where}: not at rest`);
            }
          }
        }
        expect(left).toEqual([]);
        expect(landed).toBeGreaterThan(5);
      },
      120_000,
    );

    it.each(configurations.slice(2))(
      "shows nothing of a write the store had reported as failed when it lands after a start with %s",
      async (_name, collections) => {
        const { h } = await shown({ collections: late });
        const put = h.stored.blobs.put.bind(h.stored.blobs);
        const failed = new Map<string, Uint8Array>();
        h.stored.blobs.put = async (key, data) => {
          failed.set(key, data);
          return err(failure("TRANSIENT", "the store did not answer in time"));
        };
        h.describe("a", "geheim");
        expectErr(await h.delivery.exportData("news"), "TRANSIENT");
        h.stored.blobs.put = put;
        expect(
          new TextDecoder().decode(failed.get("site/_data/news/en.json") ?? failed.get("site/_data/news/de.json")),
        ).toContain('"news"');
        const file = h.library.stored.get("a");
        if (file !== undefined) file.trashed = true;
        expectOk(await h.delivery.exportData("news"));

        const next = await harness({ ...h.stored, collections });
        const pass = async (): Promise<void> => {
          next.requested();
          expectOk(await next.delivery.resumeStale());
          if (next.requested().includes("news")) expectOk(await next.delivery.exportData("news"));
        };
        await pass();
        const files = async (): Promise<Array<string | null>> =>
          Promise.all(["de.json", "de.json.gz"].map((name) => next.text(`site/_data/news/${name}`)));
        const right = await files();
        for (const [key, data] of failed) await put(key, data, { contentType: "application/json" });
        for (let hour = 1; hour < 27; hour++) {
          next.state.laterMs = hour * HOUR;
          await pass();
        }
        expect(await files()).toEqual(right);
        expect(right.join("")).not.toContain("photo");
      },
    );

    it.each(configurations.slice(0, 2))(
      "is rendered once per export at most while both processes run, and rests once one is left: %s",
      async (_name, collections) => {
        const { h: older } = await shown({ collections: late });
        const newer = await paged({ ...older.stored, collections });
        const renders: number[] = [];
        for (let round = 1; round <= 4; round++) {
          for (const h of [older, newer]) {
            h.state.laterMs = round * HOUR;
            h.requested();
            h.state.renders.length = 0;
            expectOk(await h.delivery.resumeStale());
            const asked = h.requested().includes("news");
            if (asked) expectOk(await h.delivery.exportData("news"));
            if ((await h.stale()) > 0) await h.render();
            renders.push(h.state.renders.length);
          }
        }
        expect(Math.max(...renders)).toBeLessThanOrEqual(1);
        if (collections === late) expect(renders).toEqual(renders.map(() => 0));
        older.kill();
        older.describe("a", "neu");
        await newer.recover();
        expect(JSON.parse(await newer.html())).toEqual([[collections === late ? "Titel" : null, "neu"]]);
        newer.puts.length = 0;
        expect(await newer.recover()).toBe(0);
        expect(newer.puts).toEqual([]);
      },
    );
  });
});

describe("the published paths of a file in the media library", () => {
  const collections = { news: { ...news, fields: ["title", "photo", "author.portrait"] }, people };

  function filledPaths(value: unknown, path: string, whole: ReadonlySet<string>, found: Set<string>): Set<string> {
    if (value === null) return found;
    if (whole.has(path)) return found.add(path);
    if (Array.isArray(value)) for (const entry of value) filledPaths(entry, `${path}[]`, whole, found);
    else if (typeof value === "object")
      for (const [name, member] of Object.entries(value))
        filledPaths(member, path === "" ? name : `${path}.${name}`, whole, found);
    else found.add(path);
    return found;
  }

  it.each([
    ["with a module that renders sizes", 23, []],
    ["without one", 14, ["images"] as const],
  ])("are those a file fills, %s: %i", async (_label, count, without) => {
    const h = await harness({ collections, without });
    h.library.add("lake", { texts: { de: { alt: "a", title: "b", description: "c" } } });
    await h.entry({ photo: "lake" });
    expectOk(await h.delivery.exportData());
    const written = filledPaths(
      (await h.items("news"))[0]?.photo,
      "",
      new Set(["focus", "variants[].crop"]),
      new Set(),
    );
    const named = publishedDataFields({ types: { pages: {} }, data: { collections } }, model, {
      images: without.length === 0,
    });
    expect([...written].sort()).toEqual([...(named.media ?? [])].sort());
    expect(named.media).toHaveLength(count);
  });

  it("stand under media, whichever entry names the file, and are missing while none does", () => {
    const paths = publishedDataFields({ types: { pages: {} }, data: { collections } }, model);
    expect(Object.keys(paths).sort()).toEqual(["media", "news", "people"]);
    expect(paths.news).toEqual(["id", "title", "photo", "author"]);
    expect(paths.people).toEqual(["id", "portrait", "name"]);
    expect(paths.media).toHaveLength(23);
    expect(
      Object.keys(publishedDataFields({ types: { pages: {} }, data: { collections: { places } } }, model)),
    ).toEqual(["places"]);
  });

  it("stand beside the page paths of a type with pages and of links in rich text", () => {
    const withText: ContentModel = {
      ...model,
      types: {
        ...model.types,
        news: { kind: "multi", fields: { ...model.types.news?.fields, text: { type: "richtext" } } },
      },
    };
    const paths = publishedDataFields(
      { types: { pages: {} }, data: { collections: { news: { ...news, fields: ["photo", "text"] } } } },
      withText,
    );
    expect(paths).toEqual({ news: ["id", "photo", "text"], media: paths.media, pages: ["_path"] });
    expect(paths.media).toHaveLength(23);
    const own = publishedDataFields(
      {
        types: { pages: {} },
        data: { collections: { pages: { liveWhen: { status: "published" }, fields: ["photo"] } } },
      },
      model,
    );
    expect(own).toEqual({ pages: ["id", "_path", "photo"], media: paths.media });
  });
});
