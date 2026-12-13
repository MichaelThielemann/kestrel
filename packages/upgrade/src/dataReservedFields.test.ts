import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { reservedFieldFindings } from "./dataReservedFields.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let dir: string;
const projectRoots: string[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kestrel-upgrade-reserved-stored-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function contentProjectRoot(config: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(PROJECT_ROOT, "__fixtures__", ".tmp-reserved-stored-test-"));
  projectRoots.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  await writeFile(join(root, "kestrel.config.ts"), `export default { modules: [{ use: "@michaelthielemann/kestrel-content-default", config: ${JSON.stringify(config)} }], triggers: [] };\n`);
  return root;
}

describe("data/reserved-field-stored", () => {
  it("counts the stored values of a field named sortable and reports them", async () => {
    const root = await contentProjectRoot({ types: { articles: { kind: "multi", fields: { title: { type: "text" }, sortable: { type: "boolean" }, filter: { type: "text" } } } } });
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("articles", { title: "string", sortable: "boolean", filter: "string" });
    await db.createOne("articles", { id: "1", title: "a", sortable: true, filter: null });
    await db.createOne("articles", { id: "2", title: "b", sortable: false, filter: null });
    db.close();
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/reserved-field-stored") ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ tier: "data", severity: "warning", where: { path: "articles.sortable" }, fix: { kind: "none" }, docs: upgradingDocs("data-reserved-field-stored") });
    expect(found[0]?.message).toContain("2 stored value(s)");
  });

  it("counts per locale column for a localized field and stays silent when every count is zero", async () => {
    const root = await contentProjectRoot({ locales: ["de", "en"], types: { articles: { kind: "multi", fields: { filter: { type: "text", localized: true } } } } });
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("articles", { filter__de: "string", filter__en: "string" });
    await db.createOne("articles", { id: "1", filter__de: "x", filter__en: null });
    db.close();
    const message = (await runDataStep(file, root)).report?.findings.find((f) => f.rule === "data/reserved-field-stored")?.message ?? "";
    expect(message).toMatch(/1 in "de".*0 in "en"/);
    expect(reservedFieldFindings({ "articles.filter": { unlocalized: 0 } })).toEqual([]);
    expect(reservedFieldFindings({ "articles.filter": { unlocalized: null } })).toEqual([]);
  });

  it("finds nothing for a model without these names", async () => {
    const root = await contentProjectRoot({ types: { articles: { kind: "multi", fields: { title: { type: "text" } } } } });
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("articles", { title: "string" });
    db.close();
    expect((await runDataStep(file, root)).report?.findings).toEqual([]);
  });
});
