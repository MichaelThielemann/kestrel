import { describe, expect, it } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault, translatedLocales } from "./impl.ts";

const MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    notes: {
      kind: "multi" as const,
      fields: {
        title: { type: "text" as const, required: true, localized: true },
        teaser: { type: "text" as const, localized: true },
        status: { type: "enum" as const, options: ["draft", "published"] },
        label: { type: "enum" as const, options: ["a", "b"], localized: true },
        body: { type: "richtext" as const, localized: true },
        blocks: { type: "json" as const, localized: true },
      },
    },
    site: { kind: "single" as const, fields: { title: { type: "text" as const, localized: true } } },
    plain: { kind: "multi" as const, fields: { name: "text" as const } },
  },
};

async function setup() {
  let clock = 1000;
  const content = await createContentDefault(MODEL, createFakePersistence(), () => (clock += 10));
  const created = expectOk(await content.create("notes", { title: "Hallo", status: "draft" }, { locale: "de" }));
  return { content, id: created.id, tick: () => (clock += 100) };
}

const state = async (content: Awaited<ReturnType<typeof setup>>["content"], id: string) => {
  const found = expectOk(await content.translations.state("notes", id));
  if (found === null) throw new Error("document missing");
  return found;
};

describe("translatedLocales", () => {
  const locales = ["de", "en"];
  const required = {
    fields: {
      slug: { type: "slug" as const, required: true, localized: true },
      title: { type: "text" as const, required: true, localized: true },
      teaser: { type: "text" as const, localized: true },
      code: { type: "text" as const, required: true },
    },
  };

  it("counts a locale that holds every required localized field, an empty text included", () => {
    expect(
      translatedLocales(required, { slug__de: "a", title__de: "A", slug__en: "a-en", title__en: "" }, locales),
    ).toEqual({ de: true, en: true });
    expect(
      translatedLocales(
        required,
        { slug__de: "a", title__de: "A", slug__en: "a-en", title__en: null, teaser__en: "x" },
        locales,
      ),
    ).toEqual({ de: true, en: false });
  });

  it("asks for every localized field where none is required", () => {
    const optional = {
      fields: { cards: { type: "json" as const, localized: true }, note: { type: "text" as const, localized: true } },
    };
    expect(translatedLocales(optional, { cards__de: [], note__de: "", cards__en: [] }, locales)).toEqual({
      de: true,
      en: false,
    });
  });

  it("counts no locale of a collection without localized fields", () => {
    expect(translatedLocales({ fields: { name: "text" as const } }, { name: "a" }, locales)).toEqual({
      de: false,
      en: false,
    });
  });
});

describe("translation state", () => {
  it("records when the default locale changed and leaves a locale without content unstale", async () => {
    const { content, id } = await setup();
    const found = await state(content, id);
    expect(found.source).toBe("de");
    expect(found.sourceChangedAt).toBeGreaterThan(0);
    expect(found.locales.de).toMatchObject({ translated: true, stale: false });
    expect(found.locales.en).toEqual({
      translated: false,
      stored: false,
      changedAt: null,
      basedOn: null,
      stale: false,
    });
  });

  it("marks a translation stale once the default locale's localized content changes after it", async () => {
    const { content, id } = await setup();
    expectOk(await content.update("notes", id, { title: "Hello" }, { locale: "en" }));
    expect((await state(content, id)).locales.en).toMatchObject({ translated: true, stale: false });
    expectOk(await content.update("notes", id, { title: "Hallo Welt" }, { locale: "de" }));
    const after = await state(content, id);
    expect(after.locales.en?.stale).toBe(true);
    expect(after.locales.de?.stale).toBe(false);
  });

  it("does not count a status change, an unchanged value or a field that is not localized", async () => {
    const { content, id } = await setup();
    expectOk(await content.update("notes", id, { title: "Hello" }, { locale: "en" }));
    expectOk(await content.update("notes", id, { status: "published" }, { locale: "de" }));
    expectOk(await content.update("notes", id, { title: "Hallo" }, { locale: "de" }));
    expect((await state(content, id)).locales.en?.stale).toBe(false);
  });

  it("does not count a change of a localized enum field such as a per-locale status", async () => {
    const { content, id } = await setup();
    expectOk(await content.update("notes", id, { title: "Hello" }, { locale: "en" }));
    expectOk(await content.update("notes", id, { label: "b" }, { locale: "de" }));
    expect((await state(content, id)).locales.en?.stale).toBe(false);
  });

  it("does not count a save of the default locale that stores the same richtext and blocks", async () => {
    const { content, id } = await setup();
    const body = "<p>Absatz <strong>fett</strong></p>";
    const blocks = [
      { id: "a", type: "prose", props: { text: "x", more: { b: 1, a: 2 } } },
      { id: "b", type: "prose", props: {} },
    ];
    expectOk(await content.update("notes", id, { body, blocks }, { locale: "de" }));
    expectOk(await content.update("notes", id, { title: "Hello", body, blocks }, { locale: "en" }));
    expectOk(
      await content.update(
        "notes",
        id,
        {
          body,
          blocks: [
            { id: "a", type: "prose", props: { more: { a: 2, b: 1 }, text: "x" } },
            { id: "b", type: "prose", props: {} },
          ],
        },
        { locale: "de" },
      ),
    );
    expect((await state(content, id)).locales.en?.stale).toBe(false);
    expectOk(await content.update("notes", id, { body: "<p>Absatz</p>" }, { locale: "de" }));
    expect((await state(content, id)).locales.en?.stale).toBe(true);
  });

  it("is current again after the translation is saved", async () => {
    const { content, id } = await setup();
    expectOk(await content.update("notes", id, { title: "Hello" }, { locale: "en" }));
    expectOk(await content.update("notes", id, { teaser: "Neu" }, { locale: "de" }));
    expect((await state(content, id)).locales.en?.stale).toBe(true);
    expectOk(await content.update("notes", id, { teaser: "New" }, { locale: "en" }));
    expect((await state(content, id)).locales.en?.stale).toBe(false);
  });

  it("confirms a translation as current without touching content or updatedAt", async () => {
    const { content, id } = await setup();
    expectOk(await content.update("notes", id, { title: "Hello" }, { locale: "en" }));
    expectOk(await content.update("notes", id, { title: "Hallo!" }, { locale: "de" }));
    const before = expectOk(await content.get("notes", id, { locale: "en" }));
    const confirmed = expectOk(await content.translations.markCurrent("notes", id, "en"));
    expect(confirmed.locales.en?.stale).toBe(false);
    const after = expectOk(await content.get("notes", id, { locale: "en" }));
    expect(after).toEqual(before);
  });

  it("refuses to confirm the default locale, an untranslated locale and a stale precondition", async () => {
    const { content, id } = await setup();
    expectErr(await content.translations.markCurrent("notes", id, "de"), "VALIDATION");
    expectErr(await content.translations.markCurrent("notes", id, "en"), "NOT_FOUND");
    expectErr(await content.translations.markCurrent("notes", id, "fr"), "VALIDATION");
    expectOk(await content.update("notes", id, { title: "Hello" }, { locale: "en" }));
    const error = expectErr(
      await content.translations.markCurrent("notes", id, "en", { expectedUpdatedAt: 1 }),
      "CONFLICT",
    );
    expect(error.details).toMatchObject({ reason: "stale" });
  });

  it("forgets a locale's stamps when its translation is removed", async () => {
    const { content, id } = await setup();
    expectOk(await content.update("notes", id, { title: "Hello" }, { locale: "en" }));
    expectOk(await content.removeTranslation("notes", id, "en"));
    expect((await state(content, id)).locales.en).toEqual({
      translated: false,
      stored: false,
      changedAt: null,
      basedOn: null,
      stale: false,
    });
  });

  it("answers many ids in order and leaves out an unknown id", async () => {
    const { content, id } = await setup();
    const other = expectOk(await content.create("notes", { title: "Zwei" }, { locale: "de" })).id;
    const states = expectOk(await content.translations.states("notes", [other, "missing", id]));
    expect(states.map((s) => s.id)).toEqual([other, id]);
  });

  it("does not add the state to the document content@1 reads", async () => {
    const { content, id } = await setup();
    const doc = expectOk(await content.get("notes", id, { locale: "de" }));
    expect(doc).not.toBeNull();
    expect(Object.keys(doc ?? {}).sort()).toEqual([
      "_translations",
      "blocks",
      "body",
      "createdAt",
      "id",
      "label",
      "status",
      "teaser",
      "title",
      "updatedAt",
    ]);
  });

  it("tracks a single type and refuses a type without a localized field", async () => {
    const { content } = await setup();
    expectOk(await content.set("site", { title: "Start" }, { locale: "de" }));
    expectOk(await content.set("site", { title: "Home" }, { locale: "en" }));
    expectOk(await content.set("site", { title: "Startseite" }, { locale: "de" }));
    expect(expectOk(await content.translations.state("site"))?.locales.en?.stale).toBe(true);
    expectErr(await content.translations.state("plain", "x"), "VALIDATION");
  });

  it("treats a document stored before the state existed as current until the default locale changes", async () => {
    const db = createFakePersistence();
    const first = await createContentDefault(MODEL, db, () => 5000);
    const id = expectOk(await first.create("notes", { title: "Hallo" }, { locale: "de" })).id;
    expectOk(await first.update("notes", id, { title: "Hello" }, { locale: "en" }));
    expectOk(await db.updateOne("notes", id, { _changed__de: null, _changed__en: null, _basedOn__en: null }));
    const content = await createContentDefault(MODEL, db, () => 6000);
    expect(expectOk(await content.translations.state("notes", id))?.locales.en?.stale).toBe(false);
    expectOk(await content.update("notes", id, { title: "Hallo Welt" }, { locale: "de" }));
    expect(expectOk(await content.translations.state("notes", id))?.locales.en?.stale).toBe(true);
  });
});
