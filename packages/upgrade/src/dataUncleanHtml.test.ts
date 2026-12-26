import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { uncleanHtmlFindings } from "./dataUncleanHtml.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EVIL = '<p onclick="alert(1)">ok<script>alert(2)</script></p>';
const html = { type: "string", format: "html" };
const body = { type: "array", items: { allOf: [{ properties: { text: html, note: { type: "string" } } }] } };

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-unclean-html-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function projectRoot(schemas: Record<string, unknown>): Promise<string> {
  const root = tempDir(".tmp-unclean-html-test-", join(PROJECT_ROOT, "__fixtures__"));
  projectRoots.push(root);
  const modules = [
    { use: "@michaelthielemann/kestrel-content-default", config: { locales: ["de", "en"], types: { notes: { kind: "multi", fields: { body: { type: "json", localized: true }, teaser: "text" } } } } },
    { use: "@michaelthielemann/kestrel-validate-jsonschema", config: { schemas } },
  ];
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  await writeFile(join(root, "body.json"), JSON.stringify(body));
  await writeFile(join(root, "kestrel.config.ts"), `export default { modules: ${JSON.stringify(modules)}, triggers: [] };\n`);
  return root;
}

describe("data/unclean-html", () => {
  it("lists entry, language, place and what cleaning takes out, and leaves clean and unmarked text out", async () => {
    const root = await projectRoot({ "notes.body": "body.json", "notes.teaser": html });
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body__de: "json", body__en: "json", teaser: "string" });
    await db.createOne("notes", { id: "a", body__de: [{ text: "<p>clean</p>", note: EVIL }], body__en: [{ text: "ok" }, { text: EVIL }], teaser: "a<br>b" });
    await db.createOne("notes", { id: "b", body__de: null, body__en: null, teaser: '<a href="javascript:alert(1)">x</a>' });
    db.close();
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter(({ rule }) => rule === "data/unclean-html") ?? [];
    expect(found.map(({ severity, where, docs }) => [severity, where.path, docs])).toEqual([
      ["warning", "notes.body", upgradingDocs("data-unclean-html")],
      ["warning", "notes.teaser", upgradingDocs("data-unclean-html")],
    ]);
    expect(found[0]?.message).toBe('1 stored text(s) of "notes.body" lose markup when they are cleaned, and are read uncleaned until then: a (body__en/1/text: onclick on <p>, <script>)');
    expect(found[1]?.message).toContain("b (teaser: href on <a>)");
    expect(result.exitCode).toBe(0);
  });

  it("names at most ten, and says when a schema cannot be used", async () => {
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body: "json" });
    for (let i = 0; i < 12; i++) await db.createOne("notes", { id: `n${String(i).padStart(2, "0")}`, body: [{ text: EVIL }] });
    db.close();
    const [found] = uncleanHtmlFindings(file, dir, { schemas: { "notes.body": body, "ghosts.body": body } }, undefined);
    expect(found?.message).toMatch(/^12 stored text\(s\) .*n09 \(body\/0\/text: [^)]*\), and 2 more$/);
    const [unread] = uncleanHtmlFindings(file, dir, { schemas: { "notes.body": "gone.json" } }, undefined);
    expect(unread).toMatchObject({ id: "data/unclean-html:notes.body:unread", severity: "warning" });
    expect(unread?.message).toContain('the stored HTML of "notes.body" was not checked');
    expect(uncleanHtmlFindings(file, dir, undefined, undefined)).toEqual([]);
  });
});
