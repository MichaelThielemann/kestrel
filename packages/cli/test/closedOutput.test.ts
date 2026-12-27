import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI, CLI_DIR, MINIMAL, removeDir, tempDir } from "./harness.ts";

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const CONFIG = `import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";
export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-blobstore-filesystem", config: { root: "./data/blobs" } },
    { use: "@michaelthielemann/kestrel-replication-sqlite", config: { file: "./data/site.db", siteId: "closed-output" } },
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/site.db" } },
    { use: "./modules/lines.ts", config: {} },
  ],
  triggers: [
    { http: "GET /lines", pipeline: "writeLines" },
    { http: "GET /crash", pipeline: "crash" },
  ],
  http: { port: 0, host: "127.0.0.1" },
});
`;

const LINES = `import { appendFileSync } from "node:fs";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { defineModule, ok } from "@michaelthielemann/kestrel";
import { z } from "zod";
export default defineModule({
  name: "lines/probe",
  provides: [],
  requires: [PERSISTENCE],
  configSchema: z.object({}),
  async setup(_config, deps) {
    const db = deps.get(PERSISTENCE);
    await db.ensureCollection("requests", { at: "number" });
    const writeAlone = () => {
      deps.logger.info("a line on stdout");
      deps.logger.error("a line on stderr");
      if (process.listenerCount("SIGTERM") > 0) appendFileSync("written.txt", ".");
    };
    if (process.env.WRITES_ALONE === "1") setInterval(writeAlone, 10).unref();
    return { db, logger: deps.logger };
  },
  steps: ({ db, logger }) => ({
    async write(ctx) {
      for (let i = 0; i < 3; i += 1) {
        logger.info("a line on stdout");
        logger.error("a line on stderr");
      }
      const created = await db.createOne("requests", { at: Date.now() });
      return created.ok ? ok(ctx) : created;
    },
    async crash(ctx) {
      setTimeout(() => {
        throw new Error("nothing catches this");
      }, 50);
      return ok(ctx);
    },
  }),
  describe: () => ({ write: { summary: "Write log lines and a document", reads: [], writes: [] }, crash: { summary: "Throw where nothing catches it", reads: [], writes: [] } }),
});
`;

const pipeline = (name: string, step: string): string =>
  `import { definePipeline } from "@michaelthielemann/kestrel";\nexport default definePipeline({ name: "${name}", steps: ["${step}"], public: true });\n`;

function site(): string {
  const dir = tempDir("closed-output");
  dirs.push(dir);
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(
    realpathSync(join(MINIMAL, "node_modules", "@michaelthielemann")),
    join(dir, "node_modules", "@michaelthielemann"),
    "dir",
  );
  symlinkSync(realpathSync(join(CLI_DIR, "node_modules", "zod")), join(dir, "node_modules", "zod"), "dir");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "example-site", private: true, type: "module" }));
  writeFileSync(join(dir, "kestrel.config.ts"), CONFIG);
  for (const sub of ["modules", "pipelines"]) mkdirSync(join(dir, sub));
  writeFileSync(join(dir, "modules", "lines.ts"), LINES);
  writeFileSync(join(dir, "pipelines", "writeLines.ts"), pipeline("writeLines", "lines.write"));
  writeFileSync(join(dir, "pipelines", "crash.ts"), pipeline("crash", "lines.crash"));
  return dir;
}

interface End {
  code: number | null;
  signal: NodeJS.Signals | null;
}

function endOf(child: ChildProcess): Promise<End> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null)
      resolve({ code: child.exitCode, signal: child.signalCode });
    else child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

async function endWithin(child: ChildProcess, ms: number): Promise<End> {
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  const end = await endOf(child);
  clearTimeout(timer);
  return end;
}

const sealed = (dir: string): boolean =>
  readdirSync(join(dir, "data", "blobs"), { recursive: true, encoding: "utf8" }).some((file) =>
    file.endsWith("sealed.json"),
  );

describe("a server nobody reads the output of any more", { timeout: 120_000 }, () => {
  type Stream = "stdout" | "stderr";

  async function started(dir: string): Promise<{ child: ChildProcess; url: string }> {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let out = "";
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    const url = await new Promise<string>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        const port = /http listening on 127\.0\.0\.1:(\d+)/.exec(out)?.[1];
        if (port !== undefined && out.includes("kestrel started")) resolve(`http://127.0.0.1:${port}`);
      });
      child.once("exit", (code) => reject(new Error(`the server ended with ${code ?? "a signal"}: ${out}`)));
    });
    return { child, url };
  }

  const close = async (child: ChildProcess, ...streams: Stream[]): Promise<void> => {
    await Promise.all(
      streams.map((name) => new Promise<void>((resolve) => child[name]?.once("close", resolve).destroy())),
    );
  };

  const get = async (url: string): Promise<number> =>
    (await fetch(url, { signal: AbortSignal.timeout(10_000) })).status;

  for (const [streams, signal] of [
    [["stdout", "stderr"], "SIGTERM"],
    [["stdout"], "SIGINT"],
    [["stderr"], "SIGTERM"],
  ] as const) {
    it(`goes on serving with ${streams.join(" and ")} closed, and ${signal} still ends it with 0 after the last sync`, async () => {
      const dir = site();
      const { child, url } = await started(dir);
      await close(child, ...streams);
      for (let i = 0; i < 3; i += 1) expect(await get(`${url}/lines`)).toBe(200);
      expect(sealed(dir)).toBe(false);
      child.kill(signal);
      expect(await endWithin(child, 20_000)).toEqual({ code: 0, signal: null });
      expect(sealed(dir)).toBe(true);
    });
  }

  it.skipIf(!existsSync("/dev/full"))(
    "goes on when the volume of its log is full, and SIGTERM ends it with 0 after the last sync",
    async () => {
      const dir = site();
      const full = openSync("/dev/full", "w");
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI], {
        cwd: dir,
        env: { ...process.env, WRITES_ALONE: "1" },
        stdio: ["ignore", full, full],
      });
      closeSync(full);
      children.push(child);
      const written = join(dir, "written.txt");
      await vi.waitFor(
        () => expect(existsSync(written) ? readFileSync(written, "utf8").length : 0).toBeGreaterThan(20),
        { timeout: 60_000, interval: 20 },
      );
      child.kill("SIGTERM");
      expect(await endWithin(child, 20_000)).toEqual({ code: 0, signal: null });
      expect(sealed(dir)).toBe(true);
    },
  );

  it("still ends with 1 after the last sync when something throws where nothing catches it", async () => {
    const dir = site();
    const { child, url } = await started(dir);
    await close(child, "stdout", "stderr");
    expect(await get(`${url}/lines`)).toBe(200);
    expect(await get(`${url}/crash`)).toBe(200);
    expect(await endWithin(child, 20_000)).toEqual({ code: 1, signal: null });
    expect(sealed(dir)).toBe(true);
  });
});

describe("a command nobody reads the output of any more", { timeout: 120_000 }, () => {
  function command(
    args: readonly string[],
    cwd: string,
    stdout: "pipe" | number = "pipe",
  ): { child: ChildProcess; stderr: () => string } {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
      cwd,
      stdio: ["ignore", stdout, "pipe"],
    });
    children.push(child);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    return { child, stderr: () => stderr };
  }

  const OPS = `import { writeFileSync } from "node:fs";
const pause = () => new Promise((done) => setTimeout(done, 20));
export async function runOps() {
  for (let i = 0; i < 5; i += 1) {
    process.stdout.write("a line\\n");
    process.stderr.write("a line\\n");
    await pause();
  }
  writeFileSync("finished.txt", "yes");
  return 3;
}
`;

  function projectWithOps(): string {
    const dir = tempDir("closed-output-ops");
    dirs.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "example-site", private: true }));
    const ops = join(dir, "node_modules", "@michaelthielemann", "kestrel-ops");
    mkdirSync(ops, { recursive: true });
    writeFileSync(
      join(ops, "package.json"),
      JSON.stringify({
        name: "@michaelthielemann/kestrel-ops",
        version: "1.0.0",
        type: "module",
        exports: { "./run": "./run.js" },
      }),
    );
    writeFileSync(join(ops, "run.js"), OPS);
    return dir;
  }

  it("ends with its own exit code and no stack trace when the reader of a pipe has seen enough", async () => {
    const { child, stderr } = command(["manifest", "--json"], MINIMAL);
    child.stdout?.destroy();
    expect(await endWithin(child, 60_000)).toEqual({ code: 0, signal: null });
    expect(stderr()).toBe("");
  });

  it("finishes the work of an operations command, with its own exit code", async () => {
    const dir = projectWithOps();
    const { child } = command(["status"], dir);
    child.stdout?.destroy();
    child.stderr?.destroy();
    expect(await endWithin(child, 60_000)).toEqual({ code: 3, signal: null });
    expect(readFileSync(join(dir, "finished.txt"), "utf8")).toBe("yes");
  });

  it.skipIf(!existsSync("/dev/full"))(
    "names the cause and ends with 1 when its result could not be written",
    async () => {
      const full = openSync("/dev/full", "w");
      try {
        const { child, stderr } = command(["--version"], MINIMAL, full);
        expect(await endWithin(child, 60_000)).toEqual({ code: 1, signal: null });
        expect(stderr()).toBe(
          "kestrel: writing the output failed: no space left (ENOSPC: no space left on device, write)\nhint: free space or raise the quota\n",
        );
      } finally {
        closeSync(full);
      }
    },
  );
});
