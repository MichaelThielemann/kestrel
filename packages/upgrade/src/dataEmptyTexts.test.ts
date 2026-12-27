import { mkdir, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDataStep } from "./data.ts";
import { emptyTextFindings } from "./dataEmptyTexts.ts";
import type { DataContentModel } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RULE = "data/empty-texts";
const NULLABLE = { type: ["string", "null"] };
const BODY = {
  type: "array",
  items: { type: "object", properties: { heading: NULLABLE, alt: NULLABLE, id: { type: "string" } } },
};

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-empty-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

function store(table: string, rows: ReadonlyArray<Record<string, string | null>>): void {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const db = new DatabaseSync(file);
  try {
    db.exec(
      `CREATE TABLE "${table}" (${columns.map((column) => `"${column}" TEXT${column === "id" ? " PRIMARY KEY" : ""}`).join(", ")})`,
    );
    for (const row of rows)
      db.prepare(
        `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column) => row[column] ?? null));
  } finally {
    db.close();
  }
}

const FIELDS = {
  title: { localized: true, type: "string", text: true, required: true },
  teaser: { localized: true, type: "string", text: true },
  code: { type: "string", text: true },
  slug: { type: "string", slug: true },
  body: { type: "json" },
} as const;
const MODEL: DataContentModel = { locales: ["de", "en"], defaultLocale: "de", types: { pages: { fields: FIELDS } } };
const byKind = (schemas?: unknown, model = MODEL) =>
  Object.fromEntries(
    emptyTextFindings(file, model, { configs: new Map([["validate-jsonschema", schemas]]) }, dir).map((f) => [
      f.id.replace(`${RULE}:`, ""),
      f.message,
    ]),
  );

describe("data/empty-texts", () => {
  it("counts the texts that become null per field and language, and the ones that stay in sets of their own", () => {
    store("pages", [
      { id: "p1", title__de: "", title__en: "", teaser__de: "", teaser__en: "", code: "", slug: "" },
      { id: "p2", title__de: "Preise", title__en: "Prices", teaser__de: "Ab 5", teaser__en: "", code: "", slug: "a" },
      {
        id: "p3",
        title__de: "Preise",
        title__en: "Prices",
        teaser__de: "Ab 5",
        teaser__en: null,
        code: "x",
        slug: "b",
      },
      { id: "p4", title__de: "Preise", title__en: null, teaser__de: "Ab 5", teaser__en: null, code: "  ", slug: "c" },
    ]);
    expect(byKind()).toEqual({
      "pages:converted":
        'empty texts of "pages" that 7.0 stores as null after its first start: "teaser" in "de" 1, "code" 2',
      "pages:other-languages":
        'texts of "pages" that another language has not, while the default language has them: "teaser" in "en" 1 empty and 1 without a value',
      "pages:default-language":
        'empty texts of "pages" that 7.0 stores as null after its first start, and without which 6.x answers that the entry does not exist in the default language: "title" in "de" 1',
    });
  });

  it("says that the way back to 6.x needs the backup where a text of the default language becomes null without which 6.x does not find the entry", () => {
    store("pages", [{ id: "p1", title__de: "", title__en: "Prices" }]);
    const [found] = emptyTextFindings(file, MODEL, { configs: new Map() }, dir);
    expect(found?.suggestion).toContain("so go back to 6.x only with the backup taken before the first start");
  });

  it("counts every localized text as deciding in a type without a required localized field", () => {
    store("pages", [{ id: "p1", line__de: "", line__en: "" }]);
    const model: DataContentModel = {
      ...MODEL,
      types: { pages: { fields: { line: { localized: true, type: "string", text: true } } } },
    };
    expect(Object.keys(byKind(undefined, model))).toEqual(["pages:default-language"]);
  });

  it("counts the texts inside JSON fields that the schema lets be null, and the alternative texts among them", () => {
    store("pages", [
      { id: "p1", body: JSON.stringify([{ heading: "", alt: "", id: "" }, { alt: "" }]) },
      { id: "p2", body: JSON.stringify([{ heading: "a", alt: "b", id: "" }]) },
      { id: "p3", body: JSON.stringify([{ heading: "" }]) },
    ]);
    const found = byKind({ schemas: { "pages.body": BODY } });
    expect(found["pages:converted"]).toContain('"body" inside 2 value(s)');
    expect(found["pages:alt"]).toContain('"body" 2');
    expect(byKind()).toEqual({});
  });

  it("does not count a JSON value that stays as it is, because a rule beside the type refuses null in it", () => {
    const captioned = {
      if: { properties: { id: { const: "captioned" } }, required: ["id"] },
      then: { properties: { alt: { type: "string" } } },
    };
    store("pages", [
      { id: "p1", body: JSON.stringify([{ heading: "", alt: "", id: "captioned" }]) },
      { id: "p2", body: JSON.stringify([{ heading: "", alt: "a", id: "captioned" }]) },
    ]);
    expect(byKind({ schemas: { "pages.body": { ...BODY, items: { ...BODY.items, ...captioned } } } })).toEqual({
      "pages:converted":
        'empty texts of "pages" that 7.0 stores as null after its first start: "body" inside 1 value(s)',
    });
  });

  it("counts the other texts of a JSON value alone when a condition inside the schema tells one from null", () => {
    const nulls = { contains: { properties: { alt: { type: "null" } }, required: ["alt"] } };
    store("pages", [
      { id: "p1", body: JSON.stringify([{ heading: "", alt: "" }]) },
      { id: "p2", body: JSON.stringify([{ heading: "a", alt: "" }]) },
    ]);
    expect(byKind({ schemas: { "pages.body": { ...BODY, not: nulls } } })).toEqual({
      "pages:converted":
        'empty texts of "pages" that 7.0 stores as null after its first start: "body" inside 1 value(s)',
    });
  });

  it("says so when a schema cannot be read, and still counts the text fields", () => {
    store("pages", [{ id: "p1", code: "", body: "[]" }]);
    const found = byKind({ schemas: { "pages.body": "missing.json" } });
    expect(found["pages.body:unreadable"]).toContain(
      'the empty texts inside "pages.body" were not counted, because its schema could not be read: ',
    );
    expect(found["pages:converted"]).toContain('"code" 1');
  });

  it("names the conditions that tell an empty text from null, with the texts that stay because of them", () => {
    store("pages", [{ id: "p1", title__de: "a", teaser__de: "", teaser__en: "", code: "" }]);
    const conditions = {
      "content-default": { liveWhen: { pages: { teaser: { ne: "intern" }, slug: "" } } },
      "own-feed": { feeds: { pages: { liveWhen: { code: { in: ["", "a"] }, title: "a" } } } },
    };
    const found = emptyTextFindings(
      file,
      MODEL,
      {
        configs: new Map(Object.entries(conditions)),
        steps: [{ pipeline: "listPages", spec: "content.list:pages?title=" }],
      },
      dir,
    );
    expect(found.map((f) => [f.id, f.message])).toEqual([
      [
        `${RULE}:pages:conditions`,
        'empty texts of "pages" that stay, because a condition answers an empty text differently from null, or may: "teaser" in "de" 1 (liveWhen.pages.teaser of content-default: {"ne":"intern"}), "code" 1 (feeds.pages.liveWhen.code of own-feed: {"in":["","a"]})',
      ],
    ]);
    expect(found[0]?.suggestion).toContain(
      'take "" out of the list, as in {"in":["a"]}, which an entry without a text does not meet, and the next start stores them so',
    );
    const routed = { ...MODEL, routes: { pages: { liveWhen: { code: { ne: "x" } } } } };
    expect(byKind(undefined, routed)["pages:conditions"]).toContain(
      '"code" 1 (routes.pages.liveWhen.code of site-default: {"ne":"x"})',
    );
  });

  it("answers nothing for a model without a table and for a database without an empty text", () => {
    store("pages", [{ id: "p1", title__de: "a", code: null }]);
    expect(byKind(undefined, { types: { ghosts: { fields: FIELDS }, pages: { fields: FIELDS } } })).toEqual({});
    expect(emptyTextFindings(file, undefined, { configs: new Map() }, dir)).toEqual([]);
  });

  it("is part of the data command, with the model and the schemas of the project, and does not fail it", async () => {
    const root = tempDir(".tmp-empty-test-", join(PROJECT_ROOT, "__fixtures__"));
    projectRoots.push(root);
    const content = {
      locales: ["de", "en"],
      types: {
        pages: {
          kind: "multi",
          fields: {
            title: { type: "text", localized: true, required: true },
            note: "richtext",
            hint: "text",
            body: "json",
          },
        },
      },
    };
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
    await writeFile(join(root, "body.json"), JSON.stringify(BODY));
    await writeFile(
      join(root, "kestrel.config.ts"),
      `export default { modules: [{ use: "@michaelthielemann/kestrel-validate-jsonschema", config: { schemas: { "pages.body": "body.json" } } }, { use: "@michaelthielemann/kestrel-content-default", config: ${JSON.stringify(content)} }], triggers: [] };\n`,
    );
    store("pages", [
      { id: "p1", title__de: "", title__en: "", note: "", hint: "", body: JSON.stringify([{ heading: "" }]) },
    ]);
    await mkdir(join(root, "pipelines"));
    await writeFile(
      join(root, "pipelines", "listPages.ts"),
      `export default { name: "listPages", steps: ["content.list:pages?hint="] };\n`,
    );
    await writeFile(join(root, "pipelines", "broken.ts"), "export default 5;\n");
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === RULE) ?? [];
    expect(found.map((f) => f.id)).toEqual([
      `${RULE}:pages:converted`,
      `${RULE}:pages:default-language`,
      `${RULE}:pages:conditions`,
    ]);
    expect(found[2]?.message).toContain('"hint" 1 (content.list:pages?hint= in the pipeline "listPages")');
    expect(found[0]).toMatchObject({
      severity: "info",
      tier: "data",
      fix: { kind: "none" },
      docs: upgradingDocs("data-empty-texts"),
    });
    expect(found[0]?.message).toContain('"note" 1, "body" inside 1 value(s)');
    expect(result.exitCode).toBe(0);
  });
});
