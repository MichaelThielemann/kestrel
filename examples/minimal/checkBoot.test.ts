import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boot, checkBoot, definePipeline, silentLogger, type BootInput } from "@michaelthielemann/kestrel";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const root = dirname(fileURLToPath(import.meta.url));

async function isolatedInput(dataDir: string): Promise<BootInput> {
  const configInput = await loadConfig(join(root, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...configInput,
    http: null,
    modules: configInput.modules.map((m) => {
      if (m.use === "@michaelthielemann/kestrel-persistence-sqlite")
        return { ...m, config: { ...(m.config as object), file: ":memory:" } };
      if (m.use === "@michaelthielemann/kestrel-replication-sqlite")
        return { ...m, config: { ...(m.config as object), file: join(dataDir, "replication.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
        return { ...m, config: { ...(m.config as object), root: join(dataDir, "blobs") } };
      return m;
    }),
  };
  return {
    config,
    modules: await loadModules(root, config),
    pipelines: await loadPipelines(root, "pipelines"),
    root,
    logger: silentLogger,
  };
}

describe("examples/minimal boot check manifest", { timeout: 30_000 }, () => {
  it("checkBoot with every setup returns the manifest a real boot describes", async () => {
    const dataDir = tempDir("kestrel-minimal-check-");
    try {
      const check = await checkBoot(await isolatedInput(dataDir), { setup: "all" });
      expect(check.errors).toEqual([]);
      expect(check.warnings).toEqual([]);
      const kestrel = await boot(await isolatedInput(dataDir));
      try {
        expect(check.manifest).toEqual(kestrel.describe());
      } finally {
        await kestrel.stop();
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("examples/minimal boot check of the restore wiring", { timeout: 30_000 }, () => {
  async function errorsWith(steps: string[]): Promise<Array<{ code: string; reason: string }>> {
    const dataDir = tempDir("kestrel-minimal-restore-");
    try {
      const input = await isolatedInput(dataDir);
      const check = await checkBoot(
        { ...input, pipelines: [...input.pipelines, definePipeline({ name: "deliveryBuildCheck", steps })] },
        { setup: "all" },
      );
      return check.errors.map((e) => ({ code: e.code, reason: e.reason }));
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  it("accepts checkRestored before checkBuild, with any step after it", async () => {
    expect(await errorsWith(["replication.checkRestored", "delivery.checkBuild", "delivery.requestIndexes"])).toEqual(
      [],
    );
    expect(await errorsWith(["replication.checkRestored", "delivery.checkBuild", "delivery.resumeStale"])).toEqual([]);
  });

  it("accepts checkBuild without checkRestored when no later step writes the result", async () => {
    expect(await errorsWith(["delivery.checkBuild", "delivery.requestIndexes"])).toEqual([]);
  });

  it("rejects checkBuild without checkRestored before it when a later step writes the result", async () => {
    const errors = await errorsWith(["delivery.checkBuild", "delivery.resumeStale"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("optional-read-order");
    expect(errors[0]?.reason).toContain("result._databaseRestoredAt");
  });
});

describe("examples/minimal boot check of the data files wiring", { timeout: 30_000 }, () => {
  async function reasonsWith(collections: Record<string, unknown>, silent: readonly string[]): Promise<string[]> {
    const dataDir = tempDir("kestrel-minimal-data-");
    try {
      const input = await isolatedInput(dataDir);
      const modules = input.config.modules.map((m) =>
        m.use === "@michaelthielemann/kestrel-delivery-static"
          ? { ...m, config: { ...(m.config as object), data: { collections } } }
          : m,
      );
      const triggers = input.config.triggers.filter(
        (trigger) => !("event" in trigger) || !silent.includes(trigger.event),
      );
      const check = await checkBoot({ ...input, config: { ...input.config, modules, triggers } }, { setup: "all" });
      return check.errors.map((e) => e.reason);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
  const news = { liveWhen: { status: "published" }, fields: ["title"] };

  it("accepts a collection without pages, one with pages and a single", async () => {
    expect(
      await reasonsWith(
        {
          news,
          pages: { liveWhen: { status: "published" }, fields: ["title"] },
          settings: { liveWhen: {}, fields: ["title"] },
        },
        [],
      ),
    ).toEqual([]);
  });

  it.each([
    ["news.created", "content.create:news in the pipeline createNews"],
    ["news.updated", "content.update:news in the pipeline updateNews"],
    ["news.updated", "workflow.applyScheduled:news in the pipeline runScheduledNewsTransition"],
    ["news.deleted", "content.remove:news in the pipeline deleteNews"],
    ["news.translationRemoved", "content.removeTranslation:news in the pipeline deleteNewsTranslation"],
  ])("refuses to boot when no trigger marks the dependents on %s", async (event, change) => {
    expect((await reasonsWith({ news }, [event])).join("\n")).toContain(change);
  });
});
