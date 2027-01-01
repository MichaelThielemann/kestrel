import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContext } from "@michaelthielemann/kestrel/context";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createContentDefault, type ContentDefault } from "./impl.ts";
import { anonymizeTrashActorStep } from "./trash.steps.ts";
import module, { configSchema } from "./module.ts";
import { TRASH_COLLECTION } from "./trash.ts";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";

const MODEL = {
  locales: ["de", "en", "fr"],
  defaultLocale: "de",
  types: {
    notes: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true },
        title: { type: "text", required: true, localized: true },
        summary: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], required: true },
        body: "json",
      },
    },
    plain: { kind: "multi", fields: { name: { type: "text", required: true } } },
    settings: { kind: "single", fields: { title: { type: "text" } } },
  },
};

const DAY = 86_400_000;

async function boot(extra: Record<string, unknown> = { trashRetentionDays: 30 }, db = createFakePersistence()) {
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(db, "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      contract.name === PERSISTENCE.name ? boundaryCast<T>(db, "host") : undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  const instance = boundaryCast<ContentDefault>(
    await module.setup(configSchema.parse({ ...MODEL, ...extra }), deps),
    "host",
  );
  return { instance, db };
}

const ME = { id: "user-1", claims: { username: "editor" } };

function run(steps: string[], input: Record<string, unknown>, instance: ContentDefault) {
  const { identity, ...rest } = input;
  return runPipeline(
    definePipeline({ name: "test", steps: identity === undefined ? steps : ["test.identify", ...steps] }),
    rest,
    {
      modules: [{ module, instance }],
      steps: {
        "test.identify": async (ctx: Context) =>
          ok({ ...ctx, identity: boundaryCast<NonNullable<Context["identity"]>>(identity, "host") }),
      },
      writes: { "test.identify": ["identity"] },
    },
  );
}

async function seed(instance: ContentDefault, fields: Record<string, unknown> = {}): Promise<string> {
  const created = await instance.create(
    "notes",
    {
      slug: "first",
      title: "Erste",
      summary: "Kurz",
      status: "published",
      body: { blocks: [{ type: "text", text: "Hallo" }] },
      ...fields,
    },
    { locale: "de" },
  );
  if (!created.ok) throw new Error(created.error.message);
  return created.value.id;
}

async function items(instance: ContentDefault, type = "notes") {
  const page = await instance.trash?.list(type);
  if (page === undefined || !page.ok) throw new Error("the trash has no page");
  return page.value.items;
}

async function addTranslation(instance: ContentDefault, id: string, locale: string, title: string): Promise<void> {
  const updated = await instance.update("notes", id, { title }, { locale });
  if (!updated.ok) throw new Error(updated.error.message);
}

describe("the module without trashRetentionDays", () => {
  it("has no trash, and a step of it refuses to boot", async () => {
    const { instance } = await boot({});
    expect(instance.trash).toBeUndefined();
    const steps = module.steps!(instance);
    expect(() => steps.trash("notes")).toThrow(/no trash/);
    expect(() => steps.listTrash("notes")).toThrow(/trashRetentionDays/);
  });

  it("leaves no trash collection behind", async () => {
    const { db } = await boot({});
    await expect(Promise.resolve().then(() => db.findMany(TRASH_COLLECTION, {}))).rejects.toThrow(/unknown collection/);
  });
});

describe("content.trash", () => {
  it("keeps the document with every locale as one entry and one translation entry per further locale", async () => {
    const { instance } = await boot({ trashRetentionDays: 30, trashRecordsActor: true });
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    const res = await run(
      ["content.trash:notes", "content.listTrash:notes"],
      { params: { id }, identity: ME },
      instance,
    );
    expect(res.status, res.error).toBe(200);
    const page = boundaryCast<{ items: Array<Record<string, unknown>>; total: number }>(res.result, "host");
    expect(page.total).toBe(1);
    const [item] = page.items;
    expect(item).toMatchObject({
      documentId: id,
      kind: "document",
      locale: "de",
      deletedBy: { id: "user-1", name: "editor" },
    });
    expect(item?.fields).toEqual({ slug: "first", title: "Erste", summary: "Kurz", status: "published" });
    expect(item?.translations).toHaveLength(1);
    expect(boundaryCast<Array<{ locale: string }>>(item?.translations, "host")[0]?.locale).toBe("en");
    const expires = Number(item?.expiresAt) - Number(item?.deletedAt);
    expect(expires).toBe(30 * DAY);
  });

  it("leaves the document in place for the remove step behind it", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    expect((await instance.get("notes", id, { locale: "de" })).ok).toBe(true);
    const found = await instance.get("notes", id, { locale: "de" });
    expect(found.ok && found.value?.title).toBe("Erste");
  });

  it("takes the first locale that holds data when the default locale holds none", async () => {
    const { instance } = await boot();
    const created = await instance.create(
      "notes",
      { slug: "english-only", title: "Only", status: "draft" },
      { locale: "en" },
    );
    if (!created.ok) throw new Error(created.error.message);
    await run(["content.trash:notes"], { params: { id: created.value.id } }, instance);
    const page = await instance.trash?.list("notes");
    expect(page?.ok && page.value.items[0]).toMatchObject({ locale: "en", translations: [] });
  });

  it("keeps a type without localized fields as one entry without locale", async () => {
    const { instance } = await boot();
    const created = await instance.create("plain", { name: "Plain" });
    if (!created.ok) throw new Error(created.error.message);
    await run(["content.trash:plain"], { params: { id: created.value.id } }, instance);
    const page = await instance.trash?.list("plain");
    expect(page?.ok && page.value.items[0]).toMatchObject({ locale: null, fields: { name: "Plain" } });
  });

  it("answers 404 for a document that is not stored, 400 without an id, and refuses a single type at boot", async () => {
    const { instance } = await boot();
    expect((await run(["content.trash:notes"], { params: { id: randomUUID() } }, instance)).status).toBe(404);
    expect((await run(["content.trash:notes"], {}, instance)).status).toBe(400);
    expect(() => module.steps!(instance).trash("settings")).toThrow(/single type/);
    expect(() => module.steps!(instance).trash("missing")).toThrow(/no type/);
  });

  it("records a run without identity as an anonymous deletion", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    const page = await instance.trash?.list("notes");
    expect(page?.ok && page.value.items[0]?.deletedBy).toEqual({ id: null, name: null });
  });
});

describe("the deleter of an entry", () => {
  it("is not recorded unless trashRecordsActor is set", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    const res = await run(
      ["content.trash:notes", "content.listTrash:notes"],
      { params: { id }, identity: ME },
      instance,
    );
    const page = boundaryCast<{ items: Array<{ deletedBy: unknown }>; recordsActor: boolean }>(res.result, "host");
    expect(page.recordsActor).toBe(false);
    expect(page.items[0]?.deletedBy).toEqual({ id: null, name: null });
  });

  it("is recorded behind the switch and cleared again by content.anonymizeTrashActor", async () => {
    const { instance, db } = await boot({ trashRetentionDays: 30, trashRecordsActor: true });
    const first = await seed(instance);
    const second = await seed(instance, { slug: "second", title: "Zweite" });
    await run(["content.trash:notes"], { params: { id: first }, identity: ME }, instance);
    await run(
      ["content.trash:notes"],
      { params: { id: second }, identity: { id: "user-2", claims: { username: "other" } } },
      instance,
    );
    const listed = await run(["content.listTrash:notes"], {}, instance);
    expect(boundaryCast<{ recordsActor: boolean }>(listed.result, "host").recordsActor).toBe(true);
    const cleared = await run(["content.anonymizeTrashActor"], { params: { id: "user-1" } }, instance);
    expect(cleared.status, cleared.error).toBe(200);
    expect(cleared.result).toEqual({ entries: 1 });
    const rows = await db.findMany(TRASH_COLLECTION, {}, { withTotal: false });
    const deleters = rows.ok ? rows.value.items.map((row) => [row.deletedById, row.deletedByName]) : [];
    expect(deleters).toEqual(
      expect.arrayContaining([
        ["", ""],
        ["user-2", "other"],
      ]),
    );
    expect(deleters).toHaveLength(2);
  });

  it("is cleared from the stored entries and never listed once the switch is turned off", async () => {
    const db = createFakePersistence();
    const on = await boot({ trashRetentionDays: 30, trashRecordsActor: true }, db);
    const id = await seed(on.instance);
    await run(["content.trash:notes"], { params: { id }, identity: ME }, on.instance);
    expect((await items(on.instance))[0]?.deletedBy).toEqual({ id: "user-1", name: "editor" });
    const off = await boot({ trashRetentionDays: 30 }, db);
    expect((await items(off.instance))[0]?.deletedBy).toEqual({ id: null, name: null });
    const rows = await db.findMany(TRASH_COLLECTION, {}, { withTotal: false });
    expect(rows.ok ? rows.value.items.map((row) => [row.deletedById, row.deletedByName]) : []).toEqual([["", ""]]);
  });

  it("reads the user from the event payload and refuses a run without one", async () => {
    const { instance } = await boot({ trashRetentionDays: 30, trashRecordsActor: true });
    expect((await run(["content.anonymizeTrashActor"], { payload: { id: "user-1" } }, instance)).status).toBe(200);
    expect((await run(["content.anonymizeTrashActor"], {}, instance)).status).toBe(400);
  });

  it("needs a trash to record into", () => {
    expect(configSchema.safeParse({ ...MODEL, trashRecordsActor: true }).success).toBe(false);
  });
});

describe("content.trashTranslation", () => {
  it("keeps the localized fields of one locale as an entry without parent", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    const res = await run(
      ["content.trashTranslation:notes", "content.listTrash:notes"],
      { params: { id, locale: "en" }, identity: ME },
      instance,
    );
    expect(res.status, res.error).toBe(200);
    const page = boundaryCast<{ items: Array<Record<string, unknown>> }>(res.result, "host");
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      kind: "translation",
      locale: "en",
      documentId: id,
      fields: { title: "First" },
      translations: [],
    });
  });

  it("keeps nothing for a locale that holds nothing and refuses an unknown locale", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    expect((await run(["content.trashTranslation:notes"], { params: { id, locale: "fr" } }, instance)).status).toBe(
      200,
    );
    expect((await instance.trash?.count("notes"))?.ok && (await instance.trash?.count("notes"))).toMatchObject({
      value: 0,
    });
    expect((await run(["content.trashTranslation:notes"], { params: { id, locale: "xx" } }, instance)).status).toBe(
      400,
    );
  });
});

describe("restoring an entry with the import steps", () => {
  async function restoreSteps(kind: "document" | "translation", write: string): Promise<string[]> {
    return [
      `content.loadTrash:notes?kind=${kind}`,
      "content.planImport:notes",
      "content.requireRestorable:notes",
      write,
      "content.dropTrash:notes",
    ];
  }

  it("writes a deleted document back under the same id and fields and removes its entry", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    await run(["content.trash:notes"], { params: { id }, identity: ME }, instance);
    await instance.remove("notes", id);
    const listed = await instance.trash?.list("notes");
    const entry = listed?.ok ? listed.value.items[0] : undefined;
    if (entry === undefined) throw new Error("no entry");
    const res = await run(
      await restoreSteps("document", "content.createWithId:notes"),
      { params: { entry: entry.id } },
      instance,
    );
    expect(res.status, res.error).toBe(200);
    expect(boundaryCast<ContentDocument>(res.result, "host")).toMatchObject({
      id,
      slug: "first",
      title: "Erste",
      summary: "Kurz",
      status: "published",
    });
    const back = await instance.get("notes", id, { locale: "de" });
    expect(back.ok && back.value?.body).toEqual({ blocks: [{ type: "text", text: "Hallo" }] });
    const after = await instance.trash?.list("notes");
    expect(after?.ok && after.value.items.map((item) => [item.kind, item.locale, item.translations])).toEqual([
      ["translation", "en", []],
    ]);
  });

  it("brings a published document with hidden blocks back as the stored row it was, every column included", async () => {
    const { instance, db } = await boot();
    const body = {
      blocks: [
        { type: "text", text: "Sichtbar" },
        { type: "text", text: "Versteckt", hidden: true },
        { type: "group", slots: { main: [{ type: "text", text: "Tief", hidden: true }] } },
      ],
    };
    const id = await seed(instance, { body });
    await addTranslation(instance, id, "en", "First");
    const before = await db.findOne("notes", { id });
    await run(["content.trash:notes"], { params: { id }, identity: ME }, instance);
    await instance.remove("notes", id);
    const entry = (await items(instance)).find((item) => item.kind === "document");
    const res = await run(
      await restoreSteps("document", "content.createWithId:notes"),
      { params: { entry: entry?.id } },
      instance,
    );
    expect(res.status, res.error).toBe(200);
    const sibling = (await items(instance)).find((item) => item.kind === "translation");
    const second = await run(
      await restoreSteps("translation", "content.update:notes"),
      { params: { entry: sibling?.id } },
      instance,
    );
    expect(second.status, second.error).toBe(200);
    const after = await db.findOne("notes", { id });
    const stored = (row: typeof before) =>
      row.ok && row.value !== null
        ? Object.fromEntries(Object.entries(row.value).filter(([key]) => key !== "createdAt" && key !== "updatedAt"))
        : null;
    expect(stored(after)).toEqual(stored(before));
    expect(Object.keys(stored(after) ?? {}).sort()).toEqual(Object.keys(stored(before) ?? {}).sort());
    expect(after.ok && after.value?.body).toEqual(body);
    expect(after.ok && after.value?.status).toBe("published");
  });

  it("finds the entry of a deleted document by its id and the version it was deleted in, and no earlier one", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    const versions: number[] = [];
    for (const title of ["Früher", "Zuletzt"]) {
      const { updatedAt } = expectOk(await instance.update("notes", id, { title }, { locale: "de" }));
      versions.push(updatedAt);
      await run(["content.trash:notes"], { params: { id } }, instance);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await instance.remove("notes", id);
    const steps = await restoreSteps("document", "content.createWithId:notes?origin=trash");
    const [earlier = 0, last = 0] = versions;
    expect((await run(steps, { params: { entry: `${id}@${last + 1}` } }, instance)).status).toBe(404);
    expect((await run(steps, { params: { entry: `someone-else@${last}` } }, instance)).status).toBe(404);
    const res = await run(steps, { params: { entry: `${id}@${last}` } }, instance);
    expect(res.status, res.error).toBe(200);
    expect(res.result).toMatchObject({ id, title: "Zuletzt" });
    expect(await items(instance)).toMatchObject([{ kind: "document", documentId: id, fields: { title: "Früher" } }]);
    expect((await run(steps, { params: { entry: `${id}@${last}` } }, instance)).status).toBe(404);
    expect(earlier).toBeLessThan(last);
  });

  it("tells the steps behind it which translations of a restored document stay in the trash", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    await addTranslation(instance, id, "fr", "Premier");
    await run(["content.trash:notes"], { params: { id } }, instance);
    await instance.remove("notes", id);
    const [entry] = await items(instance);
    const told: unknown[] = [];
    const answers: unknown[] = [];
    const restored = async (kind: "document" | "translation", write: string, of: string | undefined) => {
      const steps = [...(await restoreSteps(kind, write)), "test.left"];
      const res = await runPipeline(
        definePipeline({ name: "test", steps }),
        { params: { entry: of ?? "" } },
        {
          modules: [{ module, instance }],
          steps: {
            "test.left": async (ctx: Context) => {
              told.push(ctx.detachedTranslations);
              return ok(ctx);
            },
          },
        },
      );
      expect(res.status, res.error).toBe(200);
      answers.push(res.result);
    };
    await restored("document", "content.createWithId:notes?origin=trash", entry?.id);
    const left = entry?.translations ?? [];
    expect(left.map(({ locale }) => locale).sort()).toEqual(["en", "fr"]);
    const waiting = [...left]
      .sort((a, b) => MODEL.locales.indexOf(a.locale ?? "") - MODEL.locales.indexOf(b.locale ?? ""))
      .map((translation) => ({ ...translation, expiresAt: entry?.expiresAt }));
    expect(told).toEqual([waiting]);
    expect(answers).toMatchObject([{ id, _translationsInTrash: waiting }]);
    await restored("translation", "content.update:notes?origin=trash", left[0]?.id);
    expect(told[1]).toEqual([]);
    expect(answers[1]).not.toHaveProperty("_translationsInTrash");
  });

  it("writes a translation back onto the stored document", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    await run(["content.trashTranslation:notes"], { params: { id, locale: "en" } }, instance);
    await instance.removeTranslation("notes", id, "en");
    const listed = await instance.trash?.list("notes");
    const entry = listed?.ok ? listed.value.items[0] : undefined;
    if (entry === undefined) throw new Error("no entry");
    const res = await run(
      await restoreSteps("translation", "content.update:notes"),
      { params: { entry: entry.id } },
      instance,
    );
    expect(res.status, res.error).toBe(200);
    const back = await instance.get("notes", id, { locale: "en" });
    expect(back.ok && back.value?.title).toBe("First");
    expect((await instance.trash?.count("notes"))?.ok && (await instance.trash?.count("notes"))).toMatchObject({
      value: 0,
    });
  });

  it("refuses a document whose unique value another document holds now, and keeps the entry", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    await instance.remove("notes", id);
    await seed(instance, { title: "Zweite" });
    const [entry] = await items(instance);
    const res = await run(
      await restoreSteps("document", "content.createWithId:notes"),
      { params: { entry: entry?.id } },
      instance,
    );
    expect(res.status).toBe(409);
    expect(res.details).toMatchObject({ reason: "unique" });
    expect((await instance.trash?.count("notes"))?.ok && (await instance.trash?.count("notes"))).toMatchObject({
      value: 1,
    });
  });

  it("refuses a deleted document that exists again", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    const [entry] = await items(instance);
    const res = await run(
      await restoreSteps("document", "content.createWithId:notes"),
      { params: { entry: entry?.id } },
      instance,
    );
    expect(res.status).toBe(409);
    expect(res.details).toMatchObject({ reason: "exists" });
  });

  it("refuses a document the argument marks as live unless the request is confirmed", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    await instance.remove("notes", id);
    const [entry] = await items(instance);
    const steps = [
      "content.loadTrash:notes?kind=document",
      "content.planImport:notes",
      "content.requireRestorable:notes?liveField=status&live=published",
      "content.createWithId:notes",
      "content.dropTrash:notes",
    ];
    const refused = await run(steps, { params: { entry: entry?.id } }, instance);
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({ reason: "confirm", field: "status", value: "published" });
    expect((await instance.trash?.count("notes"))?.ok && (await instance.trash?.count("notes"))).toMatchObject({
      value: 1,
    });
    const confirmed = await run(steps, { params: { entry: entry?.id }, query: { confirmed: "true" } }, instance);
    expect(confirmed.status, confirmed.error).toBe(200);
    expect((await instance.get("notes", id, { locale: "de" })).ok).toBe(true);
  });

  it("restores a document that is not live without a confirmation", async () => {
    const { instance } = await boot();
    const id = await seed(instance, { status: "draft" });
    await run(["content.trash:notes"], { params: { id } }, instance);
    await instance.remove("notes", id);
    const [entry] = await items(instance);
    const steps = [
      "content.loadTrash:notes?kind=document",
      "content.planImport:notes",
      "content.requireRestorable:notes?liveField=status&live=published",
      "content.createWithId:notes",
      "content.dropTrash:notes",
    ];
    expect((await run(steps, { params: { entry: entry?.id } }, instance)).status).toBe(200);
  });

  it("asks for a confirmation of every document when the argument says always", async () => {
    const { instance } = await boot();
    const id = await seed(instance, { status: "draft" });
    await run(["content.trash:notes"], { params: { id } }, instance);
    await instance.remove("notes", id);
    const [entry] = await items(instance);
    const steps = [
      "content.loadTrash:notes?kind=document",
      "content.planImport:notes",
      "content.requireRestorable:notes?always=true",
      "content.createWithId:notes",
      "content.dropTrash:notes",
    ];
    const refused = await run(steps, { params: { entry: entry?.id } }, instance);
    expect(refused.status).toBe(409);
    expect(refused.details).toEqual(expect.objectContaining({ reason: "confirm" }));
    expect((await run(steps, { params: { entry: entry?.id }, query: { confirmed: "true" } }, instance)).status).toBe(
      200,
    );
  });

  it("asks for a confirmation of a translation that comes back onto a live document", async () => {
    const { instance } = await boot();
    const live = await seed(instance);
    const draft = await seed(instance, { slug: "second", title: "Zweite", status: "draft" });
    for (const id of [live, draft]) {
      await addTranslation(instance, id, "en", "English");
      await run(["content.trashTranslation:notes"], { params: { id, locale: "en" } }, instance);
    }
    const steps = [
      "content.loadTrash:notes?kind=translation",
      "content.requireRestorable:notes?liveField=status&live=published",
    ];
    const entries = (await items(instance)).filter((entry) => entry.kind === "translation");
    const onLive = entries.find((entry) => entry.documentId === live);
    const onDraft = entries.find((entry) => entry.documentId === draft);
    const refused = await run(steps, { params: { entry: onLive?.id } }, instance);
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({ reason: "confirm" });
    expect((await run(steps, { params: { entry: onLive?.id }, query: { confirmed: "true" } }, instance)).status).toBe(
      200,
    );
    expect((await run(steps, { params: { entry: onDraft?.id } }, instance)).status).toBe(200);
  });

  function failingOnce(instance: ContentDefault, method: "get" | "list"): ContentDefault {
    let failed = false;
    const original = instance[method].bind(instance);
    return boundaryCast<ContentDefault>(
      {
        ...instance,
        [method]: async (...args: unknown[]) => {
          if (failed) return Reflect.apply(original, instance, args) as unknown;
          failed = true;
          return err(failure("TRANSIENT", "database busy"));
        },
      },
      "host",
    );
  }

  it("ends with the failure, and restores no translation, when the entry it belongs to cannot be read", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "English");
    await run(["content.trashTranslation:notes"], { params: { id, locale: "en" } }, instance);
    expectOk(await instance.removeTranslation("notes", id, "en"));
    const [entry] = (await items(instance)).filter((found) => found.kind === "translation");
    const res = await run(
      [
        "content.loadTrash:notes?kind=translation",
        "content.requireRestorable:notes?liveField=status&live=published",
        "content.update:notes?origin=trash",
        "content.dropTrash:notes",
      ],
      { params: { entry: entry?.id } },
      failingOnce(instance, "get"),
    );
    expect(res).toMatchObject({ status: 503, error: "database busy" });
    expect(expectOk(await instance.get("notes", id, { locale: "en" }))?.title ?? null).toBeNull();
    expect(await items(instance)).toContainEqual(expect.objectContaining({ id: entry?.id }));
  });

  it("ends with the failure when the holder of a taken value cannot be read", async () => {
    const slug = { type: "slug", unique: true, localized: true };
    const notes = { kind: "multi", fields: { ...MODEL.types.notes.fields, slug } };
    const { instance } = await boot({ trashRetentionDays: 30, types: { ...MODEL.types, notes } });
    const id = await seed(instance);
    expectOk(await instance.update("notes", id, { title: "English", slug: "second" }, { locale: "en" }));
    await run(["content.trashTranslation:notes"], { params: { id, locale: "en" } }, instance);
    const [entry] = (await items(instance)).filter((found) => found.kind === "translation");
    const check = { status: "conflict", reason: "unique", existingId: id };
    const res = await runPipeline(
      definePipeline({ name: "test", steps: ["test.check", "content.requireRestorable:notes"] }),
      { params: { entry: entry?.id ?? "" } },
      {
        modules: [{ module, instance: failingOnce(instance, "list") }],
        steps: {
          "test.check": async (ctx: Context) => ok({ ...ctx, importCheck: boundaryCast<ImportCheck>(check, "host") }),
        },
        writes: { "test.check": ["importCheck"] },
      },
    );
    expect(res).toMatchObject({ status: 503, error: "database busy" });
  });

  it("refuses always together with liveField at boot", async () => {
    const { instance } = await boot();
    expect(() =>
      module.steps!(instance).requireRestorable("notes?always=true&liveField=status&live=published"),
    ).toThrow(/exclude each other/);
  });

  it("names the holder of a taken path in the refusal", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    const [entry] = await items(instance);
    const holder = randomUUID();
    const check = {
      status: "conflict",
      reason: "path",
      path: { path: "/first", conflict: { reason: "taken", id: holder } },
    };
    const res = await runPipeline(
      definePipeline({ name: "test", steps: ["test.check", "content.requireRestorable:notes"] }),
      { params: { entry: entry?.id ?? "" } },
      {
        modules: [{ module, instance }],
        steps: {
          "test.check": async (ctx: Context) => ok({ ...ctx, importCheck: boundaryCast<ImportCheck>(check, "host") }),
        },
        writes: { "test.check": ["importCheck"] },
      },
    );
    expect(res.status).toBe(409);
    expect(res.details).toEqual({ reason: "path", path: "/first", pathReason: "taken", holderId: holder });
  });

  it("refuses an unknown liveField at boot", async () => {
    const { instance } = await boot();
    expect(() => module.steps!(instance).requireRestorable("notes?liveField=missing&live=x")).toThrow(/no field/);
    expect(() => module.steps!(instance).requireRestorable("notes?live=published")).toThrow(/go together/);
  });

  it("answers 404 for an entry of another kind or type, and for an unknown one", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    const [entry] = await items(instance);
    expect(
      (await run(["content.loadTrash:notes?kind=translation"], { params: { entry: entry?.id } }, instance)).status,
    ).toBe(404);
    expect((await run(["content.loadTrash:plain"], { params: { entry: entry?.id } }, instance)).status).toBe(404);
    expect((await run(["content.loadTrash:notes"], { params: { entry: randomUUID() } }, instance)).status).toBe(404);
    expect((await run(["content.loadTrash:notes"], {}, instance)).status).toBe(400);
  });

  it("refuses an unknown step argument at boot", async () => {
    const { instance } = await boot();
    expect(() => module.steps!(instance).loadTrash("notes?kind=other")).toThrow(/kind must be/);
    expect(() => module.steps!(instance).loadTrash("notes?locale=de")).toThrow(/unknown argument/);
    expect(() => module.steps!(instance).dropTrash("notes?kind=document")).toThrow(/unknown argument/);
  });
});

describe("selecting and purging", () => {
  async function trashed(instance: ContentDefault, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let at = 0; at < count; at++) {
      const id = await seed(instance, { slug: `note-${String(at)}`, title: `Note ${String(at)}` });
      await run(["content.trash:notes"], { params: { id } }, instance);
      ids.push(id);
    }
    return ids;
  }

  it("selects the entries of body.ids with the translation entries of a deleted document and names unknown ids", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    await run(["content.trash:notes"], { params: { id } }, instance);
    const [entry] = await items(instance);
    const unknown = randomUUID();
    const res = await run(["content.selectTrash:notes"], { body: { ids: [entry?.id, unknown] } }, instance);
    expect(res.status, res.error).toBe(200);
    const selection = boundaryCast<{ entries: Array<{ kind: string; locale: string }>; skipped: unknown[] }>(
      res.result,
      "host",
    );
    expect(selection.entries.map((entry) => [entry.kind, entry.locale]).sort()).toEqual([
      ["document", "de"],
      ["translation", "en"],
    ]);
    expect(selection.skipped).toEqual([{ id: unknown, reason: "not_found" }]);
  });

  it("refuses no ids and more than 200 with 400", async () => {
    const { instance } = await boot();
    expect((await run(["content.selectTrash:notes"], { body: { ids: [] } }, instance)).status).toBe(400);
    expect(
      (
        await run(
          ["content.selectTrash:notes"],
          { body: { ids: Array.from({ length: 201 }, () => randomUUID()) } },
          instance,
        )
      ).status,
    ).toBe(400);
    expect((await run(["content.selectTrash:notes"], { body: {} }, instance)).status).toBe(400);
  });

  it("purges the selected entries and the translation entries that belong to them for good", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    await run(["content.trash:notes"], { params: { id } }, instance);
    const [other] = await trashed(instance, 1);
    expect(other).toBeDefined();
    const target = (await items(instance)).find((item) => item.documentId === id);
    const res = await run(
      ["content.selectTrash:notes", "content.purgeTrash:notes"],
      { body: { ids: [target?.id] } },
      instance,
    );
    expect(res.status, res.error).toBe(200);
    expect(boundaryCast<{ ids: string[] }>(res.result, "host").ids).toHaveLength(2);
    const left = await instance.trash?.list("notes");
    expect(left?.ok && left.value.items.map((item) => item.documentId)).toEqual([other]);
  });

  it("requireRestorable and dropTrash answer 404 for the entry of another type, and leave it in the trash", async () => {
    const { instance } = await boot();
    const plain = await instance.create("plain", { name: "Keep" });
    if (!plain.ok) throw new Error(plain.error.message);
    await run(["content.trash:plain"], { params: { id: plain.value.id } }, instance);
    const kept = await instance.trash?.selectAll("plain");
    const entry = kept?.ok === true ? (kept.value.entries[0]?.id ?? "") : "";
    for (const step of ["requireRestorable", "dropTrash"]) {
      const refused = await run(
        [`content.${step}:notes`],
        { params: { entry }, query: { omitFields: "name", confirmed: "true" } },
        instance,
      );
      expect(refused).toMatchObject({ status: 404, error: `the trash of notes has no entry "${entry}"` });
    }
    expect(await instance.trash?.count("plain")).toMatchObject({ value: 1 });
    provesObjectBinding("content/default", "requireRestorable");
    provesObjectBinding("content/default", "dropTrash");
  });

  it("empties the trash of one type and leaves another type's entries", async () => {
    const { instance } = await boot();
    await trashed(instance, 3);
    const plain = await instance.create("plain", { name: "Keep" });
    if (!plain.ok) throw new Error(plain.error.message);
    await run(["content.trash:plain"], { params: { id: plain.value.id } }, instance);
    const res = await run(["content.selectAllTrash:notes", "content.purgeTrash:notes"], {}, instance);
    expect(res.status, res.error).toBe(200);
    expect(boundaryCast<{ ids: string[] }>(res.result, "host").ids).toHaveLength(3);
    expect((await instance.trash?.count("plain"))?.ok && (await instance.trash?.count("plain"))).toMatchObject({
      value: 1,
    });
    expect((await instance.trash?.count("notes"))?.ok && (await instance.trash?.count("notes"))).toMatchObject({
      value: 0,
    });
  });

  it("selects only the entries whose retention has run out", async () => {
    const db = createFakePersistence();
    let clock = 1_000_000;
    const instance = await createContentDefault(
      boundaryCast<Parameters<typeof createContentDefault>[0]>(MODEL, "host"),
      db,
      () => clock,
      { trashRetentionDays: 2 },
    );
    const old = await instance.create("plain", { name: "Old" });
    const recent = await instance.create("plain", { name: "Recent" });
    if (!old.ok || !recent.ok) throw new Error("create failed");
    await instance.trash?.trash("plain", old.value.id, { id: null, name: null });
    clock += 2 * DAY - 1;
    await instance.trash?.trash("plain", recent.value.id, { id: null, name: null });
    clock += 1;
    const expired = await instance.trash?.selectExpired("plain");
    expect(expired?.ok && expired.value.entries.map((entry) => entry.documentId)).toEqual([old.value.id]);
    clock += 2 * DAY;
    const later = await instance.trash?.selectExpired("plain");
    expect(later?.ok && later.value.entries).toHaveLength(2);
  });

  it("runs purgeTrash only after a select step", async () => {
    const { instance } = await boot();
    expect((await run(["content.purgeTrash:notes"], {}, instance)).status).toBe(400);
  });
});

describe("the list", () => {
  it("pages newest first, counts every top-level entry and leaves json and richtext fields out", async () => {
    const { instance } = await boot();
    for (let at = 0; at < 5; at++) {
      const id = await seed(instance, { slug: `n${String(at)}`, title: `T${String(at)}` });
      await run(["content.trash:notes"], { params: { id } }, instance);
      await new Promise((done) => setTimeout(done, 2));
    }
    const res = await run(["content.listTrash:notes"], { query: { limit: "2", offset: "1" } }, instance);
    expect(res.status, res.error).toBe(200);
    const page = boundaryCast<{ items: Array<{ fields: Record<string, unknown> }>; total: number }>(res.result, "host");
    expect(page.total).toBe(5);
    expect(page.items.map((item) => item.fields.title)).toEqual(["T3", "T2"]);
    expect(Object.keys(page.items[0]?.fields ?? {})).not.toContain("body");
    expect((await run(["content.listTrash:notes"], { query: { limit: "0" } }, instance)).status).toBe(400);
    expect((await run(["content.listTrash:notes"], { query: { offset: "-1" } }, instance)).status).toBe(400);
  });
});

describe("the model", () => {
  it("keeps the trash collection name for itself", async () => {
    const db = createFakePersistence();
    const model = boundaryCast<Parameters<typeof createContentDefault>[0]>(
      { types: { [TRASH_COLLECTION]: { kind: "multi", fields: { name: "text" } } } },
      "host",
    );
    await expect(createContentDefault(model, db)).rejects.toThrow(/reserved for the trash/);
  });
});

describe("the translation state of a restored locale", () => {
  const restore = (kind: "document" | "translation", write: string) => [
    `content.loadTrash:notes?kind=${kind}`,
    "content.planImport:notes",
    "content.requireRestorable:notes",
    write,
    "content.dropTrash:notes",
  ];

  async function stateOf(instance: ContentDefault, id: string) {
    const state = await instance.translations.state("notes", id);
    if (!state.ok || state.value === null) throw new Error("no state");
    return state.value;
  }

  it("is the one a trashed translation stated before, not a confirmation", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await instance.update("notes", id, { title: "Zweite" }, { locale: "de" });
    const before = await stateOf(instance, id);
    expect(before.locales.en?.stale).toBe(true);
    await run(["content.trashTranslation:notes"], { params: { id, locale: "en" } }, instance);
    await instance.removeTranslation("notes", id, "en");
    const entry = (await items(instance))[0];
    if (entry === undefined) throw new Error("no entry");
    const res = await run(restore("translation", "content.update:notes"), { params: { entry: entry.id } }, instance);
    expect(res.status, res.error).toBe(200);
    expect(await stateOf(instance, id)).toEqual(before);
  });

  it("is the one a deleted document and its translations stated before", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await addTranslation(instance, id, "en", "First");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await instance.update("notes", id, { title: "Zweite" }, { locale: "de" });
    const before = await stateOf(instance, id);
    await run(["content.trash:notes"], { params: { id } }, instance);
    await instance.remove("notes", id);
    const document = (await items(instance))[0];
    if (document === undefined) throw new Error("no entry");
    const sibling = document.translations[0];
    expect(
      (await run(restore("document", "content.createWithId:notes"), { params: { entry: document.id } }, instance))
        .status,
    ).toBe(200);
    expect(
      (await run(restore("translation", "content.update:notes"), { params: { entry: sibling?.id } }, instance)).status,
    ).toBe(200);
    expect(await stateOf(instance, id)).toEqual(before);
  });
});

describe("refusals of the trash steps", () => {
  it("keeps the config key of a missing trash out of the answer and hands it to the log", async () => {
    const { instance } = await boot({});
    const result = await anonymizeTrashActorStep({ ...instance, maxLimit: 200, defaultLimit: 50 })(
      createContext({ trigger: { kind: "http", name: "t" }, params: { id: "user-1" } }),
    );
    expect(result.ok ? null : result.error).toMatchObject({
      message: "content.anonymizeTrashActor: the module has no trash",
      hint: "set trashRetentionDays in the content/default config",
    });
  });

  it("names the holder of a unique value and the path that is taken", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    const entry = (await instance.trash!.selectAll("notes")).ok
      ? expectOk(await instance.trash!.selectAll("notes")).entries[0]!.id
      : "";
    const restore = async (check: ImportCheck) =>
      runPipeline(
        definePipeline({ name: "test", steps: ["test.check", "content.requireRestorable:notes"] }),
        { params: { entry } },
        {
          modules: [{ module, instance }],
          steps: { "test.check": async (ctx: Context) => ok({ ...ctx, importCheck: check }) },
          writes: { "test.check": ["importCheck"] },
        },
      );
    expect((await restore({ status: "conflict", reason: "unique", existingId: "other" })).error).toBe(
      `notes/${id} cannot be restored: other holds a value that must be unique`,
    );
    const refused = async (reason: "taken" | "reserved" | "locale") =>
      (
        await restore({
          status: "conflict",
          reason: "path",
          path: { path: "/first", conflict: { reason, ...(reason === "taken" ? { id: "other" } : {}) } },
        })
      ).error;
    expect(await refused("taken")).toBe(`notes/${id} cannot be restored: path /first is taken by other; free the path`);
    expect(await refused("reserved")).toBe(
      `notes/${id} cannot be restored: path /first lies under a reserved path; only another slug helps`,
    );
    expect(await refused("locale")).toBe(
      `notes/${id} cannot be restored: path /first starts with a locale code; only another slug helps`,
    );
  });
});

describe("a multi type without an id", () => {
  it("names the type", async () => {
    const { instance } = await boot();
    expect(expectErr(await instance.translations.state("notes"), "VALIDATION").message).toBe(
      `content/default: "notes" is a multi type and needs an id`,
    );
  });
});

describe("a refused restore against the entry's own document", () => {
  const CODED = {
    types: {
      notes: {
        kind: "multi",
        fields: {
          slug: { type: "slug", required: true, unique: true },
          code: { type: "text", unique: true, localized: true },
        },
      },
    },
  };

  async function trashedTranslation() {
    const { instance } = await boot({ trashRetentionDays: 30, ...CODED });
    const own = expectOk(await instance.create("notes", { slug: "own", code: "A" }, { locale: "de" })).id;
    expectOk(await instance.update("notes", own, { code: "EN" }, { locale: "en" }));
    await run(["content.trashTranslation:notes"], { params: { id: own, locale: "en" } }, instance);
    expectOk(await instance.removeTranslation("notes", own, "en"));
    const entry = expectOk(await instance.trash!.selectAll("notes")).entries[0]!.id;
    return { instance, own, entry };
  }

  const restore = (instance: ContentDefault, entry: string, existingId: string) =>
    runPipeline(
      definePipeline({ name: "test", steps: ["test.check", "content.requireRestorable:notes"] }),
      { params: { entry } },
      {
        modules: [{ module, instance }],
        steps: {
          "test.check": async (ctx: Context) =>
            ok({ ...ctx, importCheck: { status: "conflict" as const, reason: "unique", existingId } }),
        },
        writes: { "test.check": ["importCheck"] },
      },
    );

  it("names the other holder of a translation's unique value", async () => {
    const { instance, own, entry } = await trashedTranslation();
    const holder = expectOk(await instance.create("notes", { slug: "other", code: "B" }, { locale: "de" })).id;
    expectOk(await instance.update("notes", holder, { code: "EN" }, { locale: "en" }));
    const res = await restore(instance, entry, own);
    expect([res.error, res.details]).toEqual([
      `notes/${own} cannot be restored: ${holder} holds a value that must be unique`,
      { reason: "unique", existingId: holder },
    ]);
  });

  it("names nobody when the holder has vanished", async () => {
    const { instance, own, entry } = await trashedTranslation();
    const res = await restore(instance, entry, own);
    expect([res.error, res.details]).toEqual([
      `notes/${own} cannot be restored: another entry holds a value that must be unique`,
      { reason: "unique" },
    ]);
  });

  it("answers exists for a document that is back, whatever else clashes", async () => {
    const { instance } = await boot();
    const id = await seed(instance);
    await run(["content.trash:notes"], { params: { id } }, instance);
    const entry = expectOk(await instance.trash!.selectAll("notes")).entries[0]!.id;
    const res = await restore(instance, entry, id);
    expect([res.error, res.details]).toEqual([
      `notes/${id} cannot be restored: it exists again`,
      { reason: "exists", existingId: id },
    ]);
  });
});
