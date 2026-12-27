import { describe, expect, it } from "vitest";
import { COMPLETENESS, type Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { ContentDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const title = { type: "text", required: true, localized: true };
const owner = { type: "text", required: true };
const slug = { type: "slug", unique: true };
const status = { type: "enum", options: ["draft", "published"], required: true, localized: true };
const EARLIER = { notes: { kind: "multi", fields: { title: { ...title, required: false }, slug, status } } };
const NOTES = { notes: { kind: "multi", fields: { title, owner, slug, status } } };
const GATED = {
  notes: { kind: "multi", fields: { title, slug, status }, completeWhen: { field: "status", equals: "published" } },
};

async function boot(
  db: Persistence,
  types: Record<string, unknown> = NOTES,
  extra: Record<string, unknown> = {},
  completeness?: Completeness,
): Promise<ContentDefault> {
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(db, "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      contract.name === PERSISTENCE.name
        ? boundaryCast<T>(db, "host")
        : contract.name === COMPLETENESS.name && completeness !== undefined
          ? boundaryCast<T>(completeness, "host")
          : undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  return boundaryCast<ContentDefault>(
    await module.setup(
      configSchema.parse({ locales: ["de", "en"], defaultLocale: "de", trashRetentionDays: 30, types, ...extra }),
      deps,
    ),
    "host",
  );
}

const run = (content: ContentDefault, steps: string[], input: Record<string, unknown>) =>
  runPipeline(definePipeline({ name: "test", steps }), input, { modules: [{ module, instance: content }] });

async function rowOf(db: Persistence, id: string): Promise<Record<string, unknown> | null> {
  const row = expectOk(await db.findOne("notes", { id }));
  return row === null
    ? null
    : Object.fromEntries(Object.entries(row).filter(([key]) => key !== "createdAt" && key !== "updatedAt"));
}

async function remove(content: ContentDefault, id: string): Promise<void> {
  expect((await run(content, ["content.trash:notes", "content.remove:notes"], { params: { id } })).status).toBe(200);
}

const entries = async (content: ContentDefault) => expectOk(await content.trash!.selectAll("notes")).entries;

async function restore(
  content: ContentDefault,
  kind: "document" | "translation",
  judge: string[] = [],
  query: Record<string, string> = {},
) {
  const entry = (await entries(content)).find((ref) => ref.kind === kind)?.id ?? "";
  const write = kind === "document" ? "content.createWithId:notes?origin=trash" : "content.update:notes?origin=trash";
  return run(
    content,
    [
      `content.loadTrash:notes?kind=${kind}`,
      "content.planImport:notes",
      "content.requireRestorable:notes",
      ...judge,
      write,
      "content.dropTrash:notes",
    ],
    { params: { entry }, query },
  );
}

const JUDGE = ["content.complete:notes?status=published&initial=draft&origin=trash"];

describe("restoring from the trash a text with a character no store gives back", () => {
  it("brings the entry back without it, however long the paths of the value are together", async () => {
    const db = createFakePersistence();
    const content = await boot(db, { notes: { kind: "multi", fields: { slug, blocks: { type: "json" } } } });
    const id = "0b8f9f0e-3c55-4d7e-9a53-1f2f7d1f6a10";
    const long = { ["k".repeat(9000)]: Array.from({ length: 1000 }, () => "x") };
    expectOk(await db.createOne("notes", { id, slug: "old", blocks: { ...long, text: "x\u0000" } }));
    await remove(content, id);
    const restored = await restore(content, "document");
    expect(restored).toMatchObject({
      status: 200,
      result: { _corrected: { corrections: [{ path: "/blocks/text", written: "x" }], total: 1 } },
    });
    expect((await rowOf(db, id))?.blocks).toEqual({ ...long, text: "x" });
  });
});

describe("restoring from the trash a slug above the greatest length", () => {
  it("refuses the entry and keeps it in the trash", async () => {
    const db = createFakePersistence();
    const content = await boot(db);
    expectOk(
      await db.createOne("notes", {
        id: "long",
        slug: "a".repeat(256),
        owner: "o",
        title__de: "t",
        status__de: "draft",
      }),
    );
    await remove(content, "long");
    const res = await restore(content, "document");
    expect(res.status).toBe(400);
    expect(await entries(content)).toHaveLength(1);
    expect(await rowOf(db, "long")).toBeNull();
  });
});

describe("restoring from the trash a json field with many lists and objects inside each other", () => {
  const TYPES = { notes: { kind: "multi", fields: { title, slug, status, body: { type: "json" } } } };
  const idOf = (levels: number): string => `0a0a0a0a-0000-4000-8000-000000000${levels}`;
  const lists = (levels: number): unknown => JSON.parse(`${"[".repeat(levels)}${"]".repeat(levels)}`);

  it("brings back 512 of them, and refuses 513 with the entry left in the trash", async () => {
    const db = createFakePersistence();
    const content = await boot(db, TYPES);
    for (const levels of [512, 513]) {
      const id = idOf(levels);
      expectOk(await db.createOne("notes", { id, title__de: "t", status__de: "draft", body: lists(levels) }));
      await remove(content, id);
      const res = await restore(content, "document");
      expect([levels, res.status, res.details]).toEqual(
        levels === 512 ? [512, 200, undefined] : [513, 400, { reason: "value-too-deep", field: "body", limit: 512 }],
      );
    }
    expect(await rowOf(db, idOf(512))).toMatchObject({ body: lists(512) });
    expect(await rowOf(db, idOf(513))).toBeNull();
    expect(await entries(content)).toHaveLength(1);
  });
});

describe("restoring a translation over one that holds parts the site no longer declares", () => {
  it("asks like a save, leaves the entry in the trash until somebody agrees, and says how many parts went", async () => {
    const db = createFakePersistence();
    const completeness = createFakeCompleteness({
      "notes.body": { entries: { kinds: { text: { known: ["type", "text"] } } } },
    });
    const content = await boot(
      db,
      { notes: { kind: "multi", fields: { title, status, body: { type: "json", localized: true } } } },
      {},
      completeness,
    );
    const { id } = expectOk(await content.create("notes", { title: "Erste", status: "draft" }, { locale: "de" }));
    const english = (body: unknown[]) =>
      content.update("notes", id, { title: "First", status: "draft", body }, { locale: "en" });
    expectOk(await english([{ type: "text", text: "Old" }]));
    expect(
      (
        await run(content, ["content.trashTranslation:notes", "content.removeTranslation:notes"], {
          params: { id, locale: "en" },
        })
      ).status,
    ).toBe(200);
    expectOk(await english([{ type: "teaser" }, { type: "text", text: "New", hidden: true }]));
    const before = await rowOf(db, id);
    const refused = await restore(content, "translation");
    expect(refused).toMatchObject({
      status: 409,
      details: {
        reason: "undeclared",
        places: [{ path: "/body/0" }, { path: "/body/1/hidden" }],
        total: 2,
        unhidden: 1,
      },
    });
    expect(await rowOf(db, id)).toEqual(before);
    expect(await entries(content)).toHaveLength(1);
    const agreed = await restore(content, "translation", [], { dropUndeclared: "2" });
    expect([agreed.status, agreed.error]).toEqual([200, undefined]);
    expect(await rowOf(db, id)).toMatchObject({ body__en: [{ type: "text", text: "Old" }] });
    expect(await entries(content)).toEqual([]);
  });
});

describe("restoring from the trash what lacks a required value", () => {
  it.each([
    ["null in a localized required field", { title: null }, {}],
    ["null in a required field without languages", { owner: null }, { rejectNullRequired: false }],
    [
      "null in both, in a language that is live",
      { title: null, owner: null, status: "published" },
      { rejectNullRequired: false },
    ],
  ])("brings a document with %s back equal to the deleted one", async (_, cleared, config) => {
    const db = createFakePersistence();
    const content = await boot(db, NOTES, config);
    const { id } = expectOk(
      await content.create("notes", { title: "Erste", owner: "Ada", slug: "first", status: "draft" }, { locale: "de" }),
    );
    expectOk(await content.update("notes", id, { title: "First", status: "published" }, { locale: "en" }));
    expectOk(await content.update("notes", id, cleared, { locale: "de" }));
    const before = await rowOf(db, id);
    await remove(content, id);
    const strict = await boot(db);
    const document = await restore(strict, "document");
    expect(document.status, document.error).toBe(200);
    const translation = await restore(strict, "translation");
    expect(translation.status, translation.error).toBe(200);
    expect(await rowOf(db, id)).toEqual(before);
    expect(await entries(strict)).toEqual([]);
  });

  it("brings a document back whose model got a required field after the delete", async () => {
    const db = createFakePersistence();
    const earlier = await boot(db, EARLIER);
    const { id } = expectOk(await earlier.create("notes", { slug: "first", status: "published" }, { locale: "de" }));
    const before = await rowOf(db, id);
    await remove(earlier, id);
    const content = await boot(db);
    const back = await restore(content, "document");
    expect(back.status, back.error).toBe(200);
    expect(await rowOf(db, id)).toEqual({ ...before, owner: null });
  });

  describe("of a type whose completeWhen came after the delete", () => {
    async function trashed() {
      const db = createFakePersistence();
      const earlier = await boot(db, EARLIER);
      const { id } = expectOk(await earlier.create("notes", { slug: "first", status: "published" }, { locale: "de" }));
      expectOk(await earlier.update("notes", id, { status: "published" }, { locale: "en" }));
      const before = await rowOf(db, id);
      await remove(earlier, id);
      return { db, id, before, content: await boot(db, GATED) };
    }

    it("brings a live document and its translation back as they were", async () => {
      const { db, id, before, content } = await trashed();
      const document = await restore(content, "document");
      expect(document.status, document.error).toBe(200);
      const translation = await restore(content, "translation");
      expect(translation.status, translation.error).toBe(200);
      expect(await rowOf(db, id)).toEqual(before);
    });

    it("brings them back in the initial state with the gaps named, where the pipeline judges them", async () => {
      const { content } = await trashed();
      const document = await restore(content, "document", JUDGE);
      expect(document.result).toMatchObject({
        status: "draft",
        title: null,
        _incomplete: { locale: "de", gaps: [{ paths: ["/title"] }], total: 1 },
      });
      const translation = await restore(content, "translation", JUDGE);
      expect(translation.result).toMatchObject({
        status: "draft",
        title: null,
        _incomplete: { locale: "en", total: 1 },
      });
    });
  });

  it("brings back a choice the model no longer offers and names it", async () => {
    const db = createFakePersistence();
    const earlier = await boot(db);
    const { id } = expectOk(
      await earlier.create(
        "notes",
        { title: "Erste", owner: "Ada", slug: "first", status: "published" },
        { locale: "de" },
      ),
    );
    await remove(earlier, id);
    const content = await boot(db, {
      notes: { kind: "multi", fields: { title, owner, slug, status: { ...status, options: ["draft", "live"] } } },
    });
    const back = await restore(content, "document");
    expect(back.result).toMatchObject({
      status: "published",
      _unoffered: { locale: "de", gaps: [{ locale: "de", paths: ["/status"], total: 1 }], total: 1 },
    });
    expect((await content.update("notes", id, { status: "published" }, { locale: "de" })).ok).toBe(false);
  });

  it("writes the document and the language the entry names, not the ones of the request", async () => {
    const db = createFakePersistence();
    const content = await boot(db);
    const create = async (name: string) =>
      expectOk(
        await content.create("notes", { title: name, owner: "Ada", slug: name, status: "draft" }, { locale: "de" }),
      ).id;
    const deleted = await create("deleted");
    const other = await create("other");
    expectOk(await content.update("notes", deleted, { title: "First" }, { locale: "en" }));
    await remove(content, deleted);
    const input = (kind: string, refs: { id: string; kind: string }[]) => ({
      params: { id: other, entry: refs.find((ref) => ref.kind === kind)?.id ?? "" },
      body: { title: "Neu", owner: "Ada", locale: "de" },
    });
    const refs = await entries(content);
    const document = await run(content, ["content.createWithId:notes?origin=trash"], input("document", refs));
    expect(document.result).toMatchObject({ id: deleted, title: "Neu" });
    const translation = await run(content, ["content.update:notes?origin=trash"], input("translation", refs));
    expect(translation.result).toMatchObject({ id: deleted, title: "Neu" });
    expect(await rowOf(db, deleted)).toMatchObject({ title__en: "Neu" });
    expect(await rowOf(db, other)).toMatchObject({ slug: "other", title__de: "other" });
  });

  it("refuses an entry of the other kind, one that is gone and a request without one", async () => {
    const content = await boot(createFakePersistence());
    const { id } = expectOk(
      await content.create("notes", { title: "Erste", owner: "Ada", status: "draft" }, { locale: "de" }),
    );
    await remove(content, id);
    const entry = (await entries(content))[0]?.id ?? "";
    const body = { title: "Erste" };
    expect((await run(content, ["content.update:notes?origin=trash"], { params: { entry }, body })).status).toBe(404);
    expect(
      (await run(content, ["content.createWithId:notes?origin=trash"], { params: { entry: "gone" }, body })).status,
    ).toBe(404);
    expect((await run(content, ["content.createWithId:notes?origin=trash"], { params: { id }, body })).status).toBe(
      400,
    );
  });

  it("fails the boot without a trash and for another argument", async () => {
    const content = await boot(createFakePersistence(), NOTES, { trashRetentionDays: undefined });
    const attempt = (step: string) => async () => run(content, [step], { params: { entry: "e" }, body: {} });
    await expect(attempt("content.createWithId:notes?origin=trash")).rejects.toThrow(/the module has no trash/);
    await expect(attempt("content.update:notes?origin=trash")).rejects.toThrow(/the module has no trash/);
    await expect(attempt("content.update:notes?origin=new")).rejects.toThrow(
      /after the type it takes expectedUpdatedAt=required/,
    );
    await expect(attempt("content.set:notes?origin=trash")).rejects.toThrow(
      /after the type it takes expectedUpdatedAt=required/,
    );
  });
});
