import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { slugLengthFindings } from "./dataSlugLength.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let dir: string;
const projectRoots: string[] = [];
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-slug-length-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function contentProjectRoot(config: Record<string, unknown>): Promise<string> {
  const root = tempDir(".tmp-slug-length-test-", join(PROJECT_ROOT, "__fixtures__"));
  projectRoots.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  await writeFile(
    join(root, "kestrel.config.ts"),
    `export default { modules: [{ use: "@michaelthielemann/kestrel-content-default", config: ${JSON.stringify(config)} }], triggers: [] };\n`,
  );
  return root;
}

describe("data/slug-length", () => {
  it("lists a stored slug above the bound with entry, field, length and bound, and none at it", async () => {
    const root = await contentProjectRoot({
      locales: ["de", "en"],
      types: { pages: { kind: "multi", fields: { slug: { type: "slug", localized: true }, title: { type: "text" } } } },
    });
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("pages", { slug__de: "string", slug__en: "string", title: "string" });
    await db.createOne("pages", {
      id: "long",
      slug__de: "a".repeat(255),
      slug__en: "b".repeat(256),
      title: "c".repeat(2000),
    });
    db.close();
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/slug-length") ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      tier: "data",
      severity: "warning",
      fix: { kind: "none" },
      where: { path: "pages" },
      docs: upgradingDocs("data-slug-length"),
    });
    expect(found[0]?.message).toContain(
      '1 stored slug(s) of "pages" are longer than 255 characters: long (slug__en, 256 characters)',
    );
    expect(found[0]?.message).not.toContain("slug__de");
    expect(result.exitCode).toBe(0);
  });

  it("names at most ten, and skips a type without a table or a slug field", async () => {
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("pages", { slug: "string" });
    for (let i = 0; i < 12; i++)
      await db.createOne("pages", { id: `p${String(i).padStart(2, "0")}`, slug: "a".repeat(2000 + i) });
    db.close();
    const model = {
      types: {
        pages: { fields: { slug: { slug: true } } },
        ghosts: { fields: { slug: { slug: true } } },
        notes: { fields: { text: {} } },
      },
    };
    const found = slugLengthFindings(file, model);
    expect(found.map((f) => f.where.path)).toEqual(["pages"]);
    expect(found[0]?.message).toContain("p11 (slug, 2011 characters)");
    expect(found[0]?.message).not.toContain("p01 (");
    expect(found[0]?.message).toContain("and 2 more");
    expect(slugLengthFindings(file, undefined)).toEqual([]);
  });
});
