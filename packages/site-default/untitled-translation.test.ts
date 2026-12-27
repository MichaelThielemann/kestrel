import { describe, expect, it, vi } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { routedSite } from "./__fixtures__/routed.ts";
import { routeWith } from "./routes.ts";

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
      },
    },
  },
};

const SHARED_STATUS: ContentModel = {
  ...MODEL,
  types: {
    pages: {
      kind: "multi",
      fields: { ...MODEL.types.pages!.fields, status: { type: "enum", options: ["draft", "published"] } },
    },
  },
};

const THREE_LOCALES: ContentModel = {
  ...SHARED_STATUS,
  locales: ["de", "en", "fr"],
  types: {
    pages: {
      kind: "multi",
      fields: {
        ...SHARED_STATUS.types.pages!.fields,
        summary: { type: "text", required: true, localized: true },
        note: { type: "text", localized: true },
      },
    },
  },
};

const ALL_OPTIONAL: ContentModel = {
  ...SHARED_STATUS,
  types: {
    pages: {
      kind: "multi",
      fields: {
        ...SHARED_STATUS.types.pages!.fields,
        slug: { type: "slug", localized: true },
        title: { type: "text", localized: true },
        summary: { type: "text", localized: true },
      },
    },
  },
};

const SHARED_SLUG: ContentModel = {
  ...SHARED_STATUS,
  types: {
    pages: {
      kind: "multi",
      fields: {
        ...SHARED_STATUS.types.pages!.fields,
        slug: { type: "slug", required: true },
        summary: { type: "text", required: true, localized: true },
      },
    },
  },
};

const OPTIONAL_TITLE: ContentModel = {
  ...MODEL,
  types: {
    pages: { kind: "multi", fields: { ...MODEL.types.pages!.fields, title: { type: "text", localized: true } } },
  },
};

async function begunBefore7(db: Persistence, id: string, ...locales: string[]): Promise<void> {
  expectOk(await db.updateOne("pages", id, Object.fromEntries(locales.map((locale) => [`_changed__${locale}`, null]))));
}

const routes = { pages: routeWith({ home: "home", liveWhen: { status: "published" } }) };
const lenientRoutes = {
  pages: routeWith({ home: "home", liveWhen: { status: "published" }, requireTranslatedFields: false }),
};

describe("site/default routed paths with requireTranslatedFields (the default): a live translation with its own slug needs its own title", () => {
  it("names the refusal as an incomplete document with the empty fields of the locale, beside the field error an older caller reads", async () => {
    const { content } = await routedSite({ model: SHARED_STATUS, routes });
    const page = expectOk(
      await content.create("pages", { slug: "seite", title: "Seite", status: "draft" }, { locale: "de" }),
    );
    expectOk(await content.update("pages", page.id, { slug: "page" }, { locale: "en" }));
    const error = expectErr(
      await content.update("pages", page.id, { status: "published" }, { locale: "de" }),
      "VALIDATION",
    );
    expect(error.details).toEqual({
      fields: [
        {
          field: "slug",
          message: expect.stringContaining('"en"') as unknown,
          reason: "translationIncomplete",
          locale: "en",
        },
      ],
      reason: "incomplete",
      locale: "en",
      gaps: [{ locale: "en", paths: ["/title"], total: 1 }],
      total: 1,
    });
  });

  it("says in the hint how to get the save through, and names every locale concerned in the message", async () => {
    const { content } = await routedSite({ model: THREE_LOCALES, routes });
    const page = expectOk(
      await content.create(
        "pages",
        { slug: "seite", title: "Seite", summary: "Kurz", status: "draft" },
        { locale: "de" },
      ),
    );
    expectOk(await content.update("pages", page.id, { slug: "page" }, { locale: "en" }));
    expectOk(await content.update("pages", page.id, { slug: "page" }, { locale: "fr" }));
    const error = expectErr(
      await content.update("pages", page.id, { status: "published" }, { locale: "de" }),
      "VALIDATION",
    );
    expect(error.message).toContain('publishing in "en" and "fr" ');
    expect(error.hint).toMatch(/^fill the fields named under gaps.*remove the slug/);
  });

  it("gives its own reason where only optional translated fields of a locale that was never stored are empty, and names them without calling them gaps", async () => {
    const { content, db } = await routedSite({ model: ALL_OPTIONAL, routes });
    const page = expectOk(
      await content.create(
        "pages",
        { slug: "seite", title: "Seite", summary: "Kurz", status: "draft" },
        { locale: "de" },
      ),
    );
    expectOk(await content.update("pages", page.id, { slug: "page" }, { locale: "en" }));
    await begunBefore7(db, page.id, "en");
    const error = expectErr(
      await content.update("pages", page.id, { status: "published" }, { locale: "de" }),
      "VALIDATION",
    );
    expect(error.details).toEqual({
      fields: [
        {
          field: "slug",
          message: expect.stringContaining("title, summary") as unknown,
          reason: "translationIncomplete",
          locale: "en",
        },
      ],
      reason: "translationFieldsEmpty",
    });
    expect(error.message).not.toContain("required");
    expect(error.hint).toContain("remove the slug");
  });

  it("gives a field error to every locale that was never stored and whose optional translated fields are empty", async () => {
    const { content, db } = await routedSite({ model: { ...ALL_OPTIONAL, locales: ["de", "en", "fr"] }, routes });
    const page = expectOk(
      await content.create(
        "pages",
        { slug: "seite", title: "Seite", summary: "Kurz", status: "draft" },
        { locale: "de" },
      ),
    );
    expectOk(await content.update("pages", page.id, { slug: "page" }, { locale: "en" }));
    expectOk(await content.update("pages", page.id, { slug: "page", title: "Titre" }, { locale: "fr" }));
    await begunBefore7(db, page.id, "en", "fr");
    const error = expectErr(
      await content.update("pages", page.id, { status: "published" }, { locale: "de" }),
      "VALIDATION",
    );
    expect(error.message).toContain("empty: title, summary (en); summary (fr)");
    expect(error.details).toEqual({
      fields: [
        {
          field: "slug",
          message:
            'publishing in "en" with its own slug needs every translated field of that locale filled; empty: title, summary (en)',
          reason: "translationIncomplete",
          locale: "en",
        },
        {
          field: "slug",
          message:
            'publishing in "fr" with its own slug needs every translated field of that locale filled; empty: summary (fr)',
          reason: "translationIncomplete",
          locale: "fr",
        },
      ],
      reason: "translationFieldsEmpty",
    });
  });

  it("asks a stored translation for no optional text, neither for one nor for all of them", async () => {
    for (const texts of [{ title: "Page" }, { title: "" }, { title: null, summary: null }]) {
      const { content, paths } = await routedSite({ model: ALL_OPTIONAL, routes });
      const page = expectOk(
        await content.create(
          "pages",
          { slug: "seite", title: "Seite", summary: "Kurz", status: "draft" },
          { locale: "de" },
        ),
      );
      expectOk(await content.update("pages", page.id, { slug: "page", ...texts }, { locale: "en" }));
      expect(
        expectOk(await content.update("pages", page.id, { status: "published" }, { locale: "de" }))._translations,
      ).toEqual({ de: true, en: true });
      expect(paths.pathsOf("pages", page.id, "reachable")).toEqual({ de: "/seite", en: "/en/page" });
    }
  });

  it("refuses the save of a live translation with an empty required text, and lets the other language save", async () => {
    const lenient = await routedSite({ model: MODEL, routes: lenientRoutes });
    const page = expectOk(
      await lenient.content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }),
    );
    expectOk(
      await lenient.content.update(
        "pages",
        page.id,
        { slug: "page", title: "", status: "published" },
        { locale: "en" },
      ),
    );
    const { content } = await routedSite({ model: MODEL, routes, db: lenient.db });
    const error = expectErr(await content.update("pages", page.id, { slug: "page-2" }, { locale: "en" }), "VALIDATION");
    expect(error.details).toMatchObject({
      reason: "incomplete",
      gaps: [{ locale: "en", paths: ["/title"], total: 1 }],
    });
    expect(
      expectOk(await content.update("pages", page.id, { title: "Seite 2" }, { locale: "de" }))._translations,
    ).toEqual({ de: true, en: true });
  });

  it("names every empty required translated field of every locale that would go live without it, and no optional one", async () => {
    const { content } = await routedSite({ model: THREE_LOCALES, routes });
    const page = expectOk(
      await content.create(
        "pages",
        { slug: "seite", title: "Seite", summary: "Kurz", status: "draft" },
        { locale: "de" },
      ),
    );
    expectOk(await content.update("pages", page.id, { slug: "page" }, { locale: "en" }));
    expectOk(await content.update("pages", page.id, { slug: "page", title: "Titre" }, { locale: "fr" }));
    const error = expectErr(
      await content.update("pages", page.id, { status: "published" }, { locale: "de" }),
      "VALIDATION",
    );
    expect(error.details).toMatchObject({
      reason: "incomplete",
      locale: "en",
      gaps: [
        { locale: "en", paths: ["/title", "/summary"], total: 2 },
        { locale: "fr", paths: ["/summary"], total: 1 },
      ],
      total: 3,
    });
    expect(error.details?.fields).toEqual([
      {
        field: "slug",
        message:
          'publishing in "en" with its own slug needs the required translated fields of that locale; empty: title, summary (en); add them or remove the slug there',
        reason: "translationIncomplete",
        locale: "en",
      },
      {
        field: "slug",
        message:
          'publishing in "fr" with its own slug needs the required translated fields of that locale; empty: summary (fr); add them or remove the slug there',
        reason: "translationIncomplete",
        locale: "fr",
      },
    ]);
    expect(error.message).toContain("empty: title, summary (en); summary (fr);");
    expect(error.message).not.toContain("title among them");
  });

  it("refuses the save with a field error on the slug field that says how to fix it, and keeps the document as it was", async () => {
    const { content } = await routedSite({ model: MODEL, routes });
    const page = expectOk(
      await content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }),
    );
    const error = expectErr(
      await content.update("pages", page.id, { slug: "page", status: "published" }, { locale: "en" }),
      "VALIDATION",
    );
    expect(error.details?.fields).toEqual([
      {
        field: "slug",
        message: expect.stringMatching(/^publishing in "en".*title.*remove the slug/) as unknown,
        reason: "translationIncomplete",
        locale: "en",
      },
    ]);
    const stored = expectOk(await content.get("pages", page.id, { locale: "en" }));
    expect(stored).toMatchObject({ slug: null, status: null });
  });

  it("refuses the save of the title-less translation when the slug was stored before and only the status turns live", async () => {
    const { content } = await routedSite({ model: MODEL, routes });
    const page = expectOk(
      await content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }),
    );
    expectOk(await content.update("pages", page.id, { slug: "page", status: "draft" }, { locale: "en" }));
    expectErr(await content.update("pages", page.id, { status: "published" }, { locale: "en" }), "VALIDATION");
  });

  it("saves the translation once it has its own title", async () => {
    const { site, content } = await routedSite({ model: MODEL, routes });
    const page = expectOk(
      await content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }),
    );
    expectOk(
      await content.update("pages", page.id, { slug: "page", title: "Page", status: "published" }, { locale: "en" }),
    );
    const served = expectOk(
      await site.resolve("pages", "en/page", {
        rules: { home: "home", fallback: true, filter: { status: "published" } },
      }),
    );
    expect(served).toMatchObject({ id: page.id, _translations: { de: true, en: true } });
  });

  it("saves a document that is live in a locale without a slug of its own and without a title", async () => {
    const { content } = await routedSite({ model: SHARED_STATUS, routes });
    expectOk(await content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }));
  });

  it("saves a title-less translation with its own slug while it is a draft", async () => {
    const { content } = await routedSite({ model: MODEL, routes });
    const page = expectOk(
      await content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }),
    );
    expectOk(await content.update("pages", page.id, { slug: "page", status: "draft" }, { locale: "en" }));
  });

  it("never refuses the default locale", async () => {
    const { content } = await routedSite({ model: OPTIONAL_TITLE, routes });
    expectOk(await content.create("pages", { slug: "seite", status: "published" }, { locale: "de" }));
  });

  it("refuses a save in the default locale that turns a title-less translation with a slug live", async () => {
    const { content } = await routedSite({ model: SHARED_STATUS, routes });
    const page = expectOk(
      await content.create("pages", { slug: "seite", title: "Seite", status: "draft" }, { locale: "de" }),
    );
    expectOk(await content.update("pages", page.id, { slug: "page" }, { locale: "en" }));
    const error = expectErr(
      await content.update("pages", page.id, { status: "published" }, { locale: "de" }),
      "VALIDATION",
    );
    expect(error.details?.fields).toEqual([
      {
        field: "slug",
        message: expect.stringContaining('"en"') as unknown,
        reason: "translationIncomplete",
        locale: "en",
      },
    ]);
  });

  it("keeps saving the other locales of a document whose live translation was stored without a title", async () => {
    const lenient = await routedSite({ model: MODEL, routes: lenientRoutes });
    const page = expectOk(
      await lenient.content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }),
    );
    expectOk(await lenient.content.update("pages", page.id, { slug: "page", status: "published" }, { locale: "en" }));
    const strict = await routedSite({ model: MODEL, routes, db: lenient.db });
    expectOk(await strict.content.update("pages", page.id, { title: "Seite 2" }, { locale: "de" }));
    expect(strict.paths.pathsOf("pages", page.id, "reachable")).toEqual({ de: "/seite", en: "/en/page" });
  });
});

describe("site/default routed paths with requireTranslatedFields: false", () => {
  it("saves a live translation with its own slug and no title, serves it with the default title and reports it as a translation", async () => {
    const { site, content } = await routedSite({ model: MODEL, routes: lenientRoutes });
    const page = expectOk(
      await content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }),
    );
    expectOk(await content.update("pages", page.id, { slug: "page", status: "published" }, { locale: "en" }));
    const served = expectOk(
      await site.resolve("pages", "en/page", {
        rules: { home: "home", fallback: true, filter: { status: "published" } },
      }),
    );
    expect(served).toMatchObject({ id: page.id, title: "Seite", _translations: { de: true, en: true } });
  });

  it("does not read the translated fields of a locale on save", async () => {
    const reads = async (options: { requireTranslatedFields: boolean }): Promise<number> => {
      const route = routeWith({ home: "home", liveWhen: { status: "published" }, ...options });
      const { content, raw } = await routedSite({ model: MODEL, routes: { pages: route } });
      const page = expectOk(
        await content.create("pages", { slug: "seite", title: "Seite", status: "published" }, { locale: "de" }),
      );
      const get = vi.spyOn(raw, "get");
      expectOk(
        await content.update("pages", page.id, { slug: "page", title: "Page", status: "published" }, { locale: "en" }),
      );
      return get.mock.calls.length;
    };
    const off = await reads({ requireTranslatedFields: false });
    const on = await reads({ requireTranslatedFields: true });
    expect(on).toBe(off + 1);
  });
});

describe("site/default a live language under the shared address that has none of its texts", () => {
  async function published() {
    const site = await routedSite({ model: SHARED_SLUG, routes });
    const page = expectOk(
      await site.content.create(
        "pages",
        { slug: "seite", title: "Seite", summary: "Kurz", status: "draft" },
        { locale: "de" },
      ),
    );
    expectOk(await site.content.update("pages", page.id, { title: "Page", summary: "Short" }, { locale: "en" }));
    expectOk(await site.content.update("pages", page.id, { status: "published" }, { locale: "de" }));
    return { ...site, id: page.id };
  }

  const gone = {
    fields: [
      {
        field: "slug",
        message: '"en" is live under the shared address and needs its translated texts; empty: title, summary (en)',
        reason: "translationIncomplete",
        locale: "en",
      },
    ],
    reason: "translationIncomplete",
  };

  it("refuses removing the translation without gaps", async () => {
    const { content, id } = await published();
    const error = expectErr(await content.removeTranslation("pages", id, "en"), "VALIDATION");
    expect(error.details).toEqual(gone);
    expect(error.message).not.toContain("required");
    expect(error.hint).toBe(
      "keep or fill in the texts; with address and state shared the document cannot be live without them, unless the route sets requireTranslatedFields: false",
    );
  });

  it("treats a save that empties every translated field as that removal", async () => {
    const { content, id } = await published();
    const error = expectErr(
      await content.update("pages", id, { title: null, summary: null }, { locale: "en" }),
      "VALIDATION",
    );
    expect(error.details).toEqual(gone);
  });

  it("names the gaps of a save that empties one of the fields", async () => {
    const { content, id } = await published();
    const error = expectErr(await content.update("pages", id, { summary: null }, { locale: "en" }), "VALIDATION");
    expect(error.details).toMatchObject({
      reason: "incomplete",
      gaps: [{ locale: "en", paths: ["/summary"], total: 1 }],
    });
    expect(error.message).toBe(
      'publishing in "en" needs the required translated fields of that locale; empty: summary (en); add them',
    );
    expect(error.hint).not.toContain("slug");
  });

  it("names the gaps when a language that was never translated is published", async () => {
    const { content } = await routedSite({ model: SHARED_SLUG, routes });
    const page = expectOk(
      await content.create(
        "pages",
        { slug: "seite", title: "Seite", summary: "Kurz", status: "draft" },
        { locale: "de" },
      ),
    );
    const error = expectErr(
      await content.update("pages", page.id, { status: "published" }, { locale: "de" }),
      "VALIDATION",
    );
    expect(error.details).toMatchObject({
      reason: "incomplete",
      gaps: [{ locale: "en", paths: ["/title", "/summary"], total: 2 }],
    });
  });
});
