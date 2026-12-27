import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkBoot } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import {
  bootInput,
  rowsOf,
  started,
  withDatabase,
  type Changes,
  type Json,
  type Site,
} from "./__fixtures__/emptyTextSite.ts";
import resolvePage from "./pipelines/resolvePage.ts";

const withTeaser =
  (defaultLocale: "de" | "en") =>
  (use: string, own: Json): Json => {
    if (use === "media-default") return { ...own, defaultLocale };
    if (use !== "content-default") return own;
    const types = boundaryCast<Record<string, { fields: Json }>>(own.types, "host");
    return {
      ...own,
      defaultLocale,
      types: {
        ...types,
        pages: { ...types.pages, fields: { ...types.pages?.fields, teaser: { type: "text", localized: true } } },
      },
    };
  };

const askingForTheDefault = (defaultLocale: "de" | "en"): Changes => ({
  config: withTeaser(defaultLocale),
  steps: {
    resolvePage: resolvePage.steps
      .map(String)
      .map((step) => (step.startsWith("site.resolve:") ? `${step}&fallback=true` : step)),
  },
});

describe("examples/minimal: a page in two languages without a text of its own in one", () => {
  it("shows nothing there, whether the text was emptied or never entered, and none of the default language's SEO details", async () => {
    const dataDir = tempDir("kestrel-minimal-own-language-");
    const site = await started(dataDir, { config: withTeaser("de") });
    try {
      const { id } = await site.saved("POST", "/pages", {
        slug: "preise",
        title: "Preise",
        teaser: "Ab 5",
        seo: { noindex: true },
        status: "published",
      });
      for (const teaser of [undefined, "", null]) {
        await site.saved("PATCH", `/pages/${String(id)}`, {
          slug: "prices",
          title: "Prices",
          status: "published",
          locale: "en",
          ...(teaser === undefined ? {} : { teaser }),
        });
        const page = await site.saved("GET", "/site/en/prices");
        expect(page).toMatchObject({ title: "Prices", teaser: teaser ?? null, seo: null });
        expect(page).not.toHaveProperty("_locales");
      }
    } finally {
      await site.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("examples/minimal: a page in two languages whose text was emptied, on a site that asks for the default language", () => {
  let dataDir = "";
  let site: Site;
  let page = "";

  const save = (locale: string, texts: Json): Promise<Json> =>
    site.saved("PATCH", `/pages/${page}`, { ...texts, locale });
  const shown = async (path: string): Promise<{ teaser: unknown; from: unknown }> => {
    const { teaser, _locales } = await site.saved("GET", `/site/${path}`);
    return { teaser, from: boundaryCast<Json>(_locales, "json").teaser };
  };
  const newest = async (locale: string): Promise<string> =>
    String((await site.saved("GET", `/admin/pages/${page}/revisions?locale=${locale}`)).head);
  const bringBack = (revision: string): Promise<Json> =>
    site.saved("POST", `/admin/pages/${page}/revisions/${revision}/restore`);

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-languages-");
    site = await started(dataDir, askingForTheDefault("de"));
    page = String(
      (await site.saved("POST", "/pages", { slug: "preise", title: "Preise", teaser: "Ab 5", status: "published" })).id,
    );
    await save("en", { slug: "prices", title: "Prices", status: "published" });
  });
  afterAll(async () => {
    await site.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("shows nothing for the emptied text of the further language, and the text of the default language again once null is sent", async () => {
    expect(await shown("en/prices")).toEqual({ teaser: "Ab 5", from: "de" });
    expect(await save("en", { teaser: "" })).toMatchObject({ teaser: "" });
    expect(await shown("en/prices")).toEqual({ teaser: "", from: "en" });
    expect(await save("en", { teaser: null })).toMatchObject({ teaser: null });
    expect(await shown("en/prices")).toEqual({ teaser: "Ab 5", from: "de" });
  });

  it("shows what it showed at a version of 6.x once that version is brought back", async () => {
    const versions: Array<{ path: string; revision: string; before: unknown }> = [];
    for (const [locale, path, teaser] of [
      ["en", "en/prices", "From 5"],
      ["en", "en/prices", ""],
      ["en", "en/prices", null],
      ["de", "preise", ""],
    ] as const) {
      await save(locale, { teaser });
      versions.push({ path, revision: await newest(locale), before: await shown(path) });
    }
    withDatabase(dataDir, (db) =>
      db
        .prepare(
          `UPDATE revisions_entries SET snapshot = replace(snapshot, '"teaser":null', '"teaser":""') WHERE id = ?`,
        )
        .run(versions.at(-1)?.revision ?? ""),
    );
    await save("de", { teaser: "Ab 5" });
    await save("en", { teaser: "Changed since" });
    const after: typeof versions = [];
    for (const { path, revision } of versions) {
      await bringBack(revision);
      after.push({ path, revision, before: await shown(path) });
    }
    expect(after).toEqual(versions);
    expect(versions.map(({ before }) => before)).toEqual([
      { teaser: "From 5", from: "en" },
      { teaser: "", from: "en" },
      { teaser: "Ab 5", from: "de" },
      { teaser: null, from: undefined },
    ]);
  });

  it("shows the text of the new default language for one emptied in the former one after the default language changed, which a check of the start names before", async () => {
    await save("de", { teaser: "" });
    await save("en", { teaser: "From 5" });
    expect(await shown("preise")).toEqual({ teaser: null, from: undefined });
    await site.stop();
    const { warnings } = await checkBoot(await bootInput(dataDir, askingForTheDefault("en")), { setup: "all" });
    const changed =
      'content/default: "pages.teaser" in the language "de" holds null where a text was emptied or never entered while "de" was the default language; since "en" is, null there shows the text of "en" with a fallback';
    expect(warnings.filter(({ message }) => message.includes("the default language;"))).toMatchObject([
      { message: changed, stopsDeploy: true, hint: expect.stringMatching(/^1 entry holds null there, /) as unknown },
    ]);
    site = await started(dataDir, askingForTheDefault("en"));
    expect(await shown("de/preise")).toEqual({ teaser: "From 5", from: "en" });
    expect(site.warned).toContain(changed);
    await save("de", { teaser: "" });
    expect(await shown("de/preise")).toEqual({ teaser: "", from: "de" });
    expect(rowsOf(dataDir, "pages")).toMatchObject([{ teaser__de: "", teaser__en: "From 5" }]);
  });

  it("shows nothing again for a text of the further language once the default language was changed and set back", async () => {
    const start = async (defaultLocale: "de" | "en"): Promise<void> => {
      await site.stop();
      site = await started(dataDir, askingForTheDefault(defaultLocale));
      await site.settled();
    };
    await start("de");
    await save("de", { teaser: "Ab 5" });
    await save("en", { teaser: "" });
    const before = await shown("en/prices");
    expect(before).toEqual({ teaser: "", from: "en" });
    await start("en");
    await start("de");
    expect(await shown("en/prices")).toEqual(before);
  });
});
