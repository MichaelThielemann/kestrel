import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { REFERENCES_INSTANCE_STATE } from "@michaelthielemann/kestrel-references-default";
import { SITE_INSTANCE_STATE } from "@michaelthielemann/kestrel-site-default";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { isConverted, rowsOf, serving, started, withDatabase, type Json } from "./__fixtures__/emptyTextSite.ts";

const PROCESS = fileURLToPath(new URL("./emptyTextProcess.fixture.ts", import.meta.url));
const PAGES = 9000;
const SAVED = 30;
const HERO = [{ type: "hero", props: { heading: "", image: null, cta: { type: "external", label: "" } } }];
const INDEXES = { ...SITE_INSTANCE_STATE, ...REFERENCES_INSTANCE_STATE };

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null && child.kill("SIGKILL")) await once(child, "close");
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const dropIndexes = (dataDir: string): void =>
  withDatabase(dataDir, (db) =>
    db.exec(
      Object.keys(INDEXES)
        .map((table) => `DROP TABLE IF EXISTS "${table}"`)
        .join("; "),
    ),
  );

async function dataOf6x(): Promise<string> {
  const dataDir = tempDir("kestrel-minimal-processes-");
  dirs.push(dataDir);
  await (await started(dataDir)).stop();
  withDatabase(dataDir, (db) => {
    db.prepare(
      `
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO pages (id, createdAt, updatedAt, slug__de, title__de, status__de, body__de, seo__de, slug__en, title__en, status__en, body__en, parent)
      SELECT printf('00000000-0000-4000-8000-%012d', i), 1, 2, 'seite-' || i, 'Seite ' || i, 'draft', ?, '{"title":""}', 'page-' || i, '', 'draft', ?, iif(i % 10 = 0, NULL, printf('00000000-0000-4000-8000-%012d', i - i % 10)) FROM n
    `,
    ).run(PAGES - 1, JSON.stringify(HERO), JSON.stringify(HERO));
    db.exec("DELETE FROM kestrel_storage_versions WHERE module = 'content/default'; DROP TABLE content_model");
  });
  dropIndexes(dataDir);
  return dataDir;
}

function processOf(
  dataDir: string,
  name: string,
  first: number,
): Promise<{ savedMeanwhile: number; warned: string[] }> {
  const child = spawn(process.execPath, ["--no-warnings", PROCESS, dataDir, name, String(first), String(SAVED)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let [output, errors] = ["", ""];
  child.stdout.on("data", (data: Buffer) => void (output += data.toString()));
  child.stderr.on("data", (data: Buffer) => void (errors += data.toString()));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(boundaryCast(JSON.parse(output.trim().split("\n").at(-1) ?? ""), "json"))
        : reject(new Error(errors)),
    );
  });
}

const OF_THE_ROW = new Set(["id", "createdAt", "updatedAt", "checkedAt"]);
const indexes = (dataDir: string): Record<string, string[]> =>
  Object.fromEntries(
    ["site_paths", "site_docs", "references_index"].map((table) => [
      table,
      rowsOf(dataDir, table)
        .map((row) => JSON.stringify(Object.entries(row).filter(([column]) => !OF_THE_ROW.has(column))))
        .sort(),
    ]),
  );

const isNulled = ({ body__de, body__en, title__en }: Json): boolean =>
  !`${String(body__de)}${String(body__en)}`.includes('""') && title__en === "";

describe("examples/minimal: a database of 6.x with empty texts in thousands of pages", { timeout: 300_000 }, () => {
  it("is converted by two processes that start at once and save meanwhile, without losing a save, a path or a reference", async () => {
    const dataDir = await dataOf6x();
    const reports = await Promise.all([processOf(dataDir, "eins", 100), processOf(dataDir, "zwei", 2900)]);
    expect(reports.reduce((sum, { savedMeanwhile }) => sum + savedMeanwhile, 0)).toBeGreaterThan(0);

    const pages = rowsOf(dataDir, "pages");
    expect(pages).toHaveLength(PAGES);
    expect(pages.filter((row) => !isNulled(row))).toEqual([]);
    const saved = pages.filter(({ title__de }) => /^(eins|zwei) /.test(String(title__de)));
    expect(saved.map(({ slug__de }) => slug__de)).toEqual([
      ...Array.from({ length: SAVED }, (_, i) => `eins-${100 + i}`),
      ...Array.from({ length: SAVED }, (_, i) => `zwei-${2900 + i}`),
    ]);
    expect(pages.filter(({ updatedAt }) => updatedAt !== 2)).toEqual(saved);

    const kept = indexes(dataDir);
    expect(kept.site_paths?.length).toBeGreaterThanOrEqual(PAGES);
    expect(kept.references_index).toHaveLength(PAGES - PAGES / 10);
    dropIndexes(dataDir);
    const again = await serving(dataDir);
    await again.settled();
    await again.stop();
    expect(kept).toEqual(indexes(dataDir));
  });

  it("is complete in the replica that was written while it was converted", async () => {
    const dataDir = await dataOf6x();
    const config = (use: string, own: Json): Json =>
      use === "replication-sqlite" ? { ...own, file: join(dataDir, "kestrel.db") } : own;
    const site = await serving(dataDir, { config });
    let synced = 0;
    for (; !isConverted(dataDir); synced++) await site.scheduled("replicate");
    await site.settled();
    await site.scheduled("replicate");
    expect(synced).toBeGreaterThan(0);
    await site.stop();

    const other = tempDir("kestrel-minimal-restored-");
    dirs.push(other);
    cpSync(join(dataDir, "blobs"), join(other, "blobs"), { recursive: true });
    const restored = await started(other, {
      config: (use, own) => (use === "replication-sqlite" ? { ...own, file: join(other, "kestrel.db") } : own),
    });
    await restored.stop();
    expect(rowsOf(other, "pages")).toEqual(rowsOf(dataDir, "pages"));
  });
});
