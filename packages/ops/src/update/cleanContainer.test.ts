import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { FakeCloudFoundry } from "../../../target-cloudfoundry/src/fakeCloudFoundry.fixture.ts";
import { FakeDroplets } from "../../../target-cloudfoundry/src/fakeDroplets.fixture.ts";
import { writeBundle } from "../bundle.ts";
import { s3Server } from "../fakeS3Server.fixture.ts";
import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import { BUILT_RELEASE, seedStoredModel } from "./builtRelease.fixture.ts";
import { CloudFoundryRun, RUN_LOCATION, RUN_PREFIXES } from "./cloudFoundryRun.fixture.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const BUCKET = "kestrel-test";
const LOCATION = "kestrel-backups/";
const APP = { name: "site-api", guid: "6f0c2a8e-1b7d-4c3e-9a51-0d2e8f4b7a10" };

const STRIP_TYPES = `import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
registerHooks({
  load(url, context, next) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return next(url, context);
    return { format: "module", source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8")), shortCircuit: true };
  },
});
`;

interface Exited {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], env: Record<string, string>, cwd: string): Promise<Exited> {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("exit", (code) => done({ code, stdout, stderr }));
  });
}

function parentsHoldNoModules(dir: string): boolean {
  for (let at = dirname(dir); ; at = dirname(at)) {
    if (existsSync(join(at, "node_modules"))) return false;
    if (dirname(at) === at) return true;
  }
}

let cf: FakeCloudFoundry;
let server: Server;
let bucket: MemoryBucket;
let base: string;

beforeEach(async () => {
  cf = new FakeCloudFoundry();
  await cf.listen();
  new FakeDroplets(cf);
  cf.addApp({ ...APP, env: { NODE_ENV: "production" } });
  bucket = new MemoryBucket(BUCKET);
  server = s3Server(bucket, BUCKET);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = realpathSync(tempDir("kestrel-ops-clean-container-"));
});

afterEach(async () => {
  await cf.close();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(base, { recursive: true, force: true });
  rmSync(cf.bin, { recursive: true, force: true });
});

describe("a deploy job in a clean container", () => {
  it("runs the bundle with only node, the platform CLI and HOME: deploy reaches its gate, which refuses an empty replica before it changes anything, update status shows the run, and update prepare gets through its preflight to the plan", async () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const project = join(base, "project");
    const scope = join(project, "node_modules", "@michaelthielemann");
    mkdirSync(scope, { recursive: true });
    for (const [name, dir] of Object.entries({
      "kestrel-ops": "ops",
      "kestrel-target-cloudfoundry": "target-cloudfoundry",
    }))
      symlinkSync(join(REPO, "packages", dir), join(scope, name), "dir");
    writeFileSync(
      join(project, "package.json"),
      JSON.stringify({
        name: "example-site",
        private: true,
        dependencies: { "@michaelthielemann/kestrel-ops": "*", "@michaelthielemann/kestrel-target-cloudfoundry": "*" },
      }),
    );
    writeFileSync(join(project, "manifest.yml"), "applications:\n- name: site-api\n");
    const secret = (value: string) => ({ command: ["node", "-e", `process.stdout.write(${JSON.stringify(value)})`] });
    const environment = {
      target: {
        adapter: "@michaelthielemann/kestrel-target-cloudfoundry",
        app: APP.name,
        org: "example-org",
        space: "dev",
        manifest: "manifest.yml",
        readyUrl: `http://127.0.0.1:${port}/ready`,
      },
      storage: {
        bucket: BUCKET,
        endpoint: `http://127.0.0.1:${port}`,
        region: "us-east-1",
        forcePathStyle: true,
        requestChecksumCalculation: "WHEN_REQUIRED",
        credentials: { accessKeyId: secret("clean-container-key"), secretAccessKey: secret("clean-container-secret") },
      },
      app: { replicaPrefix: "database/", mediaPrefix: "media/", deliveryPrefix: "www/" },
      backups: { prefix: LOCATION },
      update: {
        localBoot: {
          command: ["node", "server.mjs"],
          dir: ".",
          env: { DB: "{database}", PORT: "{port}" },
          readyPath: "/ready",
          timeoutSeconds: 30,
        },
      },
    };
    writeFileSync(join(project, "kestrel.environments.json"), JSON.stringify({ environments: { prod: environment } }));
    writeBundle(project, project, { secretEnvNames: ["SESSION_SECRET"] });
    const artifact = join(base, "artifact");
    mkdirSync(artifact);
    cpSync(join(project, ".kestrel-ops"), join(artifact, ".kestrel-ops"), { recursive: true });
    cpSync(join(project, "manifest.yml"), join(artifact, "manifest.yml"));
    rmSync(project, { recursive: true, force: true });
    expect(parentsHoldNoModules(join(artifact, ".kestrel-ops"))).toBe(true);
    const hook = join(base, "strip-types.mjs");
    writeFileSync(hook, STRIP_TYPES);
    const home = join(base, "home");
    mkdirSync(home);
    const env = { PATH: [cf.bin, dirname(process.execPath)].join(delimiter), HOME: home, CF_STUB_URL: cf.url };
    const runner = join(artifact, ".kestrel-ops", "run.mjs");

    const deploy = await run(
      ["--disable-warning=ExperimentalWarning", "--import", hook, runner, "deploy", "--env", "prod", "--json"],
      env,
      artifact,
    );
    expect(deploy.stderr).not.toMatch(/ERR_|Cannot find|is not installed|cannot load/);
    const document = boundaryCast<Record<string, unknown>>(JSON.parse(deploy.stdout), "json");
    expect(document).toMatchObject({ schema: "kestrel-ops/update-deploy@1", exitCode: deploy.code });
    const runId = String(document.runId);
    const journal = [...bucket.objects.keys()].filter((key) => key.startsWith(`${LOCATION}runs/${runId}/`));
    expect(journal[0]).toBe(`${LOCATION}runs/${runId}/000001-run-started.json`);
    const opening = boundaryCast<{ data: Record<string, unknown> }>(
      JSON.parse(new TextDecoder().decode(bucket.objects.get(journal[0] ?? "")?.data)),
      "json",
    );
    expect(opening.data).toMatchObject({ command: "update deploy", env: "prod", phase: "deploy" });
    expect(journal.some((key) => key.endsWith("-gate-started.json"))).toBe(true);
    expect(journal.some((key) => key.endsWith("-gate-failed.json"))).toBe(true);
    expect(deploy.code).toBe(1);
    expect(document).toMatchObject({ state: "untouched" });
    expect(cf.actions).toEqual([]);
    const locks = [...bucket.objects.keys()].filter((key) => key.startsWith(`${LOCATION}locks/${runId}/`));
    expect(locks.some((key) => key.includes("-start-"))).toBe(true);
    expect(locks.some((key) => key.includes("-released-"))).toBe(true);
    expect(JSON.stringify([...bucket.objects.values()].map((o) => new TextDecoder().decode(o.data)))).not.toMatch(
      /clean-container-(key|secret)/,
    );

    const status = await run(
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        hook,
        runner,
        "update",
        "status",
        "--env",
        "prod",
        "--json",
      ],
      env,
      artifact,
    );
    expect(status.stderr).toBe("");
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      schema: "kestrel-ops/update-status@1",
      env: "prod",
      run: { runId, command: "update deploy" },
    });
    expect(readFileSync(join(artifact, ".kestrel-ops", "bundle.json"), "utf8")).toContain('"SESSION_SECRET"');

    const prepare = await run(
      [
        "--disable-warning=ExperimentalWarning",
        "--import",
        hook,
        runner,
        "update",
        "prepare",
        "--env",
        "prod",
        "--json",
      ],
      env,
      artifact,
    );
    expect(prepare.stderr).not.toMatch(/ERR_|Cannot find|is not installed|cannot load/);
    expect(prepare.stdout).not.toMatch(/ERR_|Cannot find|is not installed|cannot load/);
    const prepared = boundaryCast<Record<string, unknown>>(JSON.parse(prepare.stdout), "json");
    expect(prepared).toMatchObject({ schema: "kestrel-ops/update-prepare@1" });
    const entries = [...bucket.objects.keys()].filter((key) =>
      key.startsWith(`${LOCATION}runs/${String(prepared.runId)}/`),
    );
    for (const step of ["preflight", "plan"])
      expect(
        entries.some((key) => key.endsWith(`-${step}-started.json`)),
        step,
      ).toBe(true);

    const withoutLocalBoot = { ...environment, update: {} };
    writeFileSync(
      join(artifact, ".kestrel-ops", "kestrel.environments.json"),
      JSON.stringify({ environments: { prod: withoutLocalBoot } }),
    );
    for (const command of ["deploy", "update"]) {
      const refused = await run(
        [
          "--disable-warning=ExperimentalWarning",
          "--import",
          hook,
          runner,
          ...(command === "update" ? ["update", "prepare"] : [command]),
          "--env",
          "prod",
        ],
        env,
        artifact,
      );
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain("update.localBoot");
    }
  }, 180_000);
  it("prepares and deploys from the bundle with the check of the stored data the built release gives: the release's boot report reaches the tool through update.localBoot", async () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const app = await CloudFoundryRun.create(memoryStore(bucket), { version: "6.0.0" });
    try {
      app.addRelease({ version: "6.0.1" });
      writeFileSync(join(app.root, "releases", "6.0.1", "server.mjs"), BUILT_RELEASE);
      await seedStoredModel(app.app, join(app.root, "releases", "6.0.1", "server.mjs"), join(base, "seeded.db"));
      const project = join(base, "project");
      const scope = join(project, "node_modules", "@michaelthielemann");
      mkdirSync(scope, { recursive: true });
      for (const [name, dir] of Object.entries({
        "kestrel-ops": "ops",
        "kestrel-target-cloudfoundry": "target-cloudfoundry",
      }))
        symlinkSync(join(REPO, "packages", dir), join(scope, name), "dir");
      writeFileSync(
        join(project, "package.json"),
        JSON.stringify({
          name: "example-site",
          private: true,
          dependencies: {
            "@michaelthielemann/kestrel-ops": "*",
            "@michaelthielemann/kestrel-target-cloudfoundry": "*",
          },
        }),
      );
      const secret = (value: string) => ({ command: ["node", "-e", `process.stdout.write(${JSON.stringify(value)})`] });
      const environment = {
        production: true,
        target: {
          adapter: "@michaelthielemann/kestrel-target-cloudfoundry",
          app: APP.name,
          org: "example-org",
          space: "dev",
          dir: "target",
          readyUrl: app.readyUrl,
          stopGraceSeconds: 0,
        },
        storage: {
          bucket: BUCKET,
          endpoint: `http://127.0.0.1:${port}`,
          region: "us-east-1",
          forcePathStyle: true,
          requestChecksumCalculation: "WHEN_REQUIRED",
          credentials: {
            accessKeyId: secret("clean-container-key"),
            secretAccessKey: secret("clean-container-secret"),
          },
        },
        app: {
          replicaPrefix: RUN_PREFIXES.replica,
          mediaPrefix: RUN_PREFIXES.media,
          deliveryPrefix: RUN_PREFIXES.delivery,
          derivedPrefixes: [RUN_PREFIXES.derived],
        },
        backups: { prefix: RUN_LOCATION },
        update: {
          release: { dir: "releases/6.0.1" },
          sealTimeoutSeconds: 2,
          syncWindowSeconds: 3,
          renderTimeoutSeconds: 3,
          readyTimeoutSeconds: 4,
          localBoot: {
            command: ["node", "server.mjs"],
            dir: ".",
            env: { DB: "{database}", PORT: "{port}" },
            readyPath: "/ready",
            timeoutSeconds: 60,
          },
        },
      };
      writeFileSync(
        join(project, "kestrel.environments.json"),
        JSON.stringify({ environments: { prod: environment } }),
      );
      writeBundle(project, project, { localBootEnv: { EXTRA_WARNING: "from-host-facts" } });
      const bundle = join(project, ".kestrel-ops");
      const info = boundaryCast<{ release: { versions: Record<string, string> } }>(
        JSON.parse(readFileSync(join(bundle, "bundle.json"), "utf8")),
        "json",
      );
      info.release.versions = {
        "@michaelthielemann/kestrel": "6.0.1",
        "@michaelthielemann/kestrel-replication-sqlite": "6.0.1",
      };
      writeFileSync(join(bundle, "bundle.json"), JSON.stringify(info, null, 2));
      mkdirSync(join(bundle, "target"));
      cpSync(bundle, join(app.root, ".kestrel-ops"), { recursive: true });
      rmSync(project, { recursive: true, force: true });
      expect(parentsHoldNoModules(join(app.root, ".kestrel-ops"))).toBe(true);
      const hook = join(base, "strip-types.mjs");
      writeFileSync(hook, STRIP_TYPES);
      const home = join(base, "home");
      mkdirSync(home);
      const env = {
        PATH: [app.cf.bin, dirname(process.execPath)].join(delimiter),
        HOME: home,
        CF_STUB_URL: app.cf.url,
      };
      const runner = join(app.root, ".kestrel-ops", "run.mjs");
      const answers = join(base, "answers.json");
      writeFileSync(answers, JSON.stringify({ "unsealed-stop": "accept", "database-check": "accept" }));
      const call = (...args: string[]) =>
        run(
          ["--disable-warning=ExperimentalWarning", "--import", hook, runner, ...args, "--env", "prod", "--json"],
          env,
          app.root,
        );

      const refused = await call("update", "prepare", "--yes");
      expect(refused.code).not.toBe(0);
      expect(refused.stdout + refused.stderr).toContain("database-check");
      expect(refused.stdout + refused.stderr).toContain("model-field-removed");
      expect(refused.stdout + refused.stderr).toContain("from-host-facts");

      const prepared = await call("update", "prepare", "--yes", "--answers", answers);
      expect(prepared.code, prepared.stderr + prepared.stdout.slice(-1500)).toBe(0);
      const deployed = await call("deploy", "--yes", "--answers", answers);
      expect(deployed.code, deployed.stderr + deployed.stdout.slice(-2500)).toBe(0);
      expect(JSON.parse(deployed.stdout)).toMatchObject({ state: "verified" });
    } finally {
      await app.dispose();
    }
  }, 240_000);
});
