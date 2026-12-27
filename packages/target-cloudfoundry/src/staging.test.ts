import { rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { OpsError } from "@michaelthielemann/kestrel-ops";
import type { CfSession } from "./session.ts";
import { cfRunner, cloudFoundryTarget, type CloudFoundryTarget } from "./index.ts";
import { FakeCloudFoundry } from "./fakeCloudFoundry.fixture.ts";
import { FakeDroplets } from "./fakeDroplets.fixture.ts";
import { installStaging, type FakeStaging } from "./fakeStaging.fixture.ts";
import { parseConfig } from "./config.ts";
import { probeReady } from "./staging.ts";
import { cfTimestamp } from "./session.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const API = { name: "site-api", guid: "6f0c2a8e-1b7d-4c3e-9a51-0d2e8f4b7a10" };

let cf: FakeCloudFoundry;
let staging: FakeStaging;
let root: string;

beforeEach(async () => {
  cf = new FakeCloudFoundry();
  await cf.listen();
  cf.addApp({ ...API, env: { NODE_ENV: "production" } });
  staging = installStaging(cf);
  root = tempDir("kestrel-cf-staging-");
});

afterEach(async () => {
  await cf.close();
  rmSync(root, { recursive: true, force: true });
});

function target(config: Record<string, unknown> = {}): Promise<CloudFoundryTarget> {
  return cloudFoundryTarget(
    { app: API.name, org: "example-org", space: "dev", ...config },
    { root, clock: Date.now },
    { env: cf.env({ ...process.env }), pollMs: 5, retryDelaysMs: [1, 1] },
  );
}

async function refusal(promise: Promise<unknown>): Promise<OpsError> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  if (!(error instanceof OpsError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}

describe("staging a release on Cloud Foundry", () => {
  it("uploads the release as a package and stages it while the app keeps running", async () => {
    writeFileSync(join(root, "server.mjs"), "export {};\n");
    const before = cf.app(API.name).droplet;
    const staged = await (await target()).stage({ dir: root });
    expect(staging.packages).toEqual([{ guid: staged.package, app: API.name, dir: root }]);
    expect(staging.droplets).toEqual([staged.droplet]);
    const names = cf.calls.map((argv) => argv[0]);
    expect(names.indexOf("create-package")).toBeLessThan(names.indexOf("stage-package"));
    expect(cf.calls.find((argv) => argv[0] === "stage-package")).toEqual([
      "stage-package",
      API.name,
      "--package-guid",
      staged.package,
    ]);
    expect(cf.app(API.name).state).toBe("STARTED");
    expect(cf.app(API.name).droplet).toBe(before);
    expect(cf.actions).toEqual([]);
  });

  it("fails with exit 1 and never stops or starts the app when staging fails", async () => {
    staging.failStaging = "NoAppDetectedError: no buildpack detects the release";
    const before = cf.app(API.name).droplet;
    const error = await refusal((await target()).stage({ dir: root }));
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("staging failed");
    expect(error.message).not.toContain("NoAppDetectedError");
    expect(error.output).toBeUndefined();
    expect(error.hint).toBe(`run cf logs ${API.name} --recent, which shows the staging output`);
    expect(cf.actions.filter((a) => a.action === "stop" || a.action === "start")).toEqual([]);
    expect(cf.app(API.name).state).toBe("STARTED");
    expect(cf.app(API.name).droplet).toBe(before);
  });

  it("refuses a release directory the platform cannot upload", async () => {
    expect((await refusal((await target()).stage({ dir: join(root, "missing") }))).exitCode).toBe(1);
    expect(staging.droplets).toEqual([]);
  });
});

describe("the preflight of the Cloud Foundry target", { timeout: 60_000 }, () => {
  let droplets: FakeDroplets;

  beforeEach(() => {
    droplets = new FakeDroplets(cf);
    droplets.addDroplet(cf.app(API.name), { current: true });
  });

  it("reports two instances and an active deployment without refusing", async () => {
    Object.assign(cf.app(API.name), { instances: 2, running: 2, ready: 2 });
    staging.healthChecks.set(API.name, "http");
    cf.activeDeployments.add(API.guid);
    const found = await (await target()).preflight();
    expect(found.instances).toBe(2);
    expect(found.running).toBe(2);
    expect(found.healthCheck).toBe("http");
    expect(found.activeDeployment).toContain("rolling");
  });

  it("reports one stopped instance and the platform's default health check", async () => {
    Object.assign(cf.app(API.name), { state: "STOPPED", running: 0, ready: 0 });
    expect(await (await target({ readyUrl: "https://site.example.net/ready" })).preflight()).toEqual({
      instances: 1,
      running: 0,
      activeDeployment: null,
      healthCheck: "port",
      readinessChecked: true,
    });
  });

  it("reports no running instance while the only one has crashed", async () => {
    cf.app(API.name).crashed = true;
    expect(await (await target()).preflight()).toMatchObject({ instances: 1, running: 0 });
  });

  it("reports that readiness is not checked without a readiness URL", async () => {
    expect((await (await target()).preflight()).readinessChecked).toBe(false);
  });

  it("only reads: it changes nothing and leaves the events of a stop to the step that needs them", async () => {
    await (await target()).preflight();
    expect(cf.actions).toEqual([]);
    expect(droplets.bodies).toEqual([]);
    expect(cf.calls.filter((argv) => argv[0] === "curl" && argv.includes("-X"))).toEqual([]);
    const reads = cf.calls.filter((argv) => argv[0] === "curl").map((argv) => argv[1] ?? "");
    expect(reads.some((path) => path.includes("per_page=20"))).toBe(false);
    for (const path of [
      "/droplets?per_page=100",
      "/revisions?per_page=100",
      "/environment_variables",
      "/droplets/current",
      "/audit_events?",
    ])
      expect(reads.some((read) => read.includes(path))).toBe(true);
  });

  it("asks for the events of the last minute", async () => {
    await (await target()).preflight();
    const path = cf.calls.find((argv) => argv[0] === "curl" && (argv[1] ?? "").includes("/v3/audit_events"))?.[1] ?? "";
    const since = Date.parse(new URL(path, "https://api.example.test").searchParams.get("created_ats[gte]") ?? "");
    expect(Date.now() - since).toBeGreaterThanOrEqual(0);
    expect(Date.now() - since).toBeLessThan(65_000);
  });

  it("accepts an app without a current droplet", async () => {
    cf.app(API.name).droplet = null;
    expect((await (await target()).preflight()).instances).toBe(1);
  });

  it("refuses with exit 1 and the path when the platform answers a request of a later step with an error", async () => {
    cf.failingPaths.add(`/v3/apps/${API.guid}/revisions`);
    const error = await refusal((await target()).preflight());
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain(`/v3/apps/${API.guid}/revisions`);
    expect(cf.actions).toEqual([]);
  });

  it("refuses when the platform names an error such as a rejected parameter", async () => {
    cf.routes.unshift(({ url }) =>
      url.pathname === "/v3/audit_events"
        ? {
            code: 0,
            stdout: JSON.stringify({ errors: [{ code: 10005, title: "CF-BadQueryParameter", detail: "refused" }] }),
            stderr: "",
          }
        : undefined,
    );
    const error = await refusal((await target()).preflight());
    expect(error.message).toContain("/v3/audit_events?target_guids=");
    expect(error.message).toContain("CF-BadQueryParameter");
  });

  it("refuses when the platform answers a document of another shape", async () => {
    cf.routes.unshift(({ url }) =>
      url.pathname === `/v3/apps/${API.guid}/environment_variables`
        ? { code: 0, stdout: JSON.stringify({ var: "NODE_ENV=production" }), stderr: "" }
        : undefined,
    );
    const error = await refusal((await target()).preflight());
    expect(error.message).toContain(`/v3/apps/${API.guid}/environment_variables`);
    expect(error.message).toContain("an unexpected document");
    expect(error.message).not.toContain("NODE_ENV");
  });
});

describe("crash events of the Cloud Foundry app", () => {
  it("lists crashes at or after the given time with their exit description", async () => {
    const since = Date.parse("2026-11-15T01:00:00Z");
    staging.crashes.push({
      app: API.name,
      type: "audit.app.process.crash",
      created_at: "2026-11-15T00:59:00Z",
      data: { exit_description: "before" },
    });
    staging.crashes.push({
      app: API.name,
      type: "audit.app.process.crash",
      created_at: "2026-11-15T01:02:00Z",
      data: { exit_description: "APP/PROC/WEB: Exited with status 1" },
    });
    cf.app(API.name).events.push({ type: "audit.app.start", created_at: "2026-11-15T01:01:00Z" });
    expect(await (await target()).crashEvents(since)).toEqual([
      {
        at: Date.parse("2026-11-15T01:02:00Z"),
        type: "audit.app.process.crash",
        reason: "APP/PROC/WEB: Exited with status 1",
      },
    ]);
  });

  it("asks for events from the whole second of a time with milliseconds and keeps only those at or after the exact time", async () => {
    const since = Date.parse("2026-11-15T01:00:05.770Z");
    staging.crashes.push({
      app: API.name,
      type: "audit.app.process.crash",
      created_at: "2026-11-15T01:00:05.500Z",
      data: { exit_description: "before" },
    });
    staging.crashes.push({
      app: API.name,
      type: "audit.app.process.crash",
      created_at: "2026-11-15T01:00:05.900Z",
      data: { exit_description: "APP/PROC/WEB: Exited with status 1" },
    });
    expect(await (await target()).crashEvents(since)).toEqual([
      {
        at: Date.parse("2026-11-15T01:00:05.900Z"),
        type: "audit.app.process.crash",
        reason: "APP/PROC/WEB: Exited with status 1",
      },
    ]);
    const query =
      cf.calls.find((argv) => argv[0] === "curl" && (argv[1] ?? "").startsWith("/v3/audit_events"))?.[1] ?? "";
    expect(new URL(query, "https://api.example.test").searchParams.get("created_ats[gte]")).toBe(
      "2026-11-15T01:00:05Z",
    );
  });
});

describe("timestamps in Cloud Foundry filters", () => {
  it("are whole seconds in UTC, rounded down", () => {
    expect(cfTimestamp(Date.parse("2026-11-15T01:00:05.999Z"))).toBe("2026-11-15T01:00:05Z");
    expect(cfTimestamp(Date.parse("2026-11-15T01:00:05Z"))).toBe("2026-11-15T01:00:05Z");
    expect(cfTimestamp(Date.parse("2026-11-15T02:00:05.001+01:00"))).toBe("2026-11-15T01:00:05Z");
  });
});

describe("timestamp filters of the fake Cloud Foundry API", () => {
  const curl = async (path: string): Promise<unknown> =>
    JSON.parse((await cfRunner(cf.env({ ...process.env }))(["curl", path])).stdout);
  const refused = { errors: [expect.objectContaining({ code: 10005, title: "CF-BadQueryParameter" })] };

  it("refuses a created_ats or updated_ats value with milliseconds, a time zone offset or no time, as the Cloud Controller does", async () => {
    for (const value of ["2026-11-15T01:00:05.770Z", "2026-11-15T01:00:05+01:00", "2026-11-15"]) {
      expect(await curl(`/v3/audit_events?target_guids=${API.guid}&created_ats[gte]=${value}`)).toEqual(refused);
      expect(await curl(`/v3/apps/${API.guid}/droplets?updated_ats[lt]=${value}`)).toEqual(refused);
      expect(await curl(`/v3/audit_events?created_ats=2026-11-15T01:00:05Z,${value}`)).toEqual(refused);
    }
    expect(await curl(`/v3/audit_events?created_ats[after]=2026-11-15T01:00:05Z`)).toEqual(refused);
  });

  it("answers audit events within the created_ats bounds of whole seconds", async () => {
    cf.app(API.name).events.push(
      { type: "audit.app.start", created_at: "2026-11-15T01:00:04Z" },
      { type: "audit.app.stop", created_at: "2026-11-15T01:00:05Z" },
    );
    expect(await curl(`/v3/audit_events?target_guids=${API.guid}&created_ats[gte]=2026-11-15T01:00:05Z`)).toEqual({
      resources: [{ type: "audit.app.stop", created_at: "2026-11-15T01:00:05Z", data: {} }],
    });
    expect(await curl(`/v3/audit_events?target_guids=${API.guid}&created_ats[lt]=2026-11-15T01:00:05Z`)).toEqual({
      resources: [{ type: "audit.app.start", created_at: "2026-11-15T01:00:04Z", data: {} }],
    });
  });
});

describe("query parameters and request bodies of the fake Cloud Foundry API", { timeout: 60_000 }, () => {
  let fake: FakeDroplets;
  const run = cfRunner;
  const curl = async (path: string, method = "GET", body?: unknown): Promise<unknown> => {
    const args = [
      "curl",
      path,
      ...(method === "GET" ? [] : ["-X", method]),
      ...(body === undefined ? [] : ["-d", JSON.stringify(body)]),
    ];
    return JSON.parse((await run(cf.env({ ...process.env }))(args)).stdout);
  };
  const badQuery = (names: string): unknown => {
    const detail: unknown = expect.stringContaining(`Unknown query parameter(s): ${names}`);
    return { errors: [expect.objectContaining({ code: 10005, title: "CF-BadQueryParameter", detail })] };
  };
  const unknownField = (names: string): unknown => ({
    errors: [
      expect.objectContaining({ code: 10008, title: "CF-UnprocessableEntity", detail: `Unknown field(s): ${names}` }),
    ],
  });

  beforeEach(() => {
    fake = new FakeDroplets(cf);
  });

  it.each([
    `/v3/deployments?app_guids=${API.guid}&status_values=ACTIVE`,
    `/v3/audit_events?target_guids=${API.guid}&order_by=-created_at&per_page=20`,
    `/v3/apps/${API.guid}/droplets?per_page=100&created_ats[gte]=2026-11-15T01:00:05Z&created_ats[lt]=2026-11-15T01:00:06Z&updated_ats[lt]=2026-11-15T01:00:06Z&label_selector=tier=web`,
    `/v3/apps/${API.guid}/revisions?order_by=-created_at&per_page=1`,
    `/v3/apps/${API.guid}`,
    `/v3/apps/${API.guid}/processes/web`,
    `/v3/apps/${API.guid}/processes/web/stats`,
    `/v3/apps/${API.guid}/droplets/current`,
    `/v3/apps/${API.guid}/environment_variables`,
  ])("answers %s", async (path) => {
    const answer = await curl(path);
    expect(Reflect.get(Object(answer), "errors")).toBeUndefined();
  });

  it.each([
    [`/v3/deployments?app_guids=${API.guid}&status=ACTIVE`, "'status'"],
    [`/v3/audit_events?target_guids=${API.guid}&order_by=-created_at&limit=20`, "'limit'"],
    [`/v3/apps/${API.guid}/droplets?per_page=100&names=a`, "'names'"],
    [`/v3/apps/${API.guid}/revisions?order_by=-created_at&per_page=1&droplet_guids=x`, "'droplet_guids'"],
    [`/v3/apps/${API.guid}/revisions?created_ats[gte]=2026-11-15T01:00:05Z&names=a`, "'names'"],
    [`/v3/apps/${API.guid}?fields=guid`, "'fields'"],
  ])("refuses an unknown query parameter in %s", async (path, names) => {
    expect(await curl(path)).toEqual(badQuery(names));
  });

  it("names the parameters a path accepts and keeps the message of a malformed timestamp first", async () => {
    const answer = await curl(`/v3/audit_events?created_ats[gte]=2026-11-15&bogus=1`);
    expect(JSON.stringify(answer)).toContain("invalid timestamp format");
    expect(JSON.stringify(await curl(`/v3/audit_events?bogus=1`))).toContain(
      "Valid parameters are: 'types', 'target_guids'",
    );
  });

  it.each([
    [
      "PATCH",
      `/v3/apps/${API.guid}/relationships/current_droplet`,
      { data: { guid: "d7c1a3e0-0000-4000-8000-000000000001" }, extra: 1 },
      "'extra'",
    ],
    [
      "PATCH",
      `/v3/apps/${API.guid}/relationships/current_droplet`,
      { data: { guid: "d7c1a3e0-0000-4000-8000-000000000001", name: "x" } },
      "'name'",
    ],
    ["PATCH", `/v3/apps/${API.guid}/environment_variables`, { var: { A: "1" }, extra: 1 }, "'extra'"],
    [
      "POST",
      "/v3/droplets",
      { relationships: { app: { data: { guid: API.guid } } }, process_types: {}, buildpacks: [] },
      "'buildpacks'",
    ],
    ["POST", "/v3/droplets", { relationships: { app: { data: { guid: API.guid }, extra: 1 } } }, "'extra'"],
    ["PATCH", "/v3/processes/00000000-0000-4000-8000-000000000009", { command: null, timeout: 5 }, "'timeout'"],
    [
      "PATCH",
      "/v3/processes/00000000-0000-4000-8000-000000000009",
      { health_check: { type: "http", data: { endpoint: "/", path: "/" } } },
      "'path'",
    ],
    [
      "POST",
      "/v3/processes/00000000-0000-4000-8000-000000000009/actions/scale",
      { instances: 1, memory: 512 },
      "'memory'",
    ],
    ["POST", `/v3/apps/${API.guid}/actions/stop`, { force: true }, "'force'"],
    ["POST", `/v3/apps/${API.guid}/actions/start`, { force: true }, "'force'"],
  ])("refuses the unknown body key of %s %s", async (method, path, body, names) => {
    expect(await curl(path, method, body)).toEqual(unknownField(names));
  });

  it("changes nothing when it refuses a body, and accepts the keys the Cloud Controller knows", async () => {
    const guid = "d7c1a3e0-0000-4000-8000-000000000002";
    await curl(`/v3/apps/${API.guid}/relationships/current_droplet`, "PATCH", { data: { guid }, extra: 1 });
    await curl(`/v3/apps/${API.guid}/environment_variables`, "PATCH", { var: { A: "1" }, extra: 1 });
    await curl(`/v3/apps/${API.guid}/actions/stop`, "POST", { force: true });
    expect(cf.actions).toEqual([]);
    expect(cf.app(API.name).state).toBe("STARTED");
    expect(cf.app(API.name).env).toEqual({ NODE_ENV: "production" });
    expect(await curl(`/v3/apps/${API.guid}/relationships/current_droplet`, "PATCH", { data: { guid } })).toEqual({
      data: { guid },
    });
    expect(await curl(`/v3/apps/${API.guid}/environment_variables`, "PATCH", { var: { A: "1" } })).toEqual({
      var: { NODE_ENV: "production", A: "1" },
    });
    const created = await curl("/v3/droplets", "POST", {
      relationships: { app: { data: { guid: API.guid } } },
      process_types: { web: "node server.mjs" },
    });
    expect(Reflect.get(Object(created), "state")).toBe("AWAITING_UPLOAD");
    const process = fake.process(cf.app(API.name));
    expect(
      Reflect.get(
        Object(
          await curl(`/v3/processes/${process.guid}`, "PATCH", {
            command: "node a.mjs",
            health_check: { type: "http", data: { endpoint: "/live", timeout: 5, invocation_timeout: 2 } },
          }),
        ),
        "errors",
      ),
    ).toBeUndefined();
    expect(
      Reflect.get(
        Object(
          await curl(`/v3/processes/${process.guid}/actions/scale`, "POST", {
            instances: 1,
            memory_in_mb: 512,
            disk_in_mb: 1024,
          }),
        ),
        "errors",
      ),
    ).toBeUndefined();
  });
});

describe("every read of the Cloud Foundry target against the fake API", { timeout: 60_000 }, () => {
  it("is answered without a refusal for its query parameters", async () => {
    const fake = new FakeCloudFoundry();
    await fake.listen();
    try {
      fake.addApp({ ...API });
      const droplets = new FakeDroplets(fake);
      droplets.addDroplet(fake.app(API.name), { current: true });
      const t = await cloudFoundryTarget(
        { app: API.name, org: "example-org", space: "dev" },
        { root, clock: Date.now },
        { env: fake.env({ ...process.env }), pollMs: 5, retryDelaysMs: [] },
      );
      await t.describe();
      await t.preflight();
      await t.crashEvents(Date.now() - 60_000);
      await t.listDroplets();
      await t.listRevisions();
      await t.readConfiguration(new Set());
      await t.probeReady();
      await t.currentDroplet();
      await t.status();
      await t.stopEvidence?.();
      const paths = fake.calls
        .filter((argv) => argv[0] === "curl")
        .map((argv) => new URL(argv[1] ?? "", "https://api.example.test").pathname.replace(API.guid, "<app>"));
      expect(new Set(paths)).toEqual(
        new Set([
          "/v3/deployments",
          "/v3/apps/<app>/processes/web",
          "/v3/apps/<app>/processes/web/stats",
          "/v3/apps/<app>/droplets/current",
          "/v3/apps/<app>/revisions",
          "/v3/apps/<app>/environment_variables",
          "/v3/apps/<app>",
          "/v3/audit_events",
          "/v3/apps/<app>/droplets",
        ]),
      );
    } finally {
      await fake.close();
    }
  });
});

describe("the readiness probe of the Cloud Foundry target", () => {
  let server: Server;
  let base: string;

  beforeEach(async () => {
    server = createServer((request, response) => {
      const path = request.url ?? "/";
      if (path === "/hang") return;
      if (path.endsWith("/stall")) {
        response.statusCode = Number(path.split("/")[1]);
        response.write("{");
        return;
      }
      const bodies: Record<string, string> = { truncated: '{"ready": tr', scalar: "true", text: '"ok"', empty: "" };
      const shape = bodies[path.split("/")[2] ?? ""];
      if (shape !== undefined) {
        response.statusCode = Number(path.split("/")[1]);
        response.end(shape);
        return;
      }
      const status = Number(path.split("/")[1] ?? "200");
      response.statusCode = Number.isFinite(status) ? status : 200;
      const state = /\/(booting|failed)$/.exec(path)?.[1];
      response.end(
        state !== undefined
          ? JSON.stringify({ ready: false, state, code: state })
          : path.endsWith("/not-ready")
            ? JSON.stringify({ ready: false })
            : JSON.stringify({ ready: true }),
      );
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });

  function session(readyUrl: string | undefined, running = true): CfSession {
    const config = parseConfig({
      app: API.name,
      org: "example-org",
      space: "dev",
      ...(readyUrl === undefined ? {} : { readyUrl }),
    });
    return {
      app: API.name,
      config,
      deps: { root, clock: Date.now },
      env: {},
      pollMs: 5,
      run: cfRunner({}),
      api: async <T>(_path: string, schema: z.ZodType<T>) =>
        schema.parse({ resources: [{ state: running ? "RUNNING" : "CRASHED" }] }),
      appGuid: async () => API.guid,
      confirmTarget: async () => undefined,
      requireStopped: async () => undefined,
      status: async () => ({ state: "started", instances: 1 }),
    };
  }

  it.each([
    ["/200", { outcome: "ready", status: 200 }],
    ["/200/not-ready", { outcome: "not-ready", status: 200 }],
    ["/503", { outcome: "not-ready", status: 503 }],
    ["/503/booting", { outcome: "starting", status: 503 }],
    ["/503/failed", { outcome: "not-ready", status: 503 }],
    ["/500/booting", { outcome: "not-ready", status: 500 }],
    ["/500", { outcome: "not-ready", status: 500 }],
    ["/403", { outcome: "unverifiable", status: 403 }],
    ["/401", { outcome: "unverifiable", status: 401 }],
    ["/404", { outcome: "unverifiable", status: 404 }],
  ] as const)("maps %s", async (path, expected) => {
    expect(await probeReady(session(base + path))).toMatchObject(expected);
  });

  it("answers ready with a note when the 200 body is cut short or is not a JSON object, and keeps the status", async () => {
    const cut = await probeReady(session(`${base}/200/truncated`));
    expect(cut).toMatchObject({ outcome: "ready", status: 200 });
    expect(Reflect.get(cut, "note")).toContain("not a JSON object");
    for (const shape of ["scalar", "text", "empty"]) {
      const probe = await probeReady(session(`${base}/200/${shape}`));
      expect(probe, shape).toMatchObject({ outcome: "ready", status: 200 });
      expect(Reflect.get(probe, "note"), shape).toContain("not a JSON object");
    }
    expect(await probeReady(session(`${base}/200`))).not.toHaveProperty("note");
    expect(await probeReady(session(`${base}/503/truncated`))).toMatchObject({ outcome: "not-ready", status: 503 });
  });

  it("is unverifiable after a timeout, without a connection and without a running instance", async () => {
    expect(await probeReady(session(`${base}/hang`), { timeoutMs: 100 })).toMatchObject({
      outcome: "unverifiable",
      status: null,
      reason: "no answer within 100 ms",
    });
    expect(await probeReady(session("http://127.0.0.1:1/ready"))).toMatchObject({
      outcome: "unverifiable",
      status: null,
      reason: "no connection",
    });
    expect(await probeReady(session(`${base}/200`, false))).toMatchObject({
      outcome: "unverifiable",
      reason: "no instance runs",
    });
  });

  it("keeps the status when only the body of the answer stalls", async () => {
    expect(await probeReady(session(`${base}/403/stall`), { timeoutMs: 200 })).toMatchObject({
      outcome: "unverifiable",
      status: 403,
    });
    expect(await probeReady(session(`${base}/403/stall`), { timeoutMs: 200 })).not.toHaveProperty("unanswered");
    expect(await probeReady(session(`${base}/503/stall`), { timeoutMs: 200 })).toMatchObject({
      outcome: "not-ready",
      status: 503,
    });
    expect(await probeReady(session(`${base}/302/stall`), { timeoutMs: 200 })).toMatchObject({
      outcome: "unverifiable",
      status: 302,
    });
    const ok = await probeReady(session(`${base}/200/stall`), { timeoutMs: 200 });
    expect(ok).toMatchObject({ outcome: "unverifiable", status: 200 });
    expect(ok).not.toHaveProperty("unanswered");
  });

  it("marks a check that ended without an HTTP answer as unanswered, and no other unverifiable one", async () => {
    expect(await probeReady(session(`${base}/hang`), { timeoutMs: 100 })).toMatchObject({
      outcome: "unverifiable",
      unanswered: true,
    });
    expect(await probeReady(session("http://127.0.0.1:1/ready"))).toMatchObject({
      outcome: "unverifiable",
      unanswered: true,
    });
    for (const path of ["/403", "/401", "/404"])
      expect(await probeReady(session(base + path))).not.toHaveProperty("unanswered");
    expect(await probeReady(session(`${base}/200`, false))).not.toHaveProperty("unanswered");
  });

  it("counts a running instance as ready without a readiness URL", async () => {
    expect(await probeReady(session(undefined))).toEqual({ outcome: "ready", status: 200 });
    expect(await (await target()).probeReady()).toEqual({ outcome: "ready", status: 200 });
  });
});
