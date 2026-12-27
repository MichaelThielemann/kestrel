import { describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createContentDefault, type ContentDefault, type ContentDefaultOptions } from "./impl.ts";

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: { type: "text", localized: true, required: true },
        teaser: { type: "text", localized: true },
        intro: { type: "richtext", localized: true },
        body: { type: "json", localized: true },
        remark: { type: "text", required: true },
        code: { type: "text", unique: true },
        note: "richtext",
        extra: "json",
      },
    },
    banners: {
      kind: "multi",
      fields: {
        line: { type: "text", localized: true },
        text: { type: "richtext", localized: true },
        internal: "text",
      },
    },
    settings: {
      kind: "single",
      fields: { title: { type: "text", required: true }, footer: "text", navigation: "json" },
    },
  },
};
const completeness = createFakeCompleteness({
  "pages.body": { entries: { texts: ["heading"], members: { rows: { entries: { texts: ["label"] } } } } },
  "settings.navigation": { entries: { texts: ["label"] } },
});
const PAGE = { title: "Preise", remark: "a" };

const contentOf = (
  options: ContentDefaultOptions = {},
  db: Persistence = createFakePersistence(),
): Promise<ContentDefault> => createContentDefault(MODEL, db, () => 1, { completeness, ...options });

describe("an empty text is stored as null", () => {
  it("on create, update, set and in the read after them, required or not", async () => {
    const content = await contentOf();
    const created = expectOk(
      await content.create("pages", { title: "Preise", teaser: "", intro: "", remark: "", note: "", code: "" }),
    );
    expect(created).toMatchObject({ title: "Preise", teaser: null, intro: null, remark: null, note: null, code: null });
    expect(expectOk(await content.get("pages", created.id))).toEqual(created);

    expectOk(await content.update("pages", created.id, { teaser: "a", remark: "b" }));
    expect(expectOk(await content.update("pages", created.id, { teaser: "", remark: "" }))).toMatchObject({
      teaser: null,
      remark: null,
    });
    expect(expectOk(await content.set("settings", { title: "", footer: "" }))).toMatchObject({
      title: null,
      footer: null,
    });
  });

  it("inside a JSON field, in every language, where the provider knows a text", async () => {
    const content = await contentOf();
    const body = [{ heading: "", id: "", rows: [{ label: "" }, { label: "x" }] }];
    const page = expectOk(await content.create("pages", { ...PAGE, body, extra: { text: "" } }));
    expect(page).toMatchObject({
      body: [{ heading: null, id: "", rows: [{ label: null }, { label: "x" }] }],
      extra: { text: "" },
    });
    expect(expectOk(await content.update("pages", page.id, { title: "Prices", body }, { locale: "en" }))).toMatchObject(
      { body: [{ heading: null, id: "", rows: [{ label: null }, { label: "x" }] }] },
    );
  });

  it("not inside a JSON field without a provider that knows it", async () => {
    const content = await createContentDefault(MODEL, createFakePersistence());
    expect(expectOk(await content.create("pages", { ...PAGE, teaser: "", body: [{ heading: "" }] }))).toMatchObject({
      teaser: null,
      body: [{ heading: "" }],
    });
  });

  it("and blank text, an empty list and an empty text as the whole JSON value stay as they were sent", async () => {
    const content = await contentOf();
    const sent = { title: " ", teaser: "  ", intro: "<p></p>", note: "\n", remark: "\t", body: [], extra: "" };
    expect(expectOk(await content.create("pages", sent))).toMatchObject(sent);
    expect(expectOk(await content.create("pages", { ...PAGE, body: "" }))).toMatchObject({ body: "" });
  });

  it("so two documents with an emptied unique text do not clash", async () => {
    const content = await contentOf();
    expectOk(await content.create("pages", { ...PAGE, code: "" }));
    expectOk(await content.create("pages", { ...PAGE, code: "" }));
    expect(expectOk(await content.list("pages", { code: null })).total).toBe(2);
    expect(expectOk(await content.list("pages", { code: "" })).total).toBe(0);
  });

  it("in what is imported and brought back from the trash", async () => {
    const content = await contentOf();
    const id = "00000000-0000-4000-8000-000000000001";
    expect(
      expectOk(
        await content.imports.createWithId(
          "pages",
          id,
          { ...PAGE, teaser: "", body: [{ heading: "" }] },
          { draft: true },
        ),
      ),
    ).toMatchObject({ teaser: null, body: [{ heading: null }] });
    expect(
      expectOk(
        await content.restoreEntry(
          { type: "pages", documentId: "00000000-0000-4000-8000-000000000002", kind: "document", locale: "de" },
          { ...PAGE, teaser: "" },
        ),
      ),
    ).toMatchObject({ teaser: null });
  });
});

describe("an empty text that is still stored as it was sent", () => {
  it("is every localized text of another language than the default one", async () => {
    const content = await contentOf();
    const page = expectOk(await content.create("pages", PAGE));
    const english = expectOk(
      await content.update("pages", page.id, { title: "", teaser: "", intro: "", note: "" }, { locale: "en" }),
    );
    expect(english).toMatchObject({
      title: "",
      teaser: "",
      intro: "",
      note: null,
      _translations: { de: true, en: true },
    });
    expect(expectOk(await content.get("pages", page.id, { locale: "en", fallback: true }))).toMatchObject({
      title: "",
      teaser: "",
      intro: "",
    });
  });

  it("is no text of the default language, which is there without one once it was stored", async () => {
    const content = await contentOf();
    expect(expectOk(await content.create("pages", { ...PAGE, title: "", teaser: "" }))).toMatchObject({
      title: null,
      teaser: null,
      _translations: { de: true, en: false },
    });
    expect(expectOk(await content.create("banners", { line: "", text: "", internal: "" }))).toMatchObject({
      line: null,
      text: null,
      internal: null,
      _translations: { de: true, en: false },
    });
  });
});

describe("null for a required text", () => {
  it.each([false, true])(
    "is taken wherever an empty text is, with rejectNullRequired %s",
    async (rejectNullRequired) => {
      const content = await contentOf({ rejectNullRequired });
      const page = expectOk(await content.create("pages", { title: "a", remark: null }));
      expect(page.remark).toBeNull();
      expect(expectOk(await content.update("pages", page.id, { title: "a", remark: null }))).toMatchObject({
        remark: null,
      });
      expect(expectOk(await content.set("settings", { title: null })).title).toBeNull();
      expect(expectOk(await content.create("pages", { title: null, remark: "a" })).title).toBeNull();
    },
  );

  it("does not spare a text that is left out of a create", async () => {
    const content = await contentOf();
    expect(expectErr(await content.create("pages", { title: "a" }), "VALIDATION").details).toEqual({
      fields: [{ field: "remark", message: "required" }],
    });
    expect(expectErr(await content.set("settings", { footer: "a" }), "VALIDATION").details).toEqual({
      fields: [{ field: "title", message: "required" }],
    });
  });

  it("is refused for a required field of another kind as before", async () => {
    const model: ContentModel = {
      types: {
        items: {
          kind: "multi",
          fields: { slug: { type: "slug", required: true }, count: { type: "number", required: true } },
        },
      },
    };
    const content = await createContentDefault(model, createFakePersistence(), () => 1, { rejectNullRequired: true });
    expect(expectErr(await content.create("items", { slug: null, count: null }), "VALIDATION").details).toEqual({
      fields: [
        { field: "slug", message: "required" },
        { field: "count", message: "required" },
      ],
    });
    const item = expectOk(await content.create("items", { slug: "a", count: 1 }));
    expect(expectErr(await content.update("items", item.id, { slug: null }), "VALIDATION").details).toEqual({
      fields: [{ field: "slug", message: "required" }],
    });
    expectErr(await content.update("items", item.id, { slug: "" }), "VALIDATION");
  });
});

describe("an empty text that is stored already", () => {
  const stored = async (): Promise<{ content: ContentDefault; id: string }> => {
    const db = createFakePersistence();
    const content = await contentOf({}, db);
    const page = expectOk(
      await content.create("pages", { title: "Preise", remark: "a", teaser: "a", body: [{ heading: "a" }] }),
    );
    expectOk(await content.update("pages", page.id, { title: "Prices" }, { locale: "en" }));
    expectOk(await db.updateOne("pages", page.id, { teaser__de: "", remark: "", body__de: [{ heading: "" }] }));
    return { content, id: page.id };
  };

  it("is the same as null to the check of an import", async () => {
    const { content, id } = await stored();
    for (const empty of ["", null])
      expect(
        expectOk(
          await content.imports.planImport("pages", id, { teaser: empty, remark: empty, body: [{ heading: empty }] }),
        ),
      ).toEqual({ status: "unchanged", existingId: id });
    expect(expectOk(await content.imports.planImport("pages", id, { teaser: " " })).status).toBe("changed");
  });

  it("does not make a translation stale when a save stores it as null", async () => {
    const { content, id } = await stored();
    const saved = expectOk(
      await content.update("pages", id, { title: "Preise", teaser: null, body: [{ heading: null }] }),
    );
    expect(saved).toMatchObject({ teaser: null, body: [{ heading: null }] });
    expect(expectOk(await content.translations.state("pages", id))?.locales.en?.stale).toBe(false);
  });
});
