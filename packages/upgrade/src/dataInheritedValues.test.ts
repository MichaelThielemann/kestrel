import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import type { DataContentModel, UpgradePlugin } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EMPTY = "data/inherited-values";
const HIDDEN = "data/inherited-noindex";

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-inherited-test-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function project(modules?: unknown[]): Promise<string> {
  const root = tempDir(".tmp-data-inherited-test-", join(PROJECT_ROOT, "__fixtures__"));
  projectRoots.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  if (modules !== undefined) await writeFile(join(root, "kestrel.config.ts"), `export default { modules: ${JSON.stringify(modules)}, triggers: [] };\n`);
  return root;
}

const localized = (type: string): { type: string; localized: true } => ({ type, localized: true });
const FIELDS = { slug: localized("slug"), title: localized("text"), teaser: localized("text"), body: localized("json"), seo: localized("json"), wide: localized("boolean"), status: { ...localized("enum"), options: ["draft", "published"] }, code: { type: "text" } };
const CONTENT = { use: "@michaelthielemann/kestrel-content-default", config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: { kind: "multi", fields: FIELDS } } } };
const delivery = (config: Record<string, unknown> = {}) => ({ use: "@michaelthielemann/kestrel-delivery-static", config: { types: { pages: {} }, ...config } });

const GERMAN = { slug__de: "preise", title__de: "Preise", teaser__de: "Ab 5", body__de: [{ type: "text", text: "Alle Preise" }], status__de: "published" };
const ENGLISH = { slug__en: "prices", title__en: "Prices", status__en: "published" };

async function store(rows: Array<Record<string, unknown> & { id: string }>, type = "pages"): Promise<void> {
  const db = createPersistenceSqlite({ file });
  const columns = Object.entries(FIELDS).flatMap(([field, { type: declared }]) => (field === "code" ? [field] : [`${field}__de`, `${field}__en`]).map((column) => [column, declared === "json" || declared === "boolean" ? declared : "string"] as const));
  await db.ensureCollection(type, Object.fromEntries(columns));
  for (const row of rows) await db.createOne(type, row);
  db.close();
}

async function found(root: string, plugins?: UpgradePlugin[]) {
  const result = await runDataStep(file, root, plugins);
  return { exitCode: result.exitCode, findings: result.report?.findings.filter(({ rule }) => rule === EMPTY || rule === HIDDEN) ?? [] };
}

describe("published translations with fields only the default language fills", () => {
  it("names the entry, the language and the fields, and leaves out what shows nothing on either side", async () => {
    await store([
      { id: "gap", ...GERMAN, ...ENGLISH, seo__de: { title: "", noindex: false }, wide__de: false },
      { id: "own", ...GERMAN, ...ENGLISH, teaser__en: "From 5", body__en: [{ type: "text", text: "All prices" }] },
      { id: "emptied", ...GERMAN, ...ENGLISH, teaser__en: "", body__en: [] },
      { id: "draft", ...GERMAN, ...ENGLISH, status__en: "draft" },
      { id: "draft-source", ...GERMAN, ...ENGLISH, status__de: "draft" },
      { id: "untranslated", ...GERMAN },
      { id: "no-address", ...GERMAN, ...ENGLISH, slug__en: null },
    ]);
    const { exitCode, findings } = await found(await project([CONTENT, delivery()]));
    expect(exitCode).toBe(0);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ rule: EMPTY, severity: "info", tier: "data", where: { path: "pages" }, fix: { kind: "none" }, docs: upgradingDocs("data-inherited-values") });
    expect(findings[0]?.message).toBe('1 published translation(s) of "pages" have fields without a value that the default language "de" fills: gap (en): teaser, body; 6.x shows the value of "de" there, and from 7.0 on the page shows none');
  });

  it("warns of a translation that is hidden from search engines only by the default language", async () => {
    await store([
      { id: "hidden", ...GERMAN, ...ENGLISH, teaser__en: "From 5", body__en: [{ type: "text", text: "All prices" }], seo__de: { noindex: true } },
      { id: "chosen", ...GERMAN, ...ENGLISH, teaser__en: "From 5", body__en: [{ type: "text", text: "All prices" }], seo__de: { noindex: true }, seo__en: { noindex: true } },
      { id: "open", ...GERMAN, ...ENGLISH, teaser__en: "From 5", body__en: [{ type: "text", text: "All prices" }], seo__de: { description: "Alle Preise" } },
    ]);
    const { exitCode, findings } = await found(await project([CONTENT, delivery()]));
    expect(exitCode).toBe(0);
    expect(findings.map(({ rule, severity }) => [rule, severity])).toEqual([[HIDDEN, "warning"], [EMPTY, "info"]]);
    expect(findings[0]?.message).toContain('hides the page from search engines: hidden (en); 6.x hides them as well, and from 7.0 on search engines, sitemap.xml and llms.txt get them');
    expect(findings[0]?.suggestion).toContain("before the update");
    expect(findings[0]?.docs).toBe(upgradingDocs("data-inherited-noindex"));
    expect(findings[1]?.message).toContain("fills: open (en): seo;");
  });

  it("names twenty entries and the number of the others", async () => {
    await store(Array.from({ length: 23 }, (_, i) => ({ id: `p${String(i).padStart(2, "0")}`, ...GERMAN, ...ENGLISH, slug__de: `preise-${i}`, slug__en: `prices-${i}` })));
    const { findings } = await found(await project([CONTENT, delivery()]));
    expect(findings[0]?.message).toContain('23 published translation(s) of "pages"');
    expect(findings[0]?.message).toContain("p19 (en): teaser, body; and 3 more;");
    expect(findings[0]?.message).not.toContain("p20");
  });

  it("reads the slug, status and SEO field the delivery config names", async () => {
    await store([{ id: "hidden", title__de: "preise", title__en: "prices", teaser__de: "live", teaser__en: "live", body__de: { noindex: true } }]);
    const { findings } = await found(await project([CONTENT, delivery({ types: { pages: { slugField: "title", statusField: "teaser", publishedValue: "live" } }, llms: { seoField: "body" } })]));
    expect(findings.map(({ rule }) => rule)).toEqual([HIDDEN]);
  });

  it("reports nothing while the pages keep the fallback, without delivered pages and with one language", async () => {
    await store([{ id: "gap", ...GERMAN, ...ENGLISH }]);
    expect((await found(await project([CONTENT, delivery({ fallback: true })]))).findings).toEqual([]);
    expect((await found(await project([CONTENT]))).findings).toEqual([]);
    expect((await found(await project([{ ...CONTENT, config: { ...CONTENT.config, locales: ["de"] } }, delivery()]))).findings).toEqual([]);
  });

  it("reads the routed types a plugin's dataModel hook supplies, by the conditions of their routes", async () => {
    await store([{ id: "gap", ...GERMAN, ...ENGLISH }]);
    const root = await project();
    const types: DataContentModel["types"] = { pages: { fields: { slug: { localized: true }, title: { localized: true }, teaser: { localized: true }, status: { localized: true } } } };
    const plugin = (routes: DataContentModel["routes"]): UpgradePlugin => ({
      kind: "test-plugin",
      detect: (candidate) => candidate === root,
      load: () => Promise.resolve({ issues: [] }),
      dataModel: () => Promise.resolve({ locales: ["de", "en"], defaultLocale: "de", types, ...(routes === undefined ? {} : { routes }) }),
    });
    expect((await found(root, [plugin({ pages: { liveWhen: { status: "published" } } })])).findings.map(({ message }) => message)).toEqual([expect.stringContaining("gap (en): teaser;")]);
    expect((await found(root, [plugin(undefined)])).findings).toEqual([]);
  });
});
