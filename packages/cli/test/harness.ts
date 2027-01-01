import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDir as makeTempDir } from "../../../test-fixtures/tempDir.ts";

export const CLI_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = join(CLI_DIR, "..", "..");
export const CLI = join(CLI_DIR, "src", "cli.ts");
export const MINIMAL = join(REPO, "examples", "minimal");
export const FIXTURES = join(CLI_DIR, "__fixtures__");

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI from source in a child process. */
export function runCli(
  args: readonly string[],
  options: { cwd?: string; env?: Record<string, string>; nodeArgs?: readonly string[]; entry?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", ...(options.nodeArgs ?? []), options.entry ?? CLI, ...args],
      { cwd: options.cwd ?? process.cwd(), env: { ...process.env, ...options.env }, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

/** Runs the CLI from source in a child process with `input` on its standard input. */
export function runWithInput(args: readonly string[], input: string, cwd: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** A fresh directory under the OS temp dir whose name contains `kestrel-`. */
export function tempDir(label: string): string {
  return makeTempDir(`kestrel-cli-${label}-`);
}

/** Copies a project without its node_modules into a temp dir and links node_modules to the resolvable original. */
export function copyProject(source: string, label: string, nodeModules = join(source, "node_modules")): string {
  const dir = tempDir(label);
  cpSync(source, dir, {
    recursive: true,
    filter: (src) => basename(src) !== "node_modules" && src !== join(source, "data"),
  });
  symlinkSync(
    realpathSync(existsSync(nodeModules) ? nodeModules : join(CLI_DIR, "node_modules")),
    join(dir, "node_modules"),
    "dir",
  );
  return dir;
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

const HOOK = `import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    appendFileSync(process.env.KESTREL_LOAD_TRACE, result.url + "\\n");
    return result;
  },
});
`;

/** Writes an `--import` hook that records every resolved URL into `trace`; returns the node arguments. */
export function loadTrace(dir: string): { nodeArgs: string[]; env: Record<string, string>; urls: () => string[] } {
  const hook = join(dir, "load-trace-hook.mjs");
  const trace = join(dir, "load-trace.txt");
  writeFileSync(hook, HOOK);
  writeFileSync(trace, "");
  return {
    nodeArgs: ["--import", pathToFileURL(hook).href],
    env: { KESTREL_LOAD_TRACE: trace },
    urls: () =>
      readFileSync(trace, "utf8")
        .split("\n")
        .filter((line) => line !== ""),
  };
}

/** The configuration `config` of the example project with another port; 0 lets the system choose one when the server listens. */
export function onPort(config: string, port: number): string {
  if (!config.includes("port: 4000")) throw new Error("the example configuration does not name port 4000 any more");
  return config.replace("port: 4000", `port: ${port}`);
}

/** An address of this machine that refuses connections until `release` is called: a client holds its port, so no server gets it. */
export async function refusingAddress(): Promise<{ url: string; release: () => Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const holder = createConnection({
    host: "127.0.0.1",
    port: typeof address === "object" && address !== null ? address.port : 0,
  });
  await new Promise<void>((resolve, reject) => holder.once("error", reject).once("connect", resolve));
  const release = async (): Promise<void> => {
    holder.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { url: `http://127.0.0.1:${holder.localPort ?? 0}`, release };
}

/** Starts a long-running CLI process, waits for `marker` on stdout, sends SIGTERM and returns the exit code and output; `then` sends a second signal once its marker appears. */
export function startAndStop(
  args: readonly string[],
  options: {
    cwd: string;
    env?: Record<string, string>;
    nodeArgs?: readonly string[];
    entry?: string;
    marker?: string;
    signal?: NodeJS.Signals;
    timeoutMs?: number;
    then?: { marker: string; signal: NodeJS.Signals };
  },
): Promise<RunResult & { started: boolean; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", ...(options.nodeArgs ?? []), options.entry ?? CLI, ...args],
      { cwd: options.cwd, env: { ...process.env, ...options.env } },
    );
    let stdout = "";
    let stderr = "";
    let started = false;
    let followedUp = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 120_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!started && stdout.includes(options.marker ?? "kestrel started")) {
        started = true;
        child.kill(options.signal ?? "SIGTERM");
      }
      if (!followedUp && options.then !== undefined && stdout.includes(options.then.marker)) {
        followedUp = true;
        child.kill(options.then.signal);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, started, timedOut });
    });
  });
}
