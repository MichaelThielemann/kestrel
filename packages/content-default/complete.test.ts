import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, checkBoot } from "@michaelthielemann/kestrel";
import { COMPLETENESS, type Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { PERSISTENCE, type Document, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import "@michaelthielemann/kestrel-contracts/revisions";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, StepFactory } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import { defineModule, type Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import validateModule, { configSchema as validateSchema } from "@michaelthielemann/kestrel-validate-jsonschema";
import { createValidator } from "@michaelthielemann/kestrel-validate-jsonschema/impl";
import type { ContentDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const STATES = ["draft", "finished", "published"];
const MODEL = {
  locales: ["de", "en", "fr"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: { type: "text", required: true, localized: true },
        summary: { type: "text", localized: true },
        category: { type: "text", required: true },
        body: { type: "json", localized: true },
        links: { type: "json" },
        status: { type: "enum", options: STATES, required: true, localized: true },
      },
    },
    articles: {
      kind: "multi",
      fields: {
        title: { type: "text", required: true, localized: true },
        category: { type: "text", required: true },
        status: { type: "enum", options: STATES, required: true },
      },
    },
    notes: {
      kind: "multi",
      fields: {
        title: { type: "text", required: true, localized: true },
        summary: { type: "text", localized: true },
        owner: { type: "text", required: true },
      },
    },
    tags: { kind: "multi", fields: { name: { type: "text", required: true } } },
    settings: {
      kind: "single",
      fields: { title: { type: "text", required: true, localized: true }, footer: { type: "text", required: true } },
    },
  },
};
const PAGE = { title: "Zeiten", category: "info", status: "published" };
const DEPTH = createFakeCompleteness({
  "pages.body": { entries: { required: ["text"], members: { rows: { entries: { required: ["label"] } } } } },
  "pages.links": { entries: { required: ["href"] } },
});

async function boot({
  model = MODEL,
  completeness,
  persistence = createFakePersistence(),
}: {
  model?: Record<string, unknown>;
  completeness?: Completeness;
  persistence?: Persistence;
} = {}): Promise<ContentDefault> {
  const providers = new Map<string, unknown>([[PERSISTENCE.name, persistence]]);
  if (completeness !== undefined) providers.set(COMPLETENESS.name, completeness);
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  return boundaryCast<ContentDefault>(
    await module.setup(configSchema.parse({ ...model, trashRetentionDays: 30 }), deps),
    "host",
  );
}

const REVISION = "test.fromRevision";

function run(content: ContentDefault, steps: string[], input: Record<string, unknown> = {}): Promise<RunResult> {
  return runPipeline(definePipeline({ name: "test", steps }), input, {
    modules: [{ module, instance: content }],
    steps: { [REVISION]: async (ctx: Context) => ok({ ...ctx, revisionParent: "rev-7" }) },
    writes: { [REVISION]: ["revisionParent"] },
  });
}

const BY_STATUS = "?status=published&initial=draft";
const COMPLETE: Record<string, string> = {
  pages: `content.complete:pages${BY_STATUS}`,
  articles: `content.complete:articles${BY_STATUS}`,
  notes: "content.complete:notes",
  tags: "content.complete:tags",
};
const completeStep = (type: string): string => COMPLETE[type] ?? "";
const createStep = (type: string): string =>
  `${completeStep(type)}${completeStep(type).includes("?") ? "&" : "?"}origin=new`;

function save(
  content: ContentDefault,
  type: string,
  id: string,
  body: Record<string, unknown>,
  locale?: string,
): Promise<RunResult> {
  return run(content, [completeStep(type), `content.update:${type}`], {
    params: { id },
    body: { ...body, ...(locale === undefined ? {} : { locale }) },
  });
}

async function stored(content: ContentDefault, type: string, id?: string, locale?: string): Promise<ContentDocument> {
  const found = expectOk(await content.get(type, id, locale === undefined ? {} : { locale }));
  if (found === null) throw new Error(`${type}/${id ?? ""} is not stored`);
  return found;
}

async function seed(
  content: ContentDefault,
  type: string,
  german: Record<string, unknown>,
  others: Record<string, Record<string, unknown>> = {},
): Promise<string> {
  const { id } = expectOk(await content.create(type, german));
  for (const [locale, patch] of Object.entries(others)) expectOk(await content.update(type, id, patch, { locale }));
  return id;
}

describe("content.complete: a save of a document", () => {
  it("refuses a live save with an empty required field and writes nothing", async () => {
    const content = await boot();
    const id = await seed(content, "pages", PAGE);
    const before = await stored(content, "pages", id);
    const refused = await save(content, "pages", id, { title: "", summary: "neu" });
    expect(refused).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(refused.details).toEqual({
      reason: "incomplete",
      locale: "de",
      gaps: [{ locale: "de", paths: ["/title"], total: 1 }],
      total: 1,
    });
    expect(refused.error).toBe(`content/default: pages/${id} cannot stand live: required fields are empty in de (1)`);
    expect(await stored(content, "pages", id)).toEqual(before);
  });

  it("saves a draft with an empty required field", async () => {
    const content = await boot();
    const id = await seed(content, "pages", { ...PAGE, status: "draft" });
    expect((await save(content, "pages", id, { title: "" })).status).toBe(200);
    expect((await stored(content, "pages", id)).title).toBe("");
  });

  it("judges what the document holds after the save, not the request alone", async () => {
    const content = await boot();
    const whole = await seed(content, "pages", PAGE);
    expect((await save(content, "pages", whole, { summary: "neu" })).status).toBe(200);
    const lacking = await seed(content, "pages", { ...PAGE, title: "" });
    expect((await save(content, "pages", lacking, { summary: "neu" })).details).toMatchObject({
      gaps: [{ paths: ["/title"] }],
    });
    expect((await save(content, "pages", lacking, { summary: "neu", title: "Zeiten" })).status).toBe(200);
  });

  it("judges a save into the live state, and none that leaves it", async () => {
    const content = await boot();
    const id = await seed(content, "pages", { ...PAGE, title: "", status: "draft" });
    expect((await save(content, "pages", id, { status: "published" })).details).toMatchObject({ reason: "incomplete" });
    expect((await save(content, "pages", id, { status: "finished" })).status).toBe(200);
    const live = await seed(content, "pages", { ...PAGE, title: "" });
    expect((await save(content, "pages", live, { status: "draft", category: "" })).status).toBe(200);
    expect(await stored(content, "pages", live)).toMatchObject({ status: "draft", title: "", category: "" });
  });

  it("looks inside a field with the provider of completeness@1, at any depth", async () => {
    const content = await boot({ completeness: DEPTH });
    const id = await seed(content, "pages", PAGE);
    const body = [{ text: "a" }, { text: "", rows: [{ label: "x" }, {}] }];
    expect((await save(content, "pages", id, { title: null, body })).details).toEqual({
      reason: "incomplete",
      locale: "de",
      gaps: [{ locale: "de", paths: ["/title", "/body/1/text", "/body/1/rows/1/label"], total: 3 }],
      total: 3,
    });
    expect((await save(content, "pages", id, { body: body.slice(0, 1) })).status).toBe(200);
  });

  it("refuses a stored text that a rule cannot read with its reason, whichever step judges it", async () => {
    const text = { type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] };
    const schema = { type: "array", items: { type: "object", properties: { text }, "x-kestrel-filled": ["text"] } };
    const validator = await createValidator(
      validateSchema.parse({ schemas: { "pages.body": schema } }),
      process.cwd(),
      silentLogger,
    );
    const persistence = createFakePersistence();
    const content = await boot({ completeness: validator, persistence });
    const deep = [{ text: "a" }, { text: "<x>".repeat(600) }];
    const id = await seed(
      content,
      "pages",
      { ...PAGE, status: "draft" },
      { en: { title: "Hours", status: "draft", body: deep } },
    );
    const details = {
      reason: "markup-too-deep",
      field: "body",
      path: "/body/1/text",
      locale: "en",
      depth: 513,
      limit: 512,
    };
    const cause = "because it has more than 512 elements inside each other, and reading it could keep the server busy";
    const refused = await save(content, "pages", id, { status: "published" }, "en");
    expect(refused).toMatchObject({
      status: 400,
      code: "VALIDATION",
      details,
      error: `content/default: the HTML at /body/1/text (en) keeps pages/${id} from standing live, ${cause}`,
    });
    expect((await stored(content, "pages", id, "en")).status).toBe("draft");
    expect((await save(content, "pages", id, { summary: "new" }, "en")).status).toBe(200);
    expect((await save(content, "pages", id, { status: "published", body: [{ text: "a" }] }, "en")).status).toBe(200);
  });

  it("judges the fields alone without a provider", async () => {
    const content = await boot();
    const id = await seed(content, "pages", PAGE);
    expect((await save(content, "pages", id, { body: [{ text: "" }] })).status).toBe(200);
    expect((await save(content, "pages", id, { category: "", body: [{ text: "" }] })).details).toMatchObject({
      gaps: [{ paths: ["/category"], total: 1 }],
    });
  });

  it("refuses a create that is live from the start and lets a draft through", async () => {
    const content = await boot();
    const create = (body: Record<string, unknown>) =>
      run(content, [createStep("pages"), "content.create:pages"], { body });
    const refused = await create({ ...PAGE, title: "" });
    expect(refused.details).toMatchObject({ reason: "incomplete", gaps: [{ locale: "de", paths: ["/title"] }] });
    expect(refused.error).toContain("a new pages entry cannot stand live");
    expect(expectOk(await content.list("pages")).total).toBe(0);
    expect((await create({ ...PAGE, title: "", status: "draft" })).status).toBe(200);
  });

  it("judges a create by the request alone when the route carries the id of another document", async () => {
    const content = await boot();
    const parents = [await seed(content, "tags", { name: "a" }), await seed(content, "pages", PAGE)];
    for (const id of parents) {
      const refused = await run(content, [createStep("pages"), "content.create:pages"], {
        params: { id },
        body: { category: "info", status: "published" },
      });
      expect(refused).toMatchObject({
        status: 400,
        details: { reason: "incomplete", gaps: [{ locale: "de", paths: ["/title"] }] },
      });
    }
    expect(expectOk(await content.list("pages")).total).toBe(1);
  });

  it("names a revision only when one is being restored", async () => {
    const content = await boot();
    const id = await seed(content, "pages", PAGE);
    const refused = await run(content, [`${completeStep("pages")}&origin=revision`, "content.update:pages"], {
      params: { id },
      body: { title: "" },
    });
    expect(refused.error).toBe(`content/default: pages/${id} cannot stand live: required fields are empty in de (1)`);
  });

  it("judges every save of a type without a status field", async () => {
    const content = await boot();
    const id = await seed(content, "notes", { title: "Notiz", owner: "a" });
    expect((await save(content, "notes", id, { title: "" })).details).toMatchObject({ reason: "incomplete" });
    expect(
      (await run(content, [createStep("notes"), "content.create:notes"], { body: { title: "Neu", owner: "" } }))
        .details,
    ).toMatchObject({ gaps: [{ paths: ["/owner"] }] });
    expect((await save(content, "notes", id, { title: "Neu" })).status).toBe(200);
  });

  it("judges a single type by what is sent, since a set replaces the document", async () => {
    const content = await boot();
    const set = (body: Record<string, unknown>) =>
      run(content, ["content.complete:settings", "content.set:settings"], { body });
    const first = await set({ title: "Seite", footer: "" });
    expect(first.details).toMatchObject({ gaps: [{ locale: "de", paths: ["/footer"] }] });
    expect(first.error).toContain("content/default: settings cannot stand live");
    expect((await set({ title: "Seite", footer: "unten" })).status).toBe(200);
    expect((await set({ title: "", footer: "unten" })).details).toMatchObject({ gaps: [{ paths: ["/title"] }] });
    expect(await stored(content, "settings")).toMatchObject({ title: "Seite", footer: "unten" });
  });

  it("names no language where the model has none", async () => {
    const content = await boot({ model: { types: { tags: MODEL.types.tags } } });
    const id = await seed(content, "tags", { name: "a" });
    const refused = await save(content, "tags", id, { name: "" });
    expect(refused.details).toEqual({ reason: "incomplete", gaps: [{ paths: ["/name"], total: 1 }], total: 1 });
    expect(refused.error).toContain("required fields are empty (1)");
  });

  it("judges a type without localized fields whatever language the request names", async () => {
    const content = await boot();
    const id = await seed(content, "tags", { name: "a" });
    expect((await save(content, "tags", id, { name: "" }, "en")).details).toMatchObject({
      locale: "de",
      gaps: [{ paths: ["/name"] }],
    });
  });

  it("leaves a document that is gone to the write, which answers 404", async () => {
    const content = await boot();
    expect(await save(content, "notes", "00000000-0000-4000-8000-000000000000", { title: "" })).toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  });

  it("leaves a save of a stale state to the write, which answers 409, and judges one of the current state", async () => {
    const content = await boot();
    const id = await seed(content, "pages", PAGE);
    const read = (await stored(content, "pages", id)).updatedAt;
    expectOk(await content.update("pages", id, { title: "" }));
    const now = (await stored(content, "pages", id)).updatedAt;
    const saved = (expected: unknown) =>
      run(content, [completeStep("pages"), "content.update:pages"], {
        params: { id },
        query: { expectedUpdatedAt: expected },
        body: { summary: "neu" },
      });
    expect(await saved(String(read))).toMatchObject({ status: 409, details: { reason: "stale", updatedAt: now } });
    expect(await saved(String(now))).toMatchObject({ status: 400, details: { reason: "incomplete" } });
    const malformed = await saved("gestern");
    expect(malformed.status).toBe(400);
    expect(malformed.error).toContain("expectedUpdatedAt must be");
  });

  it("does the same for a single, also one that was never stored", async () => {
    const content = await boot();
    const set = (expected: number) =>
      run(content, ["content.complete:settings", "content.set:settings"], {
        query: { expectedUpdatedAt: String(expected) },
        body: { title: "", footer: "x" },
      });
    expect(await set(5)).toMatchObject({ status: 409, details: { reason: "stale", updatedAt: null } });
    expect(await set(0)).toMatchObject({ status: 400, details: { reason: "incomplete" } });
    const { updatedAt } = expectOk(await content.set("settings", { title: "Seite", footer: "unten" }));
    expect(await set(0)).toMatchObject({ status: 409, details: { reason: "stale", updatedAt } });
    expect(await set(updatedAt)).toMatchObject({ status: 400, details: { reason: "incomplete" } });
  });

  it("refuses a language the model does not have, for a stored document and for a new one", async () => {
    const content = await boot();
    const id = await seed(content, "pages", PAGE);
    for (const refused of [
      await save(content, "pages", id, { title: "" }, "nl"),
      await run(content, [createStep("pages"), "content.create:pages"], { body: { ...PAGE, title: "", locale: "nl" } }),
    ]) {
      expect(refused.status).toBe(400);
      expect(refused.error).toContain('unknown locale "nl"');
    }
  });

  it("says after the restore of a revision that the revision stays in the history", async () => {
    const content = await boot();
    const id = await seed(content, "pages", PAGE);
    const refused = await run(content, [REVISION, `${completeStep("pages")}&origin=revision`, "content.update:pages"], {
      params: { id },
      body: { title: "", status: "published" },
    });
    expect(refused.details).toMatchObject({ reason: "incomplete" });
    expect(refused.error).toContain(
      `pages/${id} cannot stand live: required fields are empty in de (1); nothing was restored, revision rev-7 stays in the history`,
    );
    expect((await stored(content, "pages", id)).title).toBe("Zeiten");
  });
});

describe("content.complete: more than one language", () => {
  it("judges the saved language by its own status", async () => {
    const content = await boot();
    const id = await seed(content, "pages", { ...PAGE, title: "" }, { en: { title: "Hours", status: "draft" } });
    expect((await save(content, "pages", id, { title: "" }, "en")).status).toBe(200);
    expect((await save(content, "pages", id, { status: "published" }, "en")).details).toMatchObject({
      locale: "en",
      gaps: [{ locale: "en", paths: ["/title"], total: 1 }],
      total: 1,
    });
  });

  it("judges every translation when a status that all languages share goes live, and names each with gaps", async () => {
    const content = await boot();
    const draft = { ...PAGE, status: "draft" };
    const both = await seed(content, "articles", { ...draft, title: "" }, { en: { title: "" } });
    expect((await save(content, "articles", both, { status: "published" })).details).toEqual({
      reason: "incomplete",
      locale: "de",
      gaps: [
        { locale: "de", paths: ["/title"], total: 1 },
        { locale: "en", paths: ["/title"], total: 1 },
      ],
      total: 2,
    });
    const one = await seed(content, "articles", draft, { en: { title: "" } });
    expect((await save(content, "articles", one, { status: "published" })).details).toMatchObject({
      locale: "en",
      total: 1,
    });
    expect((await save(content, "articles", one, { title: "Hours", status: "published" }, "en")).status).toBe(200);
  });

  it("judges the default language as well when a new document takes a shared status live in another one", async () => {
    const content = await boot();
    const create = (body: Record<string, unknown>) =>
      run(content, [createStep("articles"), "content.create:articles"], { body: { ...PAGE, ...body, locale: "en" } });
    expect((await create({})).details).toEqual({
      reason: "incomplete",
      locale: "de",
      gaps: [{ locale: "de", paths: ["/title"], total: 1 }],
      total: 1,
    });
    expect((await create({ status: "draft" })).status).toBe(200);
    const note = await run(content, [createStep("notes"), "content.create:notes"], {
      body: { title: "Note", owner: "a", locale: "en" },
    });
    expect(note.status, note.error).toBe(200);
  });

  it("does not hold an old gap of another language against a save of live content", async () => {
    const content = await boot();
    const id = await seed(content, "articles", PAGE, { en: { title: "" } });
    expect((await save(content, "articles", id, { title: "Neu" })).status).toBe(200);
    expect((await save(content, "articles", id, { title: "" }, "en")).details).toMatchObject({ locale: "en" });
  });

  it("refuses a draft save that empties a shared field another language shows live", async () => {
    const content = await boot({ completeness: DEPTH });
    const id = await seed(
      content,
      "pages",
      { ...PAGE, status: "draft" },
      { en: { title: "Hours", status: "published" }, fr: { title: "Heures", status: "draft" } },
    );
    expect((await save(content, "pages", id, { category: "", title: "" })).details).toEqual({
      reason: "incomplete",
      locale: "en",
      gaps: [{ locale: "en", paths: ["/category"], total: 1 }],
      total: 1,
    });
    expect((await save(content, "pages", id, { links: [{ href: "" }] })).details).toMatchObject({
      locale: "en",
      gaps: [{ paths: ["/links/0/href"] }],
    });
    expect((await save(content, "pages", id, { category: "news", title: "" })).status).toBe(200);
  });

  it("refuses no draft save for a shared field that was empty before and comes along unchanged", async () => {
    const content = await boot({ completeness: DEPTH });
    const links = [{ href: "" }];
    const id = await seed(
      content,
      "pages",
      { ...PAGE, status: "draft", category: "", links },
      { en: { title: "Hours", status: "published" } },
    );
    expect((await save(content, "pages", id, { category: "", links, title: "Neu" })).status).toBe(200);
    expect((await save(content, "pages", id, { links: [{ href: "" }, { href: "/a" }] })).details).toMatchObject({
      locale: "en",
      gaps: [{ paths: ["/links/0/href"] }],
    });
  });

  it("judges a shared field for the other languages of a type without a status field", async () => {
    const content = await boot();
    const id = await seed(content, "notes", { title: "Notiz", owner: "a" }, { en: { title: "Note" } });
    expect((await save(content, "notes", id, { owner: "" }, "en")).details).toEqual({
      reason: "incomplete",
      locale: "en",
      gaps: [
        { locale: "en", paths: ["/owner"], total: 1 },
        { locale: "de", paths: ["/owner"], total: 1 },
      ],
      total: 2,
    });
  });

  it("judges a translation that a save would empty or begin, and none that was never stored", async () => {
    const content = await boot();
    const id = await seed(content, "notes", { title: "Notiz", owner: "a" }, { en: { title: "Note" } });
    expect((await save(content, "notes", id, { title: null }, "en")).details).toMatchObject({
      locale: "en",
      gaps: [{ paths: ["/title"] }],
    });
    expect((await save(content, "notes", id, { summary: "Bientôt" }, "fr")).details).toMatchObject({
      locale: "fr",
      gaps: [{ locale: "fr", paths: ["/title"] }],
    });
    expect((await save(content, "notes", id, { title: "Notizen" })).status).toBe(200);
  });
});

describe("content.complete: the first write of a document", () => {
  const status = { type: "enum", options: STATES, required: true };
  const STATE_FIELDS: Record<string, Record<string, unknown>> = {
    none: {},
    shared: { status },
    "per language": { status: { ...status, localized: true } },
  };
  const GRID = Object.keys(STATE_FIELDS).flatMap((state) =>
    ["required", "optional"].flatMap((bio) =>
      ["de", "en"].flatMap((locale) => ["create", "set"].map((write) => ({ state, bio, locale, write }))),
    ),
  );

  it.each(GRID)(
    "judges $write in $locale: status $state, localized field $bio",
    async ({ state, bio, locale, write }) => {
      const fields = {
        name: { type: "text", required: true },
        bio: { type: "text", localized: true, ...(bio === "required" ? { required: true } : {}) },
        ...STATE_FIELDS[state],
      };
      const content = await boot({
        model: { ...MODEL, types: { authors: { kind: write === "set" ? "single" : "multi", fields } } },
      });
      const states =
        state === "none" ? { live: {}, draft: {} } : { live: { status: "published" }, draft: { status: "draft" } };
      const step = `content.complete:authors${state === "none" ? "" : BY_STATUS}`;
      const first = (body: Record<string, unknown>) =>
        run(content, [step, `content.${write}:authors`], { body: { ...body, locale } });
      const empty = { name: "", ...(bio === "required" ? { bio: "" } : {}) };

      const refused = await first({ ...empty, ...states.live });
      expect(refused).toMatchObject({ status: 400, details: { reason: "incomplete" } });
      expect(refused.details?.gaps).toContainEqual({
        locale,
        paths: bio === "required" ? ["/name", "/bio"] : ["/name"],
        total: bio === "required" ? 2 : 1,
      });
      const kept = await first(state === "none" ? { name: "Ada", bio: "x" } : { ...empty, ...states.draft });
      expect(kept.status, kept.error).toBe(200);
    },
  );
});

describe("content.complete: what it reads", () => {
  it("reads a stored document once, however many languages it judges", async () => {
    const reads: string[] = [];
    const persistence = createFakePersistence();
    const counted = {
      ...persistence,
      findOne: <T extends Document>(...args: Parameters<typeof persistence.findOne<T>>) => {
        reads.push(args[0]);
        return persistence.findOne<T>(...args);
      },
    };
    const content = await boot({ persistence: counted });
    const id = await seed(content, "pages", PAGE, {
      en: { title: "Hours", status: "published" },
      fr: { title: "Heures", status: "published" },
    });
    reads.length = 0;
    const refused = await run(content, [completeStep("pages")], { params: { id }, body: { category: "" } });
    expect(refused.details).toMatchObject({ gaps: [{ locale: "de" }, { locale: "en" }, { locale: "fr" }] });
    expect(reads).toEqual(["pages"]);
  });
});

describe("content.complete: back from the trash", () => {
  const trashStep = (type: string): string =>
    type === "notes" ? "content.complete:notes?origin=trash" : `${completeStep(type)}&origin=trash`;
  const incompleteOf = (res: RunResult) => (isRecord(res.result) ? res.result._incomplete : "no result");

  async function entryOf(content: ContentDefault, type: string): Promise<string | undefined> {
    const page = await content.trash?.list(type);
    return page === undefined ? undefined : expectOk(page).items[0]?.id;
  }

  async function documentBack(content: ContentDefault, type: string, id: string | undefined): Promise<RunResult> {
    if (id !== undefined) await run(content, [`content.trash:${type}`, `content.remove:${type}`], { params: { id } });
    const steps = [
      `content.loadTrash:${type}?kind=document`,
      `content.planImport:${type}`,
      `content.requireRestorable:${type}`,
      trashStep(type),
      `content.createWithId:${type}?origin=trash`,
      `content.dropTrash:${type}`,
    ];
    return run(content, steps, { params: { entry: (await entryOf(content, type)) ?? "" } });
  }

  async function translationBack(content: ContentDefault, type: string, id: string): Promise<RunResult> {
    await run(content, [`content.trashTranslation:${type}`, `content.removeTranslation:${type}`], {
      params: { id, locale: "en" },
    });
    const steps = [
      `content.loadTrash:${type}?kind=translation`,
      `content.requireRestorable:${type}`,
      trashStep(type),
      `content.update:${type}?origin=trash`,
      `content.dropTrash:${type}`,
    ];
    return run(content, steps, { params: { entry: (await entryOf(content, type)) ?? "" } });
  }

  it("brings a live document with a gap back in the initial state and names the gaps", async () => {
    const content = await boot();
    const id = await seed(content, "pages", { ...PAGE, title: "" });
    const back = await documentBack(content, "pages", id);
    expect(back.status, back.error).toBe(200);
    expect(back.result).toMatchObject({ id, status: "draft", title: "" });
    expect(incompleteOf(back)).toEqual({
      locale: "de",
      gaps: [{ locale: "de", paths: ["/title"], total: 1 }],
      total: 1,
    });
    expect(await stored(content, "pages", id)).toMatchObject({ status: "draft", title: "" });
    expect(await entryOf(content, "pages")).toBeUndefined();
  });

  it("asks before the restore for what really happens to a live entry with a gap", async () => {
    const content = await boot();
    const ask = async (type: string, argument: string, kind: "document" | "translation"): Promise<RunResult> =>
      run(content, [`content.loadTrash:${type}?kind=${kind}`, `content.requireRestorable:${type}${argument}`], {
        params: { entry: (await entryOf(content, type)) ?? "" },
      });
    const drop = (type: string, id: string) =>
      run(content, [`content.trash:${type}`, `content.remove:${type}`], { params: { id } });
    const byStatus = "?liveField=status&live=published&initial=draft";

    const lacking = await seed(content, "pages", { ...PAGE, title: "" });
    await drop("pages", lacking);
    const offline = await ask("pages", byStatus, "document");
    expect(offline).toMatchObject({
      status: 409,
      details: {
        reason: "confirm",
        field: "status",
        value: "published",
        written: "draft",
        locale: "de",
        gaps: [{ locale: "de", paths: ["/title"], total: 1 }],
        total: 1,
      },
    });
    expect(offline.error).toContain(
      `pages/${lacking} was live and comes back in the state draft: required fields are empty in de (1); restore it with confirmed=true`,
    );
    expect((await documentBack(content, "pages", undefined)).result).toMatchObject({ status: "draft" });

    await drop("notes", await seed(content, "notes", { title: "", owner: "a" }));
    const live = await ask("notes", "?always=true", "document");
    expect(live.details).toMatchObject({ reason: "confirm", gaps: [{ paths: ["/title"] }] });
    expect(live.details).not.toHaveProperty("written");
    expect(live.error).toContain(
      "is live and comes back live, although required fields are empty in de (1); restore it with confirmed=true",
    );

    const shared = await seed(content, "articles", PAGE, { en: { title: "" } });
    await run(content, ["content.trashTranslation:articles", "content.removeTranslation:articles"], {
      params: { id: shared, locale: "en" },
    });
    const translation = await ask("articles", byStatus, "translation");
    expect(translation.details).toMatchObject({ reason: "confirm", gaps: [{ locale: "en", paths: ["/title"] }] });
    expect(translation.details).not.toHaveProperty("written");

    const whole = await seed(content, "pages", PAGE);
    await drop("pages", whole);
    const complete = await ask("pages", byStatus, "document");
    expect(complete.details).toEqual({ reason: "confirm", field: "status", value: "published" });
    expect(complete.error).toContain("is live and comes back live; restore it with confirmed=true");
  });

  it("brings a document without a status field back as it was, names the gaps, and judges the next save", async () => {
    const content = await boot();
    const id = await seed(content, "notes", { title: "", owner: "a" });
    const back = await documentBack(content, "notes", id);
    expect(back.status, back.error).toBe(200);
    expect(incompleteOf(back)).toMatchObject({ gaps: [{ paths: ["/title"] }] });
    expect(await stored(content, "notes", id)).toMatchObject({ title: "", owner: "a" });
    expect((await save(content, "notes", id, { owner: "b" })).details).toMatchObject({ reason: "incomplete" });
  });

  it("leaves a complete document and a draft as they were and names nothing", async () => {
    const content = await boot();
    const whole = await documentBack(content, "pages", await seed(content, "pages", PAGE));
    expect(whole.result).toMatchObject({ status: "published" });
    expect(incompleteOf(whole)).toBeUndefined();
    const draft = await documentBack(
      content,
      "pages",
      await seed(content, "pages", { ...PAGE, title: "", status: "finished" }),
    );
    expect(draft.result).toMatchObject({ status: "finished", title: "" });
    expect(incompleteOf(draft)).toBeUndefined();
  });

  it("brings a translation with a gap back in the initial state and leaves the other languages live", async () => {
    const content = await boot();
    const id = await seed(content, "pages", PAGE, { en: { title: "", status: "published" } });
    const back = await translationBack(content, "pages", id);
    expect(back.status, back.error).toBe(200);
    expect(back.result).toMatchObject({ status: "draft", _incomplete: { locale: "en" } });
    expect(await stored(content, "pages", id)).toMatchObject({ status: "published" });
  });

  it("takes no document offline for a translation when the languages share the status", async () => {
    const content = await boot();
    const id = await seed(content, "articles", PAGE, { en: { title: "" } });
    const back = await translationBack(content, "articles", id);
    expect(back.status, back.error).toBe(200);
    expect(back.result).toMatchObject({ status: "published", title: "", _incomplete: { locale: "en", total: 1 } });
  });
});

describe("content.complete: its argument and its place", () => {
  it("refuses at boot what it cannot judge by", async () => {
    const step = boundaryCast<StepFactory>(module.steps?.(await boot()).complete, "host");
    const refused: Array<[string, RegExp]> = [
      ["pagse", /no type "pagse"/],
      ["pages?state=published", /"pages" has no field "state"/],
      ["pages?title=published", /"pages\.title" is no enum field/],
      ["pages?status=live", /"pages\.status" has no option "live"/],
      ["pages?status=published&initial=new", /"pages\.status" has no option "new"/],
      ["pages?status=published&initial=published", /initial must be another state than "published"/],
      ["pages?status=published&category=x", /one status field/],
      ["pages?initial=draft", /initial needs the status field/],
      ["pages?origin=elsewhere", /origin must be new, trash, revision or import/],
      ["pages?status=published&origin=trash", /origin=trash needs initial/],
      ["pages?status=published&initial=draft&address=title", /address needs origin=trash; site\.indexPath judges/],
      ["pages?status=published&initial=draft&origin=trash&address=path", /"pages" has no field "path"/],
      ["pages?status=published&initial=draft&origin=trash&address=title", /address: "pages\.title" is no slug field/],
    ];
    for (const [argument, cause] of refused) expect(() => step(argument), argument).toThrow(cause);
  });

  const persistence = defineModule({
    name: "persistence/fake",
    provides: [PERSISTENCE],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => createFakePersistence(),
  });
  const FILLED = { type: "array", items: { type: "object", "x-kestrel-filled": ["text"] } };
  const input = (pipelines: Record<string, string[]>) => ({
    config: {
      modules: [
        { use: "./persistence" },
        { use: "./content", config: { ...MODEL, trashRetentionDays: 30 } },
        { use: "./validate", config: { schemas: { "pages.body": FILLED } } },
      ],
      triggers: [],
      http: null,
    },
    modules: { "./persistence": persistence, "./content": module, "./validate": validateModule },
    pipelines: Object.entries(pipelines).map(([name, steps]) => definePipeline({ name, steps })),
    logger: silentLogger,
  });

  it("finds a provider that is listed after it", async () => {
    const kestrel = await bootKestrel(input({ createPage: [createStep("pages"), "content.create:pages"] }));
    const fields = { ...PAGE, body: [{ text: "a" }, {}] };
    const refused = await kestrel.run("createPage", {
      trigger: { kind: "http", name: "test" },
      payload: fields,
      body: fields,
    });
    await kestrel.stop();
    expect(refused.details).toMatchObject({ reason: "incomplete", gaps: [{ paths: ["/body/1/text"] }] });
  });

  it("asks for the origin before a write under a given id, whose document it would otherwise take for gone", async () => {
    const result = await checkBoot(input({ importPage: [completeStep("pages"), "content.createWithId:pages"] }), {
      setup: "all",
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.reason).toContain(
      `pipeline "importPage" runs ${completeStep("pages")} before content.createWithId:pages and needs origin=trash`,
    );
    const fine = await checkBoot(
      input({
        createPage: [createStep("pages"), "content.create:pages"],
        restorePage: [
          "content.loadTrash:pages",
          `${completeStep("pages")}&origin=trash`,
          "content.createWithId:pages?origin=trash",
          "content.dropTrash:pages",
        ],
        saveAndCopy: [completeStep("pages"), "content.update:pages", "content.createWithId:notes"],
      }),
      { setup: "all" },
    );
    expect(fine.errors).toEqual([]);
  });
});
