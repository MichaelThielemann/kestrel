import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { copyFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { NamedTables } from "@michaelthielemann/kestrel";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";
import { allRows } from "../upgradeFixture.fixture.ts";
import { changedTables } from "./migrate.ts";
import { putBackState, takeOver, warnUnlisted, workOf } from "./startedWork.ts";
import type { StartedWork } from "./types.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";

const CUTOVER = `
CREATE TABLE news ("id" TEXT PRIMARY KEY, "title" TEXT);
CREATE INDEX "news_title" ON news ("title");
INSERT INTO news VALUES ('n1', ''), ('n2', 'Kept');
CREATE TABLE pages ("id" TEXT PRIMARY KEY, "title" TEXT);
INSERT INTO pages VALUES ('p1', 'Home');
CREATE TABLE render_status ("id" TEXT PRIMARY KEY, "state" TEXT);
INSERT INTO render_status VALUES ('/', 'live');
CREATE TABLE events_queue ("id" TEXT PRIMARY KEY, "event" TEXT);
INSERT INTO events_queue VALUES ('e1', 'page.updated');
CREATE TABLE authn_users ("id" TEXT PRIMARY KEY, "username" TEXT, "passwordHash" TEXT, "roles" TEXT, "active" INTEGER);
CREATE TABLE authn_sessions ("id" TEXT PRIMARY KEY, "expiresAt" INTEGER);
INSERT INTO authn_sessions VALUES ('s1', 1);
CREATE TABLE kestrel_storage_versions ("id" TEXT PRIMARY KEY, "module" TEXT UNIQUE, "version" TEXT, "migrations" TEXT, "updatedAt" REAL);
INSERT INTO kestrel_storage_versions VALUES ('v1', 'news/default', '6.0.0', '[]', 1), ('v2', 'media/default', '6.0.0', '[]', 1);`;

const RENDERED = "DELETE FROM render_status; INSERT INTO render_status VALUES ('/of-the-copy', 'live')";
const CONVERTED = "UPDATE news SET title = NULL WHERE title = ''";
const marked = (module: string): string =>
  `UPDATE kestrel_storage_versions SET version = '7.0.0', updatedAt = 2 WHERE module = '${module}'`;
const NEWS: NamedTables = { module: "news/default", instanceState: [], settled: ["news"] };
const RENDERER: NamedTables = { module: "render/default", instanceState: ["render_status"], settled: [] };

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

interface Started {
  cutover: string;
  database: string;
  copy: string;
  work: StartedWork;
  taken: string[];
  warnings: string[];
}

async function started(
  atStart: readonly string[],
  named: readonly NamedTables[],
  before: readonly string[] = [CUTOVER],
  undelivered: readonly string[] = [],
): Promise<Started> {
  const dir = tempDir("kestrel-ops-started-");
  const [database, file] = [join(dir, "cutover.db"), join(dir, "started.db")];
  const run = (target: string, statements: readonly string[]): void => {
    const db = new DatabaseSync(target);
    for (const sql of statements) db.exec(sql);
    db.close();
  };
  run(database, before);
  const cutover = join(dir, "kept.db");
  copyFileSync(database, file);
  copyFileSync(database, cutover);
  run(file, ["PRAGMA journal_mode = WAL", ...atStart]);
  const h = createUpdateHarness();
  harnesses.push(h);
  const ctx = await h.context();
  const copy = join(dir, "copy.db");
  copyFileSync(file, copy);
  const work = workOf(ctx, database, { file, named, undelivered, bootMs: 1 });
  return { cutover, database, copy, work, taken: takeOver(ctx, database, work), warnings: h.output.warn };
}

describe("what a start of the release on a copy leaves for the deploy", () => {
  it("takes over the tables a module names with their new columns and indexes, and leaves every other row as it was", async () => {
    const { cutover, database, work, taken } = await started(
      [
        CONVERTED,
        `ALTER TABLE news ADD COLUMN "teaser" TEXT`,
        `CREATE INDEX "news_teaser" ON news ("teaser")`,
        "UPDATE news SET teaser = 'short'",
        RENDERED,
        "INSERT INTO authn_sessions VALUES ('s2', 2)",
      ],
      [NEWS, RENDERER],
    );
    expect(work).toMatchObject({ wrote: ["news"], unnamed: [], takeOver: { tables: ["news"] } });
    expect(taken).toEqual(["news"]);
    expect(changedTables(cutover, database)).toEqual(["news"]);
    expect(allRows(database).news).toEqual([
      { id: "n1", title: null, teaser: "short" },
      { id: "n2", title: "Kept", teaser: "short" },
    ]);
    const db = new DatabaseSync(database, { readOnly: true });
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'news' AND sql IS NOT NULL ORDER BY name",
        )
        .all(),
    ).toEqual([{ name: "news_teaser" }, { name: "news_title" }]);
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    db.close();
  });

  it("takes over a table the module created, and removes one it dropped", async () => {
    const { database } = await started(
      [
        'CREATE TABLE news_texts ("id" TEXT PRIMARY KEY, "text" TEXT)',
        "INSERT INTO news_texts VALUES ('t1', 'moved')",
        "DROP TABLE news",
      ],
      [{ ...NEWS, settled: ["news", "news_texts"] }],
    );
    expect(Object.keys(allRows(database)).sort()).toEqual([
      "authn_sessions",
      "authn_users",
      "events_queue",
      "kestrel_storage_versions",
      "news_texts",
      "pages",
      "render_status",
    ]);
    expect(allRows(database).news_texts).toEqual([{ id: "t1", text: "moved" }]);
  });

  it("takes over the storage version of the module whose tables it takes, and of no other", async () => {
    const { database, work } = await started([CONVERTED, marked("news/default")], [NEWS]);
    expect(work.takeOver).toMatchObject({ tables: ["news"], modules: ["news/default"] });
    expect(allRows(database).kestrel_storage_versions).toMatchObject([
      { module: "media/default", version: "6.0.0" },
      { module: "news/default", version: "7.0.0" },
    ]);
  });

  it("takes over the storage version of a module whose work found nothing to change in the tables it names", async () => {
    const { database, work } = await started([marked("news/default")], [NEWS]);
    expect(work.unnamed).toEqual([]);
    expect(allRows(database).kestrel_storage_versions).toMatchObject([
      { module: "media/default", version: "6.0.0" },
      { module: "news/default", version: "7.0.0" },
    ]);
  });

  it("takes over the storage version a module recorded in a table the cutover database does not have", async () => {
    const { database } = await started(
      [
        CONVERTED,
        `CREATE TABLE kestrel_storage_versions ("id" TEXT PRIMARY KEY, "module" TEXT UNIQUE, "version" TEXT)`,
        "INSERT INTO kestrel_storage_versions VALUES ('v9', 'news/default', '7.0.0')",
      ],
      [NEWS],
      [CUTOVER, "DROP TABLE kestrel_storage_versions"],
    );
    expect(allRows(database).kestrel_storage_versions).toEqual([
      { id: "v9", module: "news/default", version: "7.0.0" },
    ]);
  });

  it.each([
    ["a table no module names", [CONVERTED, "UPDATE pages SET title = 'Changed'"], ["pages"]],
    [
      "the storage version of a module that names no table",
      [CONVERTED, marked("media/default")],
      ["kestrel_storage_versions (media/default)"],
    ],
    [
      "events that wait for their delivery",
      [CONVERTED, "INSERT INTO events_queue VALUES ('e2', 'news.converted')"],
      ["events_queue"],
    ],
  ])(
    "takes nothing over when the start also changed %s, and says what follows and what to do",
    async (_what, atStart, unnamed) => {
      const { cutover, database, work, taken, warnings } = await started(atStart, [NEWS, RENDERER]);
      expect(work).toMatchObject({ unnamed, takeOver: null });
      expect(taken).toEqual([]);
      expect(changedTables(cutover, database)).toEqual([]);
      expect(warnings).toEqual([
        expect.stringMatching(
          new RegExp(
            `^the release changes ${unnamed.join(", ").replace(/[()]/g, "\\$&")} at its start, and no module .* the run is held instead of going back on its own`,
          ),
        ),
      ]);
    },
  );

  it("takes nothing over and says nothing when the start changed only instance state", async () => {
    const { work, warnings } = await started([RENDERED], [NEWS, RENDERER]);
    expect(work).toMatchObject({ wrote: [], unnamed: [], takeOver: null });
    expect(warnings).toEqual([]);
  });

  it("counts a table with the work of persons as stored content though a module names it as instance state, and says which module, which table and what to do", async () => {
    const { work, warnings } = await started(
      [`CREATE TABLE workflow_history ("id" TEXT PRIMARY KEY)`, "INSERT INTO workflow_history VALUES ('h1')"],
      [{ module: "report/default", instanceState: ["workflow_history", "report_state"], settled: [] }],
    );
    expect(work.instanceState).toEqual(["report_state"]);
    expect(work.unnamed).toEqual(["workflow_history"]);
    expect(warnings[0]).toBe(
      "report/default names workflow_history (the approvals and their history) as instance state, but a row there comes from no other stored data, so it counts as stored content and no rollback discards it without a question",
    );
  });
  it("names the events that work it takes over raised and nobody gets, and no event of work the live start does again", async () => {
    const taken = await started([CONVERTED], [NEWS], [CUTOVER], ["news.converted", "news.counted"]);
    expect(taken.warnings).toEqual([
      expect.stringMatching(
        /^the start on the copy raised news\.converted, news\.counted for the work of news\/default, and no pipeline gets it: /,
      ),
    ]);
    const again = await started(
      [CONVERTED, "UPDATE pages SET title = 'Changed'"],
      [NEWS],
      [CUTOVER],
      ["news.converted"],
    );
    expect(again.warnings.join()).not.toContain("news.converted");
  });

  it("names a table that a start for content migrations changed and that is neither theirs nor the work or the state of a module", async () => {
    const model = `CREATE TABLE content_model ("type" TEXT PRIMARY KEY); INSERT INTO content_model VALUES ('pages')`;
    const migrated = [
      "UPDATE pages SET title = 'Migrated'",
      "INSERT INTO events_queue VALUES ('e2', 'migrations.applied')",
      `CREATE TABLE content_migrations ("id" TEXT PRIMARY KEY); INSERT INTO content_migrations VALUES ('m1')`,
      marked("news/default"),
      CONVERTED,
      RENDERED,
    ];
    const h = createUpdateHarness();
    harnesses.push(h);
    const ctx = await h.context();
    const listed = await started([model, ...migrated], [NEWS, RENDERER]);
    warnUnlisted(ctx, listed.copy, listed.database, ["render_status", "content_model"], [NEWS, RENDERER]);
    expect(h.output.warn).toEqual([]);
    const more = await started(
      [model, ...migrated, `CREATE TABLE visits ("id" TEXT PRIMARY KEY); INSERT INTO visits VALUES ('v1')`],
      [NEWS, RENDERER],
    );
    warnUnlisted(ctx, more.copy, more.database, ["render_status", "content_model"], [NEWS, RENDERER]);
    expect(h.output.warn).toEqual([
      expect.stringMatching(
        /^the start that applied the content migrations also changed visits, and the update carries these rows into the app: /,
      ),
    ]);
    expect(h.output.hints).toHaveLength(1);
  });

  it("puts the instance state and the sessions of a promoted copy back to the rows of before its start, and keeps everything else of it", async () => {
    const { cutover, database, copy, work, taken } = await started(
      [
        CONVERTED,
        RENDERED,
        "INSERT INTO authn_sessions VALUES ('s2', 2)",
        `CREATE TABLE render_queue ("id" TEXT PRIMARY KEY)`,
        "INSERT INTO events_queue VALUES ('e2', 'news.converted')",
      ],
      [{ ...RENDERER, instanceState: ["render_status", "render_queue"] }],
    );
    expect([work.takeOver, taken]).toEqual([null, []]);
    putBackState(copy, database, work.instanceState);
    expect(changedTables(cutover, copy)).toEqual(["events_queue", "news"]);
  });

  it("copies a large table without holding it in memory", () => {
    const dir = tempDir("kestrel-ops-large-");
    const [promoted, before, script] = [join(dir, "promoted.db"), join(dir, "before.db"), join(dir, "copy.mjs")];
    const db = new DatabaseSync(before);
    db.exec(`CREATE TABLE render_status ("id" INTEGER PRIMARY KEY, "state" BLOB);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000) INSERT INTO render_status SELECT i, randomblob(16000) FROM n`);
    db.close();
    copyFileSync(before, promoted);
    writeFileSync(
      script,
      `import { putBackState } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "startedWork.ts")).href)};
const start = process.resourceUsage().maxRSS;
putBackState(process.argv[2], process.argv[3], ["render_status"]);
console.log(process.resourceUsage().maxRSS - start);`,
    );
    const grownKiB = Number(
      execFileSync(process.execPath, [script, promoted, before], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    expect(grownKiB).toBeLessThan(32 * 1024);
  });

  it("keeps the empty table of the login sessions when the release is the first with accounts", async () => {
    const without = [CUTOVER, "DROP TABLE authn_sessions", "DROP TABLE authn_users"];
    const { database, copy, work } = await started(
      [
        `CREATE TABLE authn_users ("id" TEXT PRIMARY KEY, "username" TEXT, "passwordHash" TEXT, "roles" TEXT, "active" INTEGER)`,
        `CREATE TABLE authn_sessions ("id" TEXT PRIMARY KEY, "expiresAt" INTEGER)`,
      ],
      [RENDERER],
      without,
    );
    putBackState(copy, database, work.instanceState);
    expect(allRows(copy)).toMatchObject({ authn_users: [], authn_sessions: [] });
  });
});
