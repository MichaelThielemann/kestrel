import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

/** The root of the repository. */
export const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The first and the last port a scanned instance listens on. */
export const PORT_RANGE = [3280, 3299];

/** The administrator the reference instance is seeded with. */
export const ADMIN = { username: "admin", password: "kestrel-demo" };

/** Prints `message` and ends the process with exit code 2. */
export function fail(message) {
  console.error(message);
  process.exit(2);
}

function isFree(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

/** `count` free ports of `PORT_RANGE`, the first of them `requested` unless that is `null`. */
export async function pickPorts(requested, count) {
  if (requested !== null && !(await isFree(requested))) fail(`port ${requested} is in use`);
  const taken = requested === null ? [] : [requested];
  for (let port = PORT_RANGE[0]; taken.length < count && port <= PORT_RANGE[1]; port += 1) {
    if (!taken.includes(port) && (await isFree(port))) taken.push(port);
  }
  if (taken.length < count) fail(`no free port between ${PORT_RANGE[0]} and ${PORT_RANGE[1]}`);
  return taken;
}

/** Resolves once `check` answers true; throws after `timeoutMs`, naming `what`. */
export async function waitFor(what, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
}

/**
 * Starts the reference instance on 127.0.0.1 with its data below `dataDir` and waits until it answers. `stop` ends
 * it, and so do SIGINT and SIGTERM of this process.
 */
export async function startTarget({ port, dataDir, openapiFile, logFile }) {
  const logFd = openSync(logFile, "w");
  const env = { ...process.env, NODE_ENV: "production" };
  delete env.TEST;
  const server = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      join(ROOT, "scripts", "zap-serve.ts"),
      "--port",
      String(port),
      "--data",
      dataDir,
      "--openapi",
      openapiFile,
    ],
    { cwd: ROOT, stdio: ["ignore", logFd, logFd], env, detached: true },
  );
  const exited = new Promise((done) => server.once("exit", done));
  const signal = (name) => {
    try {
      process.kill(-server.pid, name);
    } catch {
      server.kill(name);
    }
  };
  const stop = async () => {
    signal("SIGTERM");
    const timer = setTimeout(() => signal("SIGKILL"), 15_000);
    if (server.exitCode === null && server.signalCode === null) await exited;
    clearTimeout(timer);
  };
  for (const [name, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])
    process.on(name, () => {
      signal("SIGTERM");
      process.exit(code);
    });
  const url = `http://127.0.0.1:${port}`;
  try {
    await waitFor("the server to answer /health", async () => (await fetch(`${url}/health`)).ok, 120_000);
  } catch (error) {
    await stop();
    throw error;
  }
  return { url, pid: server.pid, stop };
}

/** The bearer token of a new session of `account`. */
export async function signIn(target, { username, password }) {
  const answer = await fetch(`${target}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const body = await answer.json();
  const token = body.token;
  if (typeof token !== "string")
    throw new Error(`login as ${username} answered ${answer.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return token;
}
