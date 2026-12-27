#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { clearTimeout, setTimeout } from "node:timers";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ZAP_IMAGE = "ghcr.io/zaproxy/zaproxy@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c";
const PORT_RANGE = [3280, 3299];
const RISKS = ["Informational", "Low", "Medium", "High"];
const EXCLUDED = [".*/logout", ".*/me/password", ".*/me/confirm-password", ".*/users/.+", ".*/admin/users/.+"];
const ADMIN = { username: "admin", password: "kestrel-demo" };

const USAGE = `Scans the reference instance (examples/minimal, booted with NODE_ENV=production) with OWASP ZAP: its HTTP API
and rendered site without a session, and the same API signed in as the seeded administrator. Only 127.0.0.1 is
ever scanned.

  node scripts/zap-scan.mjs [--out <dir>] [--active] [--minutes <n>] [--runtime podman|docker] [--port <n>]

  --out <dir>      where reports go (default ./zap-report); summary.json lists every alert of both scans
  --active         add an active scan to both scans (default: OpenAPI import, spider and passive scan)
  --minutes <n>    time limit of each spider and each active scan (default 3)
  --runtime <r>    container runtime (default: podman, else docker); host networking is required
  --port <n>       port (from ${PORT_RANGE[0]} to ${PORT_RANGE[1]}) of the instance (default: first free one from ${PORT_RANGE[0]} to ${PORT_RANGE[1]})
`;

function parseArgs(argv) {
  const args = { out: resolve("zap-report"), active: false, minutes: 3, runtime: null, port: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") args.out = resolve(argv[++i] ?? "");
    else if (arg === "--active") args.active = true;
    else if (arg === "--minutes") args.minutes = Number(argv[++i]);
    else if (arg === "--runtime") args.runtime = argv[++i] ?? null;
    else if (arg === "--port") args.port = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else fail(`unknown argument ${arg}\n\n${USAGE}`);
  }
  if (!Number.isInteger(args.minutes) || args.minutes < 1) fail("--minutes needs a whole number of at least 1");
  if (args.port !== null && (!Number.isInteger(args.port) || args.port < PORT_RANGE[0] || args.port > PORT_RANGE[1]))
    fail(`--port must be a whole number from ${PORT_RANGE[0]} to ${PORT_RANGE[1]}`);
  return args;
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

function log(message) {
  console.log(`[zap-scan] ${message}`);
}

function sh(cmd, args, options = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", ...options });
}

function pickRuntime(wanted) {
  const candidates = wanted === null ? ["podman", "docker"] : [wanted];
  const found = candidates.find((name) => sh(name, ["--version"]).status === 0);
  if (found === undefined)
    fail(`no container runtime found (tried ${candidates.join(", ")}); install podman or docker`);
  return found;
}

function isFree(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

async function pickPorts(requested) {
  if (requested !== null && !(await isFree(requested))) fail(`port ${requested} is in use`);
  const taken = requested === null ? [] : [requested];
  for (let port = PORT_RANGE[0]; taken.length < 2 && port <= PORT_RANGE[1]; port += 1) {
    if (!taken.includes(port) && (await isFree(port))) taken.push(port);
  }
  if (taken.length < 2) fail(`no free port between ${PORT_RANGE[0]} and ${PORT_RANGE[1]}`);
  return taken;
}

async function waitFor(what, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
}

function quote(text) {
  return JSON.stringify(text);
}

function planYaml({ name, target, token, active, minutes, requests }) {
  const lines = [
    "env:",
    "  contexts:",
    "    - name: site",
    "      urls:",
    `        - ${quote(`${target}/health`)}`,
    "      includePaths:",
    `        - ${quote(`${target}/.*`)}`,
    "      excludePaths:",
    ...EXCLUDED.map((path) => `        - ${quote(`${target}${path}`)}`),
    "  parameters:",
    "    failOnError: true",
    "    failOnWarning: false",
    "    progressToStdout: true",
    "jobs:",
  ];
  if (token !== null) {
    lines.push(
      "  - type: replacer",
      "    parameters:",
      "      deleteAllRules: true",
      "    rules:",
      "      - description: session as bearer token",
      "        matchType: req_header",
      "        matchString: Authorization",
      "        matchRegex: false",
      `        replacementString: ${quote(`Bearer ${token}`)}`,
      "      - description: session as cookie",
      "        matchType: req_header",
      "        matchString: Cookie",
      "        matchRegex: false",
      `        replacementString: ${quote(`__Host-kestrel_token=${token}`)}`,
    );
  }
  lines.push(
    "  - type: openapi",
    "    parameters:",
    "      apiFile: /zap/plan/openapi.json",
    `      targetUrl: ${quote(target)}`,
    "      context: site",
  );
  lines.push("  - type: requestor", "    requests:");
  for (const { url, code } of requests)
    lines.push(
      `      - url: ${quote(url)}`,
      "        method: GET",
      ...(code === undefined ? [] : [`        responseCode: ${code}`]),
    );
  lines.push("  - type: spider", "    parameters:", "      context: site", `      maxDuration: ${minutes}`);
  lines.push("  - type: passiveScan-wait", "    parameters:", "      maxDuration: 5");
  if (active)
    lines.push(
      "  - type: activeScan",
      "    parameters:",
      "      context: site",
      `      maxScanDurationInMins: ${minutes}`,
      `      maxRuleDurationInMins: ${minutes}`,
    );
  if (token !== null)
    lines.push(
      "  - type: requestor",
      "    requests:",
      `      - url: ${quote(`${target}/me`)}`,
      "        method: GET",
      "        responseCode: 200",
      `      - url: ${quote(`${target}/users`)}`,
      "        method: GET",
      "        responseCode: 200",
    );
  for (const template of ["traditional-json", "traditional-html"]) {
    lines.push(
      "  - type: report",
      "    parameters:",
      `      template: ${template}`,
      "      reportDir: /zap/wrk",
      `      reportFile: ${name}`,
      `      reportTitle: ${quote(`Kestrel reference instance, ${name}`)}`,
      "    risks: [info, low, medium, high]",
      "    confidences: [falsepositive, low, medium, high, confirmed]",
    );
  }
  return `${lines.join("\n")}\n`;
}

function runZap({ runtime, name, plan, token, outDir, planDir, proxyPort }) {
  writeFileSync(join(planDir, `${name}.yaml`), plan);
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const args = [
    "run",
    "--rm",
    "--network",
    "host",
    "--user",
    `${uid}:${gid}`,
    ...(runtime === "podman" ? ["--userns", "keep-id"] : []),
    "--tmpfs",
    "/zap/home:rw,mode=1777",
    "-v",
    `${outDir}:/zap/wrk:rw,Z`,
    "-v",
    `${planDir}:/zap/plan:ro,Z`,
    ZAP_IMAGE,
    "zap.sh",
    "-cmd",
    "-silent",
    "-port",
    String(proxyPort),
    "-dir",
    "/zap/home",
    "-autorun",
    `/zap/plan/${name}.yaml`,
  ];
  log(`${name}: scanning`);
  const started = Date.now();
  const result = spawnSync(runtime, args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const raw = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const output = token === null ? raw : raw.split(token).join("<token>");
  writeFileSync(join(outDir, `${name}.log`), output);
  const mismatch = output.split("\n").find((line) => line.startsWith("Difference in response code values"));
  if (mismatch !== undefined) log(`${name}: ${mismatch}`);
  return {
    status: (result.status === 0 || result.status === 2) && mismatch === undefined ? 0 : result.status || 1,
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

function summarize(file) {
  const report = JSON.parse(readFileSync(file, "utf8"));
  const alerts = [];
  for (const site of report.site ?? []) {
    for (const alert of site.alerts ?? []) {
      alerts.push({
        pluginId: String(alert.pluginid),
        alertRef: String(alert.alertRef ?? alert.pluginid),
        name: alert.name,
        risk: RISKS[Number(alert.riskcode)] ?? "Unknown",
        riskCode: Number(alert.riskcode),
        confidence: alert.confidence,
        count: Number(alert.count ?? (alert.instances ?? []).length),
        uris: [...new Set((alert.instances ?? []).map((instance) => `${instance.method} ${instance.uri}`))].slice(
          0,
          10,
        ),
      });
    }
  }
  alerts.sort((a, b) => b.riskCode - a.riskCode || a.name.localeCompare(b.name));
  return { zapVersion: report["@version"] ?? null, alerts };
}

function gitInfo() {
  const head = sh("git", ["rev-parse", "HEAD"], { cwd: ROOT });
  const status = sh("git", ["status", "--porcelain"], { cwd: ROOT });
  const version = JSON.parse(readFileSync(join(ROOT, "packages", "core", "package.json"), "utf8")).version;
  return {
    commit: head.status === 0 ? head.stdout.trim() : null,
    dirty: status.status !== 0 || status.stdout.trim() !== "",
    version,
  };
}

async function seedSite(target, token) {
  const call = async (method, path, body) => {
    const response = await fetch(`${target}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
  const draft = await call("POST", "/pages", { slug: "entwurf", title: "Draft page", status: "draft", locale: "de" });
  const about = await call("POST", "/pages", {
    slug: "programm",
    title: "Programme",
    status: "published",
    locale: "de",
  });
  const body = [{ type: "prose", props: { body: `<p><a href="kestrel:pages:${about.id}">Programme</a></p>` } }];
  const home = await call("POST", "/pages", { slug: "home", title: "Start", status: "published", body, locale: "de" });
  await call("PATCH", `/pages/${home.id}`, { locale: "en", slug: "home", title: "Home", status: "published" });
  await call("PUT", "/settings", {
    locale: "de",
    title: "Site",
    description: "Reference instance",
    navigation: [{ label: "Start", path: "/" }],
  });
  await call("PUT", "/redirects", { rules: [{ from: "/alt", to: "/programm" }] });
  return { home: home.id, about: about.id, draft: draft.id };
}

function apiRequests(target, seed) {
  const paths = [
    "/health",
    "/me",
    "/pages",
    "/admin/pages",
    "/media",
    "/settings",
    "/roles",
    "/users",
    "/redirects",
    "/redirects.json",
    "/admin/audit",
    "/admin/pages/tree",
    "/admin/references/broken",
    "/admin/links/broken",
    "/admin/insights/stats",
    "/admin/events/delivery",
    `/pages/${seed.home}`,
    `/pages/${seed.home}?locale=en`,
    `/pages/${seed.about}`,
    `/pages/${seed.draft}`,
    `/admin/pages/${seed.draft}`,
    `/admin/publish-status/pages/${seed.home}`,
    `/admin/references/to/pages/${seed.about}`,
  ];
  return paths.map((path) => ({
    url: `${target}${path}`,
    code: path === "/me" || path === "/users" ? 200 : undefined,
  }));
}

function publicRequests(target) {
  const paths = [
    "/health",
    "/pages",
    "/settings",
    "/redirects.json",
    "/site/",
    "/site/en",
    "/site/programm",
    "/site/alt",
    "/site/entwurf",
    "/does-not-exist",
  ];
  return paths.map((path) => ({ url: `${target}${path}`, code: path === "/health" ? 200 : undefined }));
}

function startServer({ port, dataDir, openapiFile, logFile }) {
  const logFd = openSync(logFile, "w");
  const env = { ...process.env, NODE_ENV: "production" };
  delete env.TEST;
  const args = [
    "--disable-warning=ExperimentalWarning",
    join(ROOT, "scripts", "zap-serve.ts"),
    "--port",
    String(port),
    "--data",
    dataDir,
    "--openapi",
    openapiFile,
  ];
  return spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", logFd, logFd], env, detached: true });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runtime = pickRuntime(args.runtime);
  if (!existsSync(join(ROOT, "node_modules"))) fail("run pnpm install first");
  const [port, proxyPort] = await pickPorts(args.port);
  const target = `http://127.0.0.1:${port}`;
  const work = mkdtempSync(join(tmpdir(), "kestrel-zap-"));
  const planDir = join(work, "plan");
  mkdirSync(planDir);
  mkdirSync(args.out, { recursive: true });
  const dataDir = join(work, "data");
  mkdirSync(dataDir);
  const openapiFile = join(planDir, "openapi.json");
  const server = startServer({ port, dataDir, openapiFile, logFile: join(work, "server.log") });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      server.kill("SIGTERM");
    }
  };
  process.on("SIGINT", () => {
    stop();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    stop();
    process.exit(143);
  });

  let exitCode = 0;
  try {
    await waitFor("the server to answer /health", async () => (await fetch(`${target}/health`)).ok, 120_000);
    const login = await fetch(`${target}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ADMIN),
    });
    const token = (await login.json()).token;
    if (typeof token !== "string")
      throw new Error(`login as ${ADMIN.username} answered ${login.status} without a token`);
    log("seeding the site");
    const seed = await seedSite(target, token);

    const scans = [
      { name: "public", token: null, requests: publicRequests(target) },
      { name: "admin", token, requests: apiRequests(target, seed) },
    ];
    const outcomes = [];
    for (const scan of scans) {
      const plan = planYaml({
        name: scan.name,
        target,
        token: scan.token,
        active: args.active,
        minutes: args.minutes,
        requests: scan.requests,
      });
      const ran = runZap({ runtime, name: scan.name, plan, token: scan.token, outDir: args.out, planDir, proxyPort });
      const reportFile = join(args.out, `${scan.name}.json`);
      const complete = ran.status === 0 && existsSync(reportFile);
      if (!complete) {
        log(`${scan.name}: the scan failed (exit ${ran.status}); see ${join(args.out, `${scan.name}.log`)}`);
        exitCode = 1;
      }
      outcomes.push({
        name: scan.name,
        complete,
        seconds: ran.seconds,
        ...(complete ? summarize(reportFile) : { zapVersion: null, alerts: [] }),
      });
    }

    const summary = {
      schema: 1,
      tool: {
        name: "zaproxy",
        image: ZAP_IMAGE,
        version: outcomes.find((outcome) => outcome.zapVersion !== null)?.zapVersion ?? null,
      },
      target: { repo: "kestrel", ...gitInfo(), build: "examples/minimal, NODE_ENV=production, 127.0.0.1" },
      mode: args.active ? "active" : "baseline",
      finishedAt: new Date().toISOString(),
      scans: outcomes.map(({ name, complete, seconds, alerts }) => ({ name, complete, seconds, alerts })),
    };
    writeFileSync(join(args.out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    copyFileSync(join(work, "server.log"), join(args.out, "server.log"));
    for (const scan of summary.scans) {
      log(
        `${scan.name}: ${scan.complete ? "complete" : "INCOMPLETE"} in ${scan.seconds}s, ${scan.alerts.length} alert type(s)`,
      );
      for (const alert of scan.alerts)
        log(`  ${alert.risk.padEnd(13)} ${alert.pluginId.padEnd(6)} ${alert.name} (${alert.count})`);
    }
    log(`report: ${args.out}`);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    exitCode = 1;
  } finally {
    const exited = new Promise((done) => server.once("exit", done));
    stop();
    const timer = setTimeout(() => process.kill(-server.pid, "SIGKILL"), 15_000);
    if (server.exitCode === null && server.signalCode === null) await exited;
    clearTimeout(timer);
    rmSync(work, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

main();
