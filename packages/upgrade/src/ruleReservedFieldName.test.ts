import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { RESERVED_FIELDS, createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runCli } from "./cli-run.ts";
import type { SourceRuleContext } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { ENGINE_MAJOR, upgradingDocs } from "./ruleHelpers.ts";
import { RESERVED_FIELD_NAMES, reservedFieldNameRule } from "./ruleReservedFieldName.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "reserved-field-6.1");

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-reserved-field-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function context(): SourceRuleContext {
  return { root: dir, scratch: dir, readFile: readFileOrUndefined, answers: new Map() };
}

async function write(relPath: string, content: string): Promise<string> {
  const file = join(dir, relPath);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
  return file;
}

function config(types: string): string {
  return `export default { modules: [{ use: "@michaelthielemann/kestrel-content-default", config: { types: ${types} } }], triggers: [] };\n`;
}

describe("model/reserved-field-name", () => {
  it("is a source rule of the 7.0 jump and one of the built-in rules", () => {
    expect(reservedFieldNameRule.needs).toBe("source");
    expect(reservedFieldNameRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("model/reserved-field-name");
  });

  it("names exactly the field names content-default refuses", async () => {
    expect(new Set(RESERVED_FIELD_NAMES)).toEqual(RESERVED_FIELDS);
    const db = createPersistenceSqlite({ file: join(dir, "kestrel.db") });
    try {
      for (const name of RESERVED_FIELD_NAMES) {
        await expect(
          createContentDefault({ types: { page: { kind: "multi", fields: { [name]: { type: "text" } } } } }, db),
          name,
        ).rejects.toThrow("is reserved");
      }
      await expect(
        createContentDefault({ types: { page: { kind: "multi", fields: { sortableBy: { type: "text" } } } } }, db),
      ).resolves.toBeDefined();
    } finally {
      db.close();
    }
  });

  it("reports sortable and filter on a type with file, line and field path, without a fix", async () => {
    const file = await write(
      "kestrel.config.ts",
      config(
        '{\n  articles: { kind: "multi", fields: {\n    title: { type: "text" },\n    sortable: { type: "boolean" },\n    "filter": { type: "text" },\n  } },\n}',
      ),
    );
    const findings = await reservedFieldNameRule.check(context());
    expect(findings.map((f) => [f.where.path, f.where.line])).toEqual([
      ["types.articles.fields.sortable", 4],
      ["types.articles.fields.filter", 5],
    ]);
    expect(
      findings.every(
        (f) =>
          f.rule === "model/reserved-field-name" &&
          f.severity === "error" &&
          f.fix.kind === "manual" &&
          f.where.file === file,
      ),
    ).toBe(true);
    expect(findings[0]?.message).toContain('"articles"');
    expect(findings[0]?.docs).toBe(upgradingDocs("model-reserved-field-name"));
    expect(new Set(findings.map((f) => f.id)).size).toBe(2);
  });

  it("reports the same name on two types once for each", async () => {
    await write(
      "kestrel.config.ts",
      config(
        '{ a: { kind: "multi", fields: { filter: { type: "text" } } }, b: { kind: "multi", fields: { filter: { type: "text" } } } }',
      ),
    );
    expect((await reservedFieldNameRule.check(context())).map((f) => f.id)).toEqual([
      "model/reserved-field-name:kestrel.config.ts:a.filter",
      "model/reserved-field-name:kestrel.config.ts:b.filter",
    ]);
  });

  it("stays silent for similar names, a field of another module and a model it cannot read", async () => {
    await write(
      "kestrel.config.ts",
      config('{ a: { kind: "multi", fields: { sortableBy: { type: "text" }, filters: { type: "text" } } } }'),
    );
    expect(await reservedFieldNameRule.check(context())).toEqual([]);
    await write(
      "kestrel.config.ts",
      'export default { modules: [{ use: "./modules/other.ts", config: { types: { a: { fields: { sortable: {} } } } } }], triggers: [] };\n',
    );
    expect(await reservedFieldNameRule.check(context())).toEqual([]);
    await write("kestrel.config.ts", config("types"));
    expect(await reservedFieldNameRule.check(context())).toEqual([]);
  });
});

describe("model/reserved-field-name on a 6.1 project", () => {
  it("is reported by check before the packages are updated, and dropped for a project that runs 7.0", async () => {
    const run = async (from: string): Promise<UpgradeReport> => {
      const lines: string[] = [];
      await runCli(["check", "--root", FIXTURE, "--json", "--from", from], {
        stdout: (line) => lines.push(line),
        stderr: () => undefined,
        forceInstalledMajor: ENGINE_MAJOR - 1,
      });
      return boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json");
    };
    const found = (await run("6.1.0")).findings.filter((f) => f.rule === "model/reserved-field-name");
    expect(found.map((f) => f.where.path)).toEqual(["types.articles.fields.sortable", "types.articles.fields.filter"]);
    expect((await run("7.0.0")).findings.some((f) => f.rule === "model/reserved-field-name")).toBe(false);
  });
});
