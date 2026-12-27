import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, checkBoot, defineModule } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { translatedLocales } from "@michaelthielemann/kestrel-content-default/impl";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import {
  bootInput,
  filesUnder,
  rowsOf,
  started,
  withDatabase,
  type Json,
  type Site,
} from "./__fixtures__/emptyTextSite.ts";

const EMPTY_BODY = [
  { type: "hero", props: { heading: "", image: null, cta: { type: "external", label: "" } } },
  { type: "columns", slots: { left: [{ type: "prose", props: { body: "" } }], right: [] } },
];
const NULL_BODY = [
  { type: "hero", props: { heading: null, image: null, cta: { type: "external", label: null } } },
  { type: "columns", slots: { left: [{ type: "prose", props: { body: null } }], right: [] } },
];
const FULL_BODY = [{ type: "hero", props: { heading: "Preise", image: null, cta: null } }];

describe("examples/minimal: an emptied text over HTTP", () => {
  let site: Site;
  let dataDir = "";

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-empty-");
    site = await started(dataDir);
  });
  afterAll(async () => {
    await site.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("is null in the answer and in the next read, in a block at any depth", async () => {
    const page = await site.saved("POST", "/pages", {
      slug: "preise",
      title: "Preise",
      status: "draft",
      body: EMPTY_BODY,
      seo: { title: "" },
    });
    expect(page).toMatchObject({ body: NULL_BODY, seo: { title: "" } });
    expect(await site.saved("GET", `/admin/pages/${String(page.id)}`)).toMatchObject({ body: NULL_BODY });
    expect(await site.saved("PATCH", `/pages/${String(page.id)}`, { body: FULL_BODY })).toMatchObject({
      body: FULL_BODY,
    });
    expect(await site.saved("PATCH", `/pages/${String(page.id)}`, { body: EMPTY_BODY })).toMatchObject({
      body: NULL_BODY,
    });
  });

  it("can be sent back as it was answered, which adds no version", async () => {
    const page = await site.saved("POST", "/pages", { slug: "team", title: "", status: "draft", body: EMPTY_BODY });
    const { slug, title, status, body } = await site.saved("GET", `/admin/pages/${String(page.id)}`);
    expect(await site.saved("PATCH", `/pages/${String(page.id)}`, { slug, title, status, body })).toMatchObject({
      body: NULL_BODY,
    });
    expect((await site.saved("GET", `/admin/pages/${String(page.id)}/revisions`)).total).toBe(1);
  });

  it("is null in a text field, and still the empty text in a translation", async () => {
    const news = await site.saved("POST", "/admin/news", { title: "Neu", body: "", status: "draft" });
    expect(news.body).toBeNull();
    expect(
      await site.saved("PATCH", `/admin/news/${String(news.id)}`, { title: "New", body: "", locale: "en" }),
    ).toMatchObject({ body: "", _translations: { de: true, en: true } });
    expect(await site.saved("PATCH", `/admin/news/${String(news.id)}`, { body: "  " })).toMatchObject({ body: "  " });
    expect(await site.saved("PUT", "/settings", { title: "Beispiel", description: "" })).toMatchObject({
      description: null,
    });
  });

  it("is null in the data file of a collection", async () => {
    const news = await site.saved("POST", "/admin/news", { title: "Ohne Text", body: "", status: "draft" });
    await site.saved("POST", `/admin/news/${String(news.id)}/transitions/publish`, {});
    const file = join(dataDir, "blobs", "site", "_data", "news", "de.json");
    await expect
      .poll(() => (existsSync(file) ? readFileSync(file, "utf8") : ""), { timeout: 30_000 })
      .toContain("Ohne Text");
    expect(boundaryCast<{ items: Json[] }>(JSON.parse(readFileSync(file, "utf8")), "json").items).toContainEqual(
      expect.objectContaining({ title: "Ohne Text", body: null }),
    );
  });

  it("is null in the comment of a transition, sent as either", async () => {
    for (const comment of ["", null]) {
      const news = await site.saved("POST", "/admin/news", { title: "Neu", body: "a", status: "draft" });
      const answer = await site.saved("POST", `/admin/news/${String(news.id)}/transitions/publish`, { comment });
      expect(answer._workflow).toMatchObject({ comment: null });
    }
  });
});

const TYPES: ContentModel["types"] = {
  pages: {
    kind: "multi",
    fields: {
      slug: { type: "slug", required: true, localized: true },
      title: { type: "text", required: true, localized: true },
      status: { type: "enum", required: true, localized: true },
    },
  },
  news: {
    kind: "multi",
    fields: {
      title: { type: "text", required: true, localized: true },
      status: { type: "enum", required: true, localized: true },
    },
  },
  settings: { kind: "single", fields: { title: { type: "text", required: true, localized: true } } },
};

function translationsIn(dataDir: string): Json {
  return Object.fromEntries(
    Object.entries(TYPES).flatMap(([type, definition]) =>
      rowsOf(dataDir, type).map((row) => [
        `${type}/${String(row.id)}`,
        translatedLocales(definition, row, ["de", "en"]),
      ]),
    ),
  );
}

describe("examples/minimal: the first start on a database of 6.x with empty texts", () => {
  const UNTOUCHED = [
    "revisions_entries",
    "revisions_heads",
    "workflow_history",
    "references_index",
    "site_docs",
    "site_paths",
    "delivery_publish_status",
    "delivery_dependencies",
  ];
  let dataDir = "";
  let site: Site | undefined;
  let live = "";
  let draft = "";
  let news = "";
  let afterRefusals: Json[][][] = [];
  let before: { translations: Json; updatedAt: Json[]; untouched: Json[][]; files: string[] };
  const updatedAt = (): Json[] =>
    Object.keys(TYPES).flatMap((type) => rowsOf(dataDir, type).map(({ id, updatedAt: at }) => ({ id, updatedAt: at })));

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-empty-");
    const old = await started(dataDir);
    live = String(
      (
        await old.saved("POST", "/pages", {
          slug: "preise",
          title: "Preise",
          status: "published",
          body: FULL_BODY,
          seo: { title: "a" },
        })
      ).id,
    );
    await old.saved("PATCH", `/pages/${live}`, {
      slug: "prices",
      title: "Prices",
      status: "published",
      body: FULL_BODY,
      locale: "en",
    });
    draft = String(
      (
        await old.saved("POST", "/pages", {
          slug: "team",
          title: "Team",
          status: "draft",
          body: EMPTY_BODY,
          parent: live,
        })
      ).id,
    );
    news = String((await old.saved("POST", "/admin/news", { title: "Neu", body: "a", status: "draft" })).id);
    await old.saved("PATCH", `/admin/news/${news}`, { title: "New", body: "a", status: "draft", locale: "en" });
    await old.saved("PUT", "/settings", { title: "Beispiel", description: "a" });
    await old.stop();
    withDatabase(dataDir, (db) => {
      const snapshot = db.prepare("SELECT snapshot FROM revisions_entries WHERE documentId = ?").get(draft);
      const emptied = String(snapshot?.snapshot)
        .replaceAll('"heading":null', '"heading":""')
        .replaceAll('"label":null', '"label":""')
        .replaceAll('"props":{"body":null}', '"props":{"body":""}');
      db.prepare("UPDATE revisions_entries SET snapshot = ? WHERE documentId = ?").run(emptied, draft);
      db.prepare(`UPDATE pages SET body__de = ? WHERE id = ?`).run(JSON.stringify(EMPTY_BODY), draft);
      db.prepare(
        `UPDATE pages SET title__de = '', title__en = '', seo__de = '{"title":""}', body__en = ? WHERE id = ?`,
      ).run(JSON.stringify(EMPTY_BODY), live);
      db.prepare("UPDATE news SET body__de = '', body__en = '' WHERE id = ?").run(news);
      db.exec(
        "UPDATE settings SET title__de = '', description__de = ''; DELETE FROM kestrel_storage_versions WHERE module = 'content/default'; DROP TABLE content_model",
      );
    });
    const refusing = await bootInput(dataDir, {
      last: defineModule({
        name: "late/refusing",
        provides: [],
        requires: [],
        configSchema: z.object({}),
        setup: () => Promise.resolve({}),
        attach: () => {
          throw new Error("a later check of the start");
        },
      }),
    });
    const stored = ["pages", "news", "settings", "kestrel_storage_versions"].map((table) => rowsOf(dataDir, table));
    await expect(boot(refusing)).rejects.toThrow("a later check of the start");
    expect((await checkBoot(refusing, { setup: "all" })).errors).toHaveLength(1);
    expect((await checkBoot(await bootInput(dataDir), { setup: "all" })).errors).toEqual([]);
    afterRefusals = [
      stored,
      ["pages", "news", "settings", "kestrel_storage_versions"].map((table) => rowsOf(dataDir, table)),
    ];
    before = {
      translations: translationsIn(dataDir),
      updatedAt: updatedAt(),
      untouched: UNTOUCHED.map((table) => rowsOf(dataDir, table)),
      files: filesUnder(join(dataDir, "blobs", "site")),
    };
    site = await started(dataDir);
  });
  afterAll(async () => {
    await site?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("changes nothing at a start another module refuses, and at a check of the start", () => {
    expect(afterRefusals[1]).toEqual(afterRefusals[0]);
  });

  it("stores them as null in one go, and leaves the ones that mean something else", () => {
    const [page] = rowsOf(dataDir, "pages").filter((row) => row.id === live);
    expect(page).toMatchObject({
      title__de: null,
      _changed__de: expect.any(Number) as unknown,
      title__en: "",
      seo__de: '{"title":""}',
      body__en: JSON.stringify(NULL_BODY),
    });
    expect(rowsOf(dataDir, "pages").find((row) => row.id === draft)?.body__de).toBe(JSON.stringify(NULL_BODY));
    expect(rowsOf(dataDir, "news")).toMatchObject([{ body__de: null, body__en: "" }]);
    expect(rowsOf(dataDir, "settings")).toMatchObject([{ title__de: null, description__de: null }]);
    expect(site?.lines.filter((line) => line.includes("empty texts"))).toEqual([
      "content/default: empty texts are stored as null now: 4 in text fields, and those inside the JSON fields of 2 entries",
    ]);
  });

  it("keeps every entry translated as it was, so each published page is still delivered", async () => {
    expect(translationsIn(dataDir)).toEqual(before.translations);
    expect(before.translations).toMatchObject({ [`pages/${live}`]: { de: true, en: true } });
    for (const [path, locale] of [
      ["preise", "de"],
      ["en/prices", "en"],
    ])
      expect(await site?.saved("GET", `/site/${String(path)}`), path).toMatchObject({
        _locale: locale,
        _translations: { de: true, en: true },
      });
  });

  it("changes no updatedAt, no version, no reference and no delivered file", async () => {
    expect(updatedAt()).toEqual(before.updatedAt);
    expect(UNTOUCHED.map((table) => rowsOf(dataDir, table))).toEqual(before.untouched);
    expect(before.files.some((file) => file.includes("preise"))).toBe(true);
    expect(filesUnder(join(dataDir, "blobs", "site"))).toEqual(before.files);
    expect((await site?.request("DELETE", `/pages/${live}`))?.status).toBe(409);
  });

  it("adds no version with the first save after it, and stores null when an old version comes back", async () => {
    const { slug, title, status, body } = await site!.saved("GET", `/admin/pages/${draft}`);
    await site!.saved("PATCH", `/pages/${draft}`, { slug, title, status, body });
    const revisions = await site!.saved("GET", `/admin/pages/${draft}/revisions`);
    expect(revisions.total).toBe(1);
    await site!.saved("PATCH", `/pages/${draft}`, { body: FULL_BODY });
    expect(
      await site!.saved("POST", `/admin/pages/${draft}/revisions/${String(revisions.head)}/restore`),
    ).toMatchObject({ body: NULL_BODY });
  });

  it("finds nothing at the next start", async () => {
    const stored = rowsOf(dataDir, "pages");
    await site!.stop();
    site = undefined;
    const versions = rowsOf(dataDir, "kestrel_storage_versions");
    site = await started(dataDir);
    expect(site.lines.filter((line) => line.includes("empty texts"))).toEqual([]);
    expect(rowsOf(dataDir, "pages")).toEqual(stored);
    expect(rowsOf(dataDir, "kestrel_storage_versions")).toEqual(versions);
  });
});
