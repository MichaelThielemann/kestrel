import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { loadConfig, loadModules } from "../packages/core/src/load.ts";
import { STORAGE_VERSIONS } from "../packages/contracts/src/helpers/shape-migrations.ts";
import { STORED_CONTENT } from "../packages/ops/src/update/instanceStateTables.ts";
import { compareWritten, type Written } from "../packages/ops/src/update/written.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";
import {
  bootCurrent,
  cli,
  copyFixture,
  databaseState,
  exportSettled,
  hashes,
  PROJECT,
  query,
  readManifest,
  ROOT,
  trigger,
  type FixtureCopy,
  type FixtureManifest,
} from "./upgradeFixtureCopy.ts";

const BACKGROUND_WORK_MS = 2000;
const EVERY_FEW_MINUTES = /^\*(\/5)? \* \* \* \*$/;

async function composition(): Promise<{
  instanceState: string[];
  modules: string[][];
  exported: string[];
  frequent: string[];
}> {
  const config = await loadConfig(join(PROJECT, "kestrel.config.ts"));
  const exported: string[] = [];
  for (const { use } of config.modules) {
    const members = boundaryCast<Record<string, unknown>>(
      await import(join(ROOT, "packages", use.replace("@michaelthielemann/kestrel-", ""), "module.ts")),
      "host",
    );
    for (const [name, value] of Object.entries(members))
      if (name.endsWith("_INSTANCE_STATE"))
        exported.push(...Object.keys(boundaryCast<Record<string, string>>(value, "host")));
  }
  const modules = Object.values(await loadModules(PROJECT, config)).flatMap((module) =>
    module.instanceState === undefined ? [] : [Object.keys(module.instanceState)],
  );
  return {
    instanceState: modules.flat(),
    modules,
    exported,
    frequent: config.triggers.flatMap((t) => ("cron" in t && EVERY_FEW_MINUTES.test(t.cron) ? [t.pipeline] : [])),
  };
}

function stateOf(copy: FixtureCopy, to: string): string {
  const db = new DatabaseSync(copy.db);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  copyFileSync(copy.db, to);
  return to;
}

async function startOnce(
  copy: FixtureCopy,
  manifest: FixtureManifest,
  frequent: readonly string[],
  done: () => void = () => undefined,
): Promise<void> {
  const { kestrel } = await bootCurrent(copy, manifest);
  try {
    for (const pipeline of frequent) {
      const run = await kestrel.run(pipeline, { trigger, payload: {} });
      expect(run.status, `${pipeline}: ${JSON.stringify(run.result)}`).toBe(200);
    }
    await new Promise((waited) => setTimeout(waited, BACKGROUND_WORK_MS));
    await exportSettled(copy, []);
    await vi.waitFor(done, { timeout: 30_000, interval: 250 });
  } finally {
    await kestrel.stop();
  }
}

const NEITHER: Readonly<Record<string, string>> = {
  authn_sessions: "login sessions, which every rollback ends",
  images_sizes: "the renditions the stored variants were made with",
  images_variants: "which files the store holds for an image",
  images_jobs: "renditions that wait or failed, for files a person uploaded",
  images_retired: "files of a replaced rendition that are still to be removed from the store",
  images_pruned: "files of a removed rendition that are still to be removed from the store",
};

function declaredTables(): string[] {
  const packages = join(ROOT, "packages");
  const sources = readdirSync(packages).flatMap((name) =>
    readdirSync(join(packages, name))
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => join(packages, name, file)),
  );
  const names = [join(packages, "contracts", "src", "helpers", "shape-migrations.ts"), ...sources].flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/^export const (?!\w*COOKIE)[A-Z_]+ = "([a-z]+(?:_[a-z]+)+)";$/gm)].map(
      (match) => match[1] ?? "",
    ),
  );
  return [...new Set(names)].sort();
}

const changed = ({ content, bookkeeping }: Written): string[] => [...content, ...bookkeeping].sort();

describe.each(["6.0.1", "6.1.0"] as const)(
  "a start of the reference instance on a database taken over from %s",
  (version) => {
    it("changes no table that no module of the composition names as instance state, but for the storage versions", async () => {
      const work = tempDir("kestrel-instance-state-");
      const copy = copyFixture(version, work);
      const manifest = readManifest(version);
      const { instanceState, frequent } = await composition();
      expect(frequent.length).toBeGreaterThan(0);
      const migrated = await cli(["migrate", "--root", PROJECT, "--db", copy.db, "--blobs-dir", copy.blobs, "--json"]);
      expect(migrated.code, migrated.errors).toBe(0);

      const cutover = stateOf(copy, join(work, "cutover.db"));
      await startOnce(copy, manifest, frequent);
      const first = stateOf(copy, join(work, "first.db"));
      const taken = changed(compareWritten(first, cutover, 0, instanceState));
      expect(taken).toContain("delivery_state");
      expect(taken.filter((table) => !instanceState.includes(table))).toEqual([STORAGE_VERSIONS]);

      await startOnce(copy, manifest, frequent);
      expect(compareWritten(stateOf(copy, join(work, "second.db")), first, 0, instanceState).content).toEqual([]);
    }, 60_000);
  },
);

const ROWS_A_START_WRITES_AGAIN: Readonly<Record<string, string | null>> = {
  content_model: `SELECT "type", "format", "fields", "locales" FROM content_model ORDER BY "type"`,
  site_docs: `SELECT "id", "parent", "own", "tail", "strong", "live", "valid" FROM site_docs ORDER BY "id"`,
  site_paths: `SELECT * FROM site_paths ORDER BY "id"`,
  site_runs: null,
  site_meta: `SELECT "hash", "ref" FROM site_meta WHERE "id" = 'routes'`,
  references_index: `SELECT "fromType", "fromId", "field", "locale", "toTarget", "toId", "via", "broken" FROM references_index ORDER BY "fromId", "field", "locale", "toId"`,
  references_meta: `SELECT "id", "hash", "rules" FROM references_meta ORDER BY "id"`,
  references_outdated: null,
  links_index: `SELECT "url", "fromType", "fromId", "field", "locale" FROM links_index ORDER BY "url", "fromId"`,
  images_items: null,
  delivery_publish_status: `SELECT "id", "path", "writtenKeys" FROM delivery_publish_status WHERE "state" = 'live' ORDER BY "id"`,
  delivery_dependencies: null,
  delivery_dependency_sets: `SELECT "output", "keys", "state" FROM delivery_dependency_sets ORDER BY "output"`,
  delivery_state: null,
  delivery_changes: null,
};

describe("the tables that modules name as instance state", () => {
  const work = tempDir("kestrel-instance-state-table-");
  const manifest = readManifest("6.1.0");
  const settledFile = join(work, "settled.db");
  const before: FixtureCopy = { db: join(work, "kestrel.db"), blobs: join(work, "blobs") };
  const lost = new Map<string, Promise<{ rows: Record<string, unknown>; content: string[] }>>();
  let frequent: string[] = [];
  let modules: string[][] = [];

  const rowsAgain = (db: string, tables: readonly string[]): Record<string, unknown> =>
    Object.fromEntries(
      tables.flatMap((table) =>
        ROWS_A_START_WRITES_AGAIN[table] == null ? [] : [[table, query(db, ROWS_A_START_WRITES_AGAIN[table])]],
      ),
    );

  async function afterLosing(tables: readonly string[]): Promise<{ rows: Record<string, unknown>; content: string[] }> {
    const own = join(work, tables.join("-"));
    mkdirSync(own);
    const copy: FixtureCopy = { db: join(own, "kestrel.db"), blobs: join(own, "blobs") };
    copyFileSync(settledFile, copy.db);
    cpSync(before.blobs, copy.blobs, { recursive: true });
    const db = new DatabaseSync(copy.db);
    for (const table of tables) db.exec(`DELETE FROM "${table}"`);
    db.close();
    await startOnce(copy, manifest, [...frequent, "rebuildLinksForUpgradeCheck"], () =>
      expect(hashes(join(copy.blobs, "site"))).toEqual(hashes(join(before.blobs, "site"))),
    );
    return {
      rows: rowsAgain(copy.db, tables),
      content: compareWritten(stateOf(copy, join(own, "after.db")), settledFile, 0, modules.flat()).content,
    };
  }

  beforeAll(async () => {
    copyFixture("6.1.0", work);
    ({ frequent, modules } = await composition());
    expect(
      (await cli(["migrate", "--root", PROJECT, "--db", before.db, "--blobs-dir", before.blobs, "--json"])).code,
    ).toBe(0);
    await startOnce(before, manifest, [...frequent, "rebuildLinksForUpgradeCheck", "renderPagesForUpgradeCheck"]);
    stateOf(before, settledFile);
  }, 60_000);

  it("are those the definitions of the modules and the lists of their packages name alike", async () => {
    const { exported } = await composition();
    expect(modules.flat().sort()).toEqual([...exported].sort());
    expect(modules.flat().sort()).toEqual(Object.keys(ROWS_A_START_WRITES_AGAIN).sort());
  });

  it("leave no table of a package undecided: it is instance state, stored content no module can name as state, or neither for a reason", async () => {
    const types = query(settledFile, "SELECT type FROM content_model").map(({ type }) => String(type));
    const tables = [...new Set([...declaredTables(), ...Object.keys(databaseState(settledFile))])].filter(
      (table) => !types.includes(table) && table !== "media_items",
    );
    expect(tables.length).toBeGreaterThan(40);
    const decided = [...modules.flat(), ...Object.keys(STORED_CONTENT), ...Object.keys(NEITHER)];
    expect(tables.filter((table) => !decided.includes(table))).toEqual([]);
    expect(decided.filter((table, index) => decided.indexOf(table) !== index)).toEqual([]);
    expect(decided.filter((table) => !tables.includes(table))).toEqual([]);
  });

  it.concurrent.each(Object.keys(ROWS_A_START_WRITES_AGAIN))(
    "cost no stored content and no file of the site when the module loses them, and the next start writes them again: %s",
    async (table) => {
      const tables = modules.find((names) => names.includes(table)) ?? [];
      const key = tables.join();
      const loss = lost.get(key) ?? afterLosing(tables);
      lost.set(key, loss);
      const { rows, content } = await loss;
      expect(content).toEqual([]);
      const kept = rowsAgain(settledFile, [table]);
      expect(kept[table]).not.toEqual([]);
      expect(rows[table]).toEqual(kept[table]);
    },
    120_000,
  );
});
