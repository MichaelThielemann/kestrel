import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { deepJsonFindings } from "./dataDeepJson.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const MODEL = {
  locales: ["de", "en"],
  types: {
    pages: {
      fields: {
        seo: { type: "json" as const, localized: true },
        body: { type: "json" as const },
        title: { type: "string" as const },
      },
    },
    ghosts: { fields: { body: { type: "json" as const } } },
  },
};

const lists = (levels: number): unknown => JSON.parse(`${"[".repeat(levels)}${"]".repeat(levels)}`);

describe("data/deep-json", () => {
  let dir = "";
  let file = "";

  beforeEach(() => {
    dir = tempDir("kestrel-upgrade-deep-json-");
    file = join(dir, "kestrel.db");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("names entry and field of a value over the limit, and none at it", async () => {
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("pages", { seo__de: "json", seo__en: "json", body: "json", title: "string" });
    await db.createOne("pages", {
      id: "p1",
      seo__de: lists(512),
      seo__en: { inner: lists(512) },
      body: "x".repeat(5000),
      title: "[".repeat(5000),
    });
    await db.createOne("pages", { id: "p2", body: lists(3000) });
    db.close();
    const found = deepJsonFindings(file, MODEL);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: "data/deep-json:pages",
      severity: "warning",
      tier: "data",
      where: { path: "pages" },
      fix: { kind: "none" },
      docs: upgradingDocs("data-deep-json"),
    });
    expect(found[0]?.message).toBe(
      '2 stored value(s) of "pages" have more than 512 lists and objects inside each other: a write of the field is refused with the reason value-too-deep, and a page may not be able to read it: p1 (seo__en), p2 (body)',
    );
    expect(deepJsonFindings(file, undefined)).toEqual([]);
  });

  it("names the entries of the trash on their own, and more than ten only with --all", async () => {
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("pages", { body: "json" });
    await db.ensureCollection("content_trash", {
      type: "string",
      documentId: "string",
      locale: "string",
      fields: "json",
    });
    for (let index = 10; index < 22; index += 1) await db.createOne("pages", { id: `p${index}`, body: lists(600) });
    await db.createOne("content_trash", {
      id: "t1",
      type: "pages",
      documentId: "gone",
      locale: "de",
      fields: { seo: lists(600), title: "x" },
    });
    await db.createOne("content_trash", {
      id: "t2",
      type: "news",
      documentId: "other",
      locale: null,
      fields: { body: lists(600) },
    });
    db.close();
    const [stored, trashed, ...rest] = deepJsonFindings(file, MODEL);
    expect(rest).toEqual([]);
    expect(stored?.message).toContain("p19 (body), and 2 more, which --all names");
    expect(deepJsonFindings(file, MODEL, true)[0]?.message).toContain("p21 (body)");
    expect(trashed).toMatchObject({
      id: "data/deep-json:pages:trash",
      message: expect.stringContaining(
        '1 stored value(s) of "pages" in the trash have more than 512 lists and objects inside each other, so their entries cannot be brought back; the reason is value-too-deep: gone (seo in de)',
      ) as unknown,
    });
  });
});
