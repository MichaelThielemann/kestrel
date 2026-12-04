import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, defineModule, silentLogger, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import { generateOpenApi } from "@michaelthielemann/kestrel-openapi";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import transferModule, { deriveTransferPipelines, moduleOfSteps, type ExportRoute, type TransferRoute } from "@michaelthielemann/kestrel-transfer-default";
import { removeDir, runWithInput, tempDir } from "./harness.ts";

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakeBlobstore();
  },
});

const PAGES = { kind: "multi" as const, fields: { title: { type: "text" as const, required: true, localized: true } } };
const gate = ["authn.requireUser", "authz.requireRole"];
const SAVE: PipelineDefinition[] = [
  definePipeline({ name: "createPage", steps: [...gate, "authz.require:pages.write", "content.create:pages"] }),
  definePipeline({ name: "updatePage", steps: [...gate, "authz.require:pages.write", "content.update:pages"] }),
];
const READ: PipelineDefinition[] = [definePipeline({ name: "listAllPages", steps: [...gate, "authz.require:pages.manage", "content.list:pages"] })];
const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
];
const EXPORTS: ExportRoute[] = [{ pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages" }];

const OPERATIONS: Array<[string, string, string]> = [
  ["POST /auth/login", "login", "authn.login"],
  ["POST /transfer/exports", "startExport", "transfer.startExport"],
  ["GET /transfer/exports/:id/parts", "exportPart", "transfer.exportPart"],
  ["POST /transfer/uploads", "createUpload", "transfer.createUpload"],
  ["POST /transfer/uploads/:id/parts", "uploadPart", "transfer.uploadPart"],
  ["POST /transfer/jobs/:id/stage", "stage", "transfer.stage"],
  ["POST /transfer/jobs/:id/check", "checkTransfer", "transfer.check"],
  ["POST /transfer/jobs/:id/confirm", "confirmTransfer", "transfer.confirm"],
  ["GET /transfer/jobs/:id", "readJob", "transfer.job"],
  ["GET /transfer/jobs/:id/report", "readReport", "transfer.report"],
];

const PASSWORD = "a long enough password";
const running: Array<{ kestrel: Kestrel; timer: NodeJS.Timeout }> = [];
const dirs: string[] = [];
const hosts: Server[] = [];

afterEach(async () => {
  for (const { kestrel, timer } of running.splice(0)) {
    clearInterval(timer);
    await kestrel.stop();
  }
  for (const host of hosts.splice(0)) await new Promise((resolve) => host.close(resolve));
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function describeApi(kestrel: Kestrel): Promise<string> {
  const body = JSON.stringify(generateOpenApi(kestrel, { title: "test", version: "1.0.0" }));
  const host = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end(body));
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  hosts.push(host);
  return `http://127.0.0.1:${boundaryCast<AddressInfo>(host.address(), "host").port}/api.json`;
}

async function server(): Promise<{ kestrel: Kestrel; url: string; description: string }> {
  const derived = deriveTransferPipelines([...SAVE, ...READ], ROUTES, { moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]) }, EXPORTS);
  const http = OPERATIONS.map(([route, pipeline]) => ({ http: route, pipeline }));
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: { file: ":memory:" } },
        { use: "blobstore", config: {} },
        { use: "content", config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES } } },
        { use: "authz", config: { roles: { admin: ["pages.*", "users.*"] } } },
        { use: "authn", config: {} },
        { use: "events", config: {} },
        { use: "queue", config: { pollMs: 5, relayMs: 0, backoffSeconds: [0] } },
        { use: "transfer", config: { routes: ROUTES, exports: EXPORTS, stuckAfterSeconds: 60 } },
      ],
      triggers: [...derived.triggers, ...http, { http: "POST /auth/logout", pipeline: "logout" }],
      http: { port: 0 },
    },
    modules: [persistenceModule, blobstore, contentModule, authzModule, authnModule, eventsInmemory, eventsQueue, transferModule],
    pipelines: [
      ...SAVE,
      ...READ,
      ...derived.pipelines,
      definePipeline({ name: "login", steps: ["authn.login"] }),
      definePipeline({ name: "logout", steps: ["authn.requireUser", "authn.logout"] }),
      ...OPERATIONS.slice(1).map(([, name, step]) => definePipeline({ name, steps: [...gate, "authz.require:pages.manage", step] })),
      definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
      definePipeline({ name: "seedPage", steps: ["content.create:pages"] }),
      definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
    ],
    logger: silentLogger,
  });
  const port = (await kestrel.start()).http?.port ?? 0;
  const timer = setInterval(() => void kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } }), 10);
  running.push({ kestrel, timer });
  const seeded = await kestrel.run("seedUser", { trigger: { kind: "http", name: "test" }, payload: { username: "ada", password: PASSWORD, roles: ["admin"] } });
  expect(seeded.status).toBe(200);
  return { kestrel, url: `http://127.0.0.1:${port}`, description: await describeApi(kestrel) };
}

const directPaths = OPERATIONS.flatMap(([route, , step]) => ["--path", `${step}=${route.replace(/:id/g, "{id}")}`]);

describe("kestrel transfer", () => {
  it("exports through the operations the served API description names and imports the file into another server through given paths", async () => {
    const source = await server();
    const ids: string[] = [];
    for (const title of ["Start", "Team"]) {
      const created = await source.kestrel.run("seedPage", { trigger: { kind: "http", name: "test" }, payload: { title } });
      ids.push(boundaryCast<{ id: string }>(created.result, "json").id);
    }
    const dir = tempDir("transfer");
    dirs.push(dir);
    const file = join(dir, "site.zip");

    const exported = await runWithInput(["transfer", "export", "--url", source.url, "--user", "ada", "--content", "pages", "--locale", "de", "--out", file, "--openapi", source.description, "--poll", "20", "--json"], `${PASSWORD}\n`, dir);
    expect(exported.stderr).not.toContain(PASSWORD);
    expect(exported.code, exported.stderr).toBe(0);
    const written = boundaryCast<{ file: string; size: number }>(JSON.parse(exported.stdout), "json");
    expect(written).toMatchObject({ file, size: readFileSync(file).length });

    const target = await server();
    const reportFile = join(dir, "report.json");
    const imported = await runWithInput(["transfer", "import", file, "--url", target.url, "--user", "ada", "--mode", "migration", "--part-bytes", "512", "--report", reportFile, "--poll", "20", ...directPaths], `${PASSWORD}\n`, dir);
    expect(imported.code, imported.stderr).toBe(0);
    expect(imported.stderr).toContain("Version history and the audit log are not transferred");
    expect(imported.stdout).toContain("imported 2 of 2 entries");
    const report = boundaryCast<Array<{ outcome: string }>>(JSON.parse(readFileSync(reportFile, "utf8")), "json");
    expect(report.map((line) => line.outcome)).toEqual(["created", "created"]);
    for (const id of ids) {
      expect(expectOk(await target.kestrel.contracts.get(CONTENT).get("pages", id, { locale: "de" }))).not.toBeNull();
    }
  });

  it("asks before an import replaces stored entries and imports nothing without --yes", async () => {
    const source = await server();
    const created = await source.kestrel.run("seedPage", { trigger: { kind: "http", name: "test" }, payload: { title: "Start" } });
    const id = boundaryCast<{ id: string }>(created.result, "json").id;
    const pages = source.kestrel.contracts.get(CONTENT);
    const title = async (): Promise<unknown> => expectOk(await pages.get("pages", id, { locale: "de" }))?.title;
    const dir = tempDir("transfer-overwrite");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    expect((await runWithInput(["transfer", "export", "--url", source.url, "--user", "ada", "--content", "pages", "--locale", "de", "--out", file, "--openapi", source.description, "--poll", "20"], `${PASSWORD}\n`, dir)).code).toBe(0);
    expectOk(await pages.update("pages", id, { title: "Changed" }, { locale: "de" }));

    const refused = await runWithInput(["transfer", "import", file, "--url", source.url, "--user", "ada", "--mode", "migration", "--conflict", "overwrite", "--openapi", source.description, "--poll", "20"], `${PASSWORD}\n`, dir);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("1 existing entries will be replaced");
    expect(refused.stderr).toContain("--yes");
    expect(await title()).toBe("Changed");

    const replaced = await runWithInput(["transfer", "import", file, "--url", source.url, "--user", "ada", "--mode", "migration", "--conflict", "overwrite", "--yes", "--openapi", source.description, "--poll", "20"], `${PASSWORD}\n`, dir);
    expect(replaced.code, replaced.stderr).toBe(0);
    expect(await title()).toBe("Start");
  });

  it("names the steps it cannot find when the server serves no API description at its root and no path is given", async () => {
    const target = await server();
    const dir = tempDir("transfer-missing");
    dirs.push(dir);
    const result = await runWithInput(["transfer", "export", "--url", target.url, "--user", "ada", "--users"], `${PASSWORD}\n`, dir);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("cannot read the API description");
    expect(result.stderr).toContain("--path");
  });

  it("writes an export over an existing file only with --force and leaves no partial file behind", async () => {
    const source = await server();
    await source.kestrel.run("seedPage", { trigger: { kind: "http", name: "test" }, payload: { title: "Start" } });
    const dir = tempDir("transfer-force");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    writeFileSync(file, "kept");
    const args = ["transfer", "export", "--url", source.url, "--user", "ada", "--content", "pages", "--locale", "de", "--out", file, "--openapi", source.description, "--poll", "20"];
    const refused = await runWithInput(args, `${PASSWORD}\n`, dir);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--force");
    expect(readFileSync(file, "utf8")).toBe("kept");
    const forced = await runWithInput([...args, "--force"], `${PASSWORD}\n`, dir);
    expect(forced.code, forced.stderr).toBe(0);
    expect(readFileSync(file).subarray(0, 2).toString("latin1")).toBe("PK");
    expect(readdirSync(dir)).toEqual(["site.zip"]);
  });

  it("refuses plain http to a server that is not this machine", async () => {
    const result = await runWithInput(["transfer", "export", "--url", "http://example.org", "--user", "ada", "--users"], "", process.cwd());
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unencrypted");
  });

  it("refuses an export without a choice and an import without a mode as usage errors", async () => {
    expect((await runWithInput(["transfer", "export", "--url", "http://127.0.0.1:1", "--user", "ada"], "", process.cwd())).code).toBe(2);
    expect((await runWithInput(["transfer", "import", "site.zip", "--url", "http://127.0.0.1:1", "--user", "ada"], "", process.cwd())).code).toBe(2);
  });
});
