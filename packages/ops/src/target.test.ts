import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { instanceLockFile } from "@michaelthielemann/kestrel/instanceLock";
import { writeBundle } from "./bundle.ts";
import { OpsError } from "./errors.ts";
import { createHarness, LOCATION } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { probeProtection } from "./status.ts";
import { localTarget } from "./target.ts";
import { stateDir } from "./workspace.ts";
import type { ObjectStore } from "./store.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

function lockFileOf(database: string): string {
  const file = instanceLockFile(database);
  if (file === undefined) throw new Error(`${database} takes no instance lock`);
  return file;
}

function lockSiblings(database: string): string[] {
  const lock = lockFileOf(database);
  const dir = dirname(lock);
  return existsSync(dir)
    ? readdirSync(dir)
        .map((name) => join(dir, name))
        .filter((path) => path.startsWith(lock))
    : [];
}

describe("local target", () => {
  let root: string;
  beforeEach(() => {
    root = tempDir("kestrel-ops-local-");
    mkdirSync(join(root, "app"));
    writeFileSync(
      join(root, "app", "server.mjs"),
      "process.on('SIGTERM', () => process.exit(0));\nsetInterval(() => {}, 1000);\n",
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("starts the app in the background, reports one instance, stops it with SIGTERM and passes on only its own environment", async () => {
    writeFileSync(
      join(root, "app", "server.mjs"),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('env.json', JSON.stringify(process.env));\nprocess.on('SIGTERM', () => process.exit(0));\nsetInterval(() => {}, 1000);\n",
    );
    const target = await localTarget(
      {
        dir: "app",
        database: "data/kestrel.db",
        command: [process.execPath, "server.mjs"],
        env: { APP_MODE: "rehearsal" },
        disk: "persistent",
      },
      { root, clock: Date.now },
    );
    expect(await target.status()).toEqual({ state: "stopped", instances: 0 });
    await target.start();
    expect(await target.status()).toEqual({ state: "started", instances: 1 });
    expect(await target.waitReady(30_000)).toBe(true);
    const env = await vi.waitFor(
      () =>
        boundaryCast<Record<string, string>>(JSON.parse(readFileSync(join(root, "app", "env.json"), "utf8")), "json"),
      { timeout: 30_000, interval: 20 },
    );
    expect(env.APP_MODE).toBe("rehearsal");
    expect(
      Object.keys(env).filter(
        (k) =>
          k !== "APP_MODE" &&
          k !== "PATH" &&
          !k.startsWith("NODE_") &&
          k !== "_" &&
          k !== "PWD" &&
          k !== "SHLVL" &&
          k !== "__CF_USER_TEXT_ENCODING",
      ),
    ).toEqual([]);
    await expect(target.start()).rejects.toThrow(/already running/);
    await target.stop();
    expect(await target.status()).toEqual({ state: "stopped", instances: 0 });
    expect(target.transport).toBe("file");
  }, 120_000);

  it("places a restored database as the replication restore marker and never writes or removes the instance-lock sidecar", async () => {
    const target = await localTarget(
      { dir: "app", database: "data/kestrel.db", command: [process.execPath, "server.mjs"], disk: "persistent" },
      { root, clock: Date.now },
    );
    const database = join(root, "app", "data", "kestrel.db");
    mkdirSync(join(root, "app", "data"));
    const sidecar = lockFileOf(database);
    writeFileSync(sidecar, "held by an earlier process");
    const restored = join(root, "restored.db");
    const db = new DatabaseSync(restored);
    db.exec(`CREATE TABLE pages ("id" TEXT PRIMARY KEY)`);
    db.close();
    await target.installDatabase?.(restored);
    expect(readFileSync(`${database}.restore`)).toEqual(readFileSync(restored));
    expect(readFileSync(sidecar, "utf8")).toBe("held by an earlier process");
    expect(lockSiblings(database)).toEqual([sidecar]);
  });

  it("removes the database but not the sidecar before each start on an ephemeral disk", async () => {
    const target = await localTarget(
      { dir: "app", database: "kestrel.db", command: [process.execPath, "server.mjs"], disk: "ephemeral" },
      { root, clock: Date.now },
    );
    const database = join(root, "app", "kestrel.db");
    for (const suffix of ["", "-wal", "-shm"]) writeFileSync(database + suffix, "x");
    writeFileSync(lockFileOf(database), "held by an earlier process");
    await target.start();
    await target.stop();
    expect(["", "-wal", "-shm"].map((s) => existsSync(database + s))).toEqual([false, false, false]);
    expect(readFileSync(lockFileOf(database), "utf8")).toBe("held by an earlier process");
    expect(target.transport).toBe("promote");
  });

  const foreign = async (): Promise<{ pid: number; alive: () => boolean; end: () => void }> => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise((done) => child.once("spawn", done));
    const pid = child.pid ?? 0;
    return {
      pid,
      alive: () => child.exitCode === null && child.signalCode === null,
      end: () => {
        child.kill("SIGKILL");
      },
    };
  };

  it("ignores a pid file written before the machine booted and sends no signal", async () => {
    const other = await foreign();
    try {
      const target = await localTarget(
        { dir: "app", database: "kestrel.db", command: [process.execPath, "server.mjs"], disk: "persistent" },
        { root, clock: Date.now },
      );
      const pidFile = join(root, "app", ".kestrel-ops.pid");
      writeFileSync(pidFile, String(other.pid));
      const beforeBoot = (Date.now() - uptime() * 1000 - 60_000) / 1000;
      utimesSync(pidFile, beforeBoot, beforeBoot);
      expect(await target.status()).toEqual({ state: "stopped", instances: 0 });
      await target.stop();
      await new Promise((done) => setTimeout(done, 100));
      expect(other.alive()).toBe(true);
    } finally {
      other.end();
    }
  });

  it("reports unknown and sends no signal to a pid whose recorded start time is missing", async () => {
    const other = await foreign();
    try {
      const target = await localTarget(
        { dir: "app", database: "kestrel.db", command: [process.execPath, "server.mjs"], disk: "persistent" },
        { root, clock: Date.now },
      );
      writeFileSync(join(root, "app", ".kestrel-ops.pid"), JSON.stringify({ pid: other.pid, started: null }));
      expect(await target.status()).toEqual({ state: "unknown", instances: 1 });
      await expect(target.stop()).rejects.toThrow(/cannot tell whether pid \d+ .* is the app/);
      await new Promise((done) => setTimeout(done, 100));
      expect(other.alive()).toBe(true);
    } finally {
      other.end();
    }
  });

  it("ignores a pid file whose process started at another time than the one it recorded", async () => {
    const other = await foreign();
    try {
      const target = await localTarget(
        { dir: "app", database: "kestrel.db", command: [process.execPath, "server.mjs"], disk: "persistent" },
        { root, clock: Date.now },
      );
      writeFileSync(join(root, "app", ".kestrel-ops.pid"), JSON.stringify({ pid: other.pid, started: "1" }));
      expect(await target.status()).toEqual({ state: "stopped", instances: 0 });
      await target.stop();
      await new Promise((done) => setTimeout(done, 100));
      expect(other.alive()).toBe(true);
    } finally {
      other.end();
    }
  });

  it("stops the whole process group, so a wrapper's child ends with it", async () => {
    writeFileSync(
      join(root, "app", "child.mjs"),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('child.pid', String(process.pid));\nsetInterval(() => {}, 1000);\n",
    );
    writeFileSync(
      join(root, "app", "wrapper.mjs"),
      "import { spawn } from 'node:child_process';\nspawn(process.execPath, ['child.mjs'], { stdio: 'inherit' });\nsetInterval(() => {}, 1000);\n",
    );
    const target = await localTarget(
      { dir: "app", database: "kestrel.db", command: [process.execPath, "wrapper.mjs"], disk: "persistent" },
      { root, clock: Date.now },
    );
    await target.start();
    const childPid = join(root, "app", "child.pid");
    const pid = await vi.waitFor(
      () => {
        const written = Number(readFileSync(childPid, "utf8"));
        expect(written).toBeGreaterThan(0);
        return written;
      },
      { timeout: 30_000, interval: 20 },
    );
    await target.stop();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 30_000, interval: 20 });
  }, 120_000);

  it("rejects an incomplete target block as a configuration error", async () => {
    await expect(async () =>
      localTarget({ dir: "app", database: "x.db", command: [], disk: "persistent" }, { root, clock: Date.now }),
    ).rejects.toThrow(/command must be a non-empty list/);
    await expect(async () =>
      localTarget({ dir: "app", database: "x.db", command: ["node"], disk: "tmpfs" }, { root, clock: Date.now }),
    ).rejects.toThrow(/disk must be/);
  });
});

describe("restore --to local", () => {
  it("writes the backup's database without sessions and with its originals, never an instance-lock sidecar", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("local")) });
    const out = join(h.root, "copy");
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      const result = await h.run([
        "restore",
        "--to",
        "local",
        out,
        "--backup",
        String(backup.json.id),
        "--with-media",
        "--yes",
        "--json",
      ]);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.json).toMatchObject({ sessionsDeleted: 1, originals: 3 });
      const db = new DatabaseSync(join(out, "kestrel.db"), { readOnly: true });
      expect(db.prepare(`SELECT count(*) AS n FROM authn_sessions`).get()).toEqual({ n: 0 });
      expect(db.prepare(`SELECT count(*) AS n FROM pages`).get()).toEqual({ n: 3 });
      db.close();
      expect(readFileSync(join(out, "blobs", "media", "m1", "harbour.jpg"), "utf8")).toBe("harbour image bytes");
      expect(lockSiblings(join(out, "kestrel.db"))).toEqual([]);

      const latest = await h.run([
        "restore",
        "--to",
        "local",
        join(h.root, "latest"),
        "--latest",
        "--keep-sessions",
        "--json",
      ]);
      expect(latest.code).toBe(0);
      expect(latest.json).toMatchObject({ sessionsDeleted: 0 });
      expect((await h.run(["restore", "--to", "local", out, "--latest"])).code).toBe(1);
      expect((await h.run(["restore", "--to", "local", join(h.root, "x")])).code).toBe(2);
      const media = join(h.root, "media");
      const refused = await h.run(["restore", "--to", "local", media, "--latest", "--with-media", "--yes"]);
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain("--with-media needs --backup <id>");
      expect(existsSync(join(media, "kestrel.db"))).toBe(false);
      expect(
        (await h.run(["restore", "--to", "local", media, "--backup", String(backup.json.id), "--with-media", "--yes"]))
          .code,
      ).toBe(0);
    } finally {
      await h.dispose();
    }
  });
});

describe("target adapters", () => {
  function install(root: string, name: string, source: string): void {
    const dir = join(root, "node_modules", ...name.split("/"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name, version: "1.0.0", type: "module", exports: { ".": { import: "./index.js" } } }),
    );
    writeFileSync(join(dir, "index.js"), source);
  }

  it("are resolved from the project, name the cause when one cannot load, and report one the project lacks as not installed", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("adapters")) });
    const useAdapter = (adapter: string): void =>
      h.editEnvironments((file) => {
        const prod = file.environments.prod;
        if (prod) prod.target = { adapter };
      });
    try {
      install(
        h.root,
        "@example/some-target",
        `import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nexport function createTarget(config, deps) {\n  writeFileSync(join(deps.root, "adapter-loaded"), "yes");\n  return { transport: "promote", describe: async () => ({ kind: "example", packages: {} }), status: async () => ({ state: "stopped", instances: 0 }), stop: async () => ({ stoppedAt: Date.now() }), start: async () => {}, waitReady: async () => true };\n}\n`,
      );
      install(
        h.root,
        "@example/broken-target",
        `import "kestrel-no-such-dependency";\nexport function createTarget() {}\n`,
      );
      useAdapter("@example/some-target");
      const listed = await h.run(["backup", "list"]);
      expect(listed.stderr).toBe("");
      expect(listed.code).toBe(0);
      expect(existsSync(join(h.root, "adapter-loaded"))).toBe(true);

      useAdapter("@example/broken-target");
      const broken = await h.run(["backup", "list"]);
      expect(broken.code).toBe(2);
      expect(broken.stderr).toContain("cannot load target adapter @example/broken-target");
      expect(broken.stderr).toContain("kestrel-no-such-dependency");

      useAdapter("@example/absent-target");
      const absent = await h.run(["backup", "list"]);
      expect(absent.code).toBe(2);
      expect(absent.stderr).toContain("target adapter @example/absent-target is not installed");
    } finally {
      await h.dispose();
    }
  });
});

describe("restore --to local --with-media", () => {
  it("asks before it writes anything and leaves no partial copy when it stops, so the same command runs again", async () => {
    const bucket = new MemoryBucket("local-media-refused");
    const h = createHarness({ store: memoryStore(bucket) });
    const out = join(h.root, "copy");
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      const args = ["restore", "--to", "local", out, "--backup", String(backup.json.id), "--with-media"];
      const unanswered = await h.run(args);
      expect(unanswered.code).toBe(1);
      expect(unanswered.stderr).toContain('"confirm" needs an answer');
      expect(existsSync(join(out, "kestrel.db"))).toBe(false);

      const declined = await h.run(args, { prompt: async () => "n" });
      expect(declined.code).toBe(1);
      expect(existsSync(join(out, "kestrel.db"))).toBe(false);

      const object = [...bucket.objects.keys()].find((key) => key.startsWith(`${LOCATION}objects/media/m2/`));
      const saved = object === undefined ? undefined : bucket.objects.get(object);
      if (object === undefined || saved === undefined) throw new Error("the backup's copy of an original expected");
      bucket.objects.delete(object);
      const missing = await h.run([...args, "--yes"]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("is missing");
      expect(existsSync(join(out, "kestrel.db"))).toBe(false);
      expect(existsSync(join(out, "blobs", "media", "m1", "harbour.jpg"))).toBe(false);
      bucket.objects.set(object, saved);

      expect((await h.run([...args, "--yes"])).code).toBe(0);
      expect(existsSync(join(out, "kestrel.db"))).toBe(true);
    } finally {
      await h.dispose();
    }
  });
});

describe("restore --to local into an existing directory", () => {
  it("writes the database and the originals readable by the owner only, whatever the umask and the directory's mode", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("local-modes")) });
    const umask = process.umask(0o022);
    const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--json"]);
      const out = join(h.root, "existing");
      mkdirSync(out, { mode: 0o755 });
      const result = await h.run([
        "restore",
        "--to",
        "local",
        out,
        "--backup",
        String(backup.json.id),
        "--with-media",
        "--yes",
      ]);
      expect(result.code).toBe(0);
      expect(mode(join(out, "kestrel.db"))).toBe("600");
      expect(mode(join(out, "blobs"))).toBe("700");
      expect(mode(join(out, "blobs", "media"))).toBe("700");
      expect(mode(join(out, "blobs", "media", "m1"))).toBe("700");
      expect(mode(join(out, "blobs", "media", "m1", "harbour.jpg"))).toBe("600");
    } finally {
      process.umask(umask);
      await h.dispose();
    }
  });
});

describe("status", () => {
  it("reports the target, the replica head and the backups, and flags a backup location inside an app prefix", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("status")) });
    try {
      await h.app.start();
      await h.app.seed();
      await h.run(["backup", "create"]);
      const ok = await h.run(["status", "--json"]);
      expect(ok.stderr).toBe("");
      expect(ok.code).toBe(0);
      expect(ok.json).toMatchObject({
        target: { state: "started", instances: 1 },
        replica: { runtime: "6.0.0", sealed: false },
        protectedFromApp: "unknown",
        problems: [],
      });
      expect(ok.json.backups).toHaveLength(1);
      const file = join(h.root, "kestrel.environments.json");
      writeFileSync(file, readFileSync(file, "utf8").replace(`"prefix": "${LOCATION}"`, `"prefix": "media/backups/"`));
      const bad = await h.run(["status"]);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toContain("the backup location media/backups/ overlaps the app prefix media/");
    } finally {
      await h.dispose();
    }
  });

  it("calls the backups protected only when the app's credentials are denied a delete", async () => {
    const tool = memoryStore(new MemoryBucket("protect"));
    const denied: ObjectStore = {
      ...tool,
      delete: async () =>
        Promise.reject(
          Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
        ),
    };
    expect(await probeProtection(tool, denied, LOCATION, "r1")).toBe("yes");
    const rejected: ObjectStore = {
      ...tool,
      delete: async () =>
        Promise.reject(
          Object.assign(new Error("no such key"), { name: "InvalidAccessKeyId", $metadata: { httpStatusCode: 403 } }),
        ),
    };
    expect(await probeProtection(tool, rejected, LOCATION, "r4")).toBe("unknown");
    expect(await probeProtection(tool, tool, LOCATION, "r2")).toBe("no");
    expect(await probeProtection(tool, null, LOCATION, "r3")).toBe("unknown");
  });

  it("probes the protection in the separate backup bucket with the app's credentials", async () => {
    const app = memoryStore(new MemoryBucket("app-protect"));
    const backups = memoryStore(new MemoryBucket("backup-protect"));
    const h = createHarness({ store: app });
    h.editEnvironments((file) => {
      const prod = file.environments.prod ?? {};
      prod.backups = { prefix: LOCATION, storage: { bucket: "backup-protect" } };
      prod.app = {
        ...(prod.app ?? {}),
        credentials: { accessKeyId: { env: "OPS_ACCESS_KEY" }, secretAccessKey: { env: "OPS_SECRET_KEY" } },
      };
    });
    try {
      await h.app.start();
      await h.app.seed();
      const report = await h.run(["status", "--json"], {
        stores: (config) => (config.bucket === "backup-protect" ? backups : app),
      });
      expect(report.json).toMatchObject({
        protectedFromApp: "no",
        problems: [
          expect.stringMatching(
            /^the app's credentials can delete backups, so whoever takes over the app can remove every way back/,
          ),
        ],
      });
    } finally {
      await h.dispose();
    }
  });

  it("rejects a missing or invalid environments file and an unknown environment with exit 2", async () => {
    const h = createHarness({ store: memoryStore(new MemoryBucket("config")) });
    try {
      expect((await h.run(["status", "--env", "staging"])).stderr).toContain("unknown environment staging (prod)");
      expect((await h.run(["backup", "frobnicate"])).code).toBe(2);
      expect((await h.run(["backup", "create", "--bogus"])).stderr).toContain("unknown option --bogus");
      writeFileSync(
        join(h.root, "kestrel.environments.json"),
        JSON.stringify({ environments: { prod: { target: { adapter: "fake" } } } }),
      );
      const invalid = await h.run(["status"]);
      expect(invalid.code).toBe(2);
      expect(invalid.stderr).toContain("kestrel.environments.json: environments.prod.storage");
      rmSync(join(h.root, "kestrel.environments.json"));
      expect((await h.run(["status"])).code).toBe(2);
    } finally {
      await h.dispose();
    }
  });
});

describe("workspace", () => {
  it("lives under XDG_STATE_HOME on Linux and Application Support on macOS", () => {
    expect(stateDir({ XDG_STATE_HOME: "/state" }, "linux", "/home/op")).toBe("/state/kestrel");
    expect(stateDir({}, "linux", "/home/op")).toBe("/home/op/.local/state/kestrel");
    expect(stateDir({}, "darwin", "/Users/op")).toBe("/Users/op/Library/Application Support/kestrel");
  });
});

describe("bundle", () => {
  it("runs from a directory whose path holds spaces and non-ASCII letters", () => {
    const base = realpathSync(tempDir("kestrel-ops-bundle-path-"));
    const project = join(base, "Sites and Übungen");
    try {
      const self = join(project, "node_modules", "@michaelthielemann");
      mkdirSync(self, { recursive: true });
      symlinkSync(join(import.meta.dirname, ".."), join(self, "kestrel-ops"));
      writeFileSync(
        join(project, "package.json"),
        JSON.stringify({ name: "site", dependencies: { "@michaelthielemann/kestrel-ops": "5.8.1" } }),
      );
      writeFileSync(join(project, "kestrel.environments.json"), JSON.stringify({ environments: {} }));
      const { dir } = writeBundle(project, project, {}, () => 1);
      const stub = join(base, "stub.mjs");
      writeFileSync(
        stub,
        `import { existsSync } from "node:fs";\nexport const terminalPrompt = () => undefined;\nexport async function runOps(argv, options) { process.stdout.write(JSON.stringify({ cwd: options.cwd, found: existsSync(options.cwd + "/kestrel.environments.json") })); return 0; }\n`,
      );
      const runner = join(dir, "run.mjs");
      writeFileSync(
        runner,
        readFileSync(runner, "utf8").replace(
          '"@michaelthielemann/kestrel-ops/run"',
          JSON.stringify(pathToFileURL(stub).href),
        ),
      );
      const out = execFileSync(process.execPath, [runner, "status"], { encoding: "utf8" });
      expect(JSON.parse(out)).toEqual({ cwd: `${dir}/`, found: true });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  it("carries the target adapter package each environment names, with its dependencies, so the bundle resolves it without the project", () => {
    const base = realpathSync(tempDir("kestrel-ops-bundle-adapter-"));
    const project = join(base, "project");
    try {
      const modules = join(project, "node_modules");
      mkdirSync(join(modules, "@michaelthielemann"), { recursive: true });
      symlinkSync(join(import.meta.dirname, ".."), join(modules, "@michaelthielemann", "kestrel-ops"));
      const pkg = (name: string, deps: Record<string, string> = {}): void => {
        mkdirSync(join(modules, name), { recursive: true });
        writeFileSync(
          join(modules, name, "package.json"),
          JSON.stringify({ name, version: "1.2.3", type: "module", exports: "./index.mjs", dependencies: deps }),
        );
        writeFileSync(join(modules, name, "index.mjs"), "export const createTarget = () => ({});\n");
      };
      pkg("@example/some-target", { "example-target-helper": "1.0.0" });
      pkg("example-target-helper");
      writeFileSync(
        join(project, "package.json"),
        JSON.stringify({
          name: "site",
          dependencies: { "@michaelthielemann/kestrel-ops": "5.8.1", "@example/some-target": "1.2.3" },
        }),
      );
      const environment = (adapter: string) => ({
        target: { adapter },
        storage: { bucket: "b" },
        app: { replicaPrefix: "database/", mediaPrefix: "media/", deliveryPrefix: "www/" },
        backups: { prefix: "kestrel-backups/" },
      });
      writeFileSync(
        join(project, "kestrel.environments.json"),
        JSON.stringify({ environments: { prod: environment("@example/some-target"), dev: environment("local") } }),
      );
      const { dir, packages } = writeBundle(project, project, {}, () => 1);
      expect(packages).toMatchObject({ "@example/some-target": "1.2.3", "example-target-helper": "1.2.3" });
      const artifact = join(base, "artifact", ".kestrel-ops");
      cpSync(dir, artifact, { recursive: true });
      rmSync(project, { recursive: true, force: true });
      const fromOps = createRequire(
        join(artifact, "node_modules", "@michaelthielemann", "kestrel-ops", "package.json"),
      );
      expect(fromOps.resolve("@example/some-target")).toBe(
        join(artifact, "node_modules", "@example", "some-target", "index.mjs"),
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses with exit 2 to bundle an environment whose target adapter the project does not have installed", () => {
    const project = tempDir("kestrel-ops-bundle-missing-adapter-");
    try {
      mkdirSync(join(project, "node_modules", "@michaelthielemann"), { recursive: true });
      symlinkSync(join(import.meta.dirname, ".."), join(project, "node_modules", "@michaelthielemann", "kestrel-ops"));
      writeFileSync(join(project, "package.json"), JSON.stringify({ name: "site" }));
      writeFileSync(
        join(project, "kestrel.environments.json"),
        JSON.stringify({
          environments: {
            prod: {
              target: { adapter: "@example/absent-target" },
              storage: { bucket: "b" },
              app: { replicaPrefix: "database/", mediaPrefix: "media/", deliveryPrefix: "www/" },
              backups: { prefix: "kestrel-backups/" },
            },
          },
        }),
      );
      let error: unknown = null;
      try {
        writeBundle(project, project, {}, () => 1);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(OpsError);
      expect(error instanceof OpsError ? [error.exitCode, error.message] : []).toEqual([
        2,
        expect.stringContaining("@example/absent-target"),
      ]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);

  it("writes run.mjs, bundle.json, the environments file and kestrel-ops with the packages it needs", () => {
    const project = tempDir("kestrel-ops-bundle-");
    try {
      const self = join(project, "node_modules", "@michaelthielemann");
      mkdirSync(self, { recursive: true });
      symlinkSync(join(import.meta.dirname, ".."), join(self, "kestrel-ops"));
      writeFileSync(
        join(project, "package.json"),
        JSON.stringify({ name: "site", dependencies: { "@michaelthielemann/kestrel-ops": "5.8.1" } }),
      );
      writeFileSync(join(project, "kestrel.environments.json"), JSON.stringify({ environments: {} }));
      writeFileSync(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      const { dir, packages } = writeBundle(project, project, { secretEnvNames: ["SESSION_SECRET"] }, () => 1);
      expect(Object.keys(packages)).toEqual(
        expect.arrayContaining([
          "@michaelthielemann/kestrel-ops",
          "@michaelthielemann/kestrel-replication-sqlite",
          "@michaelthielemann/kestrel-blobstore-s3",
          "@aws-sdk/client-s3",
          "zod",
        ]),
      );
      expect(readFileSync(join(dir, "run.mjs"), "utf8")).toContain(
        'const { runOps } = await import("@michaelthielemann/kestrel-ops/run");',
      );
      const info: unknown = JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8"));
      expect(info).toMatchObject({ schema: "kestrel-ops/bundle@1", hostFacts: { secretEnvNames: ["SESSION_SECRET"] } });
      expect(Reflect.get(Object(info), "lockfileSha256")).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(join(dir, "kestrel.environments.json"))).toBe(true);
      expect(existsSync(join(dir, "node_modules", "@michaelthielemann", "kestrel-ops", "package.json"))).toBe(true);
      expect(existsSync(join(dir, "node_modules", "@michaelthielemann", "kestrel-ops", "node_modules"))).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 60_000);
});
