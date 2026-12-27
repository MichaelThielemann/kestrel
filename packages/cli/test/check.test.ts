import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { renderHuman, type CheckReport } from "../src/commands/check.ts";
import { CLI_DIR, copyProject, FIXTURES, MINIMAL, REPO, removeDir, runCli, tempDir } from "./harness.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(root, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return out;
}

function report(stdout: string): CheckReport {
  return boundaryCast<CheckReport>(JSON.parse(stdout), "json");
}

describe("kestrel check", { timeout: 60_000 }, () => {
  it("passes on the minimal example and leaves the project byte-identical", async () => {
    const dir = copyProject(MINIMAL, "check");
    dirs.push(dir);
    const before = snapshot(dir);
    const result = await runCli(["check", "--json"], { cwd: dir });
    expect(result.code).toBe(0);
    const parsed = report(result.stdout);
    expect(parsed).toMatchObject({
      schema: 1,
      tool: { name: "kestrel" },
      project: { kind: "backend" },
      plugins: [],
      errors: [],
      issues: [],
    });
    expect(parsed.sandbox.outside).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
  });

  it("fails a pipeline whose step argument its module refuses, naming the pipeline, the module and the reason", async () => {
    const dir = copyProject(MINIMAL, "check-broken");
    dirs.push(dir);
    writeFileSync(
      join(dir, "pipelines", "broken.ts"),
      'import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";\nexport default definePipeline({ name: "broken", steps: ["content.get:pages?fallback=true&status=published"] });\n',
    );
    const before = snapshot(dir);
    const json = await runCli(["check", "--json", "--root", dir]);
    expect(json.code).toBe(1);
    const error = report(json.stdout).errors.find((e) => e.pipeline === "broken");
    expect(error).toMatchObject({ code: "step-argument", pipeline: "broken", module: "content/default" });
    expect(error?.reason.length).toBeGreaterThan(0);
    const human = await runCli(["check", "--root", dir]);
    expect(human.code).toBe(1);
    const line = human.stdout.split("\n").findIndex((l) => l.startsWith("error    step-argument"));
    expect(human.stdout.split("\n")[line]).toContain("module content/default");
    expect(human.stdout.split("\n")[line + 1]).toContain("fallback=true is refused");
    expect(snapshot(dir)).toEqual(before);
  });

  it("runs a consented module's setup with the scratch copy as its cwd, never the project", async () => {
    const dir = copyProject(join(FIXTURES, "setup-marker"), "check-marker");
    dirs.push(dir);
    const log = join(tempDir("marker-log"), "cwd.txt");
    dirs.push(join(log, ".."));
    const skipped = await runCli(["check", "--json", "--root", dir], { env: { KESTREL_MARKER_LOG: log } });
    expect(skipped.code).toBe(0);
    expect(report(skipped.stdout).sandbox.outside).toEqual(["./modules/marker.ts"]);
    expect(existsSync(log)).toBe(false);

    const consented = await runCli(["check", "--json", "--root", dir, "--run-setup", "./modules/marker.ts"], {
      env: { KESTREL_MARKER_LOG: log },
    });
    expect(consented.code).toBe(0);
    const cwd = readFileSync(log, "utf8").trim();
    expect(cwd).not.toBe(dir);
    expect(cwd).toContain("kestrel-upgrade-");
    expect(existsSync(join(dir, "out", "marker"))).toBe(false);
    expect(existsSync(cwd)).toBe(false);
  });

  it("fails warnings and not-checked items with --fail-on warning, and refuses --fail-on info", async () => {
    const dir = copyProject(join(FIXTURES, "setup-marker"), "check-fail-on");
    dirs.push(dir);
    expect((await runCli(["check", "--root", dir])).code).toBe(0);
    expect((await runCli(["check", "--root", dir, "--fail-on", "warning"])).code).toBe(1);
    expect(
      (await runCli(["check", "--root", dir, "--fail-on", "warning", "--run-setup", "./modules/marker.ts"])).code,
    ).toBe(0);
    expect((await runCli(["check", "--root", dir, "--fail-on", "info"])).code).toBe(2);
    expect((await runCli(["check", "--root", dir, "--bogus"])).code).toBe(2);
  });

  it("prints a note of a module, lists it apart from the warnings and does not fail on it with --fail-on warning", async () => {
    const dir = copyProject(join(FIXTURES, "setup-marker"), "check-note");
    dirs.push(dir);
    writeFileSync(
      join(dir, "modules", "marker.ts"),
      `import { z } from "zod";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";

export default defineModule({
  name: "marker/local",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => ({}),
  attach: (_instance, kestrel) => kestrel.warn?.({ check: "marker-check", message: "the marker shows a title", note: true }),
});
`,
    );
    const options = ["check", "--root", dir, "--fail-on", "warning", "--run-setup", "./modules/marker.ts"];
    const json = await runCli([...options, "--json"]);
    expect(json.code).toBe(0);
    expect(report(json.stdout)).toMatchObject({
      warnings: [],
      notes: [{ code: "module-warning", module: "marker/local", check: "marker-check", note: true }],
    });
    const human = await runCli(options);
    expect(human.code).toBe(0);
    expect(human.stdout.trimEnd().split("\n").slice(1)).toEqual([
      "note     module-warning    module marker/local · check marker-check",
      "         the marker shows a title",
      "0 problems: 0 errors, 0 warnings · 1 note",
    ]);
  });

  it("fails on a schema keyword the validator does not evaluate, naming the step and the keyword's path once for two pipelines", async () => {
    const dir = copyProject(join(FIXTURES, "schema-keyword"), "check-schema-keyword");
    dirs.push(dir);
    const json = await runCli(["check", "--json", "--root", dir, "--run-setup", "./modules/combine.ts"]);
    expect(json.code).toBe(1);
    const errors = report(json.stdout).errors.filter((e) => e.code === "unsupported-schema-keyword");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      code: "unsupported-schema-keyword",
      module: "combine/local",
      step: "combine.merge",
      path: "$.input.allOf",
    });
    const human = await runCli(["check", "--root", dir, "--run-setup", "./modules/combine.ts"]);
    const lines = human.stdout.split("\n");
    const line = lines.findIndex((l) => l.startsWith("error    unsupported-schema-keyword"));
    expect(lines[line]).toContain("step combine.merge");
    expect(lines[line + 1]).toContain("$.input");
    expect(lines[line + 1]).toContain("allOf");
  });

  it("exits 2 when the directory is not a kestrel project", async () => {
    const dir = tempDir("check-empty");
    dirs.push(dir);
    writeFileSync(join(dir, "package.json"), "{}");
    const result = await runCli(["check", "--root", dir]);
    expect(result.code).toBe(2);
  });
});

const NO_NODE_PATH = { NODE_PATH: "" };

function moduleSource(name: string): string {
  return `import { z } from "zod";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
export default defineModule({ name: "probe/${name.replace(/[^a-z0-9]+/gi, "-")}", provides: [], requires: [], configSchema: z.object({}).strict(), async setup() { return {}; } });
`;
}

function writePackage(dir: string, name: string, version: string, extra: Record<string, unknown> = {}): string {
  const pkgDir = join(dir, "node_modules", name);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name, version, type: "module", exports: { ".": "./module.mjs" }, ...extra }),
  );
  writeFileSync(join(pkgDir, "module.mjs"), moduleSource(name));
  return pkgDir;
}

function linkedProject(label: string, uses: string[], dependencies: Record<string, string> = {}): string {
  const dir = tempDir(label);
  dirs.push(dir);
  mkdirSync(join(dir, "node_modules", "@michaelthielemann"), { recursive: true });
  symlinkSync(join(REPO, "packages", "core"), join(dir, "node_modules", "@michaelthielemann", "kestrel"), "dir");
  symlinkSync(realpathSync(join(CLI_DIR, "node_modules", "zod")), join(dir, "node_modules", "zod"), "dir");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "app",
      private: true,
      type: "module",
      dependencies: { "@michaelthielemann/kestrel": "*", ...dependencies },
    }),
  );
  writeFileSync(
    join(dir, "kestrel.config.ts"),
    `export default { modules: [${uses.map((use) => `{ use: ${JSON.stringify(use)}, config: {} }`).join(", ")}], triggers: [] };\n`,
  );
  return dir;
}

function mixedVersions(parsed: CheckReport): CheckReport["host"] {
  return parsed.host.filter((h) => h.code === "mixed-versions");
}

describe("kestrel check names a mixed package set", { timeout: 60_000 }, () => {
  const IMAGES = "@michaelthielemann/kestrel-images-default";

  it("warns about a backend module installed at another version than the core, with the package and both versions, and fails with --fail-on warning", async () => {
    const dir = linkedProject("mixed-root", [IMAGES]);
    writePackage(dir, IMAGES, "0.0.1");
    const core = boundaryCast<{ version: string }>(
      JSON.parse(readFileSync(join(REPO, "packages", "core", "package.json"), "utf8")),
      "json",
    ).version;
    const json = await runCli(["check", "--json", "--root", dir], { env: NO_NODE_PATH });
    expect(json.code).toBe(0);
    const found = mixedVersions(report(json.stdout));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "warning", owner: "kestrel", module: IMAGES });
    expect(found[0]?.reason).toContain(`${IMAGES} 0.0.1`);
    expect(found[0]?.reason).toContain(`@michaelthielemann/kestrel ${core}`);
    const human = await runCli(["check", "--root", dir], { env: NO_NODE_PATH });
    expect(human.stdout).toMatch(new RegExp(`^warning  mixed-versions\\s+module ${IMAGES}$`, "m"));
    expect((await runCli(["check", "--root", dir, "--fail-on", "warning"], { env: NO_NODE_PATH })).code).toBe(1);
  });

  it("stays quiet for a module outside the backend package list, a path module and a module without a version", async () => {
    const dir = linkedProject("mixed-outside", ["@michaelthielemann/kestrel-renderer-nuxt", "./modules/local.mjs"]);
    writePackage(dir, "@michaelthielemann/kestrel-renderer-nuxt", "3.0.1");
    mkdirSync(join(dir, "modules"));
    writeFileSync(join(dir, "modules", "local.mjs"), moduleSource("local"));
    const result = await runCli(["check", "--json", "--root", dir], { env: NO_NODE_PATH });
    expect(result.code).toBe(0);
    expect(report(result.stdout).host).toEqual([]);
  });

  it("finds a module that only the host package installs, not the project root", async () => {
    const dir = linkedProject("mixed-host", [IMAGES], { "example-host": "1.0.0" });
    const engine = `^${boundaryCast<{ version: string }>(JSON.parse(readFileSync(join(CLI_DIR, "package.json"), "utf8")), "json").version.split(".")[0] ?? "0"}.0.0`;
    const host = writePackage(dir, "example-host", "1.0.0", {
      kestrel: { plugin: "./plugin.mjs", pluginApi: 9, engine },
    });
    writeFileSync(
      join(host, "plugin.mjs"),
      `import { join } from "node:path";
import probe from "./module.mjs";
export default () => ({
  kind: "example-host",
  detect: () => true,
  load: async (_root, scratch) => ({ project: { input: { config: { modules: [{ use: "${IMAGES}", config: {} }], triggers: [] }, modules: { "${IMAGES}": probe }, pipelines: [] }, kind: "example-host", configFile: join(scratch, "host.config.ts"), moduleFiles: new Map(), pipelineFiles: [] }, issues: [] }),
});
`,
    );
    writePackage(host, IMAGES, "0.0.1");
    const result = await runCli(["check", "--json", "--root", dir], { env: NO_NODE_PATH });
    expect(result.code, result.stderr).toBe(0);
    const found = mixedVersions(report(result.stdout));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ module: IMAGES });
    expect(found[0]?.reason).toContain(`${IMAGES} 0.0.1`);
  });
});

describe("kestrel check text output", () => {
  it("names the module, the check and the pipeline of a module warning, and its fix below the text", () => {
    const checked: CheckReport = {
      schema: 1,
      tool: { name: "kestrel", version: "0.0.0" },
      project: { root: "/project", kind: "backend", installed: {} },
      plugins: [],
      issues: [],
      errors: [],
      warnings: [
        {
          code: "module-warning",
          message: "the probe found something odd",
          module: "probe/warner",
          check: "probe-check",
          pipeline: "probe",
        },
        {
          code: "module-warning",
          message: "the probe is not cleaned up",
          hint: "run probe.clean on a cron",
          module: "probe/warner",
          check: "probe-clean",
        },
      ],
      notes: [],
      notChecked: [],
      host: [],
      sandbox: { rewritten: [], consented: [], outside: [] },
    };
    const lines = renderHuman(checked).split("\n");
    expect(lines[1]).toBe("warning  module-warning    pipeline probe · module probe/warner · check probe-check");
    expect(lines.slice(2, 6)).toEqual([
      "         the probe found something odd",
      "warning  module-warning    module probe/warner · check probe-clean",
      "         the probe is not cleaned up",
      "         hint: run probe.clean on a cron",
    ]);
  });
});
