import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault, type ContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { err, failure, isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { EventData, Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { observeReads } from "@michaelthielemann/kestrel/reads";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";
import { dataFileName, dataFilePath, type DataFile, type DataItem } from "./data-format.ts";
import {
  createDeliveryStatic,
  DATA_STALE,
  INDEXES_STALE,
  publishedDataFields,
  STATE,
  STATUS,
  type Delivery,
} from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { processOn, type Interruption, type Process } from "./process.fixture.ts";

const STATUS_FIELD: FieldDefinition = {
  type: "enum",
  options: ["draft", "published"],
  localized: true,
  required: true,
};

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    team: {
      kind: "multi",
      fields: {
        name: { type: "text", required: true },
        role: { type: "text", required: true, localized: true },
        bio: { type: "richtext", localized: true },
        note: "text",
        since: "date",
        openingHours: "json",
        tags: "json",
        department: { type: "ref", to: "departments" },
        profile: { type: "ref", to: "pages" },
        status: STATUS_FIELD,
      },
    },
    departments: {
      kind: "multi",
      fields: {
        name: { type: "text", required: true, localized: true },
        phone: "text",
        budget: "text",
        hours: "json",
        active: { type: "boolean", required: true },
      },
    },
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        seo: { type: "json", localized: true },
        status: STATUS_FIELD,
      },
    },
    blog: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        seo: { type: "json", localized: true },
        status: STATUS_FIELD,
      },
    },
    settings: { kind: "single", fields: { title: { type: "text", required: true, localized: true }, phone: "text" } },
  },
};

const team = { liveWhen: { status: "published" }, fields: ["name", "role"] };
const departments = { liveWhen: { active: true }, fields: ["name", "phone"] };

interface Files extends Blobstore {
  files: Map<string, Uint8Array>;
  puts: string[];
  everStored: string[];
  failPut: Set<string>;
  beforePut?: (key: string) => Promise<void>;
}

function memoryBlobs(files = new Map<string, Uint8Array>()): Files {
  const store: Files = {
    files,
    puts: [],
    everStored: [],
    failPut: new Set(),
    async put(key, data) {
      await store.beforePut?.(key);
      if (store.failPut.has(key)) return err(failure("TRANSIENT", `cannot write ${key}`));
      store.puts.push(key);
      store.everStored.push(new TextDecoder().decode(key.endsWith(".gz") ? gunzipSync(data) : data));
      files.set(key, data);
      return ok();
    },
    get: async (key) => ok(files.get(key) ?? null),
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
  return store;
}

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

interface Options {
  collections?: Record<string, unknown>;
  config?: Record<string, unknown>;
  db?: Persistence;
  blobs?: Files;
  model?: ContentModel;
  render?: "events" | "background";
  beforeList?: { run?: (type: string) => Promise<void> };
  through?: Pick<Process, "db" | "blobs"> | undefined;
}

async function harness(options: Options = {}) {
  const db = options.db ?? createFakePersistence();
  const stored: ContentDefault = await createContentDefault(options.model ?? model, db);
  const counted = { lists: 0, full: 0 };
  const content: Content = {
    ...stored,
    async list(type, filter, find) {
      counted.lists += 1;
      if (find?.sort?.id !== undefined) counted.full += 1;
      const page = await stored.list(type, filter, find);
      await options.beforeList?.run?.(type);
      return page;
    },
  };
  const blobs = options.blobs ?? memoryBlobs();
  const state = {
    renders: [] as string[],
    held: undefined as Promise<void> | undefined,
    reads: undefined as ((path: string) => Promise<void>) | undefined,
    gone: new Set<string>(),
  };
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ path }) {
      state.renders.push(path);
      if (state.held !== undefined) await state.held;
      await state.reads?.(path);
      if (state.gone.has(path)) return ok({ kind: "withheld", reason: "gone" });
      return ok({
        kind: "rendered",
        data: "<html><body><main>x</main></body></html>",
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
  const lines: Array<{ level: string; message: string }> = [];
  const logger: Logger = {
    step() {},
    info: (message) => void lines.push({ level: "info", message }),
    warn: (message) => void lines.push({ level: "warn", message }),
    error: (message) => void lines.push({ level: "error", message }),
  };
  let offset = 0;
  const config = configSchema.parse({
    types: { pages: { home: "home" }, blog: {} },
    prefix: "site/",
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    precompress: true,
    dependencies: { render: options.render ?? "events", indexesDelayMs: 0 },
    data: { collections: options.collections ?? { team } },
    ...options.config,
  });
  const delivery = await createDeliveryStatic(
    config,
    { content, site: createSiteDefault(content), renderer, blobs, db, logger, events, ...options.through },
    () => Date.now() + offset,
  );
  instances.push(delivery);
  const text = (key: string): string | undefined => {
    const data = blobs.files.get(key);
    return data === undefined ? undefined : new TextDecoder().decode(key.endsWith(".gz") ? gunzipSync(data) : data);
  };
  const answered = async (collection: string, file: string): Promise<string | null> => {
    const answer = expectOk(await delivery.readData(collection, file));
    return answer === null ? null : new TextDecoder().decode(answer.data);
  };
  const names = (): string[] => [...blobs.files.keys()].filter((key) => key.startsWith("site/_data/")).sort();
  return {
    db,
    content,
    stored,
    blobs,
    delivery,
    state,
    emitted,
    lines,
    counted,
    text,
    answered,
    names,
    file: (collection: string, locale = "de", part = 1): DataFile =>
      boundaryCast<DataFile>(
        JSON.parse(text(`site/_data/${collection}/${dataFileName(locale, part)}`) ?? "null"),
        "json",
      ),
    items: (collection: string, locale = "de"): DataItem[] =>
      boundaryCast<DataFile>(
        JSON.parse(text(`site/_data/${collection}/${dataFileName(locale)}`) ?? '{"items":[]}'),
        "json",
      ).items,
    async everywhere(collection = "team"): Promise<string> {
      const all = names().map((key) => text(key) ?? "");
      for (const locale of ["de", "en"]) {
        for (let part = 1; ; part++) {
          const answer = await answered(collection, dataFileName(locale, part));
          if (answer === null) break;
          all.push(answer);
        }
      }
      return all.join("\n");
    },
    async page(type: "pages" | "blog", values: Record<string, unknown>, id?: string): Promise<string> {
      const saved =
        id ??
        expectOk(await content.create(type, { status: "published", title: "Titel", ...values }, { locale: "de" })).id;
      if (id !== undefined) expectOk(await content.update(type, id, values, { locale: "de" }));
      expectOk(await delivery.publish(type, saved));
      return saved;
    },
    member: async (values: Record<string, unknown>, locale = "de"): Promise<string> =>
      expectOk(await content.create("team", { status: "published", role: "Rolle", ...values }, { locale })).id,
    advance: (ms: number) => void (offset += ms),
    restart: (more: Options = {}) => harness({ ...options, db, blobs, ...more }),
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

describe("what a data file holds", () => {
  it("lists the public entries with the named fields only, in one file per locale with a gzip copy, and the route answers the same bytes", async () => {
    const h = await harness({ collections: { team: { ...team, fields: ["name", "role", "since"], sort: ["name"] } } });
    const zoe = await h.member({ name: "Zoe", since: Date.UTC(2020, 0, 1) });
    const anna = await h.member({ name: "Anna", role: "Leitung" });
    expectOk(await h.content.update("team", anna, { role: "Lead", status: "published" }, { locale: "en" }));
    expect(expectOk(await h.delivery.exportData("team"))).toEqual({ entries: 3 });
    expect(h.file("team")).toEqual({
      version: 1,
      collection: "team",
      locale: "de",
      total: 2,
      files: 1,
      revision: h.file("team").revision,
      items: [
        { id: anna, name: "Anna", role: "Leitung", since: null },
        { id: zoe, name: "Zoe", role: "Rolle", since: 1577836800000 },
      ],
    });
    expect(h.file("team").revision).toMatch(/^[0-9a-f]{16}$/);
    expect(h.items("team", "en")).toEqual([{ id: anna, name: "Anna", role: "Lead", since: null }]);
    expect(h.names()).toEqual([
      "site/_data/team/de.json",
      "site/_data/team/de.json.gz",
      "site/_data/team/en.json",
      "site/_data/team/en.json.gz",
    ]);
    for (const locale of ["de", "en"]) {
      expect(h.text(`site/_data/team/${locale}.json.gz`)).toBe(h.text(`site/_data/team/${locale}.json`));
      expect(await h.answered("team", `${locale}.json`)).toBe(h.text(`site/_data/team/${locale}.json`));
    }
    expect(dataFilePath("team", "de")).toBe("/_data/team/de.json");
  });

  describe.each([
    ["one file", null],
    ["one file per entry", 1],
  ])("split into %s", (_name, itemsPerFile) => {
    const visible = "Sichtbar";
    const open = async (more: Options = {}, collection: Record<string, unknown> = {}) => {
      const h = await harness({
        ...more,
        collections: { team: { ...team, itemsPerFile, ...collection }, ...more.collections },
      });
      await h.member({ name: `${visible} eins` });
      await h.member({ name: `${visible} zwei` });
      return h;
    };
    const exported = async (h: Awaited<ReturnType<typeof harness>>): Promise<string> => {
      expectOk(await h.delivery.exportData());
      return h.everywhere();
    };

    it("holds no draft", async () => {
      const h = await open();
      await h.member({ name: SECRET, status: "draft" });
      const all = await exported(h);
      expect(all).toContain(visible);
      expect(all).not.toContain(SECRET);
    });

    it("holds an entry until it is withdrawn, deleted or put in the trash", async () => {
      const h = await open();
      const leave: Array<(id: string) => Promise<unknown>> = [
        async (id) => expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" })),
        async (id) => expectOk(await h.content.remove("team", id)),
      ];
      for (const go of leave) {
        const id = await h.member({ name: SECRET });
        expect((await exported(h)).split(SECRET).length - 1).toBe(3);
        await go(id);
        const all = await exported(h);
        expect(all).not.toContain(SECRET);
        expect(all).not.toContain(id);
        expect(all).toContain(visible);
      }
    });

    it("shows nothing of an entry that went into the trash, and shows it again once it is taken out", async () => {
      const db = createFakePersistence();
      const trashing = await createContentDefault(model, db, Date.now, { trashRetentionDays: 30 });
      const h = await open({ db });
      const id = await h.member({ name: SECRET });
      expect((await exported(h)).split(SECRET).length - 1).toBe(3);
      expectOk(await trashing.trash!.trash("team", id, { id: null, name: null }));
      expectOk(await h.content.remove("team", id));
      const all = await exported(h);
      expect(all).not.toContain(SECRET);
      expect(all).not.toContain(id);
      expect(all).toContain(visible);
      expect(h.names().filter((key) => key.includes("/de."))).toHaveLength(itemsPerFile === null ? 2 : 4);
      expectOk(
        await trashing.imports.createWithId(
          "team",
          id,
          { name: SECRET, role: "Rolle", status: "published" },
          { locale: "de" },
        ),
      );
      expect(await exported(h)).toContain(SECRET);
    });

    it("shows nothing of a referenced entry that went into the trash", async () => {
      const db = createFakePersistence();
      const trashing = await createContentDefault(model, db, Date.now, { trashRetentionDays: 30 });
      const h = await open({ db, collections: { departments } }, { fields: ["name", "department.name"] });
      const department = expectOk(
        await h.content.create("departments", { name: SECRET, active: true }, { locale: "de" }),
      ).id;
      const id = await h.member({ name: "Mit Abteilung", department });
      expect(await exported(h)).toContain(SECRET);
      expectOk(await trashing.trash!.trash("departments", department, { id: null, name: null }));
      expectOk(await h.content.remove("departments", department));
      const all = await exported(h);
      expect(all).not.toContain(SECRET);
      expect(all).not.toContain(department);
      expect(all).toContain(`{"id":"${id}","name":"Mit Abteilung","department":null}`);
    });

    it("holds an entry with a date ahead only once its scheduled transition has run, and no longer after the scheduled withdrawal", async () => {
      const h = await open();
      const id = await h.member({ name: SECRET, status: "draft", since: Date.now() + 3_600_000 });
      h.advance(7_200_000);
      expect(await exported(h)).not.toContain(SECRET);
      expectOk(await h.content.update("team", id, { status: "published" }, { locale: "de" }));
      expect(await exported(h)).toContain(SECRET);
      expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" }));
      expect(await exported(h)).not.toContain(SECRET);
    });

    it("holds nothing of another locale", async () => {
      const h = await open();
      const id = await h.member({ name: "Zweisprachig", role: "Auf Deutsch" });
      expectOk(await h.content.update("team", id, { role: SECRET, status: "draft" }, { locale: "en" }));
      expect(await exported(h)).not.toContain(SECRET);
      expectOk(await h.content.update("team", id, { status: "published" }, { locale: "en" }));
      expectOk(await h.delivery.exportData());
      const german = h
        .names()
        .filter((key) => key.includes("/de."))
        .map((key) => h.text(key))
        .join("");
      expect(german).toContain("Auf Deutsch");
      expect(german).not.toContain(SECRET);
      expect(h.items("team", "en")).toEqual([{ id, name: "Zweisprachig", role: SECRET }]);
      expect(
        h
          .names()
          .filter((key) => key.includes("/en."))
          .map((key) => h.text(key))
          .join(""),
      ).not.toContain("Auf Deutsch");
    });

    it("leaves an entry out of a locale in which a required field is empty", async () => {
      const unlocalized: ContentModel = {
        ...model,
        types: {
          ...model.types,
          team: {
            kind: "multi",
            fields: {
              name: { type: "text", required: true },
              role: { type: "text", required: true, localized: true },
              status: { type: "enum", options: ["draft", "published"], required: true },
            },
          },
        },
      };
      const h = await harness({ model: unlocalized, collections: { team: { ...team, itemsPerFile } } });
      await h.member({ name: SECRET });
      expectOk(await h.delivery.exportData());
      expect(h.file("team", "en")).toMatchObject({ total: 0, files: 1, items: [] });
      expect(await h.answered("team", "en.json")).not.toContain(SECRET);
      expect(h.items("team")).toHaveLength(1);
    });

    it("keeps an entry in every locale it exists in, with null for a required text that was emptied", async () => {
      const h = await harness({ collections: { team: { ...team, itemsPerFile } } });
      const id = await h.member({ name: "Anna", role: "Leitung" });
      expectOk(await h.content.update("team", id, { role: "Lead", status: "published" }, { locale: "en" }));
      for (const [locale, role] of [
        ["de", null],
        ["en", ""],
      ] as const) {
        expectOk(await h.content.update("team", id, { role: "" }, { locale }));
        expectOk(await h.delivery.exportData());
        expect(h.items("team", locale)).toEqual([{ id, name: "Anna", role }]);
      }
    });

    it("holds no field nobody named, also none added to the model later", async () => {
      const h = await open();
      await h.member({ name: "Mit Notiz", note: SECRET, tags: [SECRET], bio: `<p>${SECRET}</p>` });
      expect(await exported(h)).not.toContain(SECRET);
      const types = {
        ...model.types,
        team: { ...model.types.team!, fields: { ...model.types.team!.fields, nickname: "text" as const } },
      };
      const later = await h.restart({ model: { ...model, types } });
      await later.member({ name: "Neu", nickname: SECRET });
      const all = await exported(later);
      expect(all).toContain("Neu");
      expect(all).not.toContain("nickname");
      expect(all).not.toContain(SECRET);
    });

    it("holds the named members of a json field and no other, also none added to the entries later", async () => {
      const h = await open({}, { fields: ["name", "openingHours[].day", "openingHours[].times[].from", "tags[]"] });
      const id = await h.member({
        name: "Praxis",
        openingHours: [{ day: "Mo", door: SECRET, times: [{ from: "8", by: SECRET }, "9"] }, SECRET, { times: null }],
        tags: ["a", { secret: SECRET }, 2, null],
      });
      const all = await exported(h);
      expect(all).not.toContain(SECRET);
      expect(all).toContain(
        `{"id":"${id}","name":"Praxis","openingHours":[{"day":"Mo","times":[{"from":"8"}]},{"day":null,"times":null}],"tags":["a",2,null]}`,
      );
      expectOk(await h.content.update("team", id, { openingHours: [{ day: "Di", added: SECRET }] }, { locale: "de" }));
      expect(await exported(h)).not.toContain(SECRET);
    });

    it("leaves out a named json member that turns out to hold more than a plain value, and says so once without its content", async () => {
      const h = await open({}, { fields: ["name", "openingHours.contact"] });
      await h.member({ name: "Eins", openingHours: { contact: { phone: SECRET } } });
      await h.member({ name: "Zwei", openingHours: { contact: [{ phone: SECRET }] } });
      const plain = await h.member({ name: "Drei", openingHours: { contact: "Empfang" } });
      const all = await exported(h);
      expect(all).not.toContain(SECRET);
      expect(all).toContain(`{"id":"${plain}","name":"Drei","openingHours":{"contact":"Empfang"}}`);
      const told = h.lines.filter((line) => line.message.includes("holds more than a plain value"));
      expect(told).toHaveLength(1);
      expect(told[0]?.message).toContain('data.collections.team.fields names "openingHours.contact"');
      expect(told[0]?.message).not.toContain(SECRET);
    });

    it("holds everything in a json field marked as whole", async () => {
      const h = await open({}, { fields: ["name", { whole: "openingHours" }] });
      const id = await h.member({ name: "Praxis", openingHours: { any: [{ thing: 1 }] } });
      expect(await exported(h)).toContain(`{"id":"${id}","name":"Praxis","openingHours":{"any":[{"thing":1}]}}`);
    });

    it("holds the named fields of a referenced entry and no other, and nothing of one that is not public in the locale", async () => {
      const h = await open({ collections: { departments } }, { fields: ["name", "department.name"] });
      const live = expectOk(
        await h.content.create(
          "departments",
          { name: "Leitung", phone: SECRET, budget: SECRET, active: true },
          { locale: "de" },
        ),
      ).id;
      const hidden = expectOk(
        await h.content.create("departments", { name: SECRET, active: false }, { locale: "de" }),
      ).id;
      const member = await h.member({ name: "Mit", department: live });
      const other = await h.member({ name: "Ohne", department: hidden });
      expectOk(await h.content.update("team", member, { role: "Lead", status: "published" }, { locale: "en" }));
      expectOk(await h.delivery.exportData("team"));
      const all = await h.everywhere();
      expect(all).not.toContain(SECRET);
      expect(all).not.toContain(hidden);
      expect(all).toContain(`{"id":"${member}","name":"Mit","department":{"id":"${live}","name":"Leitung"}}`);
      expect(all).toContain(`{"id":"${other}","name":"Ohne","department":null}`);
      expect(h.items("team", "en")).toEqual([{ id: member, name: "Mit", department: null }]);
    });

    it("holds no status, no times and nothing else the system keeps about an entry", async () => {
      const h = await open({}, { fields: ["name", "role"] });
      const all = await exported(h);
      expect(Object.keys(h.file("team"))).toEqual([
        "version",
        "collection",
        "locale",
        "total",
        "files",
        "revision",
        "items",
      ]);
      for (const key of h.names().filter((name) => name.endsWith(".json")))
        for (const item of boundaryCast<DataFile>(JSON.parse(h.text(key) ?? ""), "json").items)
          expect(Object.keys(item)).toEqual(["id", "name", "role"]);
      for (const word of ["status", "published", "createdAt", "updatedAt", "_translations", "_locales"])
        expect(all).not.toContain(word);
    });

    it("lists an entry whose page is delivered with its path, a noindex one too, and none whose page is not delivered or lies below unlistedPaths", async () => {
      const h = await harness({
        config: { unlistedPaths: ["/intern"] },
        collections: { blog: { liveWhen: { status: "published" }, fields: ["title"], sort: ["title"], itemsPerFile } },
      });
      const shown = await h.page("blog", { slug: "eins", title: "A" });
      const noindex = await h.page("blog", { slug: "zwei", title: "B", seo: { noindex: true } });
      const intern = await h.page("blog", { slug: "intern", title: SECRET });
      const unrendered = expectOk(
        await h.content.create("blog", { slug: "drei", title: SECRET, status: "published" }, { locale: "de" }),
      ).id;
      h.state.gone.add("/weg");
      const gone = await h.page("blog", { slug: "weg", title: SECRET });
      expectOk(await h.delivery.exportData());
      const all = await h.everywhere("blog");
      expect(all).toContain(`{"id":"${shown}","_path":"/eins","title":"A"}`);
      expect(all).toContain(`{"id":"${noindex}","_path":"/zwei","title":"B"}`);
      for (const left of [SECRET, intern, unrendered, gone]) expect(all).not.toContain(left);
      expectOk(await h.delivery.publish("blog", unrendered));
      expectOk(await h.delivery.exportData());
      expect(await h.everywhere("blog")).toContain(`{"id":"${unrendered}","_path":"/drei","title":"${SECRET}"}`);
    });
  });

  it("gives a reference to a page its path while the page is published and delivered, and nothing otherwise", async () => {
    const h = await harness({
      config: { unlistedPaths: ["/intern"] },
      collections: { team: { ...team, fields: ["name", "profile"], sort: ["name"] } },
    });
    const profile = await h.page("pages", { slug: "anna" });
    const draft = await h.page("pages", { slug: "berta" });
    const intern = await h.page("pages", { slug: "intern" });
    for (const [name, page] of [
      ["Anna", profile],
      ["Berta", draft],
      ["Carl", intern],
      ["Dora", undefined],
    ] as const)
      await h.member({ name, ...(page === undefined ? {} : { profile: page }) });
    expectOk(await h.content.update("pages", draft, { status: "draft" }, { locale: "de" }));
    expectOk(await h.delivery.exportData());
    expect(h.items("team").map(({ name, profile: shown }) => [name, shown])).toEqual([
      ["Anna", { id: profile, _path: "/anna" }],
      ["Berta", null],
      ["Carl", null],
      ["Dora", null],
    ]);
    expect(await h.everywhere()).not.toContain(draft);
  });

  it("resolves the links in rich text as a page does, and leaves only the text of one to a draft or to a type without pages", async () => {
    const h = await harness({
      config: { types: { pages: {} } },
      collections: { team: { ...team, fields: ["name", "bio"] } },
    });
    const live = await h.page("pages", { slug: "kontakt" });
    const draft = await h.page("pages", { slug: "geheim", status: "draft" });
    const undelivered = expectOk(
      await h.content.create(
        "blog",
        { slug: "geheimer-beitrag", title: "Beitrag", status: "published" },
        { locale: "de" },
      ),
    ).id;
    const link = (type: string, id: string): string => `<a href="kestrel:${type}:${id}">x</a>`;
    await h.member({
      name: "Anna",
      bio: `<p>${link("pages", live)}${link("pages", draft)}${link("blog", undelivered)}</p>`,
    });
    expectOk(await h.delivery.exportData());
    expect(h.items("team")[0]?.bio).toBe(`<p><a href="/kontakt">x</a>xx</p>`);
    expect(await h.everywhere()).not.toContain("geheim");
  });

  it("resolves links to types that say with different fields when they are published, each by its own", async () => {
    const types = {
      ...model.types,
      events: {
        kind: "multi" as const,
        fields: {
          slug: { type: "slug" as const, required: true },
          state: { type: "enum" as const, options: ["hidden", "shown"] },
        },
      },
    };
    const h = await harness({
      model: { ...model, types },
      config: { types: { pages: {}, blog: {}, events: { statusField: "state", publishedValue: "shown" } } },
      collections: { team: { ...team, fields: ["bio"] } },
    });
    const page = await h.page("pages", { slug: "seite" });
    const shown = expectOk(await h.content.create("events", { slug: "fest", state: "shown" }, { locale: "de" })).id;
    const hidden = expectOk(await h.content.create("events", { slug: "geheim", state: "hidden" }, { locale: "de" })).id;
    const draft = await h.page("pages", { slug: "geheime-seite", status: "draft" });
    await h.member({
      name: "Anna",
      bio: `<a href="kestrel:events:${shown}">1</a><a href="kestrel:pages:${page}">2</a><a href="kestrel:events:${hidden}">3</a><a href="kestrel:pages:${draft}">4</a>`,
    });
    expectOk(await h.delivery.exportData());
    expect(h.items("team")[0]?.bio).toBe(`<a href="/fest">1</a><a href="/seite">2</a>34`);
  });

  it("fills an empty field from the default language only with fallback and only while the entry is public there, and names it in _lang", async () => {
    const fields = ["name", "role", "bio"];
    const h = await harness({ collections: { team: { ...team, fields, fallback: true, sort: ["name"] } } });
    const anna = await h.member({ name: "Anna", role: "Leitung", bio: "<p>Deutsch</p>" });
    expectOk(await h.content.update("team", anna, { role: "Lead", status: "published" }, { locale: "en" }));
    const berta = await h.member({ name: "Berta", role: SECRET, bio: SECRET, status: "draft" });
    expectOk(await h.content.update("team", berta, { role: "Editor", status: "published" }, { locale: "en" }));
    expectOk(await h.delivery.exportData());
    expect(h.items("team", "en")).toEqual([
      { id: anna, name: "Anna", role: "Lead", bio: "<p>Deutsch</p>", _lang: { bio: "de" } },
      { id: berta, name: "Berta", role: "Editor", bio: null },
    ]);
    expect(await h.everywhere()).not.toContain(SECRET);
    const without = await h.restart({ collections: { team: { ...team, fields, sort: ["name"] } } });
    expectOk(await without.delivery.exportData());
    expect(without.items("team", "en")[0]).toEqual({ id: anna, name: "Anna", role: "Lead", bio: null });
  });

  it("gives a single as one item, and a site without locales und.json", async () => {
    const h = await harness({ collections: { settings: { liveWhen: {}, fields: ["title"] } } });
    expectOk(await h.content.set("settings", { title: "Praxis", phone: SECRET }, { locale: "de" }));
    expectOk(await h.delivery.exportData());
    expect(h.file("settings")).toMatchObject({ total: 1, items: [{ title: "Praxis" }] });
    expect(await h.everywhere("settings")).not.toContain(SECRET);
    const plain = await harness({
      model: {
        types: {
          pages: { kind: "multi", fields: { slug: "slug", status: "text" } },
          blog: { kind: "multi", fields: { slug: "slug", status: "text" } },
          team: { kind: "multi", fields: { name: "text", status: "text" } },
        },
      },
      collections: { team: { ...team, fields: ["name"] } },
    });
    expectOk(await plain.content.create("team", { name: "Anna", status: "published" }));
    expectOk(await plain.delivery.exportData());
    expect(plain.names()).toEqual(["site/_data/team/und.json", "site/_data/team/und.json.gz"]);
    expect(JSON.parse(plain.text("site/_data/team/und.json") ?? "")).toMatchObject({
      locale: "und",
      total: 1,
      items: [{ name: "Anna" }],
    });
  });

  it("orders texts by the collation of the locale, empty values last, and entries that are equal by id", async () => {
    const h = await harness({ collections: { team: { ...team, fields: ["name"], sort: ["-since", "name"] } } });
    const at = Date.UTC(2020, 0, 1);
    for (const name of ["Zoe", "Ärger", "Bernd", "anton"]) await h.member({ name, since: at });
    await h.member({ name: "Neu", since: at + 1 });
    await h.member({ name: "Ohne" });
    const twins = [await h.member({ name: "Zwilling" }), await h.member({ name: "Zwilling" })].sort();
    expectOk(await h.delivery.exportData());
    expect(h.items("team").map((item) => item.name)).toEqual([
      "Neu",
      "anton",
      "Ärger",
      "Bernd",
      "Zoe",
      "Ohne",
      "Zwilling",
      "Zwilling",
    ]);
    expect(
      h
        .items("team")
        .slice(-2)
        .map((item) => item.id),
    ).toEqual(twins);
  });
});

describe("exports and changes that overlap", () => {
  it("never stores an entry that is withdrawn while the export reads", async () => {
    const beforeList: NonNullable<Options["beforeList"]> = {};
    const h = await harness({ beforeList });
    await h.member({ name: "Bleibt" });
    const id = await h.member({ name: SECRET });
    beforeList.run = async (type) => {
      if (type !== "team" || h.counted.full === 0) return;
      delete beforeList.run;
      expectOk(await h.stored.update("team", id, { status: "draft" }, { locale: "de" }));
    };
    expectOk(await h.delivery.exportData());
    expect(beforeList.run).toBeUndefined();
    expect(await h.everywhere()).not.toContain(SECRET);
    expect(h.blobs.everStored.join("")).not.toContain(SECRET);
    expect(h.items("team").map((item) => item.name)).toEqual(["Bleibt"]);
  });

  it("removes an entry again that is withdrawn while its file is being written, in the same run", async () => {
    const h = await harness();
    await h.member({ name: "Bleibt" });
    const id = await h.member({ name: SECRET });
    h.blobs.beforePut = async (key) => {
      if (key !== "site/_data/team/de.json.gz") return;
      delete h.blobs.beforePut;
      expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" }));
    };
    expectOk(await h.delivery.exportData());
    expect(h.blobs.beforePut).toBeUndefined();
    expect(await h.everywhere()).not.toContain(SECRET);
  });

  it("does not let an export that is already writing bring back an entry a second process took out", async () => {
    const h = await harness();
    const other = await h.restart();
    await h.member({ name: "Bleibt" });
    const id = await h.member({ name: SECRET });
    const writing = gate();
    h.blobs.beforePut = async (key) => {
      if (key !== "site/_data/team/de.json") return;
      delete h.blobs.beforePut;
      writing.arrive();
      await writing.opened;
    };
    const slow = h.delivery.exportData();
    await writing.waiting;
    expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" }));
    expectOk(await other.delivery.exportData());
    expect(other.items("team").map((item) => item.name)).toEqual(["Bleibt"]);
    writing.open();
    expectOk(await slow);
    expect(await h.everywhere()).not.toContain(SECRET);
  });

  it("lets a second export of a collection wait for the first, so the later state is the one that stays", async () => {
    const h = await harness();
    const id = await h.member({ name: SECRET });
    const writing = gate();
    h.blobs.beforePut = async () => {
      delete h.blobs.beforePut;
      writing.arrive();
      await writing.opened;
    };
    const first = h.delivery.exportData();
    await writing.waiting;
    expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" }));
    const second = h.delivery.exportData();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.blobs.puts).toEqual([]);
    writing.open();
    expectOk(await first);
    expectOk(await second);
    expect(await h.everywhere()).not.toContain(SECRET);
  });
});

describe("the files a data export owns", () => {
  it("splits in order, gives every part the same head, and removes the parts that are no longer needed with their copies", async () => {
    const h = await harness({ collections: { team: { ...team, fields: ["name"], sort: ["name"], itemsPerFile: 2 } } });
    const ids: string[] = [];
    for (const name of ["A", "B", "C", "D", "E"]) ids.push(await h.member({ name }));
    expectOk(await h.delivery.exportData());
    const parts = [1, 2, 3].map((part) => h.file("team", "de", part));
    expect(parts.map(({ items }) => items.map((item) => item.name))).toEqual([["A", "B"], ["C", "D"], ["E"]]);
    expect(new Set(parts.map(({ revision, total, files }) => JSON.stringify([revision, total, files])))).toEqual(
      new Set([JSON.stringify([parts[0]!.revision, 5, 3])]),
    );
    for (const id of ids.slice(2)) expectOk(await h.content.remove("team", id));
    expectOk(await h.delivery.exportData());
    expect(h.names().filter((key) => key.includes("/de."))).toEqual([
      "site/_data/team/de.json",
      "site/_data/team/de.json.gz",
    ]);
    expect(h.file("team")).toMatchObject({ total: 2, files: 1 });
    expect(h.file("team").revision).not.toBe(parts[0]!.revision);
  });

  it("changes the revision when only the split changes, and keeps it, and the files, while nothing does", async () => {
    const h = await harness({ collections: { team: { ...team, itemsPerFile: 1 } } });
    await h.member({ name: "A" });
    await h.member({ name: "B" });
    expectOk(await h.delivery.exportData());
    const before = h.file("team");
    const { length } = h.blobs.puts;
    expectOk(await h.delivery.exportData());
    expect(h.blobs.puts).toHaveLength(length);
    const again = await h.restart({ collections: { team: { ...team, itemsPerFile: 2 } } });
    expectOk(await again.delivery.exportData());
    expect(again.file("team").revision).not.toBe(before.revision);
  });

  it("removes the files of a collection that left the configuration, after the start, by an index export, a data export or the recovery pass", async () => {
    const runs: Array<(delivery: Delivery) => Promise<boolean>> = [
      async (delivery) => isErr(await delivery.exportIndexes()),
      async (delivery) => isErr(await delivery.exportData()),
      async (delivery) => isErr(await delivery.resumeStale()),
    ];
    for (const failed of runs) {
      const h = await harness({ collections: { team: { ...team, itemsPerFile: 1 }, departments } });
      await h.member({ name: SECRET });
      await h.member({ name: `${SECRET} zwei` });
      expectOk(await h.delivery.exportData());
      expect(h.names()).toContain("site/_data/team/de.2.json.gz");
      const later = await h.restart({ collections: { departments } });
      expect(await failed(later.delivery)).toBe(false);
      expect(later.names().filter((key) => key.includes("team"))).toEqual([]);
      expect(later.names()).toContain("site/_data/departments/de.json");
      const none = await later.restart({ collections: {} });
      expect(await failed(none.delivery)).toBe(false);
      expect(none.names()).toEqual([]);
    }
  });

  it("removes the files of a locale that left the model", async () => {
    const h = await harness();
    await h.member({ name: "Anna" });
    expectOk(await h.delivery.exportData());
    const later = await h.restart({ model: { ...model, locales: ["de"] } });
    expectOk(await later.delivery.exportData());
    expect(later.names()).toEqual(["site/_data/team/de.json", "site/_data/team/de.json.gz"]);
  });

  it("never removes a file it did not write: of a collection that is not listed, or one replaced since", async () => {
    const h = await harness({ collections: { team, departments } });
    await h.member({ name: "Anna" });
    expectOk(await h.delivery.exportData());
    const foreign = new TextEncoder().encode("{}");
    h.blobs.files.set("site/_data/team/de.json", foreign);
    h.blobs.files.set("site/_data/other/de.json", foreign);
    h.blobs.files.set("site/_data/team/fr.json", foreign);
    const later = await h.restart({ collections: { departments } });
    expectOk(await later.delivery.exportData());
    expectOk(await later.delivery.resumeStale());
    expect(later.names().filter((key) => !key.includes("departments"))).toEqual([
      "site/_data/other/de.json",
      "site/_data/team/de.json",
      "site/_data/team/fr.json",
    ]);
  });

  it("removes the copies when precompress is turned off, and keeps the last files when a write fails", async () => {
    const h = await harness();
    const id = await h.member({ name: "Anna" });
    expectOk(await h.delivery.exportData());
    const plain = await h.restart({ config: { precompress: false } });
    expectOk(await plain.delivery.exportData());
    expect(plain.names()).toEqual(["site/_data/team/de.json", "site/_data/team/en.json"]);
    expectOk(await plain.content.update("team", id, { name: "Neu" }, { locale: "de" }));
    plain.blobs.failPut.add("site/_data/team/de.json");
    expectErr(await plain.delivery.exportData(), "TRANSIENT");
    expect(plain.items("team")[0]?.name).toBe("Anna");
    expect(expectOk(await plain.delivery.readStaleStatus()).exports.data).toMatchObject({
      entries: 0,
      error: "team: cannot write site/_data/team/de.json",
    });
    plain.blobs.failPut.clear();
    expectOk(await plain.delivery.exportData());
    expect(expectOk(await plain.delivery.readStaleStatus()).exports.data).toMatchObject({ entries: 1, error: null });
  });

  it("warns about a written file above warnBytes, naming the option that splits it", async () => {
    const h = await harness({ config: { data: { warnBytes: 150, collections: { team } } } });
    await h.member({ name: "Anna Beispiel" });
    expectOk(await h.delivery.exportData());
    const warned = h.lines.filter((line) => line.message.includes("data.warnBytes"));
    expect(warned.map((line) => line.message)).toEqual([
      expect.stringMatching(
        /^delivery\/static: the data file _data\/team\/de\.json has \d+ bytes, more than data\.warnBytes \(150\); data\.collections\.team\.itemsPerFile splits it$/,
      ),
    ]);
  });

  it("keeps the address for the data files: a page there is not rendered, and one delivered there before is reported at the start", async () => {
    const inside: ContentModel = {
      ...model,
      types: {
        ...model.types,
        pages: {
          kind: "multi",
          fields: { ...model.types.pages!.fields, slug: { type: "text", required: true, localized: true } },
        },
      },
    };
    const h = await harness({ model: inside, collections: {} });
    await h.page("pages", { slug: "_data" });
    const later = await h.restart({ collections: { team } });
    expect(
      later.lines
        .filter((line) => line.level === "warn")
        .map((line) => line.message)
        .join("\n"),
    ).toContain("is delivered at /_data, but /_data belongs to the data files (/_data/team/de.json)");
    const page = await later.page("pages", { slug: "_data" });
    expect(expectOk(await later.delivery.status("pages", page)).find((row) => row.locale === "de")).toMatchObject({
      state: "error",
      error: "path /_data is reserved (/_data)",
    });
    expect(h.lines.some((line) => line.message.includes("belongs to the data files"))).toBe(false);
  });
});

describe("when data files are written", () => {
  const dataEvents = (h: Awaited<ReturnType<typeof harness>>): EventData[] =>
    h.emitted
      .splice(0)
      .filter(({ name }) => name === DATA_STALE)
      .map(({ data }) => data);
  const asked = (type: string): EventData => ({ type, coalesceKey: `data:${type}` });

  it("asks with events for every collection that shows a changed type, once per collection and with a key to coalesce by", async () => {
    const h = await harness({
      collections: {
        team: { ...team, fields: ["name", "department.name", "profile"] },
        departments,
        settings: { liveWhen: {}, fields: ["title"] },
      },
    });
    expectOk(await h.delivery.requestIndexes());
    h.emitted.splice(0);
    expectOk(await h.delivery.markDependents("departments", ["x"]));
    expect(dataEvents(h)).toEqual([asked("team"), asked("departments")]);
    expectOk(await h.delivery.markDependents("team", ["x"]));
    expect(dataEvents(h)).toEqual([asked("team")]);
    expectOk(await h.delivery.markDependents("pages", ["x"]));
    expect(dataEvents(h)).toEqual([asked("team")]);
    expectOk(await h.delivery.markDependents("blog", ["x"]));
    expect(dataEvents(h)).toEqual([]);
  });

  it("asks for all of them with the first index request or recovery pass of a process, and later only for those that show paths", async () => {
    const collections = {
      team: { ...team, fields: ["name", "bio"] },
      departments,
      blog: { liveWhen: { status: "published" }, fields: ["title"] },
    };
    const firsts: Array<(delivery: Delivery) => Promise<boolean>> = [
      async (delivery) => isErr(await delivery.requestIndexes()),
      async (delivery) => isErr(await delivery.resumeStale()),
    ];
    for (const failed of firsts) {
      const h = await harness({ collections });
      expect(await failed(h.delivery)).toBe(false);
      expect(dataEvents(h)).toEqual([asked("team"), asked("departments"), asked("blog")]);
      expectOk(await h.delivery.requestIndexes());
      expect(dataEvents(h)).toEqual([asked("team"), asked("blog")]);
    }
  });

  it("finds a change whose event was lost with the next recovery pass, and asks for nothing without one", async () => {
    const h = await harness({ collections: { team: { ...team, fields: ["name", "department.name"] }, departments } });
    const department = expectOk(
      await h.content.create("departments", { name: "Leitung", active: true }, { locale: "de" }),
    ).id;
    const id = await h.member({ name: "Anna", department });
    expectOk(await h.delivery.resumeStale());
    expectOk(await h.delivery.exportData());
    dataEvents(h);
    expectOk(await h.delivery.resumeStale());
    expect(dataEvents(h)).toEqual([]);
    expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" }));
    expectOk(await h.delivery.resumeStale());
    expect(dataEvents(h)).toEqual([asked("team")]);
    expectOk(await h.delivery.exportData());
    expectOk(await h.content.remove("departments", department));
    expectOk(await h.delivery.resumeStale());
    expect(dataEvents(h)).toEqual([asked("team"), asked("departments")]);
    h.blobs.failPut.add("site/_data/departments/de.json");
    expectErr(await h.delivery.exportData(), "TRANSIENT");
    expectOk(await h.delivery.resumeStale());
    expect(dataEvents(h)).toEqual([asked("departments")]);
  });

  it("asks for the files that show a page's path when the page starts or stops being delivered or moves, and marks the pages that read them", async () => {
    const h = await harness({
      collections: { blog: { liveWhen: { status: "published" }, fields: ["title"] }, departments },
    });
    h.state.reads = async (path) => {
      if (path === "/liste") expectOk(await h.delivery.readData("blog", "de.json"));
    };
    const list = await h.page("pages", { slug: "liste" });
    const stale = async (): Promise<boolean | undefined> =>
      expectOk(await h.delivery.status("pages", list)).find((row) => row.locale === "de")?.stale;
    const settle = async (): Promise<void> =>
      void expectOk(await h.delivery.republishOutput({ type: "pages", docId: list, locale: "de" }));
    dataEvents(h);
    expect(await stale()).toBe(false);
    const post = await h.page("blog", { slug: "neu" });
    expect(dataEvents(h)).toEqual([asked("blog")]);
    expect(await stale()).toBe(true);
    await settle();
    expect(await stale()).toBe(false);
    await h.page("blog", { title: "Anderer Titel" }, post);
    expect(dataEvents(h)).toEqual([]);
    await h.page("blog", { slug: "umbenannt" }, post);
    expect(dataEvents(h)).toEqual([asked("blog")]);
    expect(await stale()).toBe(true);
    await settle();
    expectOk(await h.delivery.unpublish("blog", post));
    expect(dataEvents(h)).toEqual([asked("blog")]);
    expect(await stale()).toBe(true);
  });

  it("takes a withdrawn entry out in the background before a backlog of renders, and gives the files a turn between two renders", async () => {
    const h = await harness({ render: "background", collections: { team } });
    const id = await h.member({ name: SECRET });
    for (let n = 0; n < 12; n++) await h.page("pages", { slug: `seite-${n}` });
    h.delivery.exportChangedOptions();
    await until(() => h.items("team").length === 1);
    const held = gate();
    h.state.held = held.opened;
    h.state.renders = [];
    expectOk(await h.delivery.markAll("pages"));
    await until(() => h.state.renders.length === 1);
    expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" }));
    expectOk(await h.delivery.markDependents("team", [id]));
    let rendersBefore = -1;
    h.blobs.beforePut = async (key) => {
      if (key === "site/_data/team/de.json" && rendersBefore < 0) rendersBefore = h.state.renders.length;
    };
    h.state.held = undefined;
    held.open();
    await until(() => h.items("team").length === 0);
    expect(rendersBefore).toBe(1);
    expect(h.text("site/_data/team/de.json.gz")).not.toContain(SECRET);
  });

  it("writes every file about a second after a background process started, without a save", async () => {
    const h = await harness({ render: "background", collections: { team, departments } });
    await h.member({ name: "Anna" });
    h.delivery.exportChangedOptions();
    expect(h.names()).toEqual([]);
    await until(() => h.names().length === 8);
    expect(h.items("team").map((item) => item.name)).toEqual(["Anna"]);
  });

  it("retries a failed background export after the backoff and logs it without content", async () => {
    const h = await harness({
      render: "background",
      config: { dependencies: { render: "background", indexesDelayMs: 0, backoffSeconds: [1] } },
      collections: { team },
    });
    await h.member({ name: SECRET });
    h.blobs.failPut.add("site/_data/team/de.json");
    expectOk(await h.delivery.markDependents("team", []));
    await until(() => h.lines.some((line) => line.message.includes("the data export failed")));
    expect(JSON.stringify(h.lines)).not.toContain(SECRET);
    h.blobs.failPut.clear();
    await until(() => h.items("team").length === 1);
  });
});

describe("the route that answers a data file", () => {
  it("answers a change at once, before any export, and nothing for a collection, a locale or a part that is not there", async () => {
    const h = await harness({ collections: { team: { ...team, itemsPerFile: 1 } } });
    const id = await h.member({ name: "Anna" });
    await h.member({ name: "Berta" });
    expect(await h.answered("team", "de.json")).toContain('"files":2');
    expect(h.names()).toEqual([]);
    expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" }));
    expect(await h.answered("team", "de.json")).not.toContain("Anna");
    expect(await h.answered("team", "de.2.json")).toBeNull();
    for (const [collection, file] of [
      ["departments", "de.json"],
      ["pages", "de.json"],
      ["team", "fr.json"],
      ["team", "de.1.json"],
      ["team", "de.02.json"],
      ["team", "de.0.json"],
      ["team", "de"],
      ["team", "../team/de.json"],
      ["team", ""],
      ["constructor", "de.json"],
    ] as const)
      expect(await h.answered(collection, file)).toBeNull();
  });

  it("readData: answers a part only from the collection it names, never from another one or one that is not listed", async () => {
    const h = await harness({ collections: { team: { ...team, itemsPerFile: 1, sort: ["name"] }, departments } });
    await h.member({ name: "Anna" });
    await h.member({ name: "Berta" });
    expectOk(await h.content.create("departments", { name: "Leitung", active: true }, { locale: "de" }));
    expectOk(await h.content.create("pages", { slug: "seite", title: SECRET, status: "published" }, { locale: "de" }));
    expectOk(await h.delivery.exportData());
    const pipeline = definePipeline({ name: "serveData", steps: ["delivery.readData"] });
    const answer = async (collection: string, file: string): Promise<{ status: number; text: string }> => {
      const { status, result } = await runPipeline(
        pipeline,
        { params: { collection, file } },
        { modules: [{ module, instance: h.delivery }] },
      );
      return {
        status,
        text: status === 200 ? new TextDecoder().decode(boundaryCast<{ data: Uint8Array }>(result, "host").data) : "",
      };
    };
    const own = await answer("departments", "de.json");
    expect(own.text).toContain("Leitung");
    expect(own.text).not.toContain("Anna");
    expect((await answer("team", "de.2.json")).text).toContain("Berta");
    for (const [collection, file] of [
      ["departments", "de.2.json"],
      ["departments", "../team/de.json"],
      ["departments", "team/de.json"],
      ["pages", "de.json"],
      ["team/../departments", "de.json"],
      ["", "de.json"],
    ] as const)
      expect(await answer(collection, file)).toEqual({ status: 404, text: "" });
    provesObjectBinding("delivery/static", "readData");
  });

  it("reads the documents again only after a change to something the file shows", async () => {
    const h = await harness({ collections: { team: { ...team, fields: ["name", "department.name"] }, departments } });
    const department = expectOk(
      await h.content.create("departments", { name: "Leitung", active: true }, { locale: "de" }),
    ).id;
    await h.member({ name: "Anna", department });
    h.advance(10);
    await h.answered("team", "de.json");
    const reads = async (): Promise<number> => {
      const before = h.counted.full;
      await h.answered("team", "de.json");
      return h.counted.full - before;
    };
    expect(await reads()).toBe(0);
    expectOk(await h.content.create("pages", { slug: "neu", title: "Neu", status: "draft" }, { locale: "de" }));
    expect(await reads()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expectOk(await h.content.update("departments", department, { name: "Neue Leitung" }, { locale: "de" }));
    expect(await h.answered("team", "de.json")).toContain("Neue Leitung");
    expect(await reads()).toBe(0);
  });

  it("does not reuse an answer from the millisecond of the newest change, in which another one could still land", async () => {
    const h = await harness();
    await h.member({ name: "Anna" });
    h.advance(-60_000);
    await h.answered("team", "de.json");
    const before = h.counted.full;
    await h.answered("team", "de.json");
    expect(h.counted.full).toBeGreaterThan(before);
  });

  it("shares one build between requests that wait for it", async () => {
    const h = await harness();
    await h.member({ name: "Anna" });
    h.advance(10);
    const all = await Promise.all(Array.from({ length: 20 }, () => h.answered("team", "de.json")));
    expect(new Set(all).size).toBe(1);
    expect(h.counted.full).toBe(1);
  });

  it("does not answer a request that came after a change from a build that had read before it", async () => {
    const beforeList: NonNullable<Options["beforeList"]> = {};
    const h = await harness({ beforeList });
    const id = await h.member({ name: SECRET });
    h.advance(10);
    let late: Promise<string | null> | undefined;
    let read = 0;
    beforeList.run = async () => {
      if (h.counted.full === read) {
        if (read === 0) return;
        delete beforeList.run;
        expectOk(await h.stored.update("team", id, { status: "draft" }, { locale: "de" }));
        late = h.answered("team", "de.json");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return;
      }
      read = h.counted.full;
    };
    expect(await h.answered("team", "de.json")).toContain(SECRET);
    expect(late).toBeDefined();
    expect(await late).not.toContain(SECRET);
  });

  it("follows a page that moved once the page is stored at its new path, though the entry did not change again", async () => {
    const h = await harness({ collections: { blog: { liveWhen: { status: "published" }, fields: ["title"] } } });
    const post = await h.page("blog", { slug: "alt" });
    h.advance(10);
    expectOk(await h.content.update("blog", post, { slug: "neu" }, { locale: "de" }));
    h.advance(10);
    expect(await h.answered("blog", "de.json")).toContain('"_path":"/alt"');
    expectOk(await h.delivery.publish("blog", post));
    expect(await h.answered("blog", "de.json")).toContain('"_path":"/neu"');
  });

  it("is never behind the exported file, also after a change that left no trace", async () => {
    const h = await harness();
    const id = await h.member({ name: SECRET });
    h.advance(10);
    await h.answered("team", "de.json");
    expectOk(await h.db.updateOne("team", id, { name: "Anna" }));
    expectOk(await h.delivery.exportData());
    expect(h.text("site/_data/team/de.json")).not.toContain(SECRET);
    expect(await h.answered("team", "de.json")).toBe(h.text("site/_data/team/de.json"));
  });

  it("makes a page that read it depend on every type the file shows, also when the answer is reused", async () => {
    const h = await harness({
      collections: { team: { ...team, fields: ["name", "bio", "department.name", "profile"] }, departments },
    });
    const page = await h.page("pages", { slug: "kontakt" });
    await h.member({ name: "Anna", bio: `<a href="kestrel:pages:${page}">x</a>` });
    h.advance(10);
    const first = await observeReads(() => h.answered("team", "de.json"));
    const second = await observeReads(() => h.answered("team", "de.json"));
    expect(first.reads).toEqual(second.reads);
    expect(second.reads.filter((read) => read.kind === "type").map((read) => read.type)).toEqual([
      "team",
      "departments",
      "pages",
      "_delivered/pages",
    ]);
    expect(second.reads.filter((read) => read.kind !== "type")).toMatchObject([
      { kind: "path", type: "pages", id: page, path: "/kontakt" },
    ]);
  });

  it("renders a page again that shows a collection when one of its entries changes", async () => {
    const h = await harness();
    h.state.reads = async () => void expectOk(await h.delivery.readData("team", "de.json"));
    const list = await h.page("pages", { slug: "team" });
    const id = await h.member({ name: "Anna" });
    expect(expectOk(await h.delivery.markDependents("team", [id]))).toEqual({ marked: 1 });
    expect(expectOk(await h.delivery.status("pages", list)).find((row) => row.locale === "de")?.stale).toBe(true);
    expect(h.emitted.some(({ name }) => name === INDEXES_STALE)).toBe(false);
    expect(expectOk(await h.db.count(STATUS, { staleToken: { ne: null } }))).toBe(1);
  });
});

describe("the data files of a page whose render never got to ask for them", () => {
  const collections = { team: { ...team, fields: ["name", "bio"] }, pages: { liveWhen: {}, fields: ["title"] } };
  type Site = Awaited<ReturnType<typeof harness>>;
  const changes: Array<[string, (h: Site, id: string) => Promise<void>]> = [
    ["moved", async (h, id) => void expectOk(await h.content.update("pages", id, { slug: "neu" }, { locale: "de" }))],
    [
      "withdrawn",
      async (h, id) => void expectOk(await h.content.update("pages", id, { status: "draft" }, { locale: "de" })),
    ],
  ];

  it.each(changes)(
    "are asked for by the next recovery pass wherever the process was closed: a page that was %s",
    async (_name, change) => {
      const closed = async (at?: number): Promise<{ writes: number; left: string[] }> => {
        const db = createFakePersistence();
        const blobs = memoryBlobs();
        const process = processOn(db, blobs);
        const h = await harness({ db, blobs, through: process, collections });
        const id = await h.page("pages", { slug: "alt" });
        await h.page("pages", { slug: "offen" });
        await h.member({ name: "Anna", bio: `<a href="kestrel:pages:${id}">x</a>` });
        expectOk(await h.delivery.exportData());
        h.advance(HOUR);
        await change(h, id);
        expectOk(await h.delivery.exportData());
        process.interrupt(at === undefined ? {} : { dieAfter: at });
        await Promise.race([process.died, h.delivery.publish("pages", id)]);
        const row = expectOk(
          await db.findOne<{ id: string; path: string | null }>(STATUS, { docId: id, locale: "de" }),
        );
        const next = await h.restart({ through: undefined });
        expectOk(await next.delivery.exportData("team"));
        expectOk(await next.delivery.resumeStale());
        next.advance(2 * HOUR);
        next.emitted.length = 0;
        expectOk(await next.delivery.resumeStale());
        for (const event of next.emitted.filter(({ name }) => name === DATA_STALE))
          expectOk(await next.delivery.exportData(String(event.data.type)));
        const shown = [next.text("site/_data/pages/de.json"), next.text("site/_data/team/de.json")].join("");
        return {
          writes: process.writes(),
          left: row?.path === "/alt" || !shown.includes("/alt") ? [] : [`closed after write ${at}`],
        };
      };
      const { writes } = await closed();
      expect(writes).toBeGreaterThan(2);
      const left: string[] = [];
      for (let at = 1; at <= writes; at++) left.push(...(await closed(at)).left);
      expect(left).toEqual([]);
    },
  );
});

describe("data files another process writes late", () => {
  type Site = Awaited<ReturnType<typeof harness>>;

  async function recover(h: Site): Promise<string[]> {
    h.emitted.length = 0;
    expectOk(await h.delivery.resumeStale());
    const asked = h.emitted.filter((event) => event.name === DATA_STALE).map((event) => String(event.data.type));
    for (const collection of asked) expectOk(await h.delivery.exportData(collection));
    return asked;
  }

  async function wrong(h: Site, collections: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    const left = new Set(h.names());
    for (const collection of collections) {
      for (const locale of ["de", "en"]) {
        for (let part = 1; ; part++) {
          const name = dataFileName(locale, part);
          const answer = await h.answered(collection, name);
          if (answer === null) break;
          for (const key of [`site/_data/${collection}/${name}`, `site/_data/${collection}/${name}.gz`]) {
            left.delete(key);
            if (h.text(key) !== answer) out.push(`${key} differs`);
          }
        }
      }
    }
    return [...out, ...[...left].map((key) => `${key} is left`)];
  }

  interface Late {
    before: Options;
    after: Options;
    collections: readonly string[];
    meanwhile?: (h: Site, id: string) => Promise<void>;
  }

  async function overlap(
    { before, after, collections, meanwhile }: Late,
    at: Interruption,
  ): Promise<{ newer: Site; writes: number }> {
    const db = createFakePersistence();
    const blobs = memoryBlobs();
    const process = processOn(db, blobs);
    const older = await harness({ ...before, db, blobs, through: process });
    await older.member({ name: "Anna", note: SECRET });
    await older.member({ name: "Zoe" });
    expectOk(await older.delivery.exportData());
    const id = await older.member({ name: "Neu", note: SECRET });
    const newer = await older.restart({ through: undefined, ...after });
    for (const h of [older, newer]) h.advance(HOUR);
    if (meanwhile === undefined) expectOk(await newer.delivery.exportData());
    expectOk(await newer.delivery.resumeStale());
    process.interrupt(at);
    const writing = older.delivery.exportData();
    if (at.holdBefore !== undefined) {
      await Promise.race([process.held, writing]);
      await meanwhile?.(newer, id);
      expectOk(await newer.delivery.exportData());
      expect(await wrong(newer, collections)).toEqual([]);
    }
    process.resume();
    await Promise.race([process.died, writing]);
    return { newer, writes: process.writes() };
  }

  const shown = { ...team, fields: ["name", "note"] };
  const cases: Array<[string, Late]> = [
    [
      "a field that was taken out of the configuration",
      { before: { collections: { team: shown } }, after: { collections: { team } }, collections: ["team"] },
    ],
    [
      "the parts of a collection that is no longer split",
      {
        before: { collections: { team: { ...shown, itemsPerFile: 1 } } },
        after: { collections: { team: shown } },
        collections: ["team"],
      },
    ],
    [
      "a collection that is no longer listed",
      {
        before: { collections: { team: shown, departments } },
        after: { collections: { departments } },
        collections: ["departments"],
      },
    ],
    [
      "an entry that was withdrawn meanwhile",
      {
        before: { collections: { team: shown } },
        after: {},
        collections: ["team"],
        meanwhile: async (h, id) =>
          void expectOk(await h.content.update("team", id, { status: "draft" }, { locale: "de" })),
      },
    ],
    [
      "the part of an entry that was deleted meanwhile",
      {
        before: { collections: { team: { ...shown, itemsPerFile: 1 } } },
        after: {},
        collections: ["team"],
        meanwhile: async (h, id) => void expectOk(await h.content.remove("team", id)),
      },
    ],
  ];

  describe.each(cases)("%s", (_name, late) => {
    it("are put right by the next recovery pass, whichever write came last and wherever the other process was closed", async () => {
      const { writes } = await overlap(late, late.meanwhile === undefined ? {} : { holdBefore: 1 });
      expect(writes).toBeGreaterThan(3);
      const left: string[] = [];
      const check = async (h: Site, at: Interruption, when: string): Promise<void> => {
        for (const problem of await wrong(h, late.collections)) left.push(`${JSON.stringify(at)} ${when}: ${problem}`);
      };
      for (let hold = late.meanwhile === undefined ? 0 : 1; hold <= writes; hold++) {
        const first = Math.max(1, hold);
        for (const last of new Set([first, first + 1, first + 2, first + 4, writes + 1])) {
          const at: Interruption = {
            ...(hold === 0 ? {} : { holdBefore: hold }),
            ...(last > writes ? {} : { dieAfter: last }),
          };
          const { newer } = await overlap(late, at);
          await recover(newer);
          await check(newer, at, "after one pass");
          for (let pass = 0; pass < 2; pass++) {
            newer.advance(HOUR);
            await recover(newer);
          }
          await check(newer, at, "later");
          for (const collection of await recover(newer))
            left.push(`${JSON.stringify(at)}: still asks for ${collection}`);
        }
      }
      expect(left).toEqual([]);
    }, 60_000);
  });
});

describe("data files that are newer than the database, as after a restore", () => {
  const parts = { team: { ...team, itemsPerFile: 1 } };

  async function restored(change: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>, next: Options) {
    const h = await harness({ collections: parts });
    const kept = await h.member({ name: "Bleibt" });
    expectOk(await h.delivery.exportData());
    const before = new Map(
      expectOk(await h.db.findMany<{ id: string; value: string }>(STATE, {})).items.map((row) => [row.id, row.value]),
    );
    const ids = [await h.member({ name: SECRET }), await h.member({ name: `${SECRET} zwei` })];
    expectOk(await h.delivery.exportData());
    for (const id of ids) expectOk(await h.content.remove("team", id));
    for (const row of expectOk(await h.db.findMany(STATE, {})).items) {
      const value = before.get(row.id);
      if (value === undefined) expectOk(await h.db.deleteOne(STATE, row.id));
      else expectOk(await h.db.updateOne(STATE, row.id, { value }));
    }
    await change(h);
    return { kept, later: await h.restart(next) };
  }

  it("removes the parts above the current number that no record names", async () => {
    const { later } = await restored(async () => {}, {});
    expect(later.names()).toContain("site/_data/team/de.3.json.gz");
    later.blobs.files.set("site/_data/team/notes.json", new TextEncoder().encode("{}"));
    expectOk(await later.delivery.exportData());
    expect(later.names()).toEqual([
      "site/_data/team/de.json",
      "site/_data/team/de.json.gz",
      "site/_data/team/en.json",
      "site/_data/team/en.json.gz",
      "site/_data/team/notes.json",
    ]);
    expect(await later.everywhere()).not.toContain(SECRET);
  });

  it("removes a part whose record has an older content", async () => {
    const older = JSON.stringify([{ hash: "0".repeat(64), owners: "" }]);
    const { later } = await restored(
      async (h) =>
        void expectOk(
          await h.db.createOne(STATE, { id: "data-file:team/de.2.json", value: older, seq: null, updatedAt: 0 }),
        ),
      {},
    );
    expectOk(await later.delivery.exportData());
    expect(later.names()).toEqual([
      "site/_data/team/de.json",
      "site/_data/team/de.json.gz",
      "site/_data/team/en.json",
      "site/_data/team/en.json.gz",
    ]);
  });

  it("removes the files of a collection that is not listed, but one it did not write stays with a warning and its record", async () => {
    const { later } = await restored(async () => {}, { collections: { departments } });
    expect(later.names()).toContain("site/_data/team/de.2.json");
    later.blobs.files.set("site/_data/team/en.json", new TextEncoder().encode("own file"));
    expectOk(await later.delivery.resumeStale());
    expectOk(await later.delivery.resumeStale());
    expect(later.names()).toEqual(["site/_data/team/en.json"]);
    const warned = later.lines
      .filter((line) => line.level === "warn" && line.message.includes("no longer written"))
      .map((line) => line.message);
    expect(warned).toEqual([
      expect.stringContaining(
        "site/_data/team/en.json is no longer written, but it holds something no export recorded",
      ),
    ]);
    expect(
      expectOk(await later.db.findOne<{ id: string; value: string }>(STATE, { id: "data-file:team/en.json" }))?.value,
    ).toContain("hash");
  });
});

describe("the published paths as field grants", () => {
  const types = { pages: { home: "home" }, blog: {} };

  function writtenPaths(
    type: string,
    item: Record<string, unknown>,
    found: Map<string, Set<string>>,
    pages: ReadonlyMap<string, string>,
  ): void {
    const own = found.get(type) ?? new Set<string>();
    found.set(type, own);
    for (const [, path = ""] of JSON.stringify(item).matchAll(/href=\\"(\/[^"\\]*)/g)) {
      const linked = pages.get(path) ?? path;
      found.set(linked, (found.get(linked) ?? new Set<string>()).add("_path"));
    }
    const walk = (path: string, value: unknown): void => {
      if (Array.isArray(value)) for (const entry of value) walk(`${path}[]`, entry);
      else if (typeof value === "object" && value !== null)
        for (const [name, member] of Object.entries(value)) walk(`${path}.${name}`, member);
      else own.add(path);
    };
    for (const [name, value] of Object.entries(item)) {
      const field = model.types[type]?.fields[name];
      const target = typeof field === "object" && field.type === "ref" ? field.to : undefined;
      if (target !== undefined) own.add(name);
      if (name === "_lang") own.add(name);
      else if (target !== undefined && value !== null)
        writtenPaths(target, boundaryCast<Record<string, unknown>>(value, "json"), found, pages);
      else if (target === undefined) walk(name, value);
    }
  }

  const collections = {
    team: {
      liveWhen: { status: "published" },
      fields: [
        "name",
        "role",
        "bio",
        "since",
        "openingHours[].day",
        "openingHours[].slots[].from",
        "tags[]",
        "department.name",
        "department.phone",
        "department.hours.monday",
        "profile",
      ],
      sort: ["note"],
      fallback: true,
    },
    departments: { liveWhen: { active: true }, fields: ["name", "phone", { whole: "hours" }] },
  };

  async function files(listed: Record<string, unknown>) {
    const h = await harness({ collections: listed });
    const department = expectOk(
      await h.content.create(
        "departments",
        {
          name: "Vertrieb",
          phone: "1",
          budget: "2",
          hours: { monday: "9", days: [{ day: "mo", from: 9 }] },
          active: true,
        },
        { locale: "de" },
      ),
    ).id;
    const profile = await h.page("pages", { slug: "anna", seo: { title: "x" } });
    const post = await h.page("blog", { slug: "neu" });
    const values = {
      name: "Anna",
      bio: `<p>Text <a href="kestrel:pages:${profile}">1</a> <a href="kestrel:blog:${post}">2</a></p>`,
      note: SECRET,
      since: 5,
      openingHours: [{ day: "mo", internal: SECRET, slots: [{ from: 9, to: 17 }] }],
      tags: ["a", "b"],
      department,
      profile,
    };
    const id = await h.member(values);
    expectOk(await h.content.update("team", id, { role: "Role", status: "published" }, { locale: "en" }));
    expectOk(await h.delivery.exportData());
    const pages = new Map(
      expectOk(await h.db.findMany<{ id: string; type: string; path: string }>(STATUS, {})).items.map((row) => [
        row.path,
        row.type,
      ]),
    );
    const found = new Map<string, Set<string>>();
    for (const collection of Object.keys(listed))
      for (const locale of ["de", "en"])
        for (const item of h.items(collection, locale)) writtenPaths(collection, item, found, pages);
    return found;
  }

  const covered = (path: string, named: readonly string[], whole: readonly string[]): boolean =>
    named.includes(path) ||
    whole.some((above) => named.includes(above) && (path.startsWith(`${above}.`) || path.startsWith(`${above}[]`)));

  it("name every path a written file holds, and none it does not hold", async () => {
    const named = publishedDataFields({ types, data: { collections } }, model);
    const written = await files(collections);
    expect(Object.keys(named).sort()).toEqual([...written.keys()].sort());
    for (const [resource, paths] of written) {
      const whole = resource === "departments" ? ["hours"] : [];
      const list = named[resource] ?? [];
      expect(
        [...paths].filter((path) => !covered(path, list, whole)),
        `${resource}, written and not named`,
      ).toEqual([]);
      expect(
        list.filter((path) => ![...paths].some((other) => covered(other, [path], whole))),
        `${resource}, named and not written`,
      ).toEqual([]);
    }
  });

  it("are the paths of the configuration, those of a referenced entry under its own collection", () => {
    expect(publishedDataFields({ types, data: { collections } }, model)).toEqual({
      team: [
        "id",
        "name",
        "role",
        "bio",
        "since",
        "openingHours[].day",
        "openingHours[].slots[].from",
        "tags[]",
        "department",
        "profile",
        "_lang",
      ],
      departments: ["id", "name", "phone", "hours.monday", "hours"],
      pages: ["id", "_path"],
      blog: ["_path"],
    });
  });

  it("name the path of every type with pages a link in a rich text field can lead to, also in one of a referenced entry", () => {
    const withText: ContentModel = {
      ...model,
      types: { ...model.types, departments: { kind: "multi", fields: { name: "text", text: "richtext" } } },
    };
    const listed = (fields: string[]) =>
      publishedDataFields(
        {
          types,
          data: {
            collections: { team: { liveWhen: {}, fields }, departments: { liveWhen: {}, fields: ["name", "text"] } },
          },
        },
        withText,
      );
    expect(listed(["name"])).toEqual({
      team: ["id", "name"],
      departments: ["id", "name", "text"],
      pages: ["_path"],
      blog: ["_path"],
    });
    const own = (fields: string[]) =>
      publishedDataFields({ types, data: { collections: { team: { liveWhen: {}, fields } } } }, model);
    expect(own(["name", "profile"])).toEqual({ team: ["id", "name", "profile"], pages: ["id", "_path"] });
    expect(own(["bio"])).toEqual({ team: ["id", "bio"], pages: ["_path"], blog: ["_path"] });
  });

  it("name the path of an entry with a page, and the languages only where one can be filled from another", () => {
    const blog = { liveWhen: { status: "published" }, fields: ["title"], fallback: true };
    expect(publishedDataFields({ types, data: { collections: { blog } } }, model)).toEqual({
      blog: ["id", "_path", "title", "_lang"],
    });
    expect(publishedDataFields({ types, data: { collections: { blog } } }, { ...model, locales: ["de"] })).toEqual({
      blog: ["id", "_path", "title"],
    });
    expect(
      publishedDataFields(
        { types, data: { collections: { departments: { liveWhen: {}, fields: ["phone"], fallback: true } } } },
        model,
      ),
    ).toEqual({ departments: ["id", "phone"] });
  });

  it("are none without a collection, and refuse what boot refuses", () => {
    expect(publishedDataFields({ types }, model)).toEqual({});
    expect(() =>
      publishedDataFields({ types, data: { collections: { team: { liveWhen: {}, fields: ["nickname"] } } } }, model),
    ).toThrow('"nickname" does not exist');
  });
});
