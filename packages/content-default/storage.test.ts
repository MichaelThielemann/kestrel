import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import {
  runShapeMigrations,
  STORAGE_VERSIONS,
  storageVersionOf,
} from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import type { Filter, FindManyOptions, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { ConditionFields } from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createContentDefault, translatedLocales } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { TRASH_COLLECTION } from "./trash.ts";
import { emptyTextsOf } from "./emptyTexts.ts";
import { createSettling, EMPTY_TEXTS, MODULE, storage, STORAGE_VERSION, type Settling } from "./storage.ts";

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: { type: "text", localized: true, required: true },
        teaser: { type: "text", localized: true },
        note: "richtext",
        slug: { type: "slug" },
        body: { type: "json", localized: true },
        extra: "json",
      },
    },
    banners: { kind: "multi", fields: { line: { type: "text", localized: true }, internal: "text" } },
  },
};
const completeness = createFakeCompleteness({ "pages.body": { entries: { texts: ["heading"] } } });
const OLD_PAGE = {
  title__de: "",
  title__en: "",
  teaser__de: "",
  teaser__en: "",
  note: "",
  slug: "a",
  body__de: [{ heading: "", id: "" }],
  body__en: [{ heading: "" }],
  extra: { text: "" },
  createdAt: 1,
  updatedAt: 2,
};

async function databaseWith(pages: number): Promise<{ db: Persistence; ids: string[] }> {
  const db = createFakePersistence();
  await createContentDefault(MODEL, db);
  const rows = expectOk(
    await db.createMany(
      "pages",
      Array.from({ length: pages }, () => OLD_PAGE),
    ),
  );
  expectOk(await db.createOne("banners", { line__de: "", line__en: "", internal: "", createdAt: 1, updatedAt: 2 }));
  return { db, ids: rows.map(({ id }) => id) };
}

interface Start {
  model?: ContentModel;
  provider?: typeof completeness | undefined;
  conditions?: ConditionFields;
  logger?: typeof silentLogger;
}

async function begun(
  db: Persistence,
  { model = MODEL, provider = completeness, conditions = new Map(), logger = silentLogger }: Start = {},
): Promise<Settling> {
  const emptyTexts = emptyTextsOf(model, provider, true);
  const settling = await createSettling({ model, db, completeness: provider, emptyTexts, logger });
  settling.begin(conditions);
  return settling;
}

async function settled(db: Persistence, start?: Start): Promise<Settling["findings"]> {
  const settling = await begun(db, start);
  await settling.idle();
  await settling.end();
  return settling.findings;
}

const reading = (type: string, field: string, place = "a condition"): ConditionFields =>
  new Map([[type, new Map([[field, [{ place, fix: "say it differently" }]]])]]);

const rowsOf = async (db: Persistence, type: string) =>
  expectOk(await db.findMany(type, {}, { sort: { id: "asc" } })).items;

describe("the empty texts of a stored database", () => {
  it("become null but for the ones that mean something else, and nothing else of the entry changes", async () => {
    const { db, ids } = await databaseWith(1);
    await settled(db);
    expect(await rowsOf(db, "pages")).toEqual([
      expect.objectContaining({
        ...OLD_PAGE,
        id: ids[0],
        title__de: null,
        _changed__de: 0,
        teaser__de: null,
        note: null,
        body__de: [{ heading: null, id: "" }],
        body__en: [{ heading: null }],
      }),
    ]);
    expect(await rowsOf(db, "banners")).toEqual([
      expect.objectContaining({ line__de: null, _changed__de: 0, line__en: "", internal: null, updatedAt: 2 }),
    ]);
  });

  it("leave every entry in the languages it had, also in a type without a required localized field", async () => {
    const { db } = await databaseWith(1);
    const languages = async () => [
      ...(await rowsOf(db, "pages")).map((row) => translatedLocales(MODEL.types.pages!, row, ["de", "en"])),
      ...(await rowsOf(db, "banners")).map((row) => translatedLocales(MODEL.types.banners!, row, ["de", "en"])),
    ];
    const before = await languages();
    expect(before).toEqual([
      { de: true, en: true },
      { de: true, en: true },
    ]);
    await settled(db);
    expect(await languages()).toEqual(before);
  });

  it("stay in an entry of the trash until it comes back", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(MODEL, db, () => 1, { completeness, trashRetentionDays: 30 });
    const page = expectOk(await db.createOne("pages", OLD_PAGE));
    expectOk(await content.trash!.trash("pages", page.id, { id: "", name: "" }));
    const before = await rowsOf(db, TRASH_COLLECTION);
    expect(JSON.stringify(before)).toContain('"note":""');
    await settled(db);
    expect(await rowsOf(db, TRASH_COLLECTION)).toEqual(before);
  });

  it("stay inside JSON fields without a provider that knows them", async () => {
    const { db } = await databaseWith(1);
    await settled(db, { provider: createFakeCompleteness({}) });
    expect(await rowsOf(db, "pages")).toEqual([
      expect.objectContaining({ teaser__de: null, body__de: OLD_PAGE.body__de }),
    ]);
  });

  it("are converted over more entries than one read answers, and logged in one line", async () => {
    const { db } = await databaseWith(450);
    const lines: string[] = [];
    await settled(db, { logger: { ...silentLogger, info: (line) => void lines.push(line) } });
    expect(
      (await rowsOf(db, "pages")).filter(
        (row) =>
          row.teaser__de !== null ||
          row.note !== null ||
          JSON.stringify([row.body__de, row.body__en]).includes('"heading":""'),
      ),
    ).toEqual([]);
    expect(lines).toEqual([
      "content/default: empty texts are stored as null now: 1352 in text fields, and those inside the JSON fields of 450 entries",
    ]);

    await settled(db, { logger: { ...silentLogger, info: (line) => void lines.push(line) } });
    expect(lines).toHaveLength(1);
  });

  it("are counted without a write by a plan", async () => {
    const { db } = await databaseWith(3);
    const before = await rowsOf(db, "pages");
    const report = expectOk(
      await runShapeMigrations({
        storages: [storage({ model: MODEL, completeness, emptyTexts: emptyTextsOf(MODEL, completeness) })],
        db,
        apply: false,
        blobWrites: false,
      }),
    );
    expect(report.modules[0]?.migrations[0]?.plan).toEqual({ counts: { texts: 11, entriesWithJson: 3 }, notes: [] });
    expect(await rowsOf(db, "pages")).toEqual(before);
  });
});

describe("a conversion beside the server", () => {
  const converted = (row: Record<string, unknown>): boolean => row.note === null && row.teaser__de === null;

  it("goes on at the next start after it was cut off, and says why it stopped", async () => {
    const { db } = await databaseWith(5);
    let left = 2;
    const failing: Persistence = {
      ...db,
      updateMany: async (collection, filter, patch) => {
        left -= 1;
        return left < 0 ? err(failure("TRANSIENT", "the disk is full")) : db.updateMany(collection, filter, patch);
      },
    };
    const lines: unknown[] = [];
    await settled(failing, { logger: { ...silentLogger, error: (line, data) => void lines.push([line, data]) } });
    expect(lines).toEqual([
      [
        "content/default: the empty texts of the stored content could not all be stored as null; reads answer null for them already, and the next attempt goes on where this one stopped",
        expect.objectContaining({ retryInMs: 5000 }),
      ],
    ]);
    expect(JSON.stringify(lines)).toContain("the disk is full");
    expect((await rowsOf(db, "pages")).filter(converted)).toHaveLength(2);
    expect(expectOk(await storageVersionOf(db, MODULE))).toBeNull();

    await settled(db);
    expect((await rowsOf(db, "pages")).filter(converted)).toHaveLength(5);
    expect(expectOk(await storageVersionOf(db, MODULE))?.migrations).toEqual([EMPTY_TEXTS]);
  });

  it.each([1, 0])("does not begin when a later check of the same start fails, with %i entries", async (entries) => {
    const { db } = await databaseWith(entries);
    const before = await rowsOf(db, "pages");
    const settling = await begun(db);
    await settling.end();
    expect(await rowsOf(db, "pages")).toEqual(before);
    expect(expectOk(await storageVersionOf(db, MODULE))).toBeNull();
  });

  it("refuses the start before it on content a newer release stored", async () => {
    const { db } = await databaseWith(1);
    await settled(db);
    expectOk(await db.updateMany(STORAGE_VERSIONS, { module: MODULE }, { version: "99.0.0" }));
    await expect(begun(db)).rejects.toThrow(
      `the stored data has storage version 99.0.0, newer than ${STORAGE_VERSION} of this release`,
    );
  });

  it("lets a save win that another process stores between the read and the write", async () => {
    const { db, ids } = await databaseWith(1);
    let saves = 0;
    const shared: Persistence = {
      ...db,
      updateMany: async (collection, filter, patch) => {
        if (collection === "pages" && saves++ === 0)
          expectOk(
            await db.updateOne("pages", ids[0] ?? "", {
              note: "<p>saved</p>",
              teaser__de: "",
              body__de: [{ heading: "saved" }],
              updatedAt: 3,
            }),
          );
        return db.updateMany(collection, filter, patch);
      },
    };
    await settled(shared);
    expect(await rowsOf(db, "pages")).toEqual([
      expect.objectContaining({
        note: "<p>saved</p>",
        teaser__de: null,
        body__de: [{ heading: "saved" }],
        body__en: [{ heading: null }],
        updatedAt: 3,
      }),
    ]);
  });

  it("leaves an entry deleted that is removed between the read and the write", async () => {
    const { db, ids } = await databaseWith(2);
    let removed = false;
    const shared: Persistence = {
      ...db,
      updateMany: async (collection, filter, patch) => {
        if (collection === "pages" && !removed) {
          removed = true;
          expectOk(await db.deleteOne("pages", String(filter.id)));
        }
        return db.updateMany(collection, filter, patch);
      },
    };
    await settled(shared);
    const rows = await rowsOf(db, "pages");
    expect([rows.length, ids.length, rows.every(converted)]).toEqual([1, 2, true]);
  });

  it("holds a few megabytes at a time, however large the entries are", async () => {
    const file = join(tempDir("kestrel-content-large-"), "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await createContentDefault(MODEL, db);
    const large = [{ heading: "", text: "x".repeat(400_000) }];
    for (let n = 0; n < 60; n++)
      expectOk(await db.createOne("pages", { ...OLD_PAGE, slug: `p${n}`, body__de: large, body__en: large }));
    let most = 0;
    const watched: Persistence = {
      ...db,
      findMany: boundaryCast<Persistence["findMany"]>(
        async (collection: string, filter: Filter, options?: FindManyOptions) => {
          const page = await db.findMany(collection, filter, options);
          if (page.ok) most = Math.max(most, Buffer.byteLength(JSON.stringify(page.value.items)));
          return page;
        },
        "host",
      ),
    };
    await settled(watched);
    expect(expectOk(await db.count("pages", { note: null }))).toBe(60);
    expect(most).toBeGreaterThan(1_000_000);
    expect(most).toBeLessThan(20_000_000);
    db.close();
  });
});

describe("a start after the texts that stay have changed", () => {
  const warnings = (): { logger: typeof silentLogger; warned: unknown[]; lines: string[] } => {
    const warned: unknown[] = [];
    const lines: string[] = [];
    return {
      warned,
      lines,
      logger: {
        ...silentLogger,
        info: (line) => void lines.push(line),
        warn: (message, data) => void warned.push({ message, ...data }),
      },
    };
  };
  const withModel = async (db: Persistence, change: (model: ContentModel) => void): Promise<ContentModel> => {
    const model = structuredClone(MODEL);
    change(model);
    await createContentDefault(model, db);
    return model;
  };

  it("converts the texts a condition held back and no longer does, once, and goes on where it was cut off", async () => {
    const { db } = await databaseWith(3);
    const { logger, warned, lines } = warnings();
    await settled(db, { conditions: reading("pages", "note") });
    expect((await rowsOf(db, "pages")).map(({ note, teaser__de }) => [note, teaser__de])).toEqual([
      ["", null],
      ["", null],
      ["", null],
    ]);

    let left = 1;
    const failing: Persistence = {
      ...db,
      updateMany: async (...write) =>
        left-- > 0 ? db.updateMany(...write) : err(failure("TRANSIENT", "the disk is full")),
    };
    await settled(failing);
    expect((await rowsOf(db, "pages")).filter(({ note }) => note === null)).toHaveLength(1);
    await settled(db, { logger });
    expect((await rowsOf(db, "pages")).map(({ note, title__de, updatedAt }) => [note, title__de, updatedAt])).toEqual([
      [null, null, 2],
      [null, null, 2],
      [null, null, 2],
    ]);
    expect([warned, lines]).toEqual([
      [],
      [
        "content/default: empty texts are stored as null now: 2 in text fields, and those inside the JSON fields of 0 entries",
      ],
    ]);

    const read: string[] = [];
    await settled({
      ...db,
      findMany: boundaryCast<Persistence["findMany"]>(
        (type: string, filter: Filter, options?: FindManyOptions) => (
          read.push(type),
          db.findMany(type, filter, options)
        ),
        "host",
      ),
    });
    expect(read).not.toContain("pages");
  });

  it("warns once with cause and fix when a new condition reads texts that are null already, and leaves them", async () => {
    const { db } = await databaseWith(2);
    await settled(db);
    const before = await rowsOf(db, "pages");
    const { logger, warned } = warnings();
    const conditions = reading("pages", "note", 'liveWhen.pages.note of site/default: {"ne":"a"}');
    await settled(db, { conditions, logger });
    await settled(db, { conditions, logger });
    expect(warned).toEqual([
      {
        message:
          'content/default: "pages.note" holds null where a text was emptied or never entered, and a condition added since then answers null differently from "": liveWhen.pages.note of site/default: {"ne":"a"}',
        hint: '2 entries hold null there, those without a text ever entered included: say it differently; otherwise save the emptied texts again, since an empty one is stored as "" from now on',
        check: "empty-text-condition-added",
        type: "pages",
        field: "note",
        entries: 2,
      },
    ]);
    expect(await rowsOf(db, "pages")).toEqual(before);
  });

  it("says nothing about a new condition on a field no entry holds null in", async () => {
    const { db } = await databaseWith(0);
    expectOk(await db.createOne("pages", { ...OLD_PAGE, note: "<p>a</p>" }));
    await settled(db);
    const { logger, warned } = warnings();
    await settled(db, { conditions: reading("pages", "note"), logger });
    expect(warned).toEqual([]);
  });

  it("leaves the texts of the language that became the default one, and finds the one that no longer is until a start went through", async () => {
    const { db, ids } = await databaseWith(1);
    await settled(db);
    const model = await withModel(db, (changed) => (changed.defaultLocale = "en"));
    const { logger, warned } = warnings();
    const findingOf = (field: string) => ({
      message: `content/default: "${field}" in the language "de" holds null where a text was emptied or never entered while "de" was the default language; since "en" is, null there shows the text of "en" with a fallback`,
      hint: '1 entry holds null there, those without a text ever entered included: set defaultLocale to "de" again, which changes no stored text, or save the emptied texts again, since an empty one is stored as "" from now on',
      check: "empty-text-default-language-changed",
      stopsDeploy: true,
    });
    const found = ["pages.title", "pages.teaser", "banners.line"].map(findingOf);
    const checked = await createSettling({
      model,
      db,
      completeness,
      emptyTexts: emptyTextsOf(model, completeness, true),
      logger,
    });
    expect(checked.findings).toEqual(found);
    expectOk(await db.createOne("pages", { ...OLD_PAGE, teaser__de: null }));
    expect(await settled(db, { model, logger })).toEqual(
      found.map((finding) =>
        finding.message.includes("pages.teaser")
          ? { ...finding, hint: finding.hint.replace("1 entry holds", "2 entries hold") }
          : finding,
      ),
    );
    expect((await rowsOf(db, "pages")).find(({ id }) => id === ids[0])).toMatchObject({
      title__de: null,
      title__en: "",
      teaser__de: null,
      teaser__en: "",
    });
    expect(await settled(db, { model, logger })).toEqual([]);
    expect(warned).toEqual([]);
  });

  type Step = "de" | "en" | "without en" | "en read by a condition" | "de read by a condition";
  it.each<[Step, ...Step[]]>([
    ["de", "en", "de"],
    ["de", "en", "en", "de"],
    ["de", "en", "en read by a condition", "en", "de"],
    ["de read by a condition", "en", "de"],
    ["de read by a condition", "en read by a condition", "en", "de"],
    ["de", "without en", "en", "de"],
  ])("leave what a further language kept, with the default language %s, then %s, then %s", async (...steps) => {
    const { db } = await databaseWith(1);
    for (const step of steps) {
      const model = await withModel(db, (changed) => {
        changed.defaultLocale = step.startsWith("en") ? "en" : "de";
        if (step === "without en") changed.locales = ["de"];
      });
      await settled(db, { model, conditions: step.endsWith("condition") ? reading("pages", "teaser") : new Map() });
      const [row] = await rowsOf(db, "pages");
      expect({ ...row, ...expectOk(await db.readUndeclared("pages", String(row?.id))) }, step).toMatchObject({
        teaser__en: "",
        updatedAt: 2,
      });
    }
  });

  it("leave a field whose recorded form this release does not know", async () => {
    const { db } = await databaseWith(1);
    await settled(db, { conditions: reading("pages", "note") });
    expect(
      expectOk(await db.updateMany("content_model", { type: "pages" }, { emptyTexts: { note: "of a newer release" } })),
    ).toBe(1);
    await settled(db);
    expect((await rowsOf(db, "pages"))[0]).toMatchObject({ note: "", teaser__de: null });
  });

  it("find what was emptied while a language was the default one also after it was set back", async () => {
    const { db } = await databaseWith(1);
    await settled(db);
    const english = await withModel(db, (changed) => (changed.defaultLocale = "en"));
    await settled(db, { model: english });
    expectOk(await db.createOne("pages", { ...OLD_PAGE, teaser__en: null }));
    await createContentDefault(MODEL, db);
    expect(await settled(db)).toMatchObject([
      {
        message: expect.stringContaining('"pages.teaser" in the language "en" holds null') as unknown,
        hint: expect.stringMatching(/^1 entry holds null/) as unknown,
      },
    ]);
    expect((await rowsOf(db, "pages")).map(({ teaser__en }) => teaser__en).sort()).toEqual(["", null]);
  });

  it("find what was emptied in a former default language that was removed and is a further one now", async () => {
    const { db } = await databaseWith(1);
    await settled(db);
    await settled(db, {
      model: await withModel(db, (changed) => Object.assign(changed, { defaultLocale: "en", locales: ["en"] })),
    });
    const model = await withModel(db, (changed) => (changed.defaultLocale = "en"));
    expect(await settled(db, { model })).toMatchObject(
      ["pages.title", "pages.teaser", "banners.line"].map((field) => ({
        check: "empty-text-default-language-changed",
        message: expect.stringContaining(`"${field}" in the language "de" holds null`) as unknown,
        hint: expect.stringMatching(/^1 entry holds null/) as unknown,
      })),
    );
  });

  it("leave an entry in the default language after another field was required for a while", async () => {
    const { db } = await databaseWith(0);
    const languages = async (): Promise<unknown> =>
      (await rowsOf(db, "banners")).map((row) => translatedLocales(MODEL.types.banners!, row, ["de", "en"]));
    await settled(db);
    expect(await languages()).toEqual([{ de: true, en: true }]);
    await settled(db, {
      model: await withModel(
        db,
        ({ types }) => void (types.banners!.fields.label = { type: "text", localized: true, required: true }),
      ),
    });
    await createContentDefault(MODEL, db);
    expect(await settled(db)).toEqual([]);
    expect(await languages()).toEqual([{ de: true, en: true }]);
  });

  it("answer the same for them while other texts are converted", async () => {
    const { db } = await databaseWith(1);
    await settled(db, { conditions: reading("pages", "note") });
    const model = await withModel(db, (changed) => (changed.defaultLocale = "en"));
    const emptyTexts = emptyTextsOf(model, completeness, true);
    const content = await createContentDefault(model, db, () => 1, { emptyTexts });
    const settling = await createSettling({ model, db, completeness, emptyTexts, logger: silentLogger });
    const { id = "" } = (await rowsOf(db, "pages"))[0] ?? {};
    const read = async (): Promise<unknown> => expectOk(await content.get("pages", String(id), { locale: "en" }));
    settling.begin(new Map());
    expect(await read()).toMatchObject({ teaser: "", note: null });
    await settling.idle();
    expect(await read()).toMatchObject({ teaser: "", note: null });
    await settling.end();
  });

  it("finds a field that decides from now on whether an entry exists in the default language, and counts the entries without a record of the language alone", async () => {
    const { db } = await databaseWith(1);
    const { id } = expectOk(await db.createOne("pages", { ...OLD_PAGE, title__de: "Preise" }));
    await settled(db);
    const model = await withModel(
      db,
      ({ types }) => void (types.pages!.fields.teaser = { type: "text", localized: true, required: true }),
    );
    expect(await settled(db, { model })).toEqual([
      {
        message:
          'content/default: "pages.teaser" in the language "de" holds null where a text was emptied or never entered, and since a change of the model the field decides whether an entry not saved in that language since 7.0 exists in it, which null says it does not',
        hint: '1 such entry holds null there, those that never existed in the language included: save the others in "de" again, with a text or without one, or undo the change that makes the field decide: it is required now, or no other localized field of the type is any more',
        check: "empty-text-decides-existence",
        stopsDeploy: true,
      },
    ]);
    const languages = async () =>
      (await rowsOf(db, "pages")).map((row) => [row.id === id, translatedLocales(model.types.pages!, row, ["de"]).de]);
    expect((await languages()).sort()).toEqual([
      [false, true],
      [true, false],
    ]);
    expectOk(await (await createContentDefault(model, db)).update("pages", id, { teaser: "" }));
    expect((await languages()).sort()).toEqual([
      [false, true],
      [true, true],
    ]);
  });

  it("converts the texts inside a JSON field once a provider knows it", async () => {
    const { db } = await databaseWith(2);
    await settled(db, { provider: createFakeCompleteness({}) });
    await settled(db);
    expect((await rowsOf(db, "pages")).map(({ body__de }) => body__de)).toEqual([
      [{ heading: null, id: "" }],
      [{ heading: null, id: "" }],
    ]);

    await settled(db, { provider: createFakeCompleteness({}) });
    expectOk(await db.updateMany("pages", {}, { body__de: [{ heading: "" }] }));
    await settled(db);
    expect((await rowsOf(db, "pages")).map(({ body__de }) => body__de)).toEqual([
      [{ heading: null }],
      [{ heading: null }],
    ]);
  });
});

describe("the tables a start says it settled", () => {
  it("are all of the model with the first conversion, then those it changed, and none after a start that found nothing to do", async () => {
    const { db } = await databaseWith(1);
    const tables = async (start?: Start): Promise<readonly string[]> => {
      const settling = await begun(db, start);
      const found = await settling.settled();
      await settling.end();
      return found;
    };
    expect(await tables({ conditions: reading("banners", "internal") })).toEqual(["pages", "banners"]);
    expect(await tables()).toEqual(["banners"]);
    expect(await tables()).toEqual([]);
  });

  it("are refused with the cause while a failed conversion waits for its next attempt", async () => {
    const { db } = await databaseWith(1);
    const settling = await begun({ ...db, updateMany: async () => err(failure("TRANSIENT", "the disk is full")) });
    await expect(settling.settled()).rejects.toThrow("the disk is full");
    await settling.end();
  });
});

describe("before the conditions of the project are known", () => {
  it("a write keeps an empty text, a start converts it afterwards also in a database that was converted, and a read says null meanwhile", async () => {
    const { db } = await databaseWith(0);
    await settled(db);
    const emptyTexts = emptyTextsOf(MODEL, completeness, true);
    const content = await createContentDefault(MODEL, db, () => 1, { emptyTexts });
    const settling = await createSettling({ model: MODEL, db, completeness, emptyTexts, logger: silentLogger });
    const { id } = expectOk(await content.create("pages", { title: "a", teaser: "", note: "" }));
    expect((await rowsOf(db, "pages"))[0]).toMatchObject({ teaser__de: "", note: "" });

    settling.begin(reading("pages", "note"));
    expect(expectOk(await content.get("pages", id))).toMatchObject({ teaser: null, note: "" });
    expect((await rowsOf(db, "pages"))[0]).toMatchObject({ teaser__de: "", note: "" });
    await settling.idle();
    expect((await rowsOf(db, "pages"))[0]).toMatchObject({ teaser__de: null, note: "" });
    expect(expectOk(await content.update("pages", id, { teaser: "", note: "" }))).toMatchObject({
      teaser: null,
      note: "",
    });
    await settling.end();
  });
});
