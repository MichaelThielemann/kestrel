import { describe, expect, it } from "vitest";
import { createContentDefault, type ContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import type { Migration } from "@michaelthielemann/kestrel-contracts/migrations";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createMigrations } from "./impl.ts";

const TEXT: FieldDefinition = { type: "text", localized: true };
const fields = {
  title: { ...TEXT, required: true },
  teaser: TEXT,
  status: { type: "enum", options: ["draft", "published"], required: true, localized: true },
} satisfies Record<string, FieldDefinition>;
const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields, completeWhen: { field: "status", equals: "published" } } },
};
const LAYOUT: FieldDefinition = { type: "enum", options: ["wide", "narrow"], required: true, localized: true };
const WITH_LAYOUT: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: { title: fields.title, layout: LAYOUT } } },
};

const shortened: Migration = {
  id: "teaser",
  collection: "pages",
  up: ({ document }) =>
    typeof document.teaser === "string" && document.teaser !== "" ? { teaser: document.teaser.slice(0, 4) } : null,
};
const laidOut: Migration = { id: "layout", collection: "pages", up: () => ({ layout: "wide" }) };

async function migrated(
  db: Persistence,
  model: ContentModel,
  migration: Migration,
  tellsLocales = true,
): Promise<ContentDefault> {
  const content = await createContentDefault(model, db);
  const events = { emit: async () => {}, on: () => () => {} };
  const migrations = await createMigrations(
    { migrations: [migration], chunk: 50 },
    { content, ...(tellsLocales ? { contentLocales: content } : {}), db, events, logger: silentLogger },
  );
  expectOk(await migrations.apply({ dry: true }));
  await migrations.runBoot("apply");
  return content;
}

async function rowIn(db: Persistence, model: ContentModel, row: Record<string, unknown>): Promise<string> {
  await createContentDefault(model, db);
  return expectOk(await db.createOne("pages", { createdAt: 1, updatedAt: 2, ...row })).id;
}

const CONVERTED = { title__de: null, _changed__de: 0 };

describe("migrations/default on a language with an empty title", () => {
  it.each([
    ["converted", CONVERTED],
    ["not converted yet", { title__de: "" }],
  ])("changes another text of a live page and starts, %s", async (_, title) => {
    const db = createFakePersistence();
    const id = await rowIn(db, MODEL, { ...title, teaser__de: "Ab 5 Euro", status__de: "published" });
    const content = await migrated(db, MODEL, shortened);
    expect(expectOk(await content.get("pages", id))).toMatchObject({
      teaser: "Ab 5",
      status: "published",
      _translations: { de: true, en: false },
    });
  });

  it.each([
    ["converted", CONVERTED],
    ["not converted yet", { title__de: "" }],
  ])("fills a choice that is required now in every language of the page, %s", async (_, title) => {
    const db = createFakePersistence();
    const id = await rowIn(db, WITH_LAYOUT, { ...title, title__en: "Prices" });
    const content = await migrated(db, WITH_LAYOUT, laidOut);
    for (const locale of ["de", "en"])
      expect(expectOk(await content.get("pages", id, { locale })), locale).toMatchObject({
        layout: "wide",
        _translations: { de: true, en: true },
      });
  });
});

describe("migrations/default on a language that was only begun in 6.x", () => {
  it("changes its texts and leaves it as absent as it was, until somebody saves it", async () => {
    const db = createFakePersistence();
    const id = await rowIn(db, MODEL, {
      title__de: "Preise",
      status__de: "published",
      teaser__en: "From 5 euros",
      status__en: "draft",
    });
    const content = await migrated(db, MODEL, shortened);
    expect(expectOk(await content.get("pages", id, { locale: "en" }))).toMatchObject({
      teaser: "From",
      _translations: { de: true, en: false },
    });
    expectOk(await content.update("pages", id, { teaser: "From 6" }, { locale: "en" }));
    expect(expectOk(await content.get("pages", id))?._translations).toEqual({ de: true, en: true });
  });

  it("saves it where the provider answers content@1 alone, like every update of it", async () => {
    const db = createFakePersistence();
    const id = await rowIn(db, MODEL, {
      title__de: "Preise",
      status__de: "published",
      teaser__en: "From 5 euros",
      status__en: "draft",
    });
    const content = await migrated(db, MODEL, shortened, false);
    expect(expectOk(await content.get("pages", id, { locale: "en" }))).toMatchObject({
      teaser: "From",
      _translations: { de: true, en: true },
    });
  });

  it("leaves a language nothing was ever stored in out", async () => {
    const db = createFakePersistence();
    const id = await rowIn(db, WITH_LAYOUT, { title__de: "Preise" });
    const content = await migrated(db, WITH_LAYOUT, laidOut);
    expect(expectOk(await content.get("pages", id, { locale: "en" }))).toMatchObject({
      layout: null,
      _translations: { de: true, en: false },
    });
  });
});
