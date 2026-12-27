import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let dir: string;
const projectRoots: string[] = [];
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-undelivered-test-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function project(modules: unknown[]): Promise<string> {
  const root = tempDir(".tmp-data-undelivered-test-", join(PROJECT_ROOT, "__fixtures__"));
  projectRoots.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  await writeFile(
    join(root, "kestrel.config.ts"),
    `export default { modules: ${JSON.stringify(modules)}, triggers: [] };\n`,
  );
  return root;
}

const DELIVERY = { use: "@michaelthielemann/kestrel-delivery-static", config: { types: { pages: {} } } };
const CONTENT = {
  use: "@michaelthielemann/kestrel-content-default",
  config: {
    locales: ["de", "en"],
    types: { pages: { kind: "multi", fields: { title: { type: "text", localized: true } } } },
  },
};

async function storeStatus(
  file: string,
  rows: Array<{ type: string; locale: string; state: string; count?: number }>,
): Promise<void> {
  const db = createPersistenceSqlite({ file });
  await db.ensureCollection("delivery_publish_status", {
    type: "string",
    docId: "string",
    locale: "string",
    state: "string",
  });
  let n = 0;
  for (const { type, locale, state, count = 1 } of rows) {
    for (let i = 0; i < count; i++)
      await db.createOne("delivery_publish_status", {
        id: `${type}/${n}/${locale}`,
        type,
        docId: String(n++),
        locale,
        state,
      });
  }
  db.close();
}

describe("data/undelivered-outputs", () => {
  it("counts the rows that are not deleted per type and locale outside the configured types and locales", async () => {
    const root = await project([CONTENT, DELIVERY]);
    const file = join(dir, "kestrel.db");
    await storeStatus(file, [
      { type: "pages", locale: "de", state: "live", count: 3 },
      { type: "pages", locale: "en", state: "error" },
      { type: "pages", locale: "fr", state: "live", count: 2 },
      { type: "pages", locale: "fr", state: "deleted", count: 4 },
      { type: "posts", locale: "de", state: "live", count: 5 },
      { type: "posts", locale: "en", state: "draft" },
      { type: "posts", locale: "de", state: "deleted" },
    ]);
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/undelivered-outputs") ?? [];
    expect(result.exitCode).toBe(0);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      severity: "warning",
      tier: "data",
      fix: { kind: "none" },
      where: { path: "delivery_publish_status" },
      docs: upgradingDocs("data-undelivered-outputs"),
    });
    expect(found[0]?.message).toContain("8 published output(s)");
    expect(found[0]?.message).toContain("pages in locale fr: 2");
    expect(found[0]?.message).toContain("posts in locale de: 5");
    expect(found[0]?.message).toContain("posts in locale en: 1");
    expect(found[0]?.message).not.toContain("pages in locale de");
    expect(found[0]?.message).not.toContain("pages in locale en");
  });

  it('delivers the locale "" of a model without locales and reports a row of any other locale', async () => {
    const root = await project([
      {
        use: "@michaelthielemann/kestrel-content-default",
        config: { types: { pages: { kind: "multi", fields: { title: { type: "text" } } } } },
      },
      DELIVERY,
    ]);
    const file = join(dir, "kestrel.db");
    await storeStatus(file, [
      { type: "pages", locale: "", state: "live", count: 2 },
      { type: "pages", locale: "de", state: "live" },
    ]);
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/undelivered-outputs") ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain("1 published output(s)");
    expect(found[0]?.message).toContain("pages in locale de: 1");
  });

  it("reports nothing when every row is delivered, deleted, or the table or the module is absent", async () => {
    const delivered = join(dir, "delivered.db");
    await storeStatus(delivered, [
      { type: "pages", locale: "de", state: "live" },
      { type: "pages", locale: "en", state: "live" },
      { type: "posts", locale: "fr", state: "deleted" },
    ]);
    const root = await project([CONTENT, DELIVERY]);
    expect(
      (await runDataStep(delivered, root)).report?.findings.filter((f) => f.rule === "data/undelivered-outputs"),
    ).toEqual([]);

    const empty = join(dir, "empty.db");
    const db = createPersistenceSqlite({ file: empty });
    await db.ensureCollection("other", { name: "string" });
    db.close();
    expect(
      (await runDataStep(empty, root)).report?.findings.filter((f) => f.rule === "data/undelivered-outputs"),
    ).toEqual([]);

    const withoutModule = await project([CONTENT]);
    const outside = join(dir, "outside.db");
    await storeStatus(outside, [{ type: "posts", locale: "de", state: "live" }]);
    expect(
      (await runDataStep(outside, withoutModule)).report?.findings.filter((f) => f.rule === "data/undelivered-outputs"),
    ).toEqual([]);
  });

  it("is listed among the checks that did not run when the module configs cannot be loaded", async () => {
    const root = tempDir(".tmp-data-undelivered-broken-test-", join(PROJECT_ROOT, "__fixtures__"));
    projectRoots.push(root);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
    await writeFile(join(root, "kestrel.config.ts"), "this is not valid TypeScript {{{\n");
    const file = join(dir, "kestrel.db");
    await storeStatus(file, [{ type: "posts", locale: "de", state: "live" }]);
    const result = await runDataStep(file, root);
    expect(result.report?.findings.find((f) => f.rule === "data/config-load-failed")?.message).toContain(
      "data/undelivered-outputs (delivery-static)",
    );
  });
});
