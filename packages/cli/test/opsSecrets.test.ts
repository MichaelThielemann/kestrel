import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { s3Server } from "../../ops/src/fakeS3Server.fixture.ts";
import { MemoryBucket } from "../../ops/src/memoryStore.ts";
import { CLI_DIR, REPO, removeDir, runCli, tempDir } from "./harness.ts";

const TRANSFORM = ["--experimental-transform-types"];
const BUCKET = "kestrel-test";
const LOCATION = "kestrel-backups/";
const BACKUP = "prod-20261001T000000Z-manual-abcd";
const KEY = "EXAMPLE_SEAL_KEY";
const SALT = "0123456789abcdef0123456789abcdef";
const fingerprint = (value: string): string => createHash("sha256").update(SALT + value).digest("hex");

const TARGET = `import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
export function createTarget(config) {
  const mark = (name) => writeFileSync(config.marks + "/" + name, "");
  const unused = async () => { throw new Error("not used by this test"); };
  return {
    transport: "promote",
    describe: async () => ({ kind: "example", packages: { "@michaelthielemann/kestrel": "7.0.0" } }),
    status: async () => ({ running: true }),
    stop: async () => { mark("stopped"); return { stoppedAt: 1 }; },
    start: async () => mark("started"),
    waitReady: async () => true,
    preflight: unused, stage: unused, currentDroplet: unused, setDroplet: unused, applyReleaseConfiguration: unused, restoreConfiguration: unused, probeReady: unused, crashEvents: unused, listDroplets: unused, listRevisions: unused, deleteDroplet: unused,
    readConfiguration: unused,
    compareSecrets: async (salt, fingerprints) => {
      const differing = Object.entries(fingerprints).filter(([name, held]) => createHash("sha256").update(salt + (config.env[name] ?? "")).digest("hex") !== held).map(([name]) => name);
      return { unchanged: Object.keys(fingerprints).filter((name) => !differing.includes(name)), differing };
    },
  };
}
`;

const cliMajor = (): string => String(boundaryCast<{ version: string }>(JSON.parse(readFileSync(join(CLI_DIR, "package.json"), "utf8")), "json").version).split(".")[0] ?? "0";

const hostPlugin = (bound: string[]): string => `export default () => ({ kind: "example", detect: async () => true, load: async () => ({ issues: [] }), ops: () => ({ storedDataSecretEnvNames: ${JSON.stringify(bound)}, blobstoreFromEnv: () => undefined }) });\n`;

let dir = "";
let server: Server;
let bucket: MemoryBucket;
let port = 0;

beforeEach(async () => {
  bucket = new MemoryBucket(BUCKET);
  server = s3Server(bucket, BUCKET);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  port = typeof address === "object" && address !== null ? address.port : 0;
  dir = tempDir("ops-secrets");
});

afterEach(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  removeDir(dir);
});

function writeProject(bound: string[], host: { plugin?: string; engine?: string } = {}): void {
  const modules = join(dir, "node_modules");
  mkdirSync(join(modules, "@michaelthielemann"), { recursive: true });
  symlinkSync(join(REPO, "packages", "ops"), join(modules, "@michaelthielemann", "kestrel-ops"), "dir");
  const target = join(modules, "example-target");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "package.json"), JSON.stringify({ name: "example-target", version: "1.0.0", type: "module", main: "index.mjs" }));
  writeFileSync(join(target, "index.mjs"), TARGET);
  const hostDir = join(modules, "example-host");
  mkdirSync(hostDir, { recursive: true });
  writeFileSync(join(hostDir, "package.json"), JSON.stringify({ name: "example-host", version: "1.0.0", type: "module", kestrel: { plugin: "./plugin.mjs", pluginApi: 6, engine: host.engine ?? `^${cliMajor()}.0.0` } }));
  writeFileSync(join(hostDir, "plugin.mjs"), host.plugin ?? hostPlugin(bound));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "example-site", private: true, dependencies: { "example-host": "1.0.0", "@michaelthielemann/kestrel-ops": "*" } }));
  mkdirSync(join(dir, "marks"), { recursive: true });
  const environment = {
    target: { adapter: "example-target", marks: join(dir, "marks"), env: { [KEY]: "the-new-value" } },
    storage: { bucket: BUCKET, endpoint: `http://127.0.0.1:${port}`, region: "us-east-1", forcePathStyle: true, requestChecksumCalculation: "WHEN_REQUIRED", credentials: { accessKeyId: { env: "EXAMPLE_ACCESS_KEY" }, secretAccessKey: { env: "EXAMPLE_ACCESS_SECRET" } } },
    app: { replicaPrefix: "database/", mediaPrefix: "media/", deliveryPrefix: "www/" },
    backups: { prefix: LOCATION },
  };
  writeFileSync(join(dir, "kestrel.environments.json"), JSON.stringify({ environments: { prod: environment } }));
  const manifest = {
    schema: "kestrel-ops/backup@1",
    id: BACKUP,
    env: "prod",
    kind: "manual",
    createdAt: Date.UTC(2026, 9, 1),
    frozen: false,
    tool: { name: "@michaelthielemann/kestrel-ops", version: "7.0.0" },
    source: { generation: null, lastFrameAt: null, seal: "live", sealAt: null },
    versions: { "@michaelthielemann/kestrel": "7.0.0" },
    node: "v22.0.0",
    lockfileSha256: null,
    secrets: { salt: SALT, fingerprints: { [KEY]: fingerprint("the-old-value") } },
    db: { bytes: 1, sha256: "0".repeat(64), integrity: "ok", rows: {} },
    blobs: { count: 0, bytes: 0, missingAtBackup: [] },
    site: { prefix: "www/", count: 0, bytes: 0, pathsSha256: "0".repeat(64) },
    derived: {},
    target: {},
  };
  bucket.write(`${LOCATION}backups/${BACKUP}/manifest.json`, new TextEncoder().encode(JSON.stringify(manifest)), "put", "application/json");
}

const env = (): Record<string, string> => ({ EXAMPLE_ACCESS_KEY: "example-access", EXAMPLE_ACCESS_SECRET: "example-secret", XDG_STATE_HOME: join(dir, "state") });
const restore = () => runCli(["restore", "--backup", BACKUP, "--env", "prod", "--yes"], { cwd: dir, nodeArgs: TRANSFORM, env: env() });

describe("kestrel restore against the keys the host plugin names", () => {
  it("stops before it changes anything when a key the host's plugin says the stored data depends on differs from the backup's, although --yes is given", async () => {
    writeProject([KEY]);
    const result = await restore();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(KEY);
    expect(result.stderr).toContain("locked out");
    expect(result.stderr).not.toContain("the-old-value");
    expect(result.stderr).not.toContain("the-new-value");
    expect(existsSync(join(dir, "marks", "stopped"))).toBe(false);
    expect([...bucket.objects.keys()].filter((key) => key.includes("pre-restore"))).toEqual([]);
  }, 120_000);

  it("only warns about a differing key the host's plugin does not name", async () => {
    writeProject([]);
    const result = await restore();
    expect(result.stderr).toContain(KEY);
    expect(result.stderr).not.toContain("locked out");
    expect(existsSync(join(dir, "marks", "stopped"))).toBe(false);
  }, 120_000);
});

const REFUSED_PLUGIN = "export default 5;\n";

describe("kestrel backup and restore with a host plugin that is refused or built for another kestrel", () => {
  it("stops restore --backup before it changes anything when the host plugin is refused", async () => {
    writeProject([KEY], { plugin: REFUSED_PLUGIN });
    const result = await restore();
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("refused as a kestrel plugin");
    expect(existsSync(join(dir, "marks", "stopped"))).toBe(false);
  }, 120_000);

  it("does not let a refused host plugin block backup list or the restore forms that never read host facts", async () => {
    writeProject([KEY], { plugin: REFUSED_PLUGIN });
    const list = await runCli(["backup", "list", "--env", "prod"], { cwd: dir, nodeArgs: TRANSFORM, env: env() });
    expect(list.stderr).not.toContain("refused as a kestrel plugin");
    expect(list.code).toBe(0);
    expect(list.stdout).toContain(BACKUP);
    for (const argv of [["restore", "--at", "2026-10-01T00:00:00Z", "--env", "prod", "--yes"], ["restore", "--to", "local", join(dir, "copy"), "--backup", BACKUP, "--env", "prod", "--yes"]]) {
      const result = await runCli(argv, { cwd: dir, nodeArgs: TRANSFORM, env: env() });
      expect(result.stderr, argv.join(" ")).not.toContain("refused as a kestrel plugin");
    }
  }, 120_000);

  it("stops restore --backup naming the host and its unknown stored-data keys when the host plugin is built for another kestrel", async () => {
    writeProject([KEY], { engine: "^1.0.0" });
    const result = await restore();
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("example-host");
    expect(result.stderr).toContain("stored-data keys are unknown");
    expect(existsSync(join(dir, "marks", "stopped"))).toBe(false);
  }, 120_000);

  it("names a host plugin built for another kestrel and goes on with backup create", async () => {
    writeProject([KEY], { engine: "^1.0.0" });
    const result = await runCli(["backup", "create", "--env", "prod"], { cwd: dir, nodeArgs: TRANSFORM, env: env() });
    expect(result.stderr).toContain("example-host");
    expect(result.stderr).toContain("goes on without that host's facts");
  }, 120_000);
});
