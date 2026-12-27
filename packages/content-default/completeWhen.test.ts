import { describe, expect, it } from "vitest";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "./impl.ts";

const TITLE: FieldDefinition = { type: "text", required: true, localized: true };
const STATUS: FieldDefinition = {
  type: "enum",
  options: ["draft", "published", "archived"],
  required: true,
  localized: true,
};
const completeWhen = { field: "status", equals: "published" };
const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: TITLE,
        summary: TITLE,
        teaser: { type: "text", localized: true },
        order: "number",
        status: STATUS,
      },
      completeWhen,
    },
    notice: {
      kind: "single",
      fields: { title: TITLE, teaser: { type: "text", localized: true }, status: STATUS },
      completeWhen,
    },
  },
};
const LIVE = { summary__de: "Kurz", teaser__de: "Ab 5", status__de: "published", createdAt: 1, updatedAt: 2 };
const TITLES = { converted: { title__de: null, _changed__de: 0 }, "not converted yet": { title__de: "" } };

async function liveSince6x(title: Record<string, unknown>) {
  const db = createFakePersistence();
  const content = await createContentDefault(MODEL, db);
  const { id } = expectOk(await db.createOne("pages", { ...LIVE, ...title }));
  return { content, db, id };
}

describe("completeWhen of a page that is live with an empty title", () => {
  describe.each(Object.entries(TITLES))("%s", (_, title) => {
    it.each<[string, Record<string, unknown>]>([
      ["a shared field", { order: 2 }],
      ["another text", { teaser: "Ab 6" }],
      [
        "every field, with the title as empty as it was",
        { title: null, summary: "Kurz", teaser: "Ab 6", order: 2, status: "published" },
      ],
      ["the empty title of a form", { title: "", status: "published" }],
      ["the title", { title: "Preise" }],
      ["another state", { status: "draft" }],
    ])("stores %s", async (_name, patch) => {
      const { content, id } = await liveSince6x(title);
      expectOk(await content.update("pages", id, patch));
      expect(expectOk(await content.get("pages", id))?._translations).toEqual({ de: true, en: false });
    });

    it("refuses to empty another required field, and names that one alone", async () => {
      const { content, id } = await liveSince6x(title);
      expect(expectErr(await content.update("pages", id, { summary: null }), "VALIDATION").message).toMatch(
        /for de: summary missing$/,
      );
    });

    it("refuses to empty the title again once it was filled in", async () => {
      const { content, id } = await liveSince6x(title);
      expectOk(await content.update("pages", id, { title: "Preise" }));
      expect(expectErr(await content.update("pages", id, { title: "" }), "VALIDATION").message).toMatch(
        /for de: title missing$/,
      );
    });

    it("refuses the state again once the page left it", async () => {
      const { content, id } = await liveSince6x(title);
      expectOk(await content.update("pages", id, { status: "archived" }));
      expect(expectErr(await content.update("pages", id, { status: "published" }), "VALIDATION").message).toMatch(
        /for de: title missing$/,
      );
    });

    it("answers the check of an import as the write would", async () => {
      const { content, id } = await liveSince6x(title);
      const planned = (data: Record<string, unknown>) =>
        content.imports.planImport("pages", id, data, { completes: true });
      expect(expectOk(await planned({ teaser: "Ab 6", status: "published" })).status).toBe("changed");
      expectErr(await planned({ summary: null }), "VALIDATION");
    });
  });

  it("judges a single that is replaced in the same way", async () => {
    const db = createFakePersistence();
    const first = await createContentDefault(MODEL, db);
    expectErr(await first.set("notice", { title: null, status: "published" }), "VALIDATION");
    expectOk(await first.set("notice", { title: "Zu", status: "published" }));
    expectErr(await first.set("notice", { title: null, status: "published" }), "VALIDATION");
    expectOk(await db.updateMany("notice", {}, { title__de: null }));
    expectOk(await first.set("notice", { title: null, teaser: "Bis Mai", status: "published" }));
  });

  it("refuses an emptied text of a further language that would show the default language's then", async () => {
    const { content, id } = await liveSince6x({
      title__de: "Preise",
      title__en: "",
      summary__en: "Short",
      status__en: "published",
    });
    expectOk(await content.update("pages", id, { teaser: "From 5" }, { locale: "en" }));
    expect(
      expectErr(await content.update("pages", id, { title: null }, { locale: "en" }), "VALIDATION").message,
    ).toMatch(/for en: title missing$/);
  });
});
