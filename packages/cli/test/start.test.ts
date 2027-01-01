import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { CLI_DIR, copyProject, loadTrace, MINIMAL, onPort, removeDir, runCli, startAndStop } from "./harness.ts";

const FORBIDDEN =
  /kestrel-upgrade|kestrel-openapi|\/packages\/(upgrade|openapi)\/|@babel\/|jiti|\/cli\/src\/(inspectProject|inspect\/|commands\/(?!start))/;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function minimalCopy(port = 0): string {
  const dir = copyProject(MINIMAL, "start");
  dirs.push(dir);
  const config = join(dir, "kestrel.config.ts");
  writeFileSync(config, onPort(readFileSync(config, "utf8"), port));
  return dir;
}

function errorLine(stderr: string, message: string): Record<string, unknown> | undefined {
  const lines = stderr.split("\n").filter((line) => line.startsWith("{"));
  return lines
    .map((line) => boundaryCast<Record<string, unknown>>(JSON.parse(line), "json"))
    .find((line) => line.message === message);
}

function slowTeardownCopy(
  during = "",
  options: { load?: string; setup?: string; shutdownTimeoutMs?: number; hungRun?: boolean; port?: number } = {},
): string {
  const dir = minimalCopy();
  removeDir(join(dir, "pipelines"));
  writeFileSync(
    join(dir, "slow.ts"),
    `import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { z } from ${JSON.stringify(import.meta.resolve("zod"))};
${options.load ?? ""}
export default defineModule({
  name: "slow/teardown",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    ${options.setup ?? ""}
    return {};
  },
  steps: () => ({ hang: () => new Promise(() => {}) }),
  describe: () => ({ hang: { summary: "waits for ever", reads: [], writes: [] } }),
  triggers: {
    event: (_instance, entries, run) => {
      for (const { event, pipeline } of entries) void run(pipeline, { trigger: { kind: "event", name: event } });
      return () => {};
    },
  },
  async teardown() {
    process.stdout.write("teardown began\\n");
    ${during}
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    process.stdout.write("teardown ended\\n");
  },
});
`,
  );
  writeFileSync(
    join(dir, "kestrel.config.ts"),
    `import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";
export default defineConfig({
  modules: [{ use: "./slow.ts", config: {} }],
  triggers: ${options.hungRun === true ? '[{ event: "go", pipeline: "hang" }]' : "[]"},
  http: { port: ${options.port ?? 0} },
  shutdownTimeoutMs: ${options.shutdownTimeoutMs ?? 30_000},
});
`,
  );
  if (options.hungRun === true) {
    mkdirSync(join(dir, "pipelines"));
    writeFileSync(join(dir, "pipelines", "hang.ts"), 'export default { name: "hang", steps: ["slow.hang"] };\n');
  }
  return dir;
}

function unreferencedClient(dir: string): string[] {
  const hook = join(dir, "unreferenced-client.mjs");
  writeFileSync(
    hook,
    `import net from "node:net";
const emit = net.Server.prototype.emit;
net.Server.prototype.emit = function (event, ...args) {
  if (event === "listening") {
    const client = net.connect(this.address().port, "127.0.0.1", () => client.write("GET / HTTP/1.1\\r\\n"));
    client.unref();
  }
  if (event === "connection") {
    args[0].unref();
    process.stdout.write("client connected\\n");
  }
  return emit.call(this, event, ...args);
};
`,
  );
  return ["--import", pathToFileURL(hook).href];
}

function shortWaits(dir: string): string[] {
  const hook = join(dir, "short-waits.mjs");
  writeFileSync(
    hook,
    "const wait = globalThis.setTimeout;\nglobalThis.setTimeout = (run, ms, ...args) => wait(run, ms >= 60_000 ? 500 : ms, ...args);\n",
  );
  return ["--import", pathToFileURL(hook).href];
}

function lastLine(stderr: string): Record<string, unknown> {
  return boundaryCast<Record<string, unknown>>(JSON.parse(stderr.trim().split("\n").at(-1) ?? "{}"), "json");
}

async function takenPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const { port } = boundaryCast<AddressInfo>(other.address(), "host");
  return { port, release: () => new Promise<void>((resolve) => other.close(() => resolve())) };
}

const NEVER = `setInterval(() => {}, 1_000);
    await new Promise(() => {});`;
const LATE_ERROR = 'setTimeout(() => { throw new Error("late failure"); }, 10);';

describe("kestrel start and a second reason to end while it stops", { timeout: 180_000 }, () => {
  it("finishes the teardown before it exits when the other signal follows", async () => {
    const result = await startAndStop([], {
      cwd: slowTeardownCopy(),
      then: { marker: "teardown began", signal: "SIGINT" },
    });
    expect(result.started, result.stderr).toBe(true);
    expect(result.stdout).toContain("teardown ended");
    expect(result.code).toBe(0);
  });

  it("ends at once when the same signal is sent again", async () => {
    const result = await startAndStop([], {
      cwd: slowTeardownCopy(),
      then: { marker: "teardown began", signal: "SIGTERM" },
    });
    expect(result.started, result.stderr).toBe(true);
    expect(result.stdout).not.toContain("teardown ended");
    expect(result.code).not.toBe(0);
  });

  it("finishes the teardown and exits with 1 when an error nobody handled is thrown meanwhile", async () => {
    const result = await startAndStop([], {
      cwd: slowTeardownCopy('setTimeout(() => { throw new Error("late failure"); }, 10);'),
    });
    expect(result.started, result.stderr).toBe(true);
    expect(errorLine(result.stderr, "uncaughtException")).toMatchObject({ error: "late failure" });
    expect(result.stdout).toContain("teardown ended");
    expect(result.code).toBe(1);
  });

  for (const [label, shutdownTimeoutMs, drainSeconds, seconds] of [
    ["the configured drain deadline after a signal", 600_000, 600, 2_400],
    ["no more than a timer can wait for", 2_147_000_000, 2_147_000, 2_147_483.647],
  ] as const) {
    it(`ends a teardown that never settles after an error nobody handled, giving it ${label}`, async () => {
      const dir = slowTeardownCopy(`${LATE_ERROR}\n    ${NEVER}`, { shutdownTimeoutMs });
      const result = await startAndStop([], { cwd: dir, nodeArgs: shortWaits(dir), timeoutMs: 20_000 });
      expect(result.started, result.stderr).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(1);
      expect(
        errorLine(result.stderr, "shutdown after an unhandled error did not end, ending the process"),
      ).toMatchObject({ reason: "shutdown-hung", drainSeconds, seconds });
    });
  }

  it("ends a teardown that never settles after an error without a signal, counting the short drain deadline", async () => {
    const dir = slowTeardownCopy(NEVER, {
      setup: 'setTimeout(() => { throw new Error("late failure"); }, 1_500);',
      shutdownTimeoutMs: 600_000,
    });
    const result = await startAndStop([], {
      cwd: dir,
      nodeArgs: shortWaits(dir),
      marker: "no signal is sent",
      timeoutMs: 20_000,
    });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(errorLine(result.stderr, "shutdown after an unhandled error did not end, ending the process")).toMatchObject(
      { reason: "shutdown-hung", drainSeconds: 5, seconds: 1_805 },
    );
  });

  for (const [waiting, options, client] of [
    ["a run that never ends and holds nothing open", { hungRun: true }, false],
    ["a connection that never ends and does not keep the process alive", {}, true],
  ] as const) {
    it(`tears the modules down after the drain deadline with ${waiting}`, async () => {
      const dir = slowTeardownCopy("", { ...options, shutdownTimeoutMs: 500 });
      const result = await startAndStop([], {
        cwd: dir,
        ...(client ? { nodeArgs: unreferencedClient(dir), marker: "client connected" } : {}),
        timeoutMs: 20_000,
      });
      expect(result.started, result.stderr).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.stdout).toContain("teardown ended");
      expect(result.code).toBe(1);
      expect(result.stderr).not.toContain("shutdown-abandoned");
      expect(
        errorLine(result.stderr, "shutdown deadline hit with runs or connections still open, closing anyway"),
      ).toMatchObject({ signal: "SIGTERM" });
    });
  }

  it("says why and exits with 1 when the teardown after a signal waits for what never happens", async () => {
    const result = await startAndStop([], { cwd: slowTeardownCopy("await new Promise(() => {});"), timeoutMs: 20_000 });
    expect(result.started, result.stderr).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(
      errorLine(result.stderr, "shutdown did not end and nothing is left that could end it, ending the process"),
    ).toMatchObject({ reason: "shutdown-abandoned" });
  });
});

describe("kestrel start loads the project's core and nothing else", { timeout: 180_000 }, () => {
  for (const [label, args, entry] of [
    ["without a command", [], undefined],
    ["with start", ["start"], undefined],
    ["through the kestrel-cli entry", [], join(CLI_DIR, "src", "kestrel-cli.ts")],
  ] as const) {
    it(`starts, stops cleanly on SIGTERM and loads no upgrade, openapi or inspection code, ${label}`, async () => {
      const dir = minimalCopy();
      const trace = loadTrace(dir);
      const result = await startAndStop(args, {
        cwd: dir,
        nodeArgs: trace.nodeArgs,
        env: trace.env,
        ...(entry === undefined ? {} : { entry }),
      });
      expect(result.started, result.stderr).toBe(true);
      expect(result.code).toBe(0);
      const urls = trace.urls();
      expect(urls.some((url) => url.includes("/packages/core/src/boot.ts"))).toBe(true);
      expect(urls.filter((url) => FORBIDDEN.test(url))).toEqual([]);
    });
  }

  it("writes the report of its boot into the file KESTREL_BOOT_REPORT names before it answers", async () => {
    const dir = minimalCopy();
    const report = join(dir, "out", "boot-report.json");
    const result = await startAndStop([], { cwd: dir, env: { KESTREL_BOOT_REPORT: report } });
    expect(result.started, result.stderr).toBe(true);
    const written = boundaryCast<{ schema: number; namedTables: unknown[]; warnings: unknown[] }>(
      JSON.parse(readFileSync(report, "utf8")),
      "json",
    );
    expect(written).toEqual({ schema: 1, localStart: false, namedTables: written.namedTables, warnings: [] });
    expect(written.namedTables).toContainEqual({
      module: "content/default",
      instanceState: ["content_model"],
      settled: [],
    });
  });

  it("starts no scheduler and no event consumer and says so when KESTREL_LOCAL_START is 1", async () => {
    const dir = minimalCopy();
    const quiet = await startAndStop([], { cwd: dir, env: {} });
    expect(quiet.stdout + quiet.stderr).not.toContain("scheduled and event-triggered pipelines are off");
    const report = join(dir, "boot-report.json");
    const result = await startAndStop([], { cwd: dir, env: { KESTREL_LOCAL_START: "1", KESTREL_BOOT_REPORT: report } });
    expect(result.started, result.stderr).toBe(true);
    expect(boundaryCast<{ localStart: unknown }>(JSON.parse(readFileSync(report, "utf8")), "json").localStart).toBe(
      true,
    );
    expect(result.stdout + result.stderr).toContain("scheduled and event-triggered pipelines are off");
  });

  it("fails a broken boot with exit 1, names the host package that starts the project, and never imports its plugin", async () => {
    const dir = minimalCopy();
    const trace = loadTrace(dir);
    writeFileSync(
      join(dir, "kestrel.config.ts"),
      'import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";\nexport default defineConfig({ modules: [{ use: "./modules/missing.ts", config: {} }], triggers: [] });\n',
    );
    const hostDir = join(dir, "local_modules", "example-host");
    mkdirSync(join(hostDir, "cli"), { recursive: true });
    writeFileSync(
      join(hostDir, "package.json"),
      JSON.stringify({
        name: "example-host",
        version: "1.0.0",
        type: "module",
        kestrel: { plugin: "./cli/plugin.mjs", pluginApi: 9, engine: "^5.0.0" },
      }),
    );
    writeFileSync(
      join(hostDir, "cli", "plugin.mjs"),
      'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("../plugin-ran", import.meta.url), "yes");\nexport default () => ({});\n',
    );
    const pkg = boundaryCast<{ dependencies: Record<string, string> }>(
      JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
      "json",
    );
    pkg.dependencies["example-host"] = "file:./local_modules/example-host";
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2));
    removeDir(join(dir, "node_modules"));
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(
      realpathSync(join(MINIMAL, "node_modules", "@michaelthielemann")),
      join(dir, "node_modules", "@michaelthielemann"),
      "dir",
    );
    symlinkSync(hostDir, join(dir, "node_modules", "example-host"), "dir");
    const result = await runCli([], { cwd: dir, nodeArgs: trace.nodeArgs, env: trace.env });
    expect(result.code).toBe(1);
    expect(errorLine(result.stderr, "boot failed")).toMatchObject({
      level: "error",
      module: "./modules/missing.ts",
      code: "load-failed",
      hint: 'this project is started by its host package "example-host"',
    });
    expect(existsSync(join(hostDir, "plugin-ran"))).toBe(false);
    expect(trace.urls().filter((url) => FORBIDDEN.test(url) || url.includes("example-host"))).toEqual([]);
  });

  it("names the address, the cause and the setting when the port is in use, with exit 1", async () => {
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const { port } = boundaryCast<AddressInfo>(other.address(), "host");
    try {
      const result = await runCli([], { cwd: minimalCopy(port) });
      expect(result.code).toBe(1);
      expect(errorLine(result.stderr, "boot failed")).toMatchObject({
        module: "kestrel",
        code: "listen-failed",
        reason: `http: cannot listen on 127.0.0.1:${port}: port in use; stop the other process or change http.port`,
      });
    } finally {
      await new Promise((resolve) => other.close(resolve));
    }
  });

  it("the same trace sees the inspection code when a command needs it", async () => {
    const dir = minimalCopy();
    const trace = loadTrace(dir);
    const result = await runCli(["check"], { cwd: dir, nodeArgs: trace.nodeArgs, env: trace.env });
    expect(result.code).toBe(0);
    expect(trace.urls().some((url) => FORBIDDEN.test(url))).toBe(true);
  });

  it("refuses any argument after start with exit 2", async () => {
    const dir = minimalCopy();
    const result = await runCli(["start", "--port", "1"], { cwd: dir });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("start takes no options");
  });
});

function slowListen(dir: string): string[] {
  const hook = join(dir, "slow-listen.mjs");
  writeFileSync(
    hook,
    `import net from "node:net";
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  process.stdout.write("listen requested\\n");
  setTimeout(() => listen.apply(this, args), 500);
  return this;
};
`,
  );
  return ["--import", pathToFileURL(hook).href];
}

const pausing = (what: string) => `process.stdout.write("${what} began\\n");
    await new Promise((resolve) => setTimeout(resolve, 500));
    process.stdout.write("${what} ended\\n");`;

describe("kestrel start and a signal while it is starting", { timeout: 180_000 }, () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`lets a module's setup end after ${signal}, starts nothing and tears the modules down`, async () => {
      const dir = slowTeardownCopy("", { setup: pausing("setup") });
      const result = await startAndStop([], { cwd: dir, marker: "setup began", signal, timeoutMs: 20_000 });
      expect(result.stdout).toContain("setup ended");
      expect(result.stdout).toContain("teardown ended");
      expect(result.stdout).not.toContain("http listening");
      expect(result.stdout).not.toContain("kestrel started");
      expect(result.code).toBe(0);
    });
  }

  it("lets start() end after a signal, then closes the server and tears the modules down", async () => {
    const dir = slowTeardownCopy();
    const result = await startAndStop([], {
      cwd: dir,
      nodeArgs: slowListen(dir),
      marker: "listen requested",
      timeoutMs: 20_000,
    });
    expect(result.stdout).toContain("http listening");
    expect(result.stdout).toContain("teardown ended");
    expect(result.stdout).not.toContain("kestrel started");
    expect(result.code).toBe(0);
  });

  it("boots nothing when the signal arrives while the project loads", async () => {
    const dir = slowTeardownCopy("", { load: pausing("loading"), setup: 'process.stdout.write("setup began\\n");' });
    const result = await startAndStop([], { cwd: dir, marker: "loading began", timeoutMs: 20_000 });
    expect(result.stdout).toContain("loading ended");
    expect(result.stdout).not.toContain("setup began");
    expect(result.code).toBe(0);
  });

  it("reports a boot that fails after the signal as a failed boot", async () => {
    const dir = slowTeardownCopy("", { setup: `${pausing("setup")}\n    throw new Error("no database");` });
    const result = await startAndStop([], { cwd: dir, marker: "setup began", timeoutMs: 20_000 });
    expect(errorLine(result.stderr, "boot failed")).toMatchObject({ module: "slow/teardown" });
    expect(result.code).toBe(1);
  });

  it("ends itself on the same signal sent twice as process 1, which the system does not end for it", async () => {
    const dir = slowTeardownCopy("", {
      setup:
        'setInterval(() => {}, 1_000);\n    process.stdout.write("setup began\\n");\n    await new Promise(() => {});',
    });
    const hook = join(dir, "process-one.mjs");
    writeFileSync(hook, 'Object.defineProperty(process, "pid", { value: 1 });\n');
    const result = await startAndStop([], {
      cwd: dir,
      nodeArgs: ["--import", pathToFileURL(hook).href],
      marker: "setup began",
      then: { marker: "kestrel stops once the start-up has ended", signal: "SIGTERM" },
      timeoutMs: 20_000,
    });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(143);
  });

  it("ends at once on the same signal sent twice while a module is set up", async () => {
    const dir = slowTeardownCopy("", {
      setup:
        'setInterval(() => {}, 1_000);\n    process.stdout.write("setup began\\n");\n    await new Promise(() => {});',
    });
    const result = await startAndStop([], {
      cwd: dir,
      marker: "setup began",
      then: { marker: "kestrel stops once the start-up has ended", signal: "SIGTERM" },
      timeoutMs: 20_000,
    });
    expect(result.stdout).toContain("kestrel stops once the start-up has ended");
    expect(result.timedOut).toBe(false);
    expect(result.stdout).not.toContain("teardown began");
    expect(result.code).not.toBe(0);
  });
});

describe("kestrel start when start() fails after the boot", { timeout: 180_000 }, () => {
  let taken: Awaited<ReturnType<typeof takenPort>>;
  beforeAll(async () => {
    taken = await takenPort();
  });
  afterAll(async () => {
    await taken.release();
  });
  const LISTEN_FAILED = { message: "boot failed", level: "error", module: "kestrel", code: "listen-failed" };
  const run = (dir: string, more: Partial<Parameters<typeof startAndStop>[1]> = {}) =>
    startAndStop([], { cwd: dir, marker: "no signal is sent", timeoutMs: 20_000, ...more });

  it("tears the modules down before it exits with 1, with the cause as the last line", async () => {
    const result = await run(slowTeardownCopy("", { port: taken.port }));
    expect(result.stdout).toContain("teardown ended");
    expect(errorLine(result.stderr, "kestrel could not start, tearing the modules down")).toMatchObject({
      level: "error",
      code: "listen-failed",
    });
    expect(lastLine(result.stderr)).toMatchObject(LISTEN_FAILED);
    expect(result.code).toBe(1);
  });

  it("does the same when a signal arrives while start() is still trying", async () => {
    const dir = slowTeardownCopy("", { port: taken.port });
    const result = await run(dir, { nodeArgs: slowListen(dir), marker: "listen requested" });
    expect(result.stdout).toContain("teardown ended");
    expect(lastLine(result.stderr)).toMatchObject(LISTEN_FAILED);
    expect(result.code).toBe(1);
  });

  it("finishes the teardown when a signal arrives during it", async () => {
    const result = await run(slowTeardownCopy("", { port: taken.port }), { marker: "teardown began" });
    expect(result.stdout).toContain("teardown ended");
    expect(result.stdout).toContain("kestrel stopping");
    expect(result.stdout).not.toContain("stops once the start-up has ended");
    expect(result.code).toBe(1);
  });

  it("logs an error nobody handled during the teardown and finishes it", async () => {
    const result = await run(slowTeardownCopy(LATE_ERROR, { port: taken.port }));
    expect(errorLine(result.stderr, "uncaughtException")).toMatchObject({ error: "late failure" });
    expect(result.stdout).toContain("teardown ended");
    expect(lastLine(result.stderr)).toMatchObject(LISTEN_FAILED);
    expect(result.code).toBe(1);
  });

  it("ends a teardown that waits for what never happens, still with the cause as the last line", async () => {
    const result = await run(slowTeardownCopy("await new Promise(() => {});", { port: taken.port }));
    expect(result.timedOut).toBe(false);
    expect(
      errorLine(result.stderr, "shutdown did not end and nothing is left that could end it, ending the process"),
    ).toMatchObject({ reason: "shutdown-abandoned" });
    expect(lastLine(result.stderr)).toMatchObject(LISTEN_FAILED);
    expect(result.code).toBe(1);
  });

  it("ends a teardown that never settles after the time limit, still with the cause as the last line", async () => {
    const dir = slowTeardownCopy(NEVER, { port: taken.port, shutdownTimeoutMs: 600_000 });
    const result = await run(dir, { nodeArgs: shortWaits(dir) });
    expect(result.timedOut).toBe(false);
    expect(errorLine(result.stderr, "shutdown after a failed start did not end, ending the process")).toMatchObject({
      reason: "shutdown-hung",
      drainSeconds: 5,
      seconds: 1_805,
    });
    expect(lastLine(result.stderr)).toMatchObject(LISTEN_FAILED);
    expect(result.code).toBe(1);
  });
});

describe("kestrel start and a boot that never ends", { timeout: 180_000 }, () => {
  const abandoned = (stderr: string) =>
    errorLine(stderr, "kestrel did not finish starting and nothing is left that could finish it");
  const named = { reason: "startup-abandoned", hint: expect.stringContaining("setup") as unknown };

  for (const [waiting, options] of [
    ["a module's setup", { setup: "await new Promise(() => {});" }],
    ["a module file that is loaded", { load: "await new Promise(() => {});" }],
  ] as const) {
    it(`names the cause and the fix and exits with 1 when ${waiting} waits for what never happens`, async () => {
      const dir = slowTeardownCopy("", options);
      const result = await startAndStop([], { cwd: dir, marker: "no signal is sent", timeoutMs: 20_000 });
      expect(result.timedOut).toBe(false);
      expect(abandoned(result.stderr)).toMatchObject(named);
      expect(result.code).toBe(1);
    });
  }

  it("does the same after a signal", async () => {
    const dir = slowTeardownCopy("", { setup: `${pausing("setup")}\n    await new Promise(() => {});` });
    const result = await startAndStop([], { cwd: dir, marker: "setup began", timeoutMs: 20_000 });
    expect(result.timedOut).toBe(false);
    expect(abandoned(result.stderr)).toMatchObject(named);
    expect(result.code).toBe(1);
  });
});
