import { DatabaseSync } from "node:sqlite";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FIELD_STORAGE } from "@michaelthielemann/kestrel-content-default/impl";
import type { FieldType } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { columnTypeFindings, CONTENT_FIELD_STORAGE, storageTypeOf } from "./dataColumnType.ts";
import type { DataContentModel } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-column-type-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

function table(columns: string): void {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE "pages" ("id" TEXT PRIMARY KEY${columns === "" ? "" : `, ${columns}`})`);
  db.close();
}

function model(
  fields: Record<string, { type?: FieldType; localized?: boolean }>,
  locales?: string[],
): DataContentModel {
  return { types: { pages: { fields } }, ...(locales === undefined ? {} : { locales }) };
}

describe("data/column-type", () => {
  it("names the collection, the field, the declared type and the stored one for a number stored as text", () => {
    table('"price" TEXT');
    const found = columnTypeFindings(file, model({ price: { type: "number" } }));
    expect(found).toHaveLength(1);
    const [only] = found;
    expect(only?.rule).toBe("data/column-type");
    expect(only?.id).toBe("data/column-type:pages.price");
    expect(only?.severity).toBe("error");
    expect(only?.tier).toBe("data");
    expect(only?.fix).toEqual({ kind: "none" });
    expect(only?.where).toEqual({ path: "pages.price" });
    expect(only?.docs).toBe(upgradingDocs("a-field-whose-column-has-a-type-of-the-other-kind-stops-the-start"));
    expect(only?.message).toContain('"pages.price"');
    expect(only?.message).toContain("declared as number (REAL)");
    expect(only?.message).toContain("stored as TEXT");
  });

  it("finds a text field stored as a number and a boolean stored as text", () => {
    table('"title" REAL, "flag" VARCHAR(10), "note" INTEGER');
    const found = columnTypeFindings(
      file,
      model({ title: { type: "string" }, flag: { type: "boolean" }, note: { type: "json" } }),
    );
    expect(found.map((f) => f.where.path)).toEqual(["pages.title", "pages.flag", "pages.note"]);
    expect(found[1]?.message).toContain("declared as boolean (INTEGER) but its column is stored as VARCHAR(10)");
  });

  it("leaves a column of the same kind, an untyped column and an orphan column alone", () => {
    table('"price" INTEGER, "open" REAL, "title" TEXT, "bare", "gone" TEXT');
    expect(
      columnTypeFindings(
        file,
        model({
          price: { type: "number" },
          open: { type: "boolean" },
          title: { type: "string" },
          bare: { type: "number" },
        }),
      ),
    ).toEqual([]);
  });

  it("reads one column per locale of a localized field and names the locale", () => {
    table('"price__de" TEXT, "price__en" REAL');
    const found = columnTypeFindings(file, model({ price: { type: "number", localized: true } }, ["de", "en"]));
    expect(found).toHaveLength(1);
    expect(found[0]?.id).toBe("data/column-type:pages.price__de");
    expect(found[0]?.message).toContain('"pages.price" in locale "de" (column price__de)');
  });

  it("skips a field without a declared type, a missing column, a missing table and no model", () => {
    table('"price" TEXT');
    expect(columnTypeFindings(file, model({ price: {} }))).toEqual([]);
    expect(columnTypeFindings(file, model({ other: { type: "number" } }))).toEqual([]);
    expect(columnTypeFindings(file, { types: { posts: { fields: { price: { type: "number" } } } } })).toEqual([]);
    expect(columnTypeFindings(file, undefined)).toEqual([]);
  });

  it("agrees with persistence-sqlite, which refuses exactly the collections it lists", async () => {
    const cases: Array<{ stored: string; declared: FieldType }> = [
      { stored: "TEXT", declared: "number" },
      { stored: "REAL", declared: "string" },
      { stored: "INTEGER", declared: "number" },
      { stored: "NUMERIC", declared: "string" },
      { stored: "VARCHAR(20)", declared: "boolean" },
      { stored: "", declared: "number" },
      { stored: "BLOB", declared: "string" },
      { stored: "TEXT", declared: "json" },
    ];
    for (const [index, { stored, declared }] of cases.entries()) {
      const path = join(dir, `case-${index}.db`);
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE "pages" ("id" TEXT PRIMARY KEY, "value" ${stored})`);
      db.close();
      const listed = columnTypeFindings(path, model({ value: { type: declared } })).length > 0;
      const persistence = createPersistenceSqlite({ file: path });
      const answer = await persistence.ensureCollection("pages", { value: declared });
      persistence.close();
      expect(!answer.ok, `${stored || "untyped"} against ${declared}`).toBe(listed);
    }
  });

  it("maps every content field type the way content-default stores it", () => {
    expect(CONTENT_FIELD_STORAGE).toEqual(FIELD_STORAGE);
    expect(storageTypeOf("date")).toBe("number");
    expect(storageTypeOf("unknown")).toBeUndefined();
    expect(storageTypeOf({ type: "text" })).toBeUndefined();
  });
});

describe("data/column-type in the data command", () => {
  async function projectRoot(config: Record<string, unknown>): Promise<string> {
    const root = tempDir(".tmp-column-type-test-", join(PROJECT_ROOT, "__fixtures__"));
    projectRoots.push(root);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
    await writeFile(
      join(root, "kestrel.config.ts"),
      `export default { modules: [{ use: "@michaelthielemann/kestrel-content-default", config: ${JSON.stringify(config)} }], triggers: [] };\n`,
    );
    return root;
  }

  it("reports a field of the content model whose column holds the other kind, and not the same model with matching columns", async () => {
    const root = await projectRoot({
      types: { pages: { kind: "multi", fields: { title: "text", price: { type: "number" }, views: "number" } } },
    });
    table('"title" TEXT, "price" TEXT, "views" INTEGER');
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/column-type") ?? [];
    expect(found.map((f) => f.where.path)).toEqual(["pages.price"]);
    expect(result.report?.summary.error).toBe(1);
    expect(result.exitCode).toBe(1);

    const clean = join(dir, "clean.db");
    const db = new DatabaseSync(clean);
    db.exec('CREATE TABLE "pages" ("id" TEXT PRIMARY KEY, "title" TEXT, "price" REAL, "views" INTEGER)');
    db.close();
    const ok = await runDataStep(clean, root);
    expect(ok.report?.findings.some((f) => f.rule === "data/column-type")).toBe(false);
  });
});
