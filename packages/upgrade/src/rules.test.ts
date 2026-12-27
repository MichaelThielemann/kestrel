import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BootCheck } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { applyEdits } from "./apply.ts";
import type { LoadedProject, RuleContext } from "./plugin.ts";
import { kestrelRangeRule, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const EMPTY_CHECK: BootCheck = { errors: [], warnings: [], notChecked: [] };

function parsePkg(text: string): { dependencies: Record<string, string> } {
  return boundaryCast<{ dependencies: Record<string, string> }>(JSON.parse(text), "json");
}

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-rules-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function contextFor(project: LoadedProject, answers: ReadonlyMap<string, string> = new Map()): RuleContext {
  return { root: dir, scratch: dir, project, bootCheck: EMPTY_CHECK, readFile: readFileOrUndefined, answers };
}

async function projectWithModules(
  source: string,
  modules: Array<{ use: string; config?: Record<string, unknown> }>,
): Promise<LoadedProject> {
  const configFile = join(dir, "kestrel.config.ts");
  await writeFile(configFile, source);
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "app",
        dependencies: Object.fromEntries(
          modules
            .map((m) => m.use)
            .filter((u) => u.startsWith("@"))
            .map((u) => [u, "^5.8.0"]),
        ),
      },
      null,
      2,
    ),
  );
  return {
    input: { config: { modules, triggers: [] }, modules: {}, pipelines: [] },
    kind: "backend",
    configFile,
    moduleFiles: new Map(),
    pipelineFiles: [],
  };
}

async function projectWithConfig(source: string, moduleUses: string[]): Promise<LoadedProject> {
  return projectWithModules(
    source,
    moduleUses.map((use) => ({ use, config: {} })),
  );
}

describe("deps/kestrel-range", () => {
  it("fires for a non-6.x kestrel dependency and sets it to ^6.0.0", async () => {
    const project = await projectWithConfig("export default defineConfig({ modules: [], triggers: [] });\n", [
      "@michaelthielemann/kestrel-events-inmemory",
    ]);
    const findings = await kestrelRangeRule.check(contextFor(project));
    expect(findings.map((f) => f.where.module)).toEqual([
      "@michaelthielemann/kestrel-events-inmemory",
      "@michaelthielemann/kestrel-cli",
    ]);
    const edits = findings[0]!.fix.kind === "auto" ? findings[0]!.fix.edits : [];
    const pkgSource = readFileOrUndefined(join(dir, "package.json"))!;
    const { text } = applyEdits(pkgSource, edits);
    expect(parsePkg(text).dependencies["@michaelthielemann/kestrel-events-inmemory"]).toBe("^6.0.0");
  });

  it("does not fire once the range is already 6.x", async () => {
    const project = await projectWithConfig("export default defineConfig({ modules: [], triggers: [] });\n", []);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: {
          "@michaelthielemann/kestrel-cli": "^6.0.0",
          "@michaelthielemann/kestrel-events-inmemory": "^6.0.0",
        },
      }),
    );
    expect(await kestrelRangeRule.check(contextFor(project))).toEqual([]);
  });

  it("leaves protocol ranges, latest and short 6.x ranges alone", async () => {
    const project = await projectWithConfig("export default defineConfig({ modules: [], triggers: [] });\n", []);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: {
          "@michaelthielemann/kestrel": "link:../kestrel/packages/core",
          "@michaelthielemann/kestrel-events-inmemory": "workspace:*",
          "@michaelthielemann/kestrel-media-default": "catalog:",
          "@michaelthielemann/kestrel-images-default": "latest",
          "@michaelthielemann/kestrel-site-default": "^6",
          "@michaelthielemann/kestrel-delivery-static": "6.x",
          "@michaelthielemann/kestrel-cli": "workspace:*",
        },
      }),
    );
    expect(await kestrelRangeRule.check(contextFor(project))).toEqual([]);
  });

  it("reports an alias, tarball or repository reference that pins another major as manual, and leaves unversioned ones", async () => {
    const project = await projectWithConfig("export default defineConfig({ modules: [], triggers: [] });\n", []);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: {
          "@michaelthielemann/kestrel": "npm:@michaelthielemann/kestrel@5.8.1",
          "@michaelthielemann/kestrel-events-inmemory": "file:../vendor/kestrel-events-inmemory-5.8.1.tgz",
          "@michaelthielemann/kestrel-media-default": "example/media-default#v5.8.1",
          "@michaelthielemann/kestrel-images-default": "example/images-default#main",
          "@michaelthielemann/kestrel-site-default": "file:../vendor/kestrel-site-default-6.0.1.tgz",
          "@michaelthielemann/kestrel-delivery-static": "npm:@michaelthielemann/kestrel-delivery-static@6.0.1",
        },
      }),
    );
    const findings = await kestrelRangeRule.check(contextFor(project));
    const byModule = findings.filter((f) => f.where.module !== "@michaelthielemann/kestrel-cli");
    expect(byModule.map((f) => f.where.module)).toEqual([
      "@michaelthielemann/kestrel",
      "@michaelthielemann/kestrel-events-inmemory",
      "@michaelthielemann/kestrel-media-default",
    ]);
    expect(byModule.every((f) => f.fix.kind === "manual")).toBe(true);
    expect(byModule[0]?.suggestion).toBe("point @michaelthielemann/kestrel at a 6.x release");
  });

  it("reads short versions inside an alias, tarball or repository reference", async () => {
    const project = await projectWithConfig("export default defineConfig({ modules: [], triggers: [] });\n", []);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: {
          "@michaelthielemann/kestrel": "npm:@michaelthielemann/kestrel@^5",
          "@michaelthielemann/kestrel-events-inmemory": "file:../kestrel-5",
          "@michaelthielemann/kestrel-media-default": "example/media-default#v5.x",
          "@michaelthielemann/kestrel-authn-single": "github:example/authn-single#semver:^5",
          "@michaelthielemann/kestrel-site-default": "npm:@michaelthielemann/kestrel-site-default@^6",
          "@michaelthielemann/kestrel-delivery-static": "file:../kestrel-6",
          "@michaelthielemann/kestrel-events-queue": "file:../kestrel_v7.tgz",
          "@michaelthielemann/kestrel-images-default": "npm:@michaelthielemann/kestrel-images-default@latest",
          "@michaelthielemann/kestrel-cli": "^6.0.0",
        },
      }),
    );
    const findings = await kestrelRangeRule.check(contextFor(project));
    expect(findings.map((f) => f.where.module)).toEqual([
      "@michaelthielemann/kestrel",
      "@michaelthielemann/kestrel-events-inmemory",
      "@michaelthielemann/kestrel-media-default",
      "@michaelthielemann/kestrel-authn-single",
    ]);
    expect(findings.every((f) => f.fix.kind === "manual")).toBe(true);
  });

  it("treats a range with an upper bound below 6.0.0 as not 6.x", async () => {
    const project = await projectWithConfig("export default defineConfig({ modules: [], triggers: [] });\n", []);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: {
          "@michaelthielemann/kestrel": "<6",
          "@michaelthielemann/kestrel-events-inmemory": "<6.0.0",
          "@michaelthielemann/kestrel-media-default": ">=6.0.0 <7",
          "@michaelthielemann/kestrel-authn-single": "< 6",
          "@michaelthielemann/kestrel-cli": "^6.0.0",
        },
      }),
    );
    const findings = await kestrelRangeRule.check(contextFor(project));
    expect(findings.map((f) => f.where.module)).toEqual([
      "@michaelthielemann/kestrel",
      "@michaelthielemann/kestrel-events-inmemory",
      "@michaelthielemann/kestrel-authn-single",
    ]);
    expect(findings.every((f) => f.fix.kind === "auto")).toBe(true);
  });

  it("needs every alternative of a || range to be 6.x", async () => {
    const project = await projectWithConfig("export default defineConfig({ modules: [], triggers: [] });\n", []);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: {
          "@michaelthielemann/kestrel": "^6.0.0 || ^5",
          "@michaelthielemann/kestrel-events-inmemory": "^6.0.0 || ^6.1.0",
          "@michaelthielemann/kestrel-cli": "^6.0.0",
        },
      }),
    );
    const findings = await kestrelRangeRule.check(contextFor(project));
    expect(findings.map((f) => f.where.module)).toEqual(["@michaelthielemann/kestrel"]);
    expect(findings[0]?.fix.kind).toBe("auto");
  });

  it("still sets a 5.x range, short or full, to ^6.0.0", async () => {
    const project = await projectWithConfig("export default defineConfig({ modules: [], triggers: [] });\n", []);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "app",
        dependencies: {
          "@michaelthielemann/kestrel": "^5",
          "@michaelthielemann/kestrel-events-inmemory": "5.x",
          "@michaelthielemann/kestrel-cli": "^6.0.0",
        },
      }),
    );
    const findings = await kestrelRangeRule.check(contextFor(project));
    expect(findings.map((f) => f.where.module)).toEqual([
      "@michaelthielemann/kestrel",
      "@michaelthielemann/kestrel-events-inmemory",
    ]);
  });
});
