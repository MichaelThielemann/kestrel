import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SourceRuleContext } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { replicaSiteIdRule } from "./ruleReplicaSiteId.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-site-id-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const context = (): SourceRuleContext => ({
  root: dir,
  scratch: dir,
  readFile: readFileOrUndefined,
  answers: new Map(),
});

async function write(relPath: string, modules: string): Promise<void> {
  const file = join(dir, relPath);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, `export default { modules: [${modules}], triggers: [] };\n`);
}

const entry = (config: string): string => `{ use: "@michaelthielemann/kestrel-replication-sqlite", config: ${config} }`;

describe("replication/site-id", () => {
  it("is a source rule of the 7.0 jump and one of the built-in rules", () => {
    expect(replicaSiteIdRule.needs).toBe("source");
    expect(replicaSiteIdRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("replication/site-id");
  });

  it("reports an entry without siteId with file and line, links the section and offers no fix", async () => {
    await write("kestrel.config.ts", `\n    ${entry('{ file: "./data/kestrel.db" }')},\n`);
    const findings = await replicaSiteIdRule.check(context());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      rule: "replication/site-id",
      severity: "error",
      fix: { kind: "manual" },
      docs: upgradingDocs("replication-sqlite-siteid-is-required"),
    });
    expect(findings[0]?.where.line).toBe(2);
    expect(findings[0]?.where.path).toBe("siteId");
  });

  it("reports an entry without a config", async () => {
    await write("kestrel.config.ts", '{ use: "@michaelthielemann/kestrel-replication-sqlite" }');
    expect(await replicaSiteIdRule.check(context())).toHaveLength(1);
  });

  it("stays silent for an entry with siteId, a config it cannot read and another module", async () => {
    await write(
      "kestrel.config.ts",
      [
        entry('{ file: "a.db", siteId: process.env.SITE_ID }'),
        entry("settings"),
        entry('{ file: "b.db", ...shared }'),
        '{ use: "@michaelthielemann/kestrel-persistence-sqlite", config: {} }',
      ].join(", "),
    );
    expect(await replicaSiteIdRule.check(context())).toEqual([]);
  });
});
