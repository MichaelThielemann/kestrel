import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { notAReferenceFindings } from "./dataNotAReference.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ID = "0b9f6f0e-6d0b-4f0e-9a51-0d5f3c1c2a11";

let dir: string;
const projectRoots: string[] = [];
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-not-a-reference-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function contentProjectRoot(config: Record<string, unknown>): Promise<string> {
  const root = tempDir(".tmp-not-a-reference-test-", join(PROJECT_ROOT, "__fixtures__"));
  projectRoots.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  await writeFile(
    join(root, "kestrel.config.ts"),
    `export default { modules: [{ use: "@michaelthielemann/kestrel-content-default", config: ${JSON.stringify(config)} }], triggers: [] };\n`,
  );
  return root;
}

describe("data/not-a-reference", () => {
  it("lists a stored value of a ref field that is no id with entry, field and value, and no id, empty field or other field", async () => {
    const root = await contentProjectRoot({
      locales: ["de", "en"],
      types: {
        settings: {
          kind: "single",
          fields: {
            logo: { type: "ref", to: "media" },
            share: { type: "ref", to: "media", localized: true },
            name: { type: "text" },
          },
        },
      },
    });
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("settings", { logo: "string", share__de: "string", share__en: "string", name: "string" });
    await db.createOne("settings", {
      id: "settings",
      logo: "logo.png",
      share__de: ID,
      share__en: ID.toUpperCase(),
      name: "x",
    });
    await db.createOne("settings", { id: "empty", logo: null, share__de: null, share__en: null, name: "y" });
    db.close();
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/not-a-reference") ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: "data/not-a-reference:settings",
      tier: "data",
      severity: "warning",
      fix: { kind: "none" },
      where: { path: "settings" },
      docs: upgradingDocs("data-not-a-reference"),
    });
    expect(found[0]?.message).toBe(
      `2 stored value(s) in ref fields of "settings" are not an id (a lower-case UUID): settings (logo, "logo.png"), settings (share__en, "${ID.toUpperCase()}")`,
    );
    expect(found[0]?.suggestion).toBe(
      "choose the entry again in the admin or empty the field; until then every export with this entry fails (not-a-reference)",
    );
    expect(result.exitCode).toBe(0);
  });

  it("names at most ten, shortens a long value, and skips a type without a table or a ref field", async () => {
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("pages", { hero: "string" });
    for (let i = 0; i < 12; i++)
      await db.createOne("pages", { id: `p${String(i).padStart(2, "0")}`, hero: i === 0 ? "h".repeat(500) : `h${i}` });
    db.close();
    const ref = { fields: { hero: { reference: true } } };
    const found = notAReferenceFindings(file, { types: { pages: ref, ghosts: ref, notes: { fields: { text: {} } } } });
    expect(found.map((f) => f.where.path)).toEqual(["pages"]);
    expect(found[0]?.message).toContain(`p00 (hero, "${"h".repeat(60)}\u2026")`);
    expect(found[0]?.message).toContain('p09 (hero, "h9"), and 2 more');
    expect(notAReferenceFindings(file, undefined)).toEqual([]);
  });
});
