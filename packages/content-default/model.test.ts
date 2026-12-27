import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, KestrelBootError } from "@michaelthielemann/kestrel";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import {
  PERSISTENCE,
  type CollectionOptions,
  type Document,
  type Persistence,
  type Schema,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContentDefault, validateModel } from "./impl.ts";
import { MODEL_COLLECTION, type Acknowledgements } from "./model.ts";
import module, { configSchema } from "./module.ts";

type Fields = ContentModel["types"][string]["fields"];

const types = (fields: Fields, extra: Partial<ContentModel> = {}, name = "article"): ContentModel => ({
  ...extra,
  types: { [name]: { kind: "multi", fields } },
});
const start = async (db: Persistence, model: ContentModel, acknowledged: Partial<Acknowledgements> = {}) =>
  createContentDefault(model, db, Date.now, { acknowledged });
const checks = (content: { modelFindings: readonly { check: string }[] }) => content.modelFindings.map((f) => f.check);
const stored = async (db: Persistence, type = "article") =>
  expectOk(await db.findOne<Document>(MODEL_COLLECTION, { type }));

interface Ensured {
  name: string;
  schema: Schema;
  options?: CollectionOptions;
}

function recording(): { db: Persistence; ensured: Ensured[]; writes: () => number } {
  const inner = createFakePersistence();
  const ensured: Ensured[] = [];
  let writes = 0;
  const db: Persistence = {
    ...inner,
    ensureCollection: (name, schema, options) => {
      ensured.push({ name, schema, ...(options === undefined ? {} : { options }) });
      return inner.ensureCollection(name, schema, options);
    },
    createOne: (...args) => {
      if (args[0] === MODEL_COLLECTION) writes += 1;
      return inner.createOne(...args);
    },
    updateOne: (...args) => {
      if (args[0] === MODEL_COLLECTION) writes += 1;
      return inner.updateOne(...args);
    },
    deleteOne: (...args) => {
      if (args[0] === MODEL_COLLECTION) writes += 1;
      return inner.deleteOne(...args);
    },
  };
  return { db, ensured, writes: () => writes };
}

describe("content/default: the stored content model", () => {
  it("takes the row another process recorded at the same time, and corrects one that says something else", async () => {
    for (const other of [types({ title: "text" }), types({ title: "text", old: "text" })]) {
      const db = createFakePersistence();
      let raced = false;
      const racing: Persistence = {
        ...db,
        createOne: async (...args) => {
          if (args[0] === MODEL_COLLECTION && !raced) {
            raced = true;
            await start(db, other);
          }
          return db.createOne(...args);
        },
      };
      await start(racing, types({ title: "text" }));
      expect(raced).toBe(true);
      expect(Object.keys((await stored(db))?.fields ?? {})).toEqual(["title"]);
    }
  });

  it("records every declared type on the first start and reports nothing", async () => {
    const db = createFakePersistence();
    const content = await start(
      db,
      types(
        { title: "text", views: { type: "number" }, body: { type: "richtext", localized: true } },
        { locales: ["de", "en"], defaultLocale: "de" },
      ),
    );
    expect(content.modelFindings).toEqual([]);
    expect(await stored(db)).toMatchObject({
      type: "article",
      format: 1,
      fields: {
        title: { type: "text", localized: false },
        views: { type: "number", localized: false },
        body: { type: "richtext", localized: true },
      },
      locales: ["de", "en"],
    });
  });

  it("writes nothing on a boot that changes nothing", async () => {
    const { db, writes } = recording();
    const model = types({ title: "text" });
    await start(db, model);
    const first = writes();
    expect(first).toBeGreaterThan(0);
    const content = await start(db, model);
    expect(content.modelFindings).toEqual([]);
    expect(writes()).toBe(first);
  });

  it("reports a field that is no longer declared on every boot and keeps it marked as removed", async () => {
    const db = createFakePersistence();
    await start(db, types({ title: "text", teaser: "text" }));
    const model = types({ title: "text" });
    for (let boot = 0; boot < 2; boot += 1) {
      const content = await start(db, model);
      expect(checks(content)).toEqual(["model-field-removed"]);
      expect(content.modelFindings[0]?.message).toContain("article.teaser");
    }
    expect(await stored(db)).toMatchObject({
      fields: { title: { type: "text" }, teaser: { type: "text", removed: true } },
    });
  });

  it("names the way over two releases as the fix of a removed and a renamed field", async () => {
    const db = createFakePersistence();
    await start(db, types({ title: "text", teaser: "text", gone: "number" }));
    const content = await start(db, types({ title: "text", summary: "text" }));
    expect(checks(content).sort()).toEqual(["model-field-removed", "model-field-renamed"]);
    for (const finding of content.modelFindings) {
      expect(finding.message).not.toMatch(/renames|dropped|migration/);
      expect(finding.hint).toMatch(/copy its values with a migration in this release/);
      expect(finding.hint).toMatch(/the next release/);
      expect(finding.hint).toContain("renames");
    }
    expect(content.modelFindings.find((f) => f.check === "model-field-removed")?.hint).toMatch(
      /once its values are no longer needed, list it under dropped/,
    );
    const renamed = content.modelFindings.find((f) => f.check === "model-field-renamed");
    expect(renamed?.message).toContain("teaser");
    expect(renamed?.message).toContain("summary");
  });

  it("silences a removed field once dropped names it and removes it from the row", async () => {
    const db = createFakePersistence();
    await start(db, types({ title: "text", teaser: "text" }));
    const content = await start(db, types({ title: "text" }), { dropped: { article: ["teaser"] } });
    expect(content.modelFindings).toEqual([]);
    expect(Object.keys((await stored(db))?.fields ?? {})).toEqual(["title"]);
  });

  it("clears the removed mark when a rollback declares the field again", async () => {
    const db = createFakePersistence();
    await start(db, types({ title: "text", teaser: "text" }));
    await start(db, types({ title: "text" }));
    const content = await start(db, types({ title: "text", teaser: "text" }));
    expect(content.modelFindings).toEqual([]);
    expect((await stored(db))?.fields).toMatchObject({ teaser: { type: "text", localized: false } });
    expect(JSON.stringify((await stored(db))?.fields)).not.toContain("removed");
  });

  it("reports a localized flag that changed until dropped names the field", async () => {
    const db = createFakePersistence();
    await start(db, types({ title: "text" }, { locales: ["de"], defaultLocale: "de" }));
    const model = types({ title: { type: "text", localized: true } }, { locales: ["de"], defaultLocale: "de" });
    expect(checks(await start(db, model))).toEqual(["model-localized-changed"]);
    expect(checks(await start(db, model))).toEqual(["model-localized-changed"]);
    expect(await start(db, model, { dropped: { article: ["title"] } })).toMatchObject({ modelFindings: [] });
    expect((await stored(db))?.fields).toMatchObject({ title: { localized: true } });
  });

  it("reports a stored locale that is no longer declared until droppedLocales names it", async () => {
    const db = createFakePersistence();
    await start(
      db,
      types({ title: { type: "text", localized: true } }, { locales: ["de", "en"], defaultLocale: "de" }),
    );
    const model = types({ title: { type: "text", localized: true } }, { locales: ["de"], defaultLocale: "de" });
    const content = await start(db, model);
    expect(checks(content)).toEqual(["model-locale-removed"]);
    expect(content.modelFindings[0]).toMatchObject({
      message:
        'content/default: the locale "en" is stored for "article" but no longer declared; its translations stay in the database and no step reads them',
      hint: "declare the locale again, or, once those translations are no longer needed, list it under droppedLocales",
    });
    expect(checks(await start(db, model))).toEqual(["model-locale-removed"]);
    expect((await start(db, model, { droppedLocales: ["en"] })).modelFindings).toEqual([]);
    expect((await stored(db))?.locales).toEqual(["de"]);
  });

  it("reports a stored type that is no longer declared until dropped gives it up", async () => {
    const db = createFakePersistence();
    await start(db, {
      types: {
        article: { kind: "multi", fields: { title: "text" } },
        note: { kind: "multi", fields: { text: "text" } },
      },
    });
    const model = types({ title: "text" });
    const content = await start(db, model);
    expect(checks(content)).toEqual(["model-type-removed"]);
    expect(content.modelFindings[0]).toMatchObject({
      message:
        'content/default: the content type "note" is stored but no longer declared; its documents stay in the database and no step reads them',
      hint: "declare the type again, or, once its documents are no longer needed, set dropped: { note: true }",
    });
    expect((await start(db, model, { dropped: { note: true } })).modelFindings).toEqual([]);
    expect(await stored(db, "note")).toBeNull();
  });

  it("skips a type whose row has a newer format and reports it", async () => {
    const db = createFakePersistence();
    await start(db, types({ title: "text" }));
    const row = await stored(db);
    expectOk(
      await db.updateOne(MODEL_COLLECTION, String(row?.id), {
        format: 2,
        fields: { other: { type: "text", localized: false } },
      }),
    );
    const content = await start(db, types({ title: "text" }));
    expect(checks(content)).toEqual(["model-format-unknown"]);
    expect(await stored(db)).toMatchObject({ format: 2, fields: { other: { type: "text" } } });
  });

  it("does not report a type again that has no stored row and starts silently on a database without rows", async () => {
    const db = createFakePersistence();
    expectOk(await db.ensureCollection("article", { title: "string", teaser: "string" }));
    const content = await start(db, types({ title: "text" }));
    expect(content.modelFindings).toEqual([]);
  });

  describe("renames", () => {
    const withTeaser = types({ title: "text", teaser: "text" });
    const withBoth = types({ title: "text", teaser: "text", summary: "text" });
    const renamedModel = types({ title: "text", summary: "text" });
    const renames = { renames: { article: { summary: "teaser" } } };

    it("accepts the rename once the new field holds the copied values", async () => {
      const db = createFakePersistence();
      await start(db, withTeaser);
      expectOk(await db.createOne("article", { id: "1", title: "a", teaser: "x" }));
      await start(db, withBoth);
      expectOk(await db.updateMany("article", {}, { summary: "x" }));
      const content = await start(db, renamedModel, renames);
      expect(content.modelFindings).toEqual([]);
      expect(Object.keys((await stored(db))?.fields ?? {}).sort()).toEqual(["summary", "title"]);
    });

    it("reports values that were not copied and keeps asking on the next boot", async () => {
      const db = createFakePersistence();
      await start(db, withTeaser);
      expectOk(await db.createOne("article", { id: "1", title: "a", teaser: "x" }));
      for (let boot = 0; boot < 2; boot += 1) {
        const content = await start(db, renamedModel, renames);
        expect(checks(content)).toEqual(["model-rename-uncopied"]);
        expect(content.modelFindings[0]?.message).toMatch(/no value of "teaser" was copied$/);
        expect(content.modelFindings[0]?.hint).toMatch(
          /^declare "teaser" again and copy its values into "summary" with a migration, then set renames in the next release/,
        );
      }
    });

    it("words every finding the same for the same condition however much data is stored", async () => {
      const messages = async (documents: number): Promise<string[]> => {
        const [first, second] = [createFakePersistence(), createFakePersistence()];
        for (const db of [first, second]) {
          await start(db, withTeaser);
          for (let i = 0; i < documents; i += 1)
            expectOk(await db.createOne("article", { id: String(i), title: "a", teaser: "x" }));
        }
        const uncopied = await start(first, renamedModel, renames);
        const removed = await start(second, types({ title: "text" }));
        return [...uncopied.modelFindings, ...removed.modelFindings].map((f) => `${f.message} ${f.hint}`);
      };
      const few = await messages(1);
      expect(few.length).toBe(2);
      expect(await messages(7)).toEqual(few);
    });

    it("reports it also when the old field was never filled and names dropped as the way out", async () => {
      const db = createFakePersistence();
      await start(db, withTeaser);
      expectOk(await db.createOne("article", { id: "1", title: "a" }));
      const content = await start(db, renamedModel, renames);
      expect(checks(content)).toEqual(["model-rename-uncopied"]);
      expect(content.modelFindings[0]?.hint).toMatch(/if "teaser" never held values, list it under dropped instead$/);
      expect((await start(db, renamedModel, { dropped: { article: ["teaser"] } })).modelFindings).toEqual([]);
    });

    it("stays silent for a type without documents", async () => {
      const db = createFakePersistence();
      await start(db, withTeaser);
      expect((await start(db, renamedModel, renames)).modelFindings).toEqual([]);
    });

    it("reports a successor whose storage type or localized flag differs", async () => {
      const db = createFakePersistence();
      await start(db, withTeaser);
      expectOk(await db.createOne("article", { id: "1", title: "a", teaser: "x" }));
      const content = await start(db, types({ title: "text", summary: "number" }), renames);
      expect(checks(content)).toContain("model-rename-mismatch");
    });

    it("renames a field only through the reported pair and does not report the renamed pair as removed", async () => {
      const db = createFakePersistence();
      await start(db, withTeaser);
      const content = await start(db, renamedModel);
      expect(checks(content)).toEqual(["model-field-renamed"]);
    });
  });

  describe("retired fields", () => {
    it("tells the provider which columns an acknowledged field occupied, localized and tracked columns included", async () => {
      const { db, ensured } = recording();
      const before = types(
        { title: { type: "text", localized: true }, gone: { type: "text", localized: true } },
        { locales: ["de", "en"], defaultLocale: "de" },
      );
      await start(db, before);
      ensured.length = 0;
      await start(
        db,
        types({ title: { type: "text", localized: true } }, { locales: ["de", "en"], defaultLocale: "de" }),
        { dropped: { article: ["gone"] } },
      );
      const retired = ensured.find((e) => e.name === "article")?.options?.retiredFields ?? [];
      expect(retired).toEqual(expect.arrayContaining(["gone", "gone__de", "gone__en"]));
      expect(retired.some((name) => name.startsWith("title"))).toBe(false);
    });

    it("retires the columns of a dropped locale, stamps included", async () => {
      const { db, ensured } = recording();
      const wide = types({ title: { type: "text", localized: true } }, { locales: ["de", "en"], defaultLocale: "de" });
      await start(db, wide);
      ensured.length = 0;
      await start(db, types({ title: { type: "text", localized: true } }, { locales: ["de"], defaultLocale: "de" }), {
        droppedLocales: ["en"],
      });
      const retired = ensured.find((e) => e.name === "article")?.options?.retiredFields ?? [];
      expect(retired).toContain("title__en");
      expect(retired.some((name) => name.includes("en") && name !== "title__en")).toBe(true);
      expect(retired.some((name) => name.endsWith("__de"))).toBe(false);
    });

    it("passes none for a type without acknowledgements", async () => {
      const { db, ensured } = recording();
      await start(db, types({ title: "text" }));
      expect(ensured.find((e) => e.name === "article")?.options?.retiredFields ?? []).toEqual([]);
    });
  });

  describe("a storage type that changes while values are stored", () => {
    it("refuses text to json with values and names type, field and the two-release path", async () => {
      const db = createFakePersistence();
      await start(db, types({ meta: "text" }));
      expectOk(await db.createOne("article", { id: "1", meta: "plain" }));
      const failure = await start(db, types({ meta: "json" })).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(KestrelBootError);
      expect(failure instanceof Error ? failure.message : "").toMatch(/article\.meta.*json.*two releases/s);
      expect(await stored(db)).toMatchObject({ fields: { meta: { type: "text" } } });
    });

    it("refuses number to boolean with values", async () => {
      const db = createFakePersistence();
      await start(db, types({ flag: "number" }));
      expectOk(await db.createOne("article", { id: "1", flag: 1 }));
      await expect(start(db, types({ flag: "boolean" }))).rejects.toBeInstanceOf(KestrelBootError);
    });

    it("boots when no value is stored and records the new type", async () => {
      const db = createFakePersistence();
      await start(db, types({ meta: "text" }));
      expectOk(await db.createOne("article", { id: "1", meta: null }));
      await start(db, types({ meta: "json" }));
      expect(await stored(db)).toMatchObject({ fields: { meta: { type: "json" } } });
    });
  });

  describe("configuration", () => {
    const base = { types: { article: { kind: "multi", fields: { title: "text", summary: "text" } } } };
    const issues = (extra: Record<string, unknown>) => {
      const parsed = configSchema.safeParse({ ...base, ...extra });
      return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
    };

    it("accepts the acknowledgements", () => {
      expect(
        issues({
          renames: { article: { summary: "teaser" } },
          dropped: { article: ["old"], gone: true },
          droppedLocales: ["fr"],
        }),
      ).toEqual([]);
    });

    it("refuses a rename of an undeclared type, an undeclared new field and a still declared old field", () => {
      expect(issues({ renames: { nope: { summary: "teaser" } } }).join()).toContain("nope");
      expect(issues({ renames: { article: { missing: "teaser" } } }).join()).toContain("missing");
      expect(issues({ renames: { article: { summary: "title" } } }).join()).toContain("title");
    });

    it("refuses an old field named twice or also dropped", () => {
      expect(issues({ renames: { article: { summary: "teaser", title: "teaser" } } }).join()).toContain("teaser");
      expect(
        issues({ renames: { article: { summary: "teaser" } }, dropped: { article: ["teaser"] } }).join(),
      ).toContain("teaser");
    });

    it("refuses to drop a declared type and a locale that is still declared", () => {
      expect(issues({ dropped: { article: true } }).join()).toContain("article");
      expect(issues({ locales: ["de"], defaultLocale: "de", droppedLocales: ["de"] }).join()).toContain("de");
    });

    it("lets dropped name a declared field", () => {
      expect(issues({ dropped: { article: ["title"] } })).toEqual([]);
    });
  });

  it("reserves the collection name for the stored model", () => {
    expect(() => validateModel(types({ title: "text" }, {}, MODEL_COLLECTION))).toThrow(
      /reserved for the stored content model/,
    );
  });

  it("reaches kestrel.warnings with the stable check name and stopsDeploy", async () => {
    const db = createFakePersistence();
    const persistence = defineModule({
      name: "persistence/shared",
      provides: [PERSISTENCE],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return db;
      },
    });
    await start(db, types({ title: "text", teaser: "text" }));
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "./persistence.ts" },
          {
            use: "@michaelthielemann/kestrel-content-default",
            config: { types: { article: { kind: "multi", fields: { title: "text" } } } },
          },
        ],
        triggers: [],
      },
      modules: {
        "./persistence.ts": persistence,
        "@michaelthielemann/kestrel-content-default": boundaryCast<typeof module>(module, "host"),
      },
      pipelines: [],
      logger: silentLogger,
    });
    expect(kestrel.warnings).toEqual([
      expect.objectContaining({
        code: "module-warning",
        module: "content/default",
        check: "model-field-removed",
        stopsDeploy: true,
      }),
    ]);
    await kestrel.stop();
  });
});
