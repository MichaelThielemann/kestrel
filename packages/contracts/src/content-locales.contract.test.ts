import { beforeEach, describe, expect, it } from "vitest";
import type { Content, ContentDocument, ContentModel } from "./content.ts";
import type { ContentLocales } from "./content-locales.ts";
import { expectErr, expectOk } from "./testing/result.ts";

export const CONTENT_LOCALES_TEST_MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        teaser: { type: "text", localized: true },
        order: "number",
      },
    },
    notice: { kind: "single", fields: { line: { type: "text", localized: true } } },
    rules: { kind: "multi", fields: { name: "text" } },
  },
};

/** The suite of `content-locales@1`; `make` boots a provider that answers `content@1` as well, on an empty store with {@link CONTENT_LOCALES_TEST_MODEL}. */
export function contentLocalesContractTests(make: () => Promise<{ content: Content; locales: ContentLocales }>) {
  describe("content-locales@1", () => {
    let content: Content;
    let locales: ContentLocales;
    beforeEach(async () => {
      ({ content, locales } = await make());
    });

    const page = async (): Promise<string> => expectOk(await content.create("pages", { slug: "preise", title: "Preise" })).id;
    const storedIn = async (id: string) => expectOk(await locales.storedLocales("pages", id));
    const translationsOf = async (id: string) => expectOk(await content.get("pages", id))?._translations;

    it("names the languages something was saved in, in the order of the model", async () => {
      const { id } = expectOk(await content.create("pages", { slug: "prices", title: "Prices" }, { locale: "en" }));
      expect(await storedIn(id)).toEqual(["en"]);
      expectOk(await content.update("pages", id, { slug: "preise", title: "Preise" }));
      expect(await storedIn(id)).toEqual(["de", "en"]);
    });

    it("names a language that was only begun, one whose texts are all empty, and none that was removed", async () => {
      const id = await page();
      expectOk(await content.update("pages", id, { teaser: "From 5" }, { locale: "en" }));
      expect(await storedIn(id)).toEqual(["de", "en"]);
      expectOk(await content.update("pages", id, { teaser: null }, { locale: "en" }));
      expectOk(await content.update("pages", id, { title: null }));
      expect(await storedIn(id)).toEqual(["de", "en"]);
      expectOk(await content.removeTranslation("pages", id, "en"));
      expect(await storedIn(id)).toEqual(["de"]);
    });

    it("answers null without a document, and no language where nothing is localized", async () => {
      expect(await storedIn("00000000-0000-4000-8000-000000000000")).toBeNull();
      expect(expectOk(await locales.storedLocales("notice"))).toBeNull();
      expectOk(await content.set("notice", { line: "Zu" }));
      expect(expectOk(await locales.storedLocales("notice"))).toEqual(["de"]);
      const { id } = expectOk(await content.create("rules", { name: "One" }));
      expect(expectOk(await locales.storedLocales("rules", id))).toEqual([]);
    });

    it("amends a document as an update does", async () => {
      const id = await page();
      expect(expectOk(await locales.amend("pages", id, { title: "Tarife", order: 2 }))).toMatchObject({ id, title: "Tarife", order: 2, _translations: { de: true, en: false } });
      expect(expectOk(await content.get("pages", id))).toMatchObject({ title: "Tarife", order: 2 });
      expectErr(await locales.amend("pages", "00000000-0000-4000-8000-000000000000", { order: 1 }), "NOT_FOUND");
      expectErr(await locales.amend("pages", id, { order: "one" }), "VALIDATION");
      for (const refused of [await locales.amend("pages", id, { title: "Prix" }, { locale: "fr" }), await content.update("pages", id, { title: "Prix" }, { locale: "fr" })]) {
        expect(expectErr(refused, "VALIDATION").message).toMatch(/locale/);
      }
    });

    it("amends the one document of a single as an update does", async () => {
      const { id } = expectOk(await content.set("notice", { line: "Zu" }));
      expect(expectOk(await locales.amend("notice", id, { line: "Offen" }))).toMatchObject({ id, line: "Offen", _translations: { de: true, en: false } });
      expect(expectOk(await content.get("notice"))).toMatchObject({ id, line: "Offen" });
      expect(expectOk(await locales.storedLocales("notice"))).toEqual(["de"]);
    });

    it("leaves the same document as an update in a language something was saved in", async () => {
      const [amended, updated] = [await page(), await page()];
      const fieldsOf = (doc: ContentDocument | null) => ({ ...doc, id: "", createdAt: 0, updatedAt: 0 });
      for (const id of [amended, updated]) expectOk(await content.update("pages", id, { teaser: "From 5" }, { locale: "en" }));
      for (const [patch, locale] of [[{ title: "Tarife", order: 3 }, "de"], [{ teaser: "From 6" }, "en"], [{ slug: "prices", title: null, teaser: null }, "en"], [{ title: null }, "de"]] as const) {
        const answers = [expectOk(await locales.amend("pages", amended, patch, { locale })), expectOk(await content.update("pages", updated, patch, { locale }))];
        expect(fieldsOf(answers[0] ?? null)).toEqual(fieldsOf(answers[1] ?? null));
        expect(await storedIn(amended)).toEqual(await storedIn(updated));
      }
      for (const locale of ["de", "en"]) expect(fieldsOf(expectOk(await content.get("pages", amended, { locale })))).toEqual(fieldsOf(expectOk(await content.get("pages", updated, { locale }))));
    });

    it("saves no language with it: only the values say that one is there", async () => {
      const id = await page();
      expectOk(await locales.amend("pages", id, { slug: "prices", teaser: "From 5" }, { locale: "en" }));
      expect([await storedIn(id), await translationsOf(id)]).toEqual([["de"], { de: true, en: false }]);
      expectOk(await locales.amend("pages", id, { title: "Prices" }, { locale: "en" }));
      expect([await storedIn(id), await translationsOf(id)]).toEqual([["de", "en"], { de: true, en: true }]);
    });

    it("keeps a language that was saved, whatever it empties", async () => {
      const id = await page();
      expectOk(await locales.amend("pages", id, { title: null }));
      expect([await storedIn(id), await translationsOf(id)]).toEqual([["de"], { de: true, en: false }]);
    });
  });
}
