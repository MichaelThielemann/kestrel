import { describe, expect, it } from "vitest";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { ConditionFields } from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { emptyTextsOf } from "./emptyTexts.ts";
import { createContentDefault, singleId, translatedLocales, type ContentDefault } from "./impl.ts";
import { createSettling, type Settling } from "./storage.ts";

const TEXT: FieldDefinition = { type: "text", localized: true };
const TITLE: FieldDefinition = { ...TEXT, required: true };
const SLUG: FieldDefinition = { type: "slug", required: true };
const STATUS: FieldDefinition = { type: "enum", options: ["draft", "published"], required: true };
const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    shared: { kind: "multi", fields: { title: TITLE, teaser: TEXT, slug: SLUG, status: STATUS } },
    own: {
      kind: "multi",
      fields: {
        title: TITLE,
        teaser: TEXT,
        slug: { ...SLUG, localized: true },
        status: { ...STATUS, localized: true },
      },
    },
    optional: {
      kind: "multi",
      fields: { title: TEXT, teaser: TEXT, slug: SLUG, state: { type: "enum", options: ["a", "b"], localized: true } },
    },
    choices: { kind: "multi", fields: { state: { type: "enum", options: ["a", "b"], localized: true } } },
    notice: { kind: "single", fields: { line: TEXT, more: TEXT } },
  },
};
type Kind = "shared" | "own" | "optional";
const KINDS: readonly Kind[] = ["shared", "own", "optional"];

const NOW = 5000;

async function contentOf(db: Persistence = createFakePersistence(), trashRetentionDays = 30): Promise<ContentDefault> {
  let clock = NOW;
  return createContentDefault(MODEL, db, () => (clock += 10), { trashRetentionDays });
}

const GERMAN = { title: "Preise", teaser: "Ab 5" };
const german = (kind: Kind): Record<string, unknown> => ({
  ...GERMAN,
  slug: "preise",
  ...(kind === "optional" ? { state: "a" } : { status: "draft" }),
});
const place = (kind: Kind): Record<string, unknown> =>
  kind === "own" ? { slug: "prices", status: "draft" } : kind === "optional" ? { state: "a" } : {};

const stateOf = async (content: ContentDefault, type: string, id?: string) => {
  const found = expectOk(await content.translations.state(type, id));
  if (found === null) throw new Error("document missing");
  return found;
};
const rowOf = async (db: Persistence, type: string, id: string): Promise<Document> => {
  const row = expectOk(await db.findOne<Document>(type, { id }));
  if (row === null) throw new Error("row missing");
  return row;
};

describe("a language of an entry", () => {
  type Saves = (kind: Kind) => Array<Record<string, unknown>>;
  const NO = { shared: false, own: false, optional: false };
  const YES = { shared: true, own: true, optional: true };
  it.each<[string, Saves, Record<Kind, boolean>, Record<Kind, boolean>]>([
    ["never stored", () => [], NO, NO],
    [
      "with its state alone",
      (kind) => (kind === "shared" ? [] : [kind === "own" ? { status: "draft" } : { state: "a" }]),
      NO,
      NO,
    ],
    ["begun without a title", () => [{ teaser: "From 5" }], { shared: true, own: false, optional: true }, YES],
    ["begun with an address and a state, without a title", (kind) => [{ teaser: "From 5", ...place(kind) }], YES, YES],
    ["first stored with nothing but empty texts", (kind) => [{ title: "", teaser: "", ...place(kind) }], YES, YES],
    ["first stored with null for every text", (kind) => [{ title: null, teaser: null, ...place(kind) }], YES, YES],
    ["complete", (kind) => [{ title: "Prices", teaser: "From 5", ...place(kind) }], YES, YES],
    [
      "whose title was emptied",
      (kind) => [{ title: "Prices", teaser: "From 5", ...place(kind) }, { title: null }],
      YES,
      YES,
    ],
    [
      "whose every text was emptied",
      (kind) => [
        { title: "Prices", teaser: "From 5", ...place(kind) },
        { title: null, teaser: null },
      ],
      YES,
      YES,
    ],
    [
      "whose address was emptied",
      (kind) => [{ title: "Prices", ...place(kind) }, kind === "own" ? { slug: null } : { teaser: null }],
      { shared: true, own: false, optional: true },
      YES,
    ],
  ])("%s", async (_case, saves, present, stored) => {
    for (const kind of KINDS) {
      const db = createFakePersistence();
      const content = await contentOf(db);
      const { id } = expectOk(await content.create(kind, german(kind)));
      for (const patch of saves(kind)) expectOk(await content.update(kind, id, patch, { locale: "en" }));
      const read = expectOk(await content.get(kind, id, { locale: "en" }));
      expect(read?._translations, kind).toEqual({ de: true, en: present[kind] });
      const { de, en } = (await stateOf(content, kind, id)).locales;
      expect([de?.translated, de?.stored, en?.translated, en?.stored], kind).toEqual([
        true,
        true,
        present[kind],
        stored[kind],
      ]);
      expect(expectOk(await content.translationRemoval(kind, id, "en")), kind).toBe(
        stored[kind] ? "removable" : "absent",
      );
      if (!stored[kind]) continue;
      const after = expectOk(await content.removeTranslation(kind, id, "en"));
      expect(after._translations, kind).toEqual({ de: true, en: false });
      expect((await stateOf(content, kind, id)).locales.en, kind).toEqual({
        translated: false,
        stored: false,
        changedAt: null,
        basedOn: null,
        stale: false,
      });
      expect(await rowOf(db, kind, id), kind).toMatchObject({
        _changed__en: null,
        _basedOn__en: null,
        title__en: null,
      });
    }
  });

  it("stays when every text of the default language is emptied, and is refused as the last one", async () => {
    for (const kind of KINDS) {
      const content = await contentOf();
      const { id } = expectOk(await content.create(kind, german(kind)));
      expect(expectOk(await content.update(kind, id, { title: "", teaser: "" })), kind).toMatchObject({
        title: null,
        teaser: null,
        _translations: { de: true, en: false },
      });
      expect(expectErr(await content.removeTranslation(kind, id, "de"), "CONFLICT").details, kind).toEqual({
        reason: "lastTranslation",
      });
    }
  });

  it("is refused as the last one beside languages that were only begun, which can be removed themselves", async () => {
    for (const begun of [{ teaser: "From 5" }, { title: "Prices" }]) {
      const content = await contentOf();
      const { id } = expectOk(await content.create("own", german("own")));
      expect(expectOk(await content.update("own", id, begun, { locale: "en" }))._translations).toEqual({
        de: true,
        en: false,
      });
      expect(expectOk(await content.translationRemoval("own", id, "de"))).toBe("last");
      expect(expectErr(await content.removeTranslation("own", id, "de"), "CONFLICT").details).toEqual({
        reason: "lastTranslation",
      });
      expect(expectOk(await content.translationRemoval("own", id, "en"))).toBe("removable");
      expect(expectOk(await content.removeTranslation("own", id, "en"))._translations).toEqual({ de: true, en: false });
    }
  });

  it("is removable beside another that was only begun, until it is the only one something was saved in", async () => {
    const db = createFakePersistence();
    const content = await contentOf(db);
    const { id } = expectOk(
      await db.createOne("own", { title__de: "Preise", title__en: "Prices", createdAt: 1, updatedAt: 1 }),
    );
    expect(expectOk(await content.translationRemoval("own", id, "de"))).toBe("removable");
    expect(expectOk(await content.removeTranslation("own", id, "de"))._translations).toEqual({ de: false, en: false });
    expect(expectOk(await content.translationRemoval("own", id, "en"))).toBe("last");
  });

  it("makes its translations stale when an amendment changes a text of it, and not with the same text", async () => {
    const content = await contentOf();
    const { id } = expectOk(await content.create("shared", german("shared")));
    expectOk(await content.update("shared", id, { title: "Prices" }, { locale: "en" }));
    expectOk(await content.amend("shared", id, { title: "Preise" }));
    expect((await stateOf(content, "shared", id)).locales.en).toMatchObject({ stored: true, stale: false });
    expectOk(await content.amend("shared", id, { title: "Tarife" }));
    expect((await stateOf(content, "shared", id)).locales.en).toMatchObject({ stored: true, stale: true });
  });

  it("of nothing but choices is there by its values alone and gets no time of change", async () => {
    const db = createFakePersistence();
    const content = await contentOf(db);
    const { id } = expectOk(await content.create("choices", { state: "a" }));
    expectOk(await content.update("choices", id, { state: "b" }, { locale: "en" }));
    expect(expectOk(await content.update("choices", id, { state: null }, { locale: "en" }))._translations).toEqual({
      de: true,
      en: false,
    });
    expect(await rowOf(db, "choices", id)).toMatchObject({ _changed__de: null, _changed__en: null });
  });

  it("is there from its first save in an entry of which only another language was stored", async () => {
    const content = await contentOf();
    const { id } = expectOk(await content.create("optional", { title: "Prices", slug: "a" }, { locale: "en" }));
    expect(expectOk(await content.update("optional", id, { slug: "b" }))._translations).toEqual({
      de: false,
      en: true,
    });
    expect(expectOk(await content.update("optional", id, { title: "" }))._translations).toEqual({ de: true, en: true });
  });

  it("is judged as new by the check of an import when only empty texts come with it", async () => {
    const content = await contentOf();
    const { id } = expectOk(await content.create("shared", german("shared"), { locale: "en" }));
    const plan = async () =>
      expectOk(await content.imports.planImport("shared", id, { title: null, teaser: null })).status;
    expect(await plan()).toBe("changed");
    expectOk(await content.update("shared", id, { title: null, teaser: null }));
    expect(await plan()).toBe("unchanged");
  });
});

const OLD = { createdAt: 1, updatedAt: 2 };
const placeOfRow = (kind: Kind): Record<string, unknown> =>
  kind === "own"
    ? { slug__de: "preise", status__de: "draft", slug__en: "prices", status__en: "draft" }
    : { slug: "preise", ...(kind === "optional" ? { state__de: "a", state__en: "a" } : { status: "draft" }) };
const NAMES = ["complete", "german title empty", "german texts empty", "english texts empty", "german begun"] as const;
type OldEntry = (typeof NAMES)[number];
const OLD_ENTRIES: Record<OldEntry, Record<"title__de" | "teaser__de" | "title__en" | "teaser__en", string | null>> = {
  complete: { title__de: "Preise", teaser__de: "Ab 5", title__en: "Prices", teaser__en: "From 5" },
  "german title empty": { title__de: "", teaser__de: "Ab 5", title__en: "Prices", teaser__en: "From 5" },
  "german texts empty": { title__de: "", teaser__de: "", title__en: "Prices", teaser__en: "From 5" },
  "english texts empty": { title__de: "Preise", teaser__de: "Ab 5", title__en: "", teaser__en: "" },
  "german begun": { title__de: null, teaser__de: "", title__en: "Prices", teaser__en: "From 5" },
};
const EXPECTED: Record<OldEntry, { de: boolean; en: boolean }> = {
  complete: { de: true, en: true },
  "german title empty": { de: true, en: true },
  "german texts empty": { de: true, en: true },
  "english texts empty": { de: true, en: true },
  "german begun": { de: false, en: true },
};
const STAMPED: readonly OldEntry[] = ["german title empty", "german texts empty"];

interface Old {
  db: Persistence;
  ids: Record<Kind, Record<OldEntry, string>>;
}

async function stored6x(): Promise<Old> {
  const db = createFakePersistence();
  await contentOf(db);
  const idsOf = async (kind: Kind): Promise<Record<OldEntry, string>> => {
    const ids = {
      complete: "",
      "german title empty": "",
      "german texts empty": "",
      "english texts empty": "",
      "german begun": "",
    };
    for (const name of NAMES)
      ids[name] = expectOk(await db.createOne(kind, { ...placeOfRow(kind), ...OLD_ENTRIES[name], ...OLD })).id;
    return ids;
  };
  return { db, ids: { shared: await idsOf("shared"), own: await idsOf("own"), optional: await idsOf("optional") } };
}

interface Walk {
  at?: string;
  meanwhile?: (content: ContentDefault) => Promise<void>;
  conditions?: ConditionFields;
  failsAfter?: number;
}

async function walk(
  db: Persistence,
  { at, meanwhile, conditions = new Map(), failsAfter }: Walk = {},
): Promise<ContentDefault> {
  const emptyTexts = emptyTextsOf(MODEL, undefined, true);
  let clock = NOW;
  const content = await createContentDefault(MODEL, db, () => (clock += 10), { emptyTexts, trashRetentionDays: 30 });
  let [held, left] = [false, failsAfter ?? Infinity];
  const watched: Persistence = {
    ...db,
    updateMany: async (collection, filter, patch) => {
      if (filter.id === at && !held) {
        held = true;
        await meanwhile?.(content);
      }
      left -= 1;
      return left < 0 ? err(failure("TRANSIENT", "the disk is full")) : db.updateMany(collection, filter, patch);
    },
  };
  const settling: Settling = await createSettling({
    model: MODEL,
    db: watched,
    completeness: undefined,
    emptyTexts,
    logger: silentLogger,
  });
  settling.begin(conditions);
  await settling.idle();
  await settling.end();
  return content;
}

async function languages(content: ContentDefault, { ids }: Old): Promise<unknown> {
  const found: Record<string, unknown> = {};
  for (const kind of KINDS)
    for (const name of NAMES)
      found[`${kind}, ${name}`] = expectOk(await content.get(kind, ids[kind][name]))?._translations;
  return found;
}
const KEPT_LANGUAGES = Object.fromEntries(
  KINDS.flatMap((kind) => NAMES.map((name) => [`${kind}, ${name}`, EXPECTED[name]])),
);

describe("the languages of entries of 6.x", () => {
  it("are the same before, during and after the conversion, which keeps every updatedAt and stamps with 0 only where a language would be lost", async () => {
    for (const at of KINDS) {
      const old = await stored6x();
      expect(await languages(await contentOf(old.db), old), "before").toEqual(KEPT_LANGUAGES);
      let during: unknown;
      const content = await walk(old.db, {
        at: old.ids[at]["german texts empty"],
        meanwhile: async (running) => void (during = await languages(running, old)),
      });
      expect(during, `during, at ${at}`).toEqual(KEPT_LANGUAGES);
      expect(await languages(content, old), "after").toEqual(KEPT_LANGUAGES);
      for (const kind of KINDS) {
        for (const name of NAMES) {
          const row = await rowOf(old.db, kind, old.ids[kind][name]);
          expect(
            [row.updatedAt, row._changed__de ?? null, row._changed__en ?? null, row._basedOn__en ?? null],
            `${kind}, ${name}`,
          ).toEqual([2, STAMPED.includes(name) ? 0 : null, null, null]);
          expect(row.title__de, `${kind}, ${name}`).toBe(
            OLD_ENTRIES[name].title__de === "" ? null : OLD_ENTRIES[name].title__de,
          );
          expect([row.title__en, row.teaser__en], `${kind}, ${name}`).toEqual([
            OLD_ENTRIES[name].title__en,
            OLD_ENTRIES[name].teaser__en,
          ]);
        }
      }
    }
  });

  it("are named stored for every language with content, and no time is told that is not known", async () => {
    const old = await stored6x();
    for (const content of [await contentOf(old.db), await walk(old.db)]) {
      for (const kind of KINDS) {
        for (const name of NAMES) {
          const { sourceChangedAt, locales } = await stateOf(content, kind, old.ids[kind][name]);
          const { de, en } = EXPECTED[name];
          expect({ sourceChangedAt, locales }, `${kind}, ${name}`).toEqual({
            sourceChangedAt: null,
            locales: {
              de: { translated: de, stored: de, changedAt: null, basedOn: null, stale: false },
              en: { translated: en, stored: en, changedAt: null, basedOn: null, stale: false },
            },
          });
        }
      }
    }
  });

  it("stay when the conversion is cut off, at every entry, and the next start converts the rest", async () => {
    const whole = await stored6x();
    await walk(whole.db);
    const rows = async ({ db, ids }: Old) =>
      Promise.all(
        KINDS.flatMap((kind) =>
          NAMES.map(async (name) => ({ ...(await rowOf(db, kind, ids[kind][name])), id: `${kind} ${name}` })),
        ),
      );
    for (const failsAfter of [0, 1, 3, 5]) {
      const old = await stored6x();
      expect(await languages(await walk(old.db, { failsAfter }), old), `after ${failsAfter}`).toEqual(KEPT_LANGUAGES);
      expect(await languages(await walk(old.db), old), "after the next start").toEqual(KEPT_LANGUAGES);
      expect(await rows(old)).toEqual(await rows(whole));
    }
  });

  it("are the same when two processes convert at once", async () => {
    const old = await stored6x();
    await Promise.all([walk(old.db), walk(old.db)]);
    const once = await stored6x();
    await walk(once.db);
    for (const kind of KINDS)
      for (const name of NAMES)
        expect({ ...(await rowOf(old.db, kind, old.ids[kind][name])), id: "" }).toEqual({
          ...(await rowOf(once.db, kind, once.ids[kind][name])),
          id: "",
        });
  });

  it("stay when an unchanged empty title is saved before the conversion reaches the entry, or meanwhile", async () => {
    for (const kind of KINDS) {
      const old = await stored6x();
      const id = old.ids[kind]["german title empty"];
      const save = async (content: ContentDefault): Promise<void> => {
        const saved = expectOk(await content.update(kind, id, { title: "", teaser: "Ab 5" }));
        expect(saved, kind).toMatchObject({ title: null, _translations: { de: true, en: true } });
        expect(await rowOf(old.db, kind, id), kind).toMatchObject({ title__de: null, _changed__de: 0 });
      };
      const content = await walk(old.db, { at: id, meanwhile: save });
      expect((await stateOf(content, kind, id)).locales, kind).toMatchObject({
        de: { translated: true, changedAt: null },
        en: { translated: true, stale: false },
      });
    }
  });

  it("stay when a single type is stored again with every text left out", async () => {
    for (const line of ["", "Neu"]) {
      const db = createFakePersistence();
      const content = await contentOf(db);
      const id = singleId("notice");
      expectOk(await db.createOne("notice", { id, line__de: line, more__de: "", line__en: "", more__en: "", ...OLD }));
      expect(expectOk(await content.set("notice", {}))._translations).toEqual({ de: true, en: true });
      expect((await rowOf(db, "notice", id))._changed__de).toBe(line === "" ? 0 : NOW + 10);
      expect((await stateOf(content, "notice")).locales.de).toMatchObject({ translated: true, stored: true });
    }
  });

  it.each(["de", "en"])("lose %s when it is removed while they are converted, and it stays removed", async (locale) => {
    const other = locale === "de" ? "en" : "de";
    for (const kind of KINDS) {
      const old = await stored6x();
      const id = old.ids[kind]["german title empty"];
      const content = await walk(old.db, {
        at: id,
        meanwhile: async (running) => void expectOk(await running.removeTranslation(kind, id, locale)),
      });
      expect(expectOk(await content.get(kind, id))?._translations, kind).toEqual({ [locale]: false, [other]: true });
      expect((await stateOf(content, kind, id)).locales[locale], kind).toMatchObject({ stored: false });
      expect(expectErr(await content.removeTranslation(kind, id, other), "CONFLICT").details, kind).toEqual({
        reason: "lastTranslation",
      });
    }
  });

  it("are not outdated by the conversion, nor by one that runs while a translation is marked as current", async () => {
    for (const kind of KINDS) {
      const old = await stored6x();
      const id = old.ids[kind]["german title empty"];
      const content = await walk(old.db, {
        at: id,
        meanwhile: async (running) => void expectOk(await running.translations.markCurrent(kind, id, "en")),
      });
      const other = old.ids[kind]["german texts empty"];
      for (const one of [id, other])
        expect((await stateOf(content, kind, one)).locales.en, kind).toMatchObject({ translated: true, stale: false });
      expect(expectOk(await content.translations.markCurrent(kind, other, "en")).locales.en, kind).toEqual({
        translated: true,
        stored: true,
        changedAt: null,
        basedOn: null,
        stale: false,
      });
      expectOk(await content.update(kind, id, { title: "Neue Preise" }));
      expect((await stateOf(content, kind, id)).locales.en?.stale, kind).toBe(true);
    }
  });

  it("stay when 6.x stores an empty text again after the conversion, and when 7.0 saves the entry after that", async () => {
    const old = await stored6x();
    const content = await walk(old.db);
    const id = old.ids.shared["german title empty"];
    expectOk(await old.db.updateOne("shared", id, { title__de: "", updatedAt: 3 }));
    expect(expectOk(await content.get("shared", id))?._translations).toEqual({ de: true, en: true });
    expect(expectOk(await content.update("shared", id, { title: "" }))._translations).toEqual({ de: true, en: true });
    expect(await rowOf(old.db, "shared", id)).toMatchObject({ title__de: null, _changed__de: 0 });
  });

  it("are there without a stamp where a condition reads the title, which stays an empty text", async () => {
    const old = await stored6x();
    const conditions: ConditionFields = new Map([
      ["shared", new Map([["title", [{ place: "a condition", fix: "say it differently" }]]])],
    ]);
    const content = await walk(old.db, { conditions });
    const id = old.ids.shared["german title empty"];
    expect(await rowOf(old.db, "shared", id)).toMatchObject({ title__de: "", updatedAt: 2 });
    expect((await rowOf(old.db, "shared", id))._changed__de ?? null).toBeNull();
    expect((await stateOf(content, "shared", id)).locales.de).toMatchObject({ translated: true, stored: true });
    expect(
      expectOk(await content.list("shared", { title: { ne: "intern" } })).items.map((entry) => entry.id),
    ).toContain(id);
  });

  it("are named stored where a title waits for its address or its state, which can be removed, and stay so with an empty title", async () => {
    for (const title of ["Preise", ""]) {
      const db = createFakePersistence();
      await contentOf(db);
      const { id } = expectOk(
        await db.createOne("own", {
          title__de: title,
          title__en: "Prices",
          slug__en: "prices",
          status__en: "draft",
          ...OLD,
        }),
      );
      for (const content of [await contentOf(db), await walk(db)]) {
        expect((await stateOf(content, "own", id)).locales.de, title).toMatchObject({
          translated: false,
          stored: true,
          changedAt: null,
        });
        expect(expectOk(await content.translationRemoval("own", id, "de"))).toBe("removable");
      }
      const content = await contentOf(db);
      expect(
        expectOk(await content.amend("own", id, { slug: "preise", status: "draft" }))._translations,
        title,
      ).toEqual({ de: true, en: true });
    }
  });

  it("say yes for one that was only begun once it is saved again", async () => {
    const old = await stored6x();
    const content = await walk(old.db);
    for (const kind of KINDS) {
      const id = old.ids[kind]["german begun"];
      expect(expectErr(await content.removeTranslation(kind, id, "de"), "NOT_FOUND").message).toContain(
        "has no de translation",
      );
      expect(expectOk(await content.update(kind, id, { teaser: "" }))._translations, kind).toEqual({
        de: true,
        en: true,
      });
    }
  });
});

describe("a language in the trash", () => {
  const back = async (content: ContentDefault, id: string): Promise<void> => {
    const trash = content.trash!;
    const entry = expectOk(await trash.read(id))!;
    const { fields } = expectOk(await trash.place(entry));
    expectOk(await content.restoreEntry(entry, fields));
    expectOk(await trash.restoreStamps(entry, fields));
    expectOk(await trash.drop(id));
  };
  const entries = async (content: ContentDefault, kind: Kind): Promise<string[]> => {
    const { items } = expectOk(await content.trash!.list(kind));
    return items.flatMap((item) => [item.id, ...item.translations.map((translation) => translation.id)]);
  };

  it("comes back in every language an entry of 6.x had, whether the conversion had reached it or not", async () => {
    for (const converted of [false, true]) {
      for (const kind of KINDS) {
        for (const name of NAMES) {
          const old = await stored6x();
          const content = converted ? await walk(old.db) : await contentOf(old.db);
          const id = old.ids[kind][name];
          expectOk(await content.trash!.trash(kind, id, { id: null, name: null }));
          expectOk(await content.remove(kind, id));
          for (const entry of await entries(content, kind)) await back(content, entry);
          expect(
            expectOk(await content.get(kind, id))?._translations,
            `${kind}, ${name}, converted ${converted}`,
          ).toEqual(EXPECTED[name]);
          expect((await stateOf(content, kind, id)).locales.en, `${kind}, ${name}`).toMatchObject({
            translated: true,
            stored: true,
            changedAt: null,
            stale: false,
          });
        }
      }
    }
  });

  it("comes back as a translation that was removed, also with every text empty", async () => {
    for (const kind of KINDS) {
      for (const name of ["german title empty", "german texts empty"] as const) {
        const old = await stored6x();
        const content = await walk(old.db);
        const id = old.ids[kind][name];
        expect(
          expectOk(await content.trash!.trashTranslation(kind, id, "de", { id: null, name: null })),
          kind,
        ).toMatchObject({ kind: "translation", locale: "de" });
        expect(expectOk(await content.removeTranslation(kind, id, "de"))._translations, kind).toEqual({
          de: false,
          en: true,
        });
        for (const entry of await entries(content, kind)) await back(content, entry);
        expect(expectOk(await content.get(kind, id))?._translations, `${kind}, ${name}`).toEqual({
          de: true,
          en: true,
        });
      }
    }
  });

  it("comes back as a stored one where its title waits for its address, also with an empty title", async () => {
    for (const title of ["Preise", ""]) {
      for (const whole of [true, false]) {
        const db = createFakePersistence();
        const content = await contentOf(db);
        const { id } = expectOk(
          await db.createOne("own", {
            title__de: title,
            title__en: "Prices",
            slug__en: "prices",
            status__en: "draft",
            createdAt: 1,
            updatedAt: 1,
          }),
        );
        expectOk(
          await (whole
            ? content.trash!.trash("own", id, { id: null, name: null })
            : content.trash!.trashTranslation("own", id, "de", { id: null, name: null })),
        );
        if (whole) expectOk(await content.remove("own", id));
        else expectOk(await content.removeTranslation("own", id, "de"));
        for (const entry of await entries(content, "own")) await back(content, entry);
        expect((await stateOf(content, "own", id)).locales.de, `"${title}", ${whole}`).toMatchObject({
          translated: false,
          stored: true,
          changedAt: null,
        });
        expect(
          expectOk(await content.amend("own", id, { slug: "preise", status: "draft" }))._translations,
          `"${title}", ${whole}`,
        ).toEqual({ de: true, en: true });
      }
    }
  });

  it("comes back with a deleted entry that has no text in it at all", async () => {
    const content = await contentOf();
    const { id } = expectOk(await content.create("shared", german("shared")));
    expectOk(await content.update("shared", id, { title: null, teaser: null }, { locale: "en" }));
    expectOk(await content.update("shared", id, { title: null, teaser: null }));
    expectOk(await content.trash!.trash("shared", id, { id: null, name: null }));
    expectOk(await content.remove("shared", id));
    for (const entry of await entries(content, "shared")) await back(content, entry);
    expect(expectOk(await content.get("shared", id))?._translations).toEqual({ de: true, en: true });
    expect((await stateOf(content, "shared", id)).locales.en?.changedAt).toBeGreaterThan(NOW);
  });

  it("of nothing but choices comes back without a time of change", async () => {
    const db = createFakePersistence();
    const content = await contentOf(db);
    const { id } = expectOk(await content.create("choices", { state: "a" }));
    expectOk(await content.trash!.trash("choices", id, { id: null, name: null }));
    expectOk(await content.remove("choices", id));
    for (const { id: entry } of expectOk(await content.trash!.list("choices")).items) await back(content, entry);
    expect(await rowOf(db, "choices", id)).toMatchObject({ state__de: "a", _changed__de: null });
  });

  it("is not kept when nothing was ever stored in it", async () => {
    const content = await contentOf();
    const { id } = expectOk(await content.create("shared", german("shared")));
    expect(expectOk(await content.trash!.trashTranslation("shared", id, "en", { id: null, name: null }))).toBeNull();
  });
});

describe("the time of a change that is not known", () => {
  it("counts as a stored language in the rule, whatever else the row holds", () => {
    const row = { slug: "a", status: "draft", title__de: null, teaser__de: null };
    expect(translatedLocales(MODEL.types.shared!, { ...row, _changed__de: 0 }, ["de", "en"])).toEqual({
      de: true,
      en: false,
    });
    expect(translatedLocales(MODEL.types.shared!, { ...row, _changed__de: null }, ["de", "en"])).toEqual({
      de: false,
      en: false,
    });
    expect(translatedLocales(MODEL.types.own!, { ...row, status__de: "draft", _changed__de: 0 }, ["de"])).toEqual({
      de: false,
    });
    expect(
      translatedLocales(MODEL.types.own!, { ...row, slug__de: "a", status__de: "draft", _changed__de: 0 }, ["de"]),
    ).toEqual({ de: true });
  });

  it("is told as none, also as the state a translation is based on", async () => {
    const old = await stored6x();
    const content = await walk(old.db);
    const id = old.ids.shared["german title empty"];
    expectOk(await content.update("shared", id, { title: "New prices" }, { locale: "en" }));
    expect(await rowOf(old.db, "shared", id)).toMatchObject({ _changed__de: 0 });
    const { sourceChangedAt, locales } = await stateOf(content, "shared", id);
    expect([sourceChangedAt, locales.de?.changedAt, locales.en?.basedOn, locales.en?.stale]).toEqual([
      null,
      null,
      null,
      false,
    ]);
    expect(locales.en?.changedAt).toBeGreaterThan(NOW);
    expect(expectOk(await content.translations.states("shared", [id]))[0]).toEqual(
      await stateOf(content, "shared", id),
    );
  });
});
