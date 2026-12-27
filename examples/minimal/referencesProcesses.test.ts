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

const running: AbortController[] = [];
const sites: Array<{ dir: string; close: () => void }> = [];
afterEach(() => {
  for (const ending of running.splice(0)) ending.abort();
  for (const { dir, close } of sites.splice(0)) {
    close();
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Work {
  runs: number;
  missing: number;
  refused: number;
  users: number | null;
}

async function together(file: string, processes: Record<string, "plain" | "marked">): Promise<Record<string, Work>> {
  const names = Object.keys(processes);
  const ending = new AbortController();
  running.push(ending);
  const work = names.map(async (name): Promise<[string, Work]> => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--no-warnings", PROCESS, file, name, names.join(","), processes[name] ?? "plain"],
      { signal: ending.signal },
    );
    return [name, boundaryCast<Work>(JSON.parse(stdout), "json")];
  });
  return Object.fromEntries(await Promise.all(work));
}

async function siteFile(): Promise<string> {
  const dir = tempDir("kestrel-references-processes-");
  const file = join(dir, "kestrel.db");
  const db = createPersistenceSqlite({ file });
  sites.push({ dir, close: () => db.close() });
  const content = await createContentDefault(
    {
      types: {
        pages: { kind: "multi", fields: { title: "text", parent: { type: "ref", to: "pages" }, body: "json" } },
      },
    },
    db,
  );
  const body = { image: "kept" };
  const first = expectOk(await content.create("pages", { title: "first", body }));
  expectOk(await content.update("pages", first.id, { parent: first.id }));
  for (let n = 1; n < PAGES; n++)
    expectOk(await content.create("pages", { title: `page ${n}`, parent: first.id, body }));
  expectOk(await createReferencesDefault({ targets: { pages: { content: "pages" } } }, content, db).reconcile());
  return file;
}

describe(
  "processes on one database file, of which one saves pages and the others build the reference index",
  { timeout: 120_000 },
  () => {
    it.each([1, 2])(
      "leave no reference of a stored page out at any time and no other one at the end, with %i that build it",
      async (builders) => {
        const file = await siteFile();
        const { save } = await together(file, {
          save: "plain",
          ...Object.fromEntries(Array.from({ length: builders }, (_, n) => [`build-${n}`, "plain"])),
        });
        expect(save?.missing).toBe(0);

        const stored = new DatabaseSync(file, { readOnly: true });
        const rows = (sql: string): string[] =>
          stored
            .prepare(sql)
            .all()
            .map((row) => JSON.stringify({ ...row }))
            .sort();
        expect(rows("SELECT fromId AS page, toId AS parent FROM references_index")).toEqual(
          rows("SELECT id AS page, parent FROM pages"),
        );
        stored.close();
      },
    );

    it("refuse to say who uses a file rather than leave a page out, while a process saves that does not know the reference", async () => {
      const file = await siteFile();
      const { ask } = await together(file, { save: "plain", ask: "marked" });
      expect(ask?.missing).toBe(0);
      expect(ask?.refused).toBeGreaterThan(0);
      expect(ask?.users).toBe(PAGES);
    });
  },
);
