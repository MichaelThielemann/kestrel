import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "../persistence-sqlite/impl.ts";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { createContentDefault } from "./impl.ts";
import { collectionIndexes, indexConfigProblems } from "./indexes.ts";
import { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: "text",
        title: { type: "text", localized: true },
        summary: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
    settings: { kind: "single", fields: { title: { type: "text", localized: true } } },
  },
};

describe("content/default index config", () => {
  it("accepts fields of the type and the system columns", () => {
    expect(indexConfigProblems(MODEL, { pages: [["slug"], ["title", "updatedAt"], ["createdAt"]] })).toEqual([]);
  });

  it("names an unknown type", () => {
    expect(indexConfigProblems(MODEL, { posts: [["slug"]] })).toEqual([
      { path: ["indexes", "posts"], message: 'the content model has no type "posts"' },
    ]);
  });

  it("names an unknown field, id and a field named twice", () => {
    const problems = indexConfigProblems(MODEL, { pages: [["nope"], ["id"], ["slug", "slug"]] });
    expect(problems.map((problem) => problem.path)).toEqual([
      ["indexes", "pages", 0],
      ["indexes", "pages", 1],
      ["indexes", "pages", 2],
    ]);
    expect(problems.map((problem) => problem.message)).toEqual([
      '"pages" has no field "nope"',
      '"id" is indexed already',
      "an index names a field twice (slug, slug)",
    ]);
  });

  it("is checked by the module config schema with a path under indexes", () => {
    const base = { types: { pages: { kind: "multi", fields: { slug: "text" } } } };
    expect(configSchema.safeParse({ ...base, indexes: { pages: [["slug"]] } }).success).toBe(true);
    const unknownType = configSchema.safeParse({ ...base, indexes: { posts: [["slug"]] } });
    const unknownField = configSchema.safeParse({ ...base, indexes: { pages: [["nope"]] } });
    expect(unknownType.success ? [] : unknownType.error.issues.map((issue) => issue.path)).toEqual([
      ["indexes", "posts"],
    ]);
    expect(unknownField.success ? [] : unknownField.error.issues.map((issue) => issue.path)).toEqual([
      ["indexes", "pages", 0],
    ]);
  });
});

describe("content/default collection indexes", () => {
  it("keeps an index of unlocalized fields as it is", () => {
    expect(collectionIndexes(MODEL, "pages", { pages: [["slug"], ["status", "createdAt"]] })).toEqual([
      ["slug"],
      ["status", "createdAt"],
    ]);
  });

  it("expands an index with a localized field into one index per locale", () => {
    expect(collectionIndexes(MODEL, "pages", { pages: [["title", "updatedAt"]] })).toEqual([
      ["title__de", "updatedAt"],
      ["title__en", "updatedAt"],
    ]);
  });

  it("puts the locale column of every localized field into each expanded index and keeps the position", () => {
    expect(collectionIndexes(MODEL, "pages", { pages: [["status", "title", "summary"]] })).toEqual([
      ["status", "title__de", "summary__de"],
      ["status", "title__en", "summary__en"],
    ]);
  });

  it("answers no index for a type without an entry and for an unknown type", () => {
    expect(collectionIndexes(MODEL, "settings", { pages: [["slug"]] })).toEqual([]);
    expect(collectionIndexes(MODEL, "posts", { posts: [["slug"]] })).toEqual([]);
  });
});

describe("content/default creates the configured indexes", () => {
  let probe: PlanProbe;
  afterEach(() => probe.stop());

  async function seeded() {
    probe = probePlans();
    const content = await createContentDefault(MODEL, probe.db, () => 1_000, {
      indexes: { pages: [["slug"], ["title", "updatedAt"]] },
    });
    expectOk(
      await content.create("pages", { slug: "start", title: "Start", summary: "s", status: "draft" }, { locale: "de" }),
    );
    expectOk(
      await content.create("pages", { slug: "about", title: "About", summary: "a", status: "draft" }, { locale: "en" }),
    );
    probe.reset();
    return content;
  }

  it("lists a filter on an indexed field through its index", async () => {
    const content = await seeded();
    expect(expectOk(await content.list("pages", { slug: "start" }, { locale: "de" })).items).toHaveLength(1);
    for (const statement of probe.serving("pages", '"slug" = ?'))
      expect(statement.indexes).toContain(declaredIndexName("pages", ["slug"]));
  });

  it("lists the latest change of every type through the index on updatedAt, without sorting", async () => {
    const content = await seeded();
    for (const type of ["pages", "settings"]) {
      expectOk(await content.list(type, {}, { sort: { updatedAt: "desc" }, limit: 1 }));
      const [latest] = probe.serving(type, "SELECT *", 'ORDER BY "updatedAt" DESC');
      expect(latest?.plan).toEqual([`SCAN ${type} USING INDEX ${declaredIndexName(type, ["updatedAt"])}`]);
    }
  });

  it("lists a filter on a localized indexed field through the index of that locale", async () => {
    const content = await seeded();
    expect(
      expectOk(await content.list("pages", { title: "About" }, { locale: "en", sort: { updatedAt: "desc" } })).items,
    ).toHaveLength(1);
    for (const statement of probe.serving("pages", '"title__en" = ?'))
      expect(statement.indexes).toContain(declaredIndexName("pages", ["title__en", "updatedAt"]));
    probe.reset();
    expectOk(await content.list("pages", { title: "Start" }, { locale: "de", sort: { updatedAt: "desc" } }));
    for (const statement of probe.serving("pages", '"title__de" = ?'))
      expect(statement.indexes).toContain(declaredIndexName("pages", ["title__de", "updatedAt"]));
  });
});

describe("content/default indexes of a stored database", () => {
  it("builds one index on updatedAt when the project declares that index itself", async () => {
    const file = join(tempDir("content-indexes-"), "db.sqlite");
    const db = createPersistenceSqlite({ file });
    await createContentDefault(MODEL, db, () => 1_000, { indexes: { pages: [["updatedAt"]] } });
    db.close();
    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      const columns = raw
        .prepare("PRAGMA index_list(pages)")
        .all()
        .filter((row) => String(row["name"]).startsWith("pages_idx_"))
        .map((row) =>
          raw
            .prepare(`PRAGMA index_info(${String(row["name"])})`)
            .all()
            .map((column) => column["name"]),
        );
      expect(columns).toEqual([["updatedAt"]]);
    } finally {
      raw.close();
    }
  });

  it("keeps the index on updatedAt and drops the configured ones when a later start configures none", async () => {
    const dir = tempDir("content-indexes-");
    const file = join(dir, "db.sqlite");
    const indexNames = (): string[] => {
      const raw = new DatabaseSync(file);
      try {
        return raw
          .prepare("PRAGMA index_list(pages)")
          .all()
          .map((row) => String(row["name"]))
          .filter((name) => name.startsWith("pages_idx_"))
          .sort();
      } finally {
        raw.close();
      }
    };
    try {
      const first = createPersistenceSqlite({ file });
      await createContentDefault(MODEL, first, () => 1_000, { indexes: { pages: [["slug"], ["title", "updatedAt"]] } });
      first.close();
      expect(indexNames()).toEqual(
        [
          declaredIndexName("pages", ["updatedAt"]),
          declaredIndexName("pages", ["slug"]),
          declaredIndexName("pages", ["title__de", "updatedAt"]),
          declaredIndexName("pages", ["title__en", "updatedAt"]),
        ].sort(),
      );
      const second = createPersistenceSqlite({ file });
      await createContentDefault(MODEL, second, () => 1_000);
      second.close();
      expect(indexNames()).toEqual([declaredIndexName("pages", ["updatedAt"])]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
