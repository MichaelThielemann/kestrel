import { rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDataStep } from "./data.ts";
import { unstorableCharacterFindings } from "./dataUnstorable.ts";
import { renderMigrate } from "./migrate.ts";
import type { DataContentModel } from "./plugin.ts";
import { renderHuman, renderJson } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RULE = "data/unstorable-characters";

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-unstorable-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

function store(table: string, rows: ReadonlyArray<Record<string, string | null>>): void {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const db = new DatabaseSync(file);
  try {
    db.exec(
      `CREATE TABLE "${table}" (${columns.map((column) => `"${column}" TEXT${column === "id" ? " PRIMARY KEY" : ""}`).join(", ")})`,
    );
    const insert = db.prepare(
      `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    );
    db.exec("BEGIN");
    for (const row of rows) insert.run(...columns.map((column) => row[column] ?? null));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

const MODEL: DataContentModel = {
  locales: ["de", "en"],
  types: {
    pages: {
      fields: {
        title: { localized: true, type: "string" },
        body: { type: "string" },
        seo: { type: "json" },
        rank: { type: "number" },
      },
    },
    ghosts: { fields: { title: { type: "string" } } },
  },
};

async function contentProjectRoot(): Promise<string> {
  const root = tempDir(".tmp-unstorable-test-", join(PROJECT_ROOT, "__fixtures__"));
  projectRoots.push(root);
  const config = {
    locales: ["de", "en"],
    types: { pages: { kind: "multi", fields: { title: { type: "text", localized: true }, seo: { type: "json" } } } },
  };
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  await writeFile(
    join(root, "kestrel.config.ts"),
    `export default { modules: [{ use: "@michaelthielemann/kestrel-content-default", config: ${JSON.stringify(config)} }], triggers: [] };\n`,
  );
  return root;
}

describe("data/unstorable-characters", () => {
  it("names a text cut at U+0000 with its place, what is read and the full stored text", async () => {
    store("pages", [
      { id: "p1", title__de: "Unsere\0 Angebote\nim Juni", title__en: "Offers", seo: null },
      { id: "p2", title__de: "Kontakt", title__en: "Contact", seo: null },
    ]);
    const result = await runDataStep(file, await contentProjectRoot());
    const found = result.report?.findings.filter((f) => f.rule === RULE) ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: `${RULE}:pages.title__de:p1`,
      severity: "warning",
      tier: "data",
      fix: { kind: "manual" },
      where: { path: "pages.title__de" },
      docs: upgradingDocs("data-unstorable-characters"),
    });
    expect(found[0]?.message).toContain('"pages/p1", field "title" in "de"');
    expect(found[0]?.message).toContain('it reads as "Unsere", and stored is "Unsere\\u0000 Angebote\\nim Juni"');
    expect(found[0]?.suggestion).toContain("before it, enter the stored text again by hand");
    expect(result.exitCode).toBe(0);
  });

  it("gives every cut text in full, however long it is and however many there are", () => {
    const long = `short\0${"x".repeat(20_000)}end`;
    store(
      "pages",
      Array.from({ length: 30 }, (_, i) => ({ id: `p${String(i).padStart(2, "0")}`, body: long })),
    );
    const found = unstorableCharacterFindings(file, MODEL);
    expect(found).toHaveLength(30);
    expect(found.every((f) => f.message.endsWith(`${"x".repeat(20_000)}end"`))).toBe(true);
  });

  it("lists the places in JSON fields, where nothing is cut", () => {
    store("pages", [
      { id: "p1", seo: JSON.stringify({ title: "a\0b", tags: ["fine", "c\ud800d"] }) },
      {
        id: "p2",
        seo: JSON.stringify({ title: "the characters \\u0000 and \\ud800 written out, and a whole pair 😀" }),
      },
    ]);
    const found = unstorableCharacterFindings(file, MODEL);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "info", fix: { kind: "none" }, where: { path: "pages" } });
    expect(found[0]?.message).toContain(
      '2 stored text(s) of "pages" in JSON fields hold U+0000 or a surrogate without its partner: p1 (field "seo", /title), p1 (field "seo", /tags/1)',
    );
  });

  it(
    "names the first places of a value with very many and counts the others, in time with their number",
    { timeout: 60_000 },
    () => {
      const name = "k".repeat(3_000_000);
      store("pages", [
        { id: "p1", seo: JSON.stringify({ [name]: Array.from({ length: 200_000 }, () => "\0") }) },
        { id: "p2", seo: JSON.stringify(["\0"]) },
      ]);
      const found = unstorableCharacterFindings(file, MODEL);
      expect(found).toHaveLength(1);
      const { message = "" } = found[0] ?? {};
      expect(message).toContain('200001 stored text(s) of "pages"');
      expect(message.match(/p1 \(field "seo", \/k{511}\u2026k+\/\d+\)/g)).toHaveLength(20);
      expect(message).toMatch(/\/19\), and 199981 more$/);
    },
  );

  it("gives every cut text of very many rows", { timeout: 60_000 }, () => {
    store(
      "pages",
      Array.from({ length: 150_000 }, (_, i) => ({ id: `p${i}`, body: "a\0" })),
    );
    expect(unstorableCharacterFindings(file, MODEL)).toHaveLength(150_000);
  });

  it("lists the texts with U+FFFD, which a text column keeps for a surrogate without its partner", () => {
    store("pages", [
      { id: "p1", body: "x\ud83d" },
      { id: "p2", body: "x😀" },
    ]);
    const found = unstorableCharacterFindings(file, MODEL);
    expect(found.map((f) => f.severity)).toEqual(["info"]);
    expect(found[0]?.message).toContain('1 stored text(s) of "pages" hold U+FFFD');
    expect(found[0]?.message).toContain('p1 (field "body")');
  });

  it("reads the texts of the media items and the names of versions, also without a content model", () => {
    store("media_items", [{ id: "m1", alt: JSON.stringify({ de: "Haus\0" }), title: null }]);
    store("revisions_entries", [{ id: "r1", label: "Stand\0 Juni" }]);
    store("revisions_heads", [{ id: "pages\0p1\0de", collection: "pages" }]);
    const found = unstorableCharacterFindings(file, undefined);
    expect(found.map((f) => f.where.path)).toEqual(["media_items", "revisions_entries.label"]);
    expect(found[0]?.message).toContain('m1 (field "alt", /de)');
    expect(found[1]?.message).toContain('stored is "Stand\\u0000 Juni"');
  });

  it("reads the comments of the workflow and the names of accounts, each with what to do about it", () => {
    store("workflow_history", [
      { id: "h1", comment: "Bitte\0 pr\u00fcfen" },
      { id: "h2", comment: null },
    ]);
    store("authn_users", [
      { id: "u1", username: "ada\0b" },
      { id: "u2", username: "bob" },
    ]);
    const found = unstorableCharacterFindings(file, undefined);
    expect(found.map((f) => [f.id, f.severity])).toEqual([
      [`${RULE}:workflow_history.comment:h1`, "warning"],
      [`${RULE}:authn_users.username:u1`, "warning"],
    ]);
    expect(found[0]?.message).toContain('stored is "Bitte\\u0000 pr\u00fcfen"');
    expect(found[0]?.suggestion).toMatch(/^nothing has to be done: no save writes a comment/);
    expect(found[1]?.message).toContain('it reads as "ada", and stored is "ada\\u0000b"');
    expect(found[1]?.suggestion).toMatch(/^the account signs in with the name as it is read/);
  });

  it("reads a field without a declared type as text and as JSON", () => {
    store("pages", [{ id: "p1", body: "a\0b", seo: JSON.stringify({ title: "c\0d" }) }]);
    const found = unstorableCharacterFindings(file, { types: { pages: { fields: { body: {}, seo: {} } } } });
    expect(found.map((f) => f.id)).toEqual([`${RULE}:pages.body:p1`, `${RULE}:pages:json`]);
  });

  it("prints no character a terminal acts on, in the report and in its JSON", async () => {
    store("pages", [{ id: "p\u001b[2J", title__de: "a\0b\u001b[31m\u009b2J\u2028c", title__en: null, seo: null }]);
    const { report } = await runDataStep(file, await contentProjectRoot());
    if (report === undefined) throw new Error("no report");
    const wrong = {
      ...report,
      findings: report.findings.map((f) => ({ ...f, message: `${f.message} \u001b]0;x\u0007\u009b2J\nsecond line` })),
    };
    for (const printed of [renderHuman(report), renderJson(report), renderHuman(wrong), renderJson(wrong)])
      expect(printed).not.toMatch(/[^\P{Cc}\n]|[\u2028\u2029]/u);
    expect(renderHuman(report)).toContain('stored is "a\\u0000b\\u001b[31m\\u009b2J\\u2028c"');
    expect(renderHuman(wrong)).toContain("\nsecond line");
    expect(JSON.parse(renderJson(wrong))).toEqual(JSON.parse(JSON.stringify(wrong)));
  });

  it("prints the report of migrate without such a character too", () => {
    const printed = renderMigrate({
      schema: 1,
      tool: { name: "kestrel-upgrade", version: "1.0.0" },
      command: "migrate",
      db: "kestrel.db",
      blobsDir: "blobs",
      applied: true,
      modules: [],
      notes: ['the name "a\u001b[2J"'],
    });
    expect(printed.split("\n")[0]).toBe('note: the name "a\\u001b[2J"');
  });
});
