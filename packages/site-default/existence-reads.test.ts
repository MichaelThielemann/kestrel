import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Content, ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { publishedLocale, satisfiesFilter } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite, type PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createSiteDefault } from "./impl.ts";

const status: FieldDefinition = { type: "enum", options: ["draft", "published"], localized: true };

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: { slug: { type: "slug", localized: true }, title: { type: "text", localized: true }, status },
    },
    settings: { kind: "single", fields: { title: { type: "text", localized: true }, status } },
  },
};

const live = { status: "published" };

let db: PersistenceSqlite;

async function seeded(): Promise<{ content: Content; shown: string; draft: string }> {
  db = createPersistenceSqlite({ file: ":memory:" });
  const content = await createContentDefault(model, db);
  const shown = expectOk(await content.create("pages", { slug: "kontakt", title: "Kontakt", ...live })).id;
  expectOk(await content.update("pages", shown, { slug: "contact", title: "Contact", ...live }, { locale: "en" }));
  const draft = expectOk(await content.create("pages", { slug: "entwurf", title: "Entwurf", status: "draft" })).id;
  expectOk(await content.set("settings", { title: "Beispiel", ...live }, { locale: "de" }));
  expectOk(await content.set("settings", { title: "Example", status: "draft" }, { locale: "en" }));
  return { content, shown, draft };
}

function counted(): () => string[] {
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare");
  return () => spy.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes("COUNT("));
}

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe("a check whether a document is live reads its row and counts nothing", () => {
  it("for a document of a multi type, with and without a match", async () => {
    const { content, shown, draft } = await seeded();
    const counts = counted();
    expect(expectOk(await satisfiesFilter(content, "pages", shown, "de", live))).toBe(true);
    expect(expectOk(await satisfiesFilter(content, "pages", shown, "en", live))).toBe(true);
    expect(expectOk(await satisfiesFilter(content, "pages", draft, "de", live))).toBe(false);
    expect(expectOk(await satisfiesFilter(content, "pages", "absent", "de", live))).toBe(false);
    expect(counts()).toEqual([]);
  });

  it("for a single type, with and without a match", async () => {
    const { content } = await seeded();
    const counts = counted();
    expect(expectOk(await satisfiesFilter(content, "settings", undefined, "de", live))).toBe(true);
    expect(expectOk(await satisfiesFilter(content, "settings", undefined, "en", live))).toBe(false);
    expect(counts()).toEqual([]);
  });

  it("for every locale of a published document", async () => {
    const { content, shown } = await seeded();
    const counts = counted();
    expect(
      expectOk(await publishedLocale(content, "pages", shown, "en", live, { fallback: true }))?._translations,
    ).toEqual({ de: true, en: true });
    expect(counts()).toEqual([]);
  });
});

describe("resolving a path without a route", () => {
  it("reads the document at the slug and counts nothing, also where no document is", async () => {
    const { content, shown } = await seeded();
    const site = createSiteDefault(content);
    const rules = { filter: live };
    const counts = counted();
    expect(expectOk(await site.resolve("pages", "kontakt", { rules }))?.id).toBe(shown);
    expect(expectOk(await site.resolve("pages", "en/contact", { rules }))?.id).toBe(shown);
    expect(expectOk(await site.resolve("pages", "entwurf", { rules }))).toBeNull();
    expect(counts()).toEqual([]);
  });
});
