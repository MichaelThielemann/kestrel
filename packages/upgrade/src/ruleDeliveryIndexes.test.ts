import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PipelineDefinition } from "@michaelthielemann/kestrel";
import type { LoadedProject, RuleContext } from "./plugin.ts";
import { restoreCheckRule } from "./ruleDeliveryIndexes.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const DELIVERY = "@michaelthielemann/kestrel-delivery-static";

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-indexes-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function contextFor(project: LoadedProject): RuleContext {
  return {
    root: dir,
    scratch: dir,
    project,
    bootCheck: { errors: [], warnings: [], notChecked: [] },
    readFile: readFileOrUndefined,
    answers: new Map(),
  };
}

interface ProjectOptions {
  configSource?: string;
  deliveryConfig?: Record<string, unknown>;
  otherModules?: Array<string | { use: string; config: Record<string, unknown> }>;
  triggers?: unknown[];
  pipelines?: Array<{ name: string; steps: string[]; file?: string; source?: string }>;
}

async function project(options: ProjectOptions): Promise<LoadedProject> {
  const configFile = join(dir, "kestrel.config.ts");
  await writeFile(configFile, options.configSource ?? "export default defineConfig({ modules: [], triggers: [] });\n");
  const pipelineFiles: Array<{ file: string; pipelines: string[] }> = [];
  for (const p of options.pipelines ?? []) {
    const file = join(dir, "pipelines", p.file ?? `${p.name}.ts`);
    const existing = pipelineFiles.find((f) => f.file === file);
    if (existing) existing.pipelines.push(p.name);
    else pipelineFiles.push({ file, pipelines: [p.name] });
  }
  await rm(join(dir, "pipelines"), { recursive: true, force: true });
  await mkdir(join(dir, "pipelines"), { recursive: true });
  for (const { file, pipelines } of pipelineFiles) {
    const defs = (options.pipelines ?? []).filter((p) => pipelines.includes(p.name));
    const source =
      defs[0]?.source ??
      defs
        .map(
          (p) => `export const ${p.name} = definePipeline({ name: "${p.name}", steps: ${JSON.stringify(p.steps)} });\n`,
        )
        .join("");
    await writeFile(file, source);
  }
  const pipelines: PipelineDefinition[] = (options.pipelines ?? []).map((p) => ({ name: p.name, steps: p.steps }));
  return {
    input: {
      config: {
        modules: [
          ...(options.deliveryConfig === undefined ? [] : [{ use: DELIVERY, config: options.deliveryConfig }]),
          ...(options.otherModules ?? []).map((m) => (typeof m === "string" ? { use: m, config: {} } : m)),
        ],
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        triggers: (options.triggers ?? []) as never,
      },
      modules: {},
      pipelines,
    },
    kind: "backend",
    configFile,
    moduleFiles: new Map(),
    pipelineFiles,
  };
}

describe("delivery/restore-check", () => {
  const PERSISTENCE = { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db" } };
  const REPLICATION = { use: "@michaelthielemann/kestrel-replication-sqlite", config: { file: "./data/kestrel.db" } };
  const BACKUP = { use: "@michaelthielemann/kestrel-backup-blobstore", config: { file: "data/../data/kestrel.db" } };
  const OTHER_BACKUP = { use: "@michaelthielemann/kestrel-backup-blobstore", config: { file: "./data/other.json" } };
  const OTHER_REPLICATION = {
    use: "@michaelthielemann/kestrel-replication-sqlite",
    config: { file: "./data/other.db" },
  };

  it("reports a pipeline that runs delivery.checkBuild without a checkRestored step before it, next to a module that restores the database file", async () => {
    for (const restoring of [REPLICATION, BACKUP]) {
      const p = await project({
        deliveryConfig: {},
        otherModules: [PERSISTENCE, restoring],
        pipelines: [{ name: "deliveryBuildCheck", steps: ["delivery.checkBuild", "delivery.requestIndexes"] }],
      });
      const findings = await restoreCheckRule.check(contextFor(p));
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        rule: "delivery/restore-check",
        severity: "info",
        where: { pipeline: "deliveryBuildCheck" },
        docs: upgradingDocs("delivery-restore-check"),
      });
      expect(findings[0]?.message).toContain(
        restoring === REPLICATION ? "replication.checkRestored" : "backup.checkRestored",
      );
    }
  });

  it("reports a checkRestored step that runs after delivery.checkBuild", async () => {
    const p = await project({
      deliveryConfig: {},
      otherModules: [PERSISTENCE, REPLICATION],
      pipelines: [{ name: "deliveryBuildCheck", steps: ["delivery.checkBuild", "replication.checkRestored"] }],
    });
    expect(await restoreCheckRule.check(contextFor(p))).toHaveLength(1);
  });

  it("reports a step between the checkRestored step and delivery.checkBuild, which may replace the result", async () => {
    const p = await project({
      deliveryConfig: {},
      otherModules: [PERSISTENCE, REPLICATION],
      pipelines: [
        {
          name: "deliveryBuildCheck",
          steps: ["replication.checkRestored", "delivery.resumeStale", "delivery.checkBuild"],
        },
      ],
    });
    const findings = await restoreCheckRule.check(contextFor(p));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("directly before");
  });

  it("offers only the step of a module whose file is the persistence-sqlite file", async () => {
    const pipelines = [{ name: "deliveryBuildCheck", steps: ["delivery.checkBuild", "delivery.requestIndexes"] }];
    const findings = await restoreCheckRule.check(
      contextFor(
        await project({ deliveryConfig: {}, otherModules: [PERSISTENCE, REPLICATION, OTHER_BACKUP], pipelines }),
      ),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("replication.checkRestored");
    expect(findings[0]?.message).not.toContain("backup.checkRestored");
  });

  it("stays quiet when no restoring module backs up the persistence-sqlite file", async () => {
    const pipelines = [{ name: "deliveryBuildCheck", steps: ["delivery.checkBuild", "delivery.requestIndexes"] }];
    for (const otherModules of [
      [PERSISTENCE, OTHER_BACKUP],
      [PERSISTENCE, OTHER_REPLICATION],
      [REPLICATION],
      [BACKUP],
    ]) {
      expect(
        await restoreCheckRule.check(contextFor(await project({ deliveryConfig: {}, otherModules, pipelines }))),
      ).toEqual([]);
    }
  });

  it("stays quiet with a checkRestored step directly before delivery.checkBuild, without a restoring module and without delivery-static", async () => {
    const wired = [
      {
        name: "deliveryBuildCheck",
        steps: ["replication.checkRestored", "delivery.checkBuild", "delivery.requestIndexes"],
      },
    ];
    expect(
      await restoreCheckRule.check(
        contextFor(await project({ deliveryConfig: {}, otherModules: [PERSISTENCE, REPLICATION], pipelines: wired })),
      ),
    ).toEqual([]);
    const unwired = [{ name: "deliveryBuildCheck", steps: ["delivery.checkBuild"] }];
    expect(
      await restoreCheckRule.check(
        contextFor(await project({ deliveryConfig: {}, otherModules: [PERSISTENCE], pipelines: unwired })),
      ),
    ).toEqual([]);
    expect(
      await restoreCheckRule.check(
        contextFor(await project({ otherModules: [PERSISTENCE, REPLICATION], pipelines: unwired })),
      ),
    ).toEqual([]);
  });
});

describe("the delivery index rules are part of the default rule set", () => {
  it("lists the restore check", () => {
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("delivery/restore-check");
  });
});
