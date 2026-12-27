import { readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { insertModuleListEntry } from "./edits.ts";
import { runUpgradeCli, type Rule, type UpgradePlugin } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const CONFIG = `import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-events-inmemory", config: {} } // bus
    ,{ use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db", acquireTimeoutMs: 15000 } }
  ],
  triggers: [],
});
`;

const insertAfterBus: Rule = {
  id: "host/insert-after-bus",
  check(ctx) {
    const source = ctx.readFile(ctx.project.configFile) ?? "";
    const edit = insertModuleListEntry(ctx.project.configFile, source, {
      anchorUse: "@michaelthielemann/kestrel-events-inmemory",
      position: "after",
      use: "@michaelthielemann/kestrel-events-direct",
      config: "{}",
    });
    return [
      {
        id: "host/insert-after-bus",
        rule: "host/insert-after-bus",
        severity: "error",
        tier: "source",
        where: { file: ctx.project.configFile },
        message: "inserts a module after the bus",
        suggestion: "insert it",
        fix: edit === undefined ? { kind: "manual" } : { kind: "auto", edits: [edit] },
        docs: "n/a",
      },
    ];
  },
};

const plugin: UpgradePlugin = {
  kind: "host",
  detect: () => true,
  load: (_root, scratchDir) =>
    Promise.resolve({
      project: {
        input: { config: { modules: [], triggers: [] }, modules: {}, pipelines: [] },
        kind: "host",
        configFile: join(scratchDir, "kestrel.config.ts"),
        moduleFiles: new Map(),
        pipelineFiles: [],
      },
      issues: [],
    }),
  rules: [insertAfterBus],
};

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-hole-");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: {} }));
  await writeFile(join(dir, "kestrel.config.ts"), CONFIG);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("fix drops an edit whose resulting array has a hole, instead of writing it", () => {
  it("rejects an insertion that lands between an anchor's trailing comment and the next entry's leading comma", async () => {
    const code = await runUpgradeCli(["fix", "--root", dir, "--write", "--yes"], {
      stdout: () => undefined,
      stderr: () => undefined,
      plugins: [plugin],
    });
    expect(code).toBe(1);
    expect(readFileSync(join(dir, "kestrel.config.ts"), "utf8")).toBe(CONFIG);

    const lines: string[] = [];
    await runUpgradeCli(["check", "--root", dir, "--json"], {
      stdout: (l) => lines.push(l),
      stderr: () => undefined,
      plugins: [plugin],
    });
    const report = boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json");
    expect(report.findings.find((f) => f.rule === "host/insert-after-bus")?.fix.kind).toBe("manual");
  });
});
