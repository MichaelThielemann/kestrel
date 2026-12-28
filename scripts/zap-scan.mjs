#!/usr/bin/env node
import { Blob, Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { clearInterval, setInterval } from "node:timers";
import { join, resolve } from "node:path";
import { apiAnswers, attackRules, describeAnswers, describeRules, endOf, withStoredIds } from "./scan-coverage.ts";
import { ADMIN, PORT_RANGE, ROOT, fail, pickPorts, signIn, startTarget } from "./scan-target.mjs";

const ZAP_IMAGE = "ghcr.io/zaproxy/zaproxy@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c";
const RISKS = ["Informational", "Low", "Medium", "High"];
const EXCLUDED = [
  ".*/logout",
  ".*/me/password",
  ".*/me/confirm-password",
  ".*/users/.+",
  ".*/admin/users/.+",
  ".*/admin/replication/restore",
];
const PICTURE = "iVBORw0KGgoAAAANSUhEUgAAACAAAAASAQAAAAASs+H/AAAADElEQVR4nGNgoBUAAABaAAFUw4NUAAAAAElFTkSuQmCC";
const REAUTHENTICATE_MS = 120_000;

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

function quote(text) {
  return JSON.stringify(text);
}

function requestLines({ url, method = "GET", type, body, code }) {
  return [
    `      - url: ${quote(url)}`,
    `        method: ${method}`,
    ...(type === undefined ? [] : ["        headers:", `          - ${quote(`Content-Type: ${type}`)}`]),
    ...(body === undefined ? [] : [`        data: ${quote(body)}`]),
    ...(code === undefined ? [] : [`        responseCode: ${code}`]),
  ];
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
  lines.push("  - type: requestor", "    requests:", ...requests.flatMap(requestLines));
  lines.push(
    "  - type: openapi",
    "    parameters:",
    "      apiFile: /zap/plan/openapi.json",
    `      targetUrl: ${quote(target)}`,
    "      context: site",
  );
  lines.push("  - type: spider", "    parameters:", "      context: site", `      maxDuration: ${minutes}`);
  lines.push("  - type: passiveScan-wait", "    parameters:", "      maxDuration: 5");
  if (active)
    lines.push(
      "  - type: activeScan",
      "    parameters:",
      "      context: site",
      "      threadPerHost: 8",
      `      maxScanDurationInMins: ${minutes}`,
      `      maxRuleDurationInMins: ${Math.max(1, Math.ceil(minutes / 5))}`,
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

async function runZap({ runtime, name, plan, token, outDir, planDir, proxyPort }) {
  writeFileSync(join(planDir, `${name}.yaml`), plan);
  const home = join(planDir, "..", `home-${name}`);
  mkdirSync(home);
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const args = [
    "run",
    "--rm",
    "--pids-limit",
    "-1",
    "--network",
    "host",
    "--user",
    `${uid}:${gid}`,
    ...(runtime === "podman" ? ["--userns", "keep-id"] : []),
    "-v",
    `${outDir}:/zap/wrk:rw,Z`,
    "-v",
    `${planDir}:/zap/plan:ro,Z`,
    "-v",
    `${home}:/zap/home:rw,Z`,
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
  const child = spawn(runtime, args, { stdio: ["ignore", "pipe", "pipe"] });
  const end = () => child.kill();
  process.once("exit", end);
  const chunks = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => chunks.push(chunk));
  const status = await new Promise((done) => {
    child.once("error", () => done(1));
    child.once("close", done);
  });
  process.off("exit", end);
  const raw = Buffer.concat(chunks).toString("utf8");
  const output = token === null ? raw : raw.split(token).join("<token>");
  writeFileSync(join(outDir, `${name}.log`), output);
  const mismatch = output.split("\n").find((line) => line.startsWith("Difference in response code values"));
  if (mismatch !== undefined) log(`${name}: ${mismatch}`);
  return {
    status: (status === 0 || status === 2) && mismatch === undefined ? 0 : status || 1,
    seconds: Math.round((Date.now() - started) / 1000),
    zapLog: existsSync(join(home, "zap.log")) ? readFileSync(join(home, "zap.log"), "utf8") : "",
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
        count: Number(alert.count) || (alert.instances ?? []).length,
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
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  const page = await call("POST", "/pages", { slug: "scan", title: "Scan", status: "draft", locale: "de" });
  const deletable = await call("POST", "/pages", {
    slug: "scan-deleted",
    title: "Scan",
    status: "draft",
    locale: "de",
  });
  const news = await call("POST", "/admin/news", { title: "Scan", status: "draft", locale: "de" });
  const revisions = await call("GET", `/admin/pages/${page.id}/revisions`);
  const upload = async (filename, type, data) => {
    const form = new FormData();
    form.append("file", new Blob([data], { type }), filename);
    const response = await fetch(`${target}/media`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    if (!response.ok)
      throw new Error(`POST /media answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return (await response.json()).id;
  };
  const drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="9" height="9"/></svg>';
  const media = await upload("scan-seed.svg", "image/svg+xml", drawing);
  const image = await upload("scan-seed.png", "image/png", Buffer.from(PICTURE, "base64"));
  return {
    home: home.id,
    about: about.id,
    draft: draft.id,
    spare: { page: page.id, deletable: deletable.id, news: news.id, revision: revisions.items[0].id, media, image },
  };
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

const FORM_BOUNDARY = "----scan-form";

function uploadBody(filename) {
  const field = (name, value) =>
    `--${FORM_BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  return [
    field("folder", "scan"),
    field("provenance", "human"),
    `--${FORM_BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n`,
    "Content-Type: image/svg+xml\r\n\r\n",
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><title>Scan</title><rect width="9" height="9"/></svg>',
    `\r\n--${FORM_BOUNDARY}--\r\n`,
  ].join("");
}

function writeRequests(target, { spare }) {
  const page = (slug) => ({
    locale: "de",
    slug,
    title: "Scan",
    status: "draft",
    body: [{ type: "prose", props: { body: '<p>Text <a href="/programm">link</a></p>' } }],
    seo: { title: "Scan", description: "A page of the scan" },
  });
  const text = { locale: "de", alt: "Alternative text", title: "Title", description: "Description" };
  const box = { x: 0.1, y: 0.1, w: 0.5, h: 0.5 };
  const json = [
    ["POST", "/pages", page("scan-new")],
    ["PATCH", `/pages/${spare.page}?locale=de`, page("scan-changed")],
    ["POST", "/admin/pages/path-preview", { slug: "scan-path", locale: "de", parent: null }],
    ["PATCH", `/admin/pages/${spare.page}/revisions/${spare.revision}`, { label: "Scan" }],
    ["POST", `/admin/pages/${spare.page}/revisions/${spare.revision}/restore?locale=de`, {}],
    [
      "PUT",
      "/settings",
      { locale: "de", title: "Site", description: "Scan", navigation: [{ label: "Start", path: "/" }] },
    ],
    ["PUT", "/redirects", { rules: [{ from: "/alt", to: "/programm", status: "301" }] }],
    ["POST", "/admin/news", { locale: "de", title: "Scan", body: "Text", status: "draft" }],
    ["PATCH", `/admin/news/${spare.news}?locale=de`, { title: "Scan", body: "Text" }],
    ["POST", `/admin/news/${spare.news}/transitions/publish?locale=de`, {}],
    ["POST", "/media/folders", { path: "scan-folder" }],
    ["PATCH", "/media/folders/scan-folder", { path: "scan-renamed" }],
    [
      "PATCH",
      `/media/${spare.media}?locale=de`,
      { filename: "scan.svg", folder: "scan", provenance: { origin: "human", tool: "scan" }, ...text },
    ],
    ["PUT", `/media/${spare.image}/framing`, { focus: box }],
    ["POST", "/media/trash", { ids: [spare.media] }],
    ["POST", "/media/trash/restore", { ids: [spare.media] }],
    ["POST", "/users", { username: "scan-account", password: "scan-passphrase", roles: ["editor"] }],
  ].map(([method, path, body]) => ({
    url: `${target}${path}`,
    method,
    type: "application/json",
    body: JSON.stringify(body),
    code: 200,
  }));
  return [
    ...json,
    {
      url: `${target}/media`,
      method: "POST",
      type: `multipart/form-data; boundary=${FORM_BOUNDARY}`,
      body: uploadBody("scan-upload.svg"),
      code: 200,
    },
    { url: `${target}/pages/${spare.deletable}?locale=de`, method: "DELETE", code: 200 },
  ];
}

function listRequests(target) {
  return [
    "/admin/pages?locale=de&limit=10&offset=0&sort=title",
    "/pages?locale=de&limit=10&offset=0&sort=title",
    "/media?folder=scan&search=scan&limit=10&offset=0",
    "/admin/audit?limit=10&offset=0",
    "/admin/news?locale=de&limit=10&offset=0",
  ].map((path) => ({ url: `${target}${path}`, code: 200 }));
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

async function confirmPassword(target, token) {
  if (token === null) return;
  await fetch(`${target}/me/confirm-password`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ password: ADMIN.password }),
  }).catch(() => undefined);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runtime = pickRuntime(args.runtime);
  if (!existsSync(join(ROOT, "node_modules"))) fail("run pnpm install first");
  const [port, proxyPort] = await pickPorts(args.port, 2);
  const work = mkdtempSync(join(tmpdir(), "kestrel-zap-"));
  const planDir = join(work, "plan");
  mkdirSync(planDir);
  mkdirSync(args.out, { recursive: true });
  const dataDir = join(work, "data");
  mkdirSync(dataDir);
  const openapiFile = join(planDir, "openapi.json");
  const logFile = join(work, "server.log");
  const { url: target, stop } = await startTarget({ port, dataDir, openapiFile, logFile });

  let exitCode = 0;
  try {
    const token = await signIn(target, ADMIN);
    log("seeding the site");
    const seed = await seedSite(target, token);
    const { page: pages, news, image: media, revision } = seed.spare;
    const document = JSON.parse(readFileSync(openapiFile, "utf8"));
    writeFileSync(openapiFile, JSON.stringify(withStoredIds(document, { pages, news, media, revision })));

    const scans = [
      { name: "public", token: null, requests: publicRequests(target) },
      {
        name: "admin",
        token,
        requests: [...writeRequests(target, seed), ...listRequests(target), ...apiRequests(target, seed)],
      },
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
      const start = endOf(logFile);
      const fresh = setInterval(() => void confirmPassword(target, scan.token), REAUTHENTICATE_MS);
      await confirmPassword(target, scan.token);
      const ran = await runZap({
        runtime,
        name: scan.name,
        plan,
        token: scan.token,
        outDir: args.out,
        planDir,
        proxyPort,
      });
      clearInterval(fresh);
      const reportFile = join(args.out, `${scan.name}.json`);
      const starved = /OutOfMemoryError|unable to create native thread/.test(ran.zapLog);
      if (starved) log(`${scan.name}: ZAP ran out of memory or threads, so its attacks ended early`);
      const complete = ran.status === 0 && existsSync(reportFile) && !starved;
      if (!complete) {
        log(`${scan.name}: the scan failed (exit ${ran.status}); see ${join(args.out, `${scan.name}.log`)}`);
        exitCode = 1;
      }
      outcomes.push({
        name: scan.name,
        complete,
        seconds: ran.seconds,
        answers: apiAnswers(logFile, start),
        ...(args.active ? { rules: attackRules(ran.zapLog) } : {}),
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
      scans: outcomes.map((scan) => ({ ...scan, zapVersion: undefined })),
    };
    writeFileSync(join(args.out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    copyFileSync(logFile, join(args.out, "server.log"));
    for (const scan of summary.scans) {
      log(
        `${scan.name}: ${scan.complete ? "complete" : "INCOMPLETE"} in ${scan.seconds}s, ${scan.alerts.length} alert type(s)`,
      );
      log(`  ${describeAnswers(scan.answers)}`);
      if (scan.rules !== undefined) log(`  ${describeRules(scan.rules)}`);
      for (const alert of scan.alerts)
        log(`  ${alert.risk.padEnd(13)} ${alert.pluginId.padEnd(6)} ${alert.name} (${alert.count})`);
    }
    log(`report: ${args.out}`);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    exitCode = 1;
  } finally {
    await stop();
    rmSync(work, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

main();
