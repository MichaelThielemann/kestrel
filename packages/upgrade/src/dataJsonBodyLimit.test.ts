import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_MAX_JSON_BODY_BYTES } from "@michaelthielemann/kestrel";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { jsonBodyLimitFindings } from "./dataJsonBodyLimit.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let dir: string;
const projectRoots: string[] = [];
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-json-body-limit-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function contentProjectRoot(config: Record<string, unknown>, http?: Record<string, unknown>): Promise<string> {
  const root = tempDir(".tmp-json-body-test-", join(PROJECT_ROOT, "__fixtures__"));
  projectRoots.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  await writeFile(
    join(root, "kestrel.config.ts"),
    `export default { modules: [{ use: "@michaelthielemann/kestrel-content-default", config: ${JSON.stringify(config)} }], triggers: []${http === undefined ? "" : `, http: ${JSON.stringify(http)}`} };\n`,
  );
  return root;
}

const PAGES = {
  types: {
    pages: { kind: "multi", fields: { title: { type: "text" }, body: { type: "richtext" }, blocks: { type: "json" } } },
  },
};

async function storePages(file: string, rows: Array<{ id: string; title: string; body: string }>): Promise<void> {
  const db = createPersistenceSqlite({ file });
  await db.ensureCollection("pages", { title: "string", body: "string", blocks: "json" });
  for (const row of rows) await db.createOne("pages", { ...row, blocks: [] });
  db.close();
}

describe("data/json-body-limit", () => {
  it("reports a document above 1 MiB with its collection and id and none just below it", async () => {
    const root = await contentProjectRoot(PAGES);
    const file = join(dir, "kestrel.db");
    await storePages(file, [
      { id: "under", title: "t", body: "x".repeat(DEFAULT_MAX_JSON_BODY_BYTES - 1024) },
      { id: "over", title: "t", body: "x".repeat(DEFAULT_MAX_JSON_BODY_BYTES) },
    ]);
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/json-body-limit") ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]?.tier).toBe("data");
    expect(found[0]?.severity).toBe("warning");
    expect(found[0]?.fix).toEqual({ kind: "none" });
    expect(found[0]?.where).toEqual({ path: "pages" });
    expect(found[0]?.docs).toBe(upgradingDocs("data-json-body-limit"));
    expect(found[0]?.message).toContain('1 stored document(s) of "pages"');
    expect(found[0]?.message).toContain("over (");
    expect(found[0]?.message).not.toContain("under (");
    expect(result.exitCode).toBe(0);
  });

  it("counts every column of the document, localized ones and json included", async () => {
    const root = await contentProjectRoot({
      locales: ["de", "en"],
      types: { pages: { kind: "multi", fields: { body: { type: "text", localized: true } } } },
    });
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("pages", { body__de: "string", body__en: "string" });
    const half = "y".repeat(Math.ceil(DEFAULT_MAX_JSON_BODY_BYTES / 2) + 10);
    await db.createOne("pages", { id: "both", body__de: half, body__en: half });
    await db.createOne("pages", { id: "one", body__de: half, body__en: null });
    db.close();
    const result = await runDataStep(file, root);
    const message = result.report?.findings.find((f) => f.rule === "data/json-body-limit")?.message ?? "";
    expect(message).toContain("both (");
    expect(message).not.toContain("one (");
  });

  it("lists the largest documents first and names at most ten", async () => {
    const root = await contentProjectRoot(PAGES);
    const file = join(dir, "kestrel.db");
    const rows = Array.from({ length: 12 }, (_, i) => ({
      id: `d${String(i).padStart(2, "0")}`,
      title: "t",
      body: "z".repeat(DEFAULT_MAX_JSON_BODY_BYTES + i * 10),
    }));
    await storePages(file, rows);
    const result = await runDataStep(file, root);
    const message = result.report?.findings.find((f) => f.rule === "data/json-body-limit")?.message ?? "";
    expect(message).toContain("12 stored document(s)");
    expect(message.indexOf("d11 (")).toBeLessThan(message.indexOf("d10 ("));
    expect(message).not.toContain("d01 (");
    expect(message).toContain("and 2 more");
  });

  it("finds nothing when no stored document is above the limit, or no content model is known", async () => {
    const root = await contentProjectRoot(PAGES);
    const file = join(dir, "kestrel.db");
    await storePages(file, [{ id: "small", title: "t", body: "x" }]);
    expect((await runDataStep(file, root)).report?.findings.filter((f) => f.rule === "data/json-body-limit")).toEqual(
      [],
    );
    expect(jsonBodyLimitFindings(file, undefined)).toEqual([]);
  });

  it("skips a type whose table does not exist and takes a limit as an argument", async () => {
    const file = join(dir, "kestrel.db");
    await storePages(file, [{ id: "a", title: "t", body: "x".repeat(100) }]);
    const model = { types: { pages: { fields: {} }, ghosts: { fields: {} } } };
    expect(jsonBodyLimitFindings(file, model)).toEqual([]);
    const found = jsonBodyLimitFindings(file, model, { maxJsonBodyBytes: 50 });
    expect(found.map((f) => f.where.path)).toEqual(["pages"]);
  });

  it("measures against the project's own http.maxJsonBodyBytes", async () => {
    const file = join(dir, "kestrel.db");
    await storePages(file, [{ id: "two-mib", title: "t", body: "x".repeat(2 * 1024 * 1024) }]);
    const raised = await contentProjectRoot(PAGES, {
      maxJsonBodyBytes: 4 * 1024 * 1024,
      maxBodyBytes: 8 * 1024 * 1024,
    });
    expect((await runDataStep(file, raised)).report?.findings.filter((f) => f.rule === "data/json-body-limit")).toEqual(
      [],
    );
    const lowered = await contentProjectRoot(PAGES, { maxJsonBodyBytes: 1024 * 1024 });
    const found =
      (await runDataStep(file, lowered)).report?.findings.filter((f) => f.rule === "data/json-body-limit") ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain("larger than 1048576 bytes,");
    expect(found[0]?.message).not.toContain("no kestrel.config.ts was loaded");
  });

  it("takes the smaller of maxBodyBytes and maxJsonBodyBytes", async () => {
    const file = join(dir, "kestrel.db");
    await storePages(file, [{ id: "two-mib", title: "t", body: "x".repeat(2 * 1024 * 1024) }]);
    const root = await contentProjectRoot(PAGES, { maxJsonBodyBytes: 4 * 1024 * 1024, maxBodyBytes: 1024 * 1024 });
    const found =
      (await runDataStep(file, root)).report?.findings.filter((f) => f.rule === "data/json-body-limit") ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain("larger than 1048576 bytes");
  });

  it("names the default limit when no kestrel.config.ts was loaded", async () => {
    const file = join(dir, "kestrel.db");
    const model = { types: { pages: { fields: {} } } };
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("pages", { title: "string" });
    await db.createOne("pages", { id: "big", title: "x".repeat(DEFAULT_MAX_JSON_BODY_BYTES + 1) });
    db.close();
    expect(jsonBodyLimitFindings(file, model, undefined)[0]?.message).toContain("no kestrel.config.ts was loaded");
    expect(jsonBodyLimitFindings(file, model, {})[0]?.message).not.toContain("no kestrel.config.ts was loaded");
  });
});
