import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createReferencesDefault } from "@michaelthielemann/kestrel-references-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const PROCESS = fileURLToPath(new URL("./referencesProcess.fixture.ts", import.meta.url));
const PAGES = 30;
const WORKING_MS = 3000;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function processOn(file: string, role: "build" | "save"): Promise<{ runs: number; missing: number }> {
  const { stdout } = await promisify(execFile)(process.execPath, ["--no-warnings", PROCESS, file, role, String(WORKING_MS)]);
  return boundaryCast(JSON.parse(stdout), "json");
}

describe("processes on one database file, of which one saves pages and the others build the reference index", { timeout: 120_000 }, () => {
  it.each([1, 2])("leave no reference of a stored page out at any time and no other one at the end, with %i that build it", async (builders) => {
    const dir = tempDir("kestrel-references-processes-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const db = createPersistenceSqlite({ file });
    const content = await createContentDefault({ types: { pages: { kind: "multi", fields: { title: "text", parent: { type: "ref", to: "pages" } } } } }, db);
    const first = expectOk(await content.create("pages", { title: "first" }));
    expectOk(await content.update("pages", first.id, { parent: first.id }));
    for (let n = 1; n < PAGES; n++) expectOk(await content.create("pages", { title: `page ${n}`, parent: first.id }));
    expectOk(await createReferencesDefault({ targets: { pages: { content: "pages" } } }, content, db).reconcile());
    db.close();

    const [saver, ...built] = await Promise.all([processOn(file, "save"), ...Array.from({ length: builders }, () => processOn(file, "build"))]);
    expect(saver.runs).toBeGreaterThan(20);
    expect(built.every(({ runs }) => runs > 5)).toBe(true);
    expect(saver.missing).toBe(0);

    const stored = new DatabaseSync(file, { readOnly: true });
    const rows = (sql: string): string[] => stored.prepare(sql).all().map((row) => JSON.stringify({ ...row })).sort();
    expect(rows("SELECT fromId AS page, toId AS parent FROM references_index")).toEqual(rows("SELECT id AS page, parent FROM pages"));
    stored.close();
  });
});
