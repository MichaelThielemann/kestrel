import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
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
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import { generateOpenApi } from "@michaelthielemann/kestrel-openapi";
import mfaModule from "@michaelthielemann/kestrel-mfa-totp";
import { base32Decode, totp } from "@michaelthielemann/kestrel-mfa-totp/impl";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import transferModule, {
  deriveTransferPipelines,
  moduleOfSteps,
  type ExportRoute,
  type TransferRoute,
} from "@michaelthielemann/kestrel-transfer-default";
import { operationsFor, TransferClient, TransferError, type TransferStep } from "../src/transfer/client.ts";
import { runExport } from "../src/transfer/export.ts";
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

const PAGES = {
  kind: "multi" as const,
  fields: {
    title: { type: "text" as const, required: true, localized: true },
    related: { type: "ref" as const, to: "pages" },
    body: { type: "json" as const },
  },
};
const gate = ["authn.requireUser", "authz.requireRole"];
const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "createPage",
    steps: [
      ...gate,
      "authz.require:pages.write",
      { atomic: ["references.check:pages", "content.create:pages", "references.index:pages"] },
    ],
  }),
  definePipeline({
    name: "updatePage",
    steps: [
      ...gate,
      "authz.require:pages.write",
      { atomic: ["references.check:pages", "content.update:pages", "references.index:pages"] },
    ],
  }),
];
const READ: PipelineDefinition[] = [
  definePipeline({ name: "listAllPages", steps: [...gate, "authz.require:pages.manage", "content.list:pages"] }),
  definePipeline({ name: "listUsers", steps: [...gate, "authz.require:users.manage", "authn.listUsers"] }),
];
const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
];
const EXPORTS: ExportRoute[] = [
  { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages" },
  { pipeline: "exportUsers", read: "listUsers", area: "users" },
];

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

const SCOPED_OPERATIONS: Array<[string, string, string]> = [
  ["GET /transfer/imports/:id", "readImportJob", "transfer.readJob:import"],
  ["GET /transfer/imports/:id/report", "readImportReport", "transfer.readReport:import"],
  ["GET /transfer/exports/:id", "readExportJob", "transfer.readJob:export"],
  ["GET /transfer/exports/:id/report", "readExportReport", "transfer.readReport:export"],
];
const UNSCOPED_JOB_STEPS = ["transfer.job", "transfer.report"];
type JobSteps = "unscoped" | "scoped" | "both";

const PASSWORD = "a long enough password";
const SECRET_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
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
  const host = createServer((_request, response) =>
    response.writeHead(200, { "content-type": "application/json" }).end(body),
  );
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  hosts.push(host);
  return `http://127.0.0.1:${boundaryCast<AddressInfo>(host.address(), "host").port}/api.json`;
}

async function server(
  options: { mfa?: boolean; blockFields?: string[]; jobSteps?: JobSteps } = {},
): Promise<{ kestrel: Kestrel; url: string; description: string }> {
  const exports = EXPORTS.map((route) =>
    options.blockFields === undefined || route.area !== "content"
      ? route
      : { ...route, blockFields: options.blockFields },
  );
  const derived = deriveTransferPipelines(
    [...SAVE, ...READ],
    ROUTES,
    { moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]) },
    exports,
  );
  const jobSteps = options.jobSteps ?? "unscoped";
  const operations = [
    ...OPERATIONS.filter(([, , step]) => jobSteps !== "scoped" || !UNSCOPED_JOB_STEPS.includes(step)),
    ...(jobSteps === "unscoped" ? [] : SCOPED_OPERATIONS),
  ];
  const permission = (step: string): string =>
    jobSteps === "both" && UNSCOPED_JOB_STEPS.includes(step)
      ? "authz.require:transfer.unscoped"
      : "authz.require:pages.manage";
  const http = operations.map(([route, pipeline]) => ({ http: route, pipeline }));
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: { file: ":memory:" } },
        { use: "blobstore", config: {} },
        { use: "content", config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES } } },
        { use: "references", config: { targets: { pages: { content: "pages" } } } },
        {
          use: "authz",
          config: {
            roles: { admin: ["pages.*", "users.*"] },
            publicWrites: options.mfa === true ? ["login", "setupSecondFactor"] : ["login"],
          },
        },
        { use: "authn", config: {} },
        ...(options.mfa === true ? [{ use: "mfa", config: { issuer: "Example", secretKey: SECRET_KEY } }] : []),
        { use: "events", config: {} },
        { use: "queue", config: { pollMs: 5, relayMs: 0, backoffSeconds: [0] } },
        { use: "transfer", config: { routes: ROUTES, exports, stuckAfterSeconds: 60 } },
      ],
      triggers: [
        ...derived.triggers,
        ...http,
        { http: "POST /auth/logout", pipeline: "logout" },
        { http: "GET /whoami", pipeline: "whoami" },
      ],
      http: { port: 0 },
    },
    modules: {
      persistence: persistenceModule,
      blobstore,
      content: contentModule,
      references: referencesModule,
      authz: authzModule,
      authn: authnModule,
      ...(options.mfa === true ? { mfa: mfaModule } : {}),
      events: eventsInmemory,
      queue: eventsQueue,
      transfer: transferModule,
    },
    pipelines: [
      ...SAVE,
      ...READ,
      ...derived.pipelines,
      definePipeline({ name: "login", steps: options.mfa === true ? ["authn.login", "mfa.check"] : ["authn.login"] }),
      ...(options.mfa === true ? [definePipeline({ name: "setupSecondFactor", steps: ["mfa.startSetup"] })] : []),
      definePipeline({ name: "whoami", steps: gate }),
      definePipeline({ name: "logout", steps: ["authn.requireUser", "authn.logout"] }),
      ...operations
        .slice(1)
        .map(([, name, step]) => definePipeline({ name, steps: [...gate, permission(step), step] })),
      definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
      definePipeline({ name: "seedPage", steps: ["content.create:pages"] }),
      definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
    ],
    logger: silentLogger,
  });
  const port = (await kestrel.start()).http?.port ?? 0;
  const timer = setInterval(
    () => void kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } }),
    10,
  );
  running.push({ kestrel, timer });
  const seeded = await kestrel.run("seedUser", {
    trigger: { kind: "event", name: "seed" },
    payload: { username: "ada", password: PASSWORD, roles: ["admin"] },
  });
  expect(seeded.status).toBe(200);
  return { kestrel, url: `http://127.0.0.1:${port}`, description: await describeApi(kestrel) };
}

const pathsOf = (operations: typeof OPERATIONS): string[] =>
  operations.flatMap(([route, , step]) => ["--path", `${step}=${route.replace(/:id/g, "{id}")}`]);
const directPaths = pathsOf(OPERATIONS);

describe("kestrel transfer", () => {
  it("exports through the operations the served API description names and imports the file into another server through given paths", async () => {
    const source = await server();
    const ids: string[] = [];
    for (const title of ["Start", "Team"]) {
      const created = await source.kestrel.run("seedPage", {
        trigger: { kind: "http", name: "test" },
        payload: { title },
      });
      ids.push(boundaryCast<{ id: string }>(created.result, "json").id);
    }
    const dir = tempDir("transfer");
    dirs.push(dir);
    const file = join(dir, "site.zip");

    const exported = await runWithInput(
      [
        "transfer",
        "export",
        "--url",
        source.url,
        "--user",
        "ada",
        "--content",
        "pages",
        "--locale",
        "de",
        "--out",
        file,
        "--openapi",
        source.description,
        "--poll",
        "20",
        "--json",
      ],
      `${PASSWORD}\n`,
      dir,
    );
    expect(exported.stderr).not.toContain(PASSWORD);
    expect(exported.code, exported.stderr).toBe(0);
    const written = boundaryCast<{ file: string; size: number }>(JSON.parse(exported.stdout), "json");
    expect(written).toMatchObject({ file, size: readFileSync(file).length });

    const target = await server();
    const reportFile = join(dir, "report.json");
    const imported = await runWithInput(
      [
        "transfer",
        "import",
        file,
        "--url",
        target.url,
        "--user",
        "ada",
        "--mode",
        "migration",
        "--part-bytes",
        "512",
        "--report",
        reportFile,
        "--poll",
        "20",
        ...directPaths,
      ],
      `${PASSWORD}\n`,
      dir,
    );
    expect(imported.code, imported.stderr).toBe(0);
    expect(imported.stderr).toContain("Version history and the audit log are not transferred");
    expect(imported.stdout).toContain("imported 2 of 2 entries");
    const report = boundaryCast<Array<{ outcome: string }>>(JSON.parse(readFileSync(reportFile, "utf8")), "json");
    expect(report.map((line) => line.outcome)).toEqual(["created", "created"]);
    for (const id of ids) {
      expect(expectOk(await target.kestrel.contracts.get(CONTENT).get("pages", id, { locale: "de" }))).not.toBeNull();
    }
  });

  it("goes on with an upload of the same file that broke off", async () => {
    const source = await server();
    await source.kestrel.run("seedPage", { trigger: { kind: "http", name: "test" }, payload: { title: "Start" } });
    const dir = tempDir("transfer-resume");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    expect(
      (
        await runWithInput(
          [
            "transfer",
            "export",
            "--url",
            source.url,
            "--user",
            "ada",
            "--content",
            "pages",
            "--locale",
            "de",
            "--out",
            file,
            "--openapi",
            source.description,
            "--poll",
            "20",
          ],
          `${PASSWORD}\n`,
          dir,
        )
      ).code,
    ).toBe(0);
    const bytes = readFileSync(file);

    const target = await server();
    const call = async (path: string, body: string | FormData, token?: string): Promise<Record<string, unknown>> => {
      const answer = await fetch(`${target.url}${path}`, {
        method: "POST",
        body,
        headers: {
          ...(typeof body === "string" ? { "content-type": "application/json" } : {}),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
      });
      expect(answer.status).toBe(200);
      return boundaryCast<Record<string, unknown>>(await answer.json(), "json");
    };
    const token = String((await call("/auth/login", JSON.stringify({ username: "ada", password: PASSWORD }))).token);
    const { id } = await call(
      "/transfer/uploads",
      JSON.stringify({ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }),
      token,
    );
    const form = new FormData();
    form.set("part", "0");
    form.set("file", new Blob([bytes.subarray(0, 300)]), "part-0");
    await call(`/transfer/uploads/${String(id)}/parts`, form, token);

    const imported = await runWithInput(
      [
        "transfer",
        "import",
        file,
        "--url",
        target.url,
        "--user",
        "ada",
        "--mode",
        "migration",
        "--part-bytes",
        "256",
        "--poll",
        "20",
        ...directPaths,
      ],
      `${PASSWORD}\n`,
      dir,
    );
    expect(imported.code, imported.stderr).toBe(0);
    expect(imported.stderr).toContain(
      `the server has 300 of ${bytes.length} bytes of this file from an earlier upload; the upload goes on from there`,
    );
    const parts = 1 + Math.ceil((bytes.length - 300) / 256);
    expect(imported.stderr.split("\n").filter((line) => line.startsWith("uploaded part"))).toEqual(
      Array.from({ length: parts - 1 }, (_, n) => `uploaded part ${n + 2}/${parts}`),
    );
    expect(imported.stdout).toContain("imported 1 of 1 entries");
  });

  it("asks before an import replaces stored entries and imports nothing without --yes", async () => {
    const source = await server();
    const created = await source.kestrel.run("seedPage", {
      trigger: { kind: "http", name: "test" },
      payload: { title: "Start" },
    });
    const id = boundaryCast<{ id: string }>(created.result, "json").id;
    const pages = source.kestrel.contracts.get(CONTENT);
    const title = async (): Promise<unknown> => expectOk(await pages.get("pages", id, { locale: "de" }))?.title;
    const dir = tempDir("transfer-overwrite");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    expect(
      (
        await runWithInput(
          [
            "transfer",
            "export",
            "--url",
            source.url,
            "--user",
            "ada",
            "--content",
            "pages",
            "--locale",
            "de",
            "--out",
            file,
            "--openapi",
            source.description,
            "--poll",
            "20",
          ],
          `${PASSWORD}\n`,
          dir,
        )
      ).code,
    ).toBe(0);
    expectOk(await pages.update("pages", id, { title: "Changed" }, { locale: "de" }));

    const refused = await runWithInput(
      [
        "transfer",
        "import",
        file,
        "--url",
        source.url,
        "--user",
        "ada",
        "--mode",
        "migration",
        "--conflict",
        "overwrite",
        "--openapi",
        source.description,
        "--poll",
        "20",
      ],
      `${PASSWORD}\n`,
      dir,
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("1 existing entry will be replaced. Its current content is lost");
    expect(refused.stderr).toContain("--yes");
    expect(await title()).toBe("Changed");

    const replaced = await runWithInput(
      [
        "transfer",
        "import",
        file,
        "--url",
        source.url,
        "--user",
        "ada",
        "--mode",
        "migration",
        "--conflict",
        "overwrite",
        "--yes",
        "--openapi",
        source.description,
        "--poll",
        "20",
      ],
      `${PASSWORD}\n`,
      dir,
    );
    expect(replaced.code, replaced.stderr).toBe(0);
    expect(await title()).toBe("Start");
  });

  it("names the steps it cannot find when the server serves no API description at its root and no path is given", async () => {
    const target = await server();
    const dir = tempDir("transfer-missing");
    dirs.push(dir);
    const result = await runWithInput(
      ["transfer", "export", "--url", target.url, "--user", "ada", "--users"],
      `${PASSWORD}\n`,
      dir,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("cannot read the API description");
    expect(result.stderr).toContain("--path");
  });

  it("names every entry the server could not write into the export with its cause and the fix, writes no file and ends with 1", async () => {
    for (const jobSteps of ["scoped", "unscoped"] as const) {
      const source = await server({ jobSteps });
      const db = source.kestrel.contracts.get(PERSISTENCE);
      const ids: string[] = [];
      for (let n = 0; n < 21; n++) {
        const added = await source.kestrel.run("seedUser", {
          trigger: { kind: "event", name: "seed" },
          payload: { username: `bob-${n}`, password: PASSWORD },
        });
        const { id } = boundaryCast<{ id: string }>(added.result, "json");
        expectOk(await db.updateOne("authn_users", id, { username: "b".repeat(201 + n) }));
        ids.push(id);
      }
      const dir = tempDir(`transfer-invalid-${jobSteps}`);
      dirs.push(dir);
      const file = join(dir, "site.zip");
      const args = [
        "transfer",
        "export",
        "--url",
        source.url,
        "--user",
        "ada",
        "--users",
        "--out",
        file,
        "--openapi",
        source.description,
        "--poll",
        "20",
      ];
      const hint =
        "hint: change what is named for each entry: shorten a value that is too long, choose the entry again or empty the field where a value is not an id, replace the file of a media item that lost it or delete the item, let the read pipeline show a member that is missing; then export again\n";
      const named = await runWithInput(args, `${PASSWORD}\n`, dir);
      expect(named.code, named.stderr).toBe(1);
      expect(named.stdout).toBe("");
      expect(existsSync(file)).toBe(false);
      expect(named.stderr).toContain(
        "the export failed and nothing was written, because 21 entries would not be read back:\n",
      );
      for (const [n, id] of ids.entries())
        expect(named.stderr).toContain(
          `  users ${id}: username: has ${201 + n} characters, more than the 200 allowed\n`,
        );
      expect(named.stderr.endsWith(hint)).toBe(true);
      if (jobSteps === "scoped") continue;
      const unread = await runWithInput(
        [...args, ...pathsOf(OPERATIONS.filter(([, , step]) => step !== "transfer.report"))],
        `${PASSWORD}\n`,
        dir,
      );
      expect(unread.code, unread.stderr).toBe(1);
      expect(unread.stderr).toMatch(
        /ended failed – invalid-entry in users\.jsonl: 21 entries would not be read back: users\.jsonl .*; and 1 more, which the report names\n/,
      );
      expect(unread.stderr.endsWith(hint)).toBe(true);
    }
  });

  it("names every ref field whose value is not an id with the entry and the fix, writes no file and ends with 1", async () => {
    const source = await server();
    const db = source.kestrel.contracts.get(PERSISTENCE);
    const { id } = boundaryCast<{ id: string }>(
      (await source.kestrel.run("seedPage", { trigger: { kind: "http", name: "test" }, payload: { title: "Start" } }))
        .result,
      "json",
    );
    expectOk(await db.updateOne("pages", id, { related: "no id" }));
    const dir = tempDir("transfer-not-a-reference");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    const refused = await runWithInput(
      [
        "transfer",
        "export",
        "--url",
        source.url,
        "--user",
        "ada",
        "--content",
        "pages",
        "--locale",
        "de",
        "--out",
        file,
        "--openapi",
        source.description,
        "--poll",
        "20",
      ],
      `${PASSWORD}\n`,
      dir,
    );
    expect(refused.code, refused.stderr).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(refused.stderr).toContain(
      `the export failed and nothing was written, because 1 entry holds a value in a ref field that is not an id:\n  content ${id}: locales.de.related: "no id" is not an id (a lower-case UUID)\nhint: choose the entry again in each of these fields or empty it, then export again\n`,
    );
  });

  it("writes an export over an existing file only with --force and leaves no partial file behind", async () => {
    const source = await server();
    await source.kestrel.run("seedPage", { trigger: { kind: "http", name: "test" }, payload: { title: "Start" } });
    const dir = tempDir("transfer-force");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    writeFileSync(file, "kept");
    const args = [
      "transfer",
      "export",
      "--url",
      source.url,
      "--user",
      "ada",
      "--content",
      "pages",
      "--locale",
      "de",
      "--out",
      file,
      "--openapi",
      source.description,
      "--poll",
      "20",
    ];
    const refused = await runWithInput(args, `${PASSWORD}\n`, dir);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--force");
    expect(readFileSync(file, "utf8")).toBe("kept");
    const forced = await runWithInput([...args, "--force"], `${PASSWORD}\n`, dir);
    expect(forced.code, forced.stderr).toBe(0);
    expect(readFileSync(file).subarray(0, 2).toString("latin1")).toBe("PK");
    expect(readdirSync(dir)).toEqual(["site.zip"]);
  });

  it("keeps the target as it was and leaves no temporary file when the downloaded bytes do not match the export", async () => {
    class WrongBytes extends TransferClient {
      override async call(step: TransferStep): Promise<Record<string, unknown>> {
        if (step === "transfer.startExport") return { id: "job-1" };
        return { id: "job-1", phase: "finished", parts: 1, size: 5, sha256: "0".repeat(64) };
      }

      override async send(): Promise<Response> {
        return new Response(new Uint8Array([1, 2, 3, 4, 5]), { headers: { "x-kestrel-parts": "1" } });
      }
    }
    const dir = tempDir("transfer-mismatch");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    writeFileSync(file, "kept");
    const quiet = { progress: new Writable({ write: (_chunk, _encoding, done) => done() }), pollMs: 1 };
    await expect(
      runExport(
        new WrongBytes("http://127.0.0.1:1", new Map()),
        { content: ["pages"], media: false, users: false, locales: [] },
        async () => file,
        quiet,
      ),
    ).rejects.toThrow(TransferError);
    expect(readFileSync(file, "utf8")).toBe("kept");
    expect(readdirSync(dir)).toEqual(["site.zip"]);
  });

  it("names every media item that lost its file, with the fix", async () => {
    class LostFiles extends TransferClient {
      override async call(step: TransferStep): Promise<Record<string, unknown>> {
        if (step === "transfer.startExport") return { id: "job-1" };
        const failure = (name: string) => ({
          code: "VALIDATION",
          reason: "media-file-missing",
          message: `file: ${name} is missing in the store`,
        });
        if (step === "transfer.report")
          return {
            items: ["a.png", "b.png"].map((name, entry) => ({
              entry,
              area: "media",
              sourceId: `id-${entry}`,
              failure: failure(name),
            })),
            total: 2,
          };
        return {
          id: "job-1",
          phase: "failed",
          failure: { reason: "media-file-missing", message: "2 entries have lost their file", member: "media.jsonl" },
        };
      }
    }
    const quiet = { progress: new Writable({ write: (_chunk, _encoding, done) => done() }), pollMs: 1 };
    await expect(
      runExport(
        new LostFiles("http://127.0.0.1:1", new Map()),
        { content: [], media: true, users: false, locales: [] },
        async () => "unused",
        quiet,
      ),
    ).rejects.toMatchObject({
      message: "the export failed and nothing was written, because 2 entries have lost their file:",
      entries: [
        "  media id-0: file: a.png is missing in the store",
        "  media id-1: file: b.png is missing in the store",
      ],
      hint: "replace the file of each of these media items or delete the item, then export again",
    });
  });

  it("removes the hidden temporary file when the process is ended by SIGTERM during a download", async () => {
    const dir = tempDir("transfer-signal");
    dirs.push(dir);
    const script = join(dir, "hold.mjs");
    const files = pathToFileURL(join(import.meta.dirname, "..", "src", "transfer", "files.ts")).href;
    writeFileSync(
      script,
      [
        `import { pendingFile } from ${JSON.stringify(files)};`,
        "const pending = await pendingFile(process.argv[2]);",
        "await pending.append(new Uint8Array([1, 2, 3]));",
        'process.stdout.write("ready\\n");',
        "setInterval(() => undefined, 1000);",
        "",
      ].join("\n"),
    );
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", script, join(dir, "site.zip")], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    expect(readdirSync(dir).filter((name) => name.endsWith(".part"))).toHaveLength(1);
    const ended = new Promise<string | null>((resolve) => child.on("close", (_code, signal) => resolve(signal)));
    child.kill("SIGTERM");
    expect(await ended).toBe("SIGTERM");
    expect(readdirSync(dir).filter((name) => name.endsWith(".part"))).toEqual([]);
  });

  it("asks for the code of the second factor after the password and reads it from the second line of standard input", async () => {
    const secured = await server({ mfa: true });
    const trigger = { kind: "http" as const, name: "test" };
    const credentials = { username: "ada", password: PASSWORD };
    const started = await secured.kestrel.run("setupSecondFactor", { trigger, payload: credentials });
    const { secret } = boundaryCast<{ secret: string }>(started.result, "json");
    const code = totp(base32Decode(secret), Math.floor(Date.now() / 30_000));
    const enrolled = await secured.kestrel.run("login", { trigger, payload: { ...credentials, code } });
    expect(enrolled.status).toBe(200);
    const recovery = boundaryCast<{ recoveryCodes: string[] }>(enrolled.result, "json").recoveryCodes[0] ?? "";
    const dir = tempDir("transfer-mfa");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    const args = [
      "transfer",
      "export",
      "--url",
      secured.url,
      "--user",
      "ada",
      "--content",
      "pages",
      "--locale",
      "de",
      "--out",
      file,
      "--openapi",
      secured.description,
      "--poll",
      "20",
    ];

    const without = await runWithInput(args, `${PASSWORD}\n\n`, dir);
    expect(without.code).toBe(1);
    expect(without.stderr).toContain("enter the code of your second factor");
    const signedIn = await runWithInput(args, `${PASSWORD}\n${recovery}\n`, dir);
    expect(signedIn.code, signedIn.stderr).toBe(0);
    expect(signedIn.stderr).not.toContain(recovery);
    expect(readFileSync(file).subarray(0, 2).toString("latin1")).toBe("PK");
  });

  it("ends the session at the server when the command is done", async () => {
    const source = await server();
    const tokens = new Set<string>();
    const proxy = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(boundaryCast<Uint8Array>(chunk, "host")));
        const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
        if (token !== undefined) tokens.add(token);
        const headers = Object.fromEntries(
          Object.entries(request.headers).flatMap(([name, value]) =>
            typeof value === "string" && !["host", "content-length", "connection"].includes(name)
              ? [[name, value]]
              : [],
          ),
        );
        const body = Buffer.concat(chunks);
        const answer = await fetch(`${source.url}${request.url ?? "/"}`, {
          method: request.method ?? "GET",
          headers,
          ...(body.length > 0 ? { body } : {}),
        });
        response.writeHead(answer.status, {
          "content-type": answer.headers.get("content-type") ?? "application/octet-stream",
          "x-kestrel-parts": answer.headers.get("x-kestrel-parts") ?? "",
        });
        response.end(Buffer.from(await answer.arrayBuffer()));
      })();
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    hosts.push(proxy);
    const dir = tempDir("transfer-logout");
    dirs.push(dir);
    const url = `http://127.0.0.1:${boundaryCast<AddressInfo>(proxy.address(), "host").port}`;
    const result = await runWithInput(
      [
        "transfer",
        "export",
        "--url",
        url,
        "--user",
        "ada",
        "--content",
        "pages",
        "--locale",
        "de",
        "--out",
        join(dir, "site.zip"),
        "--openapi",
        source.description,
        "--poll",
        "20",
      ],
      `${PASSWORD}\n`,
      dir,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(tokens.size).toBe(1);
    const [token = ""] = [...tokens];
    const live = await source.kestrel.run("login", {
      trigger: { kind: "http", name: "test" },
      payload: { username: "ada", password: PASSWORD },
    });
    const whoami = (bearer: string) =>
      fetch(`${source.url}/whoami`, { headers: { authorization: `Bearer ${bearer}` } });
    expect((await whoami(boundaryCast<{ token: string }>(live.result, "json").token)).status).toBe(200);
    expect((await whoami(token)).status).toBe(401);
  });

  it("lists the entries that point at something neither the file nor the site holds when --include-broken imports them, and counts only what the import leaves or replaces", async () => {
    const destination = await server();
    const pages = destination.kestrel.contracts.get(CONTENT);
    const nowhere = "99999999-9999-4999-8999-999999999999";
    const linking = [{ id: "intro", type: "text", props: { text: `<a href="kestrel:pages:${nowhere}">Gone</a>` } }];
    const seed = async (title: string, body: unknown): Promise<string> =>
      boundaryCast<{ id: string }>(
        (
          await destination.kestrel.run("seedPage", {
            trigger: { kind: "http", name: "test" },
            payload: { title, body },
          })
        ).result,
        "json",
      ).id;
    const [edited, same, renamed] = [await seed("Old", []), await seed("Same", linking), await seed("Before", [])];
    const entry = (id: string, title: string, body: unknown, related: string | null = null) => ({
      id,
      locales: { de: { title, related, body } },
    });
    const added = "11111111-1111-4111-8111-111111111111";
    const entries = [
      entry(edited, "Edited", linking),
      entry(same, "Same", linking),
      entry(renamed, "Renamed", []),
      entry(added, "Added", linking),
      entry("22222222-2222-4222-8222-222222222222", "Orphan", [], nowhere),
    ];
    const dir = tempDir("transfer-broken");
    dirs.push(dir);
    const file = join(dir, "site.json");
    const area = {
      kind: "multi",
      locales: ["de"],
      fields: { title: "text", related: "ref", body: "json" },
      count: entries.length,
    };
    writeFileSync(
      file,
      JSON.stringify({
        manifest: {
          format: "kestrel-transfer",
          formatVersion: 1,
          kestrelVersion: "6.1.0",
          createdAt: new Date().toISOString(),
          areas: { content: { pages: area } },
        },
        content: { pages: entries },
      }),
    );
    const run = (...extra: string[]) =>
      runWithInput(
        [
          "transfer",
          "import",
          file,
          "--url",
          destination.url,
          "--user",
          "ada",
          "--mode",
          "migration",
          "--openapi",
          destination.description,
          "--poll",
          "20",
          ...extra,
        ],
        `${PASSWORD}\n`,
        dir,
      );
    const titles = async (): Promise<unknown[]> =>
      Promise.all(
        [edited, renamed, added].map(async (id) => expectOk(await pages.get("pages", id, { locale: "de" }))?.title),
      );
    const listed = (stderr: string): string[] =>
      stderr.split("\n").filter((line) => line.includes(`→ pages ${nowhere}`));

    const refused = await run("--conflict", "overwrite");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("1 existing entry will be replaced.");
    expect(refused.stderr).toContain(
      "3 entries are left out because a relation, link or media id in them points at nothing; --include-broken imports them.",
    );
    expect(refused.stderr).not.toMatch(/left as (they are|it is)/);
    expect(listed(refused.stderr)).toEqual([]);

    const kept = await run("--include-broken");
    expect(kept.code, kept.stderr).toBe(0);
    expect(kept.stderr).toContain("2 changed or conflicting entries are left as they are.");
    expect(kept.stderr).toContain(
      "2 entries are imported although they point at something neither the file nor the site holds:",
    );
    expect(listed(kept.stderr)).toEqual([
      `  content.pages Added (de): body → pages ${nowhere}`,
      `  content.pages Orphan (de): related → pages ${nowhere}`,
    ]);
    expect(kept.stdout).toBe("imported 2 of 5 entries, 1 unchanged, 2 skipped\n");
    expect(await titles()).toEqual(["Old", "Before", "Added"]);

    const replaced = await run("--include-broken", "--conflict", "overwrite", "--yes");
    expect(replaced.code, replaced.stderr).toBe(0);
    expect(replaced.stderr).toContain("2 existing entries will be replaced.");
    expect(replaced.stderr).not.toContain("left as they are");
    expect(listed(replaced.stderr)).toEqual([`  content.pages Edited (de): body → pages ${nowhere}`]);
    expect(replaced.stdout).toBe("imported 2 of 5 entries, 3 unchanged\n");
    expect(await titles()).toEqual(["Edited", "Renamed", "Added"]);
  });

  it("leaves entries whose stored hidden blocks the file lacks alone on overwrite, and replaces them with --remove-hidden-blocks", async () => {
    const source = await server();
    const trigger = { kind: "http" as const, name: "test" };
    const visible = { id: "intro", type: "text", props: { text: "Welcome" } };
    const stored = [visible, { id: "draft", type: "text", props: { text: "Draft" }, hidden: true }];
    const id = boundaryCast<{ id: string }>(
      (await source.kestrel.run("seedPage", { trigger, payload: { title: "Start", body: stored } })).result,
      "json",
    ).id;
    const body = async (): Promise<unknown> =>
      expectOk(await source.kestrel.contracts.get(CONTENT).get("pages", id, { locale: "de" }))?.body;
    const dir = tempDir("transfer-hidden");
    dirs.push(dir);
    const file = join(dir, "site.json");
    const pages = {
      kind: "multi",
      locales: ["de"],
      fields: { title: "text", related: "ref", body: "json" },
      count: 1,
      hiddenBlocksOmitted: ["body"],
    };
    const manifest = {
      format: "kestrel-transfer",
      formatVersion: 1,
      kestrelVersion: "6.1.0",
      createdAt: new Date().toISOString(),
      areas: { content: { pages } },
    };
    writeFileSync(
      file,
      JSON.stringify({
        manifest,
        content: { pages: [{ id, locales: { de: { title: "Start", related: null, body: [visible] } } }] },
      }),
    );
    const args = [
      "transfer",
      "import",
      file,
      "--url",
      source.url,
      "--user",
      "ada",
      "--mode",
      "migration",
      "--conflict",
      "overwrite",
      "--yes",
      "--openapi",
      source.description,
      "--poll",
      "20",
    ];

    const kept = await runWithInput(args, `${PASSWORD}\n`, dir);
    expect(kept.code, kept.stderr).toBe(0);
    expect(kept.stderr).toContain(
      "1 entry is left as it is because the file lacks the hidden blocks its stored document has; --remove-hidden-blocks replaces it as well.",
    );
    expect(await body()).toEqual(stored);

    const removed = await runWithInput([...args, "--remove-hidden-blocks"], `${PASSWORD}\n`, dir);
    expect(removed.code, removed.stderr).toBe(0);
    expect(removed.stderr).toContain("1 entry loses the hidden blocks of its stored document");
    expect(await body()).toEqual([visible]);

    expect(
      (
        await runWithInput(
          [
            "transfer",
            "import",
            file,
            "--url",
            source.url,
            "--user",
            "ada",
            "--mode",
            "migration",
            "--remove-hidden-blocks",
          ],
          "",
          dir,
        )
      ).code,
    ).toBe(2);
  });

  it("exports without hidden blocks with --omit-hidden-blocks, and prints the server's reason when no collection names its block fields", async () => {
    const visible = { id: "intro", type: "text", props: { text: "Welcome" } };
    const body = [visible, { id: "draft", type: "text", props: { text: "Draft" }, hidden: true }];
    const dir = tempDir("transfer-omit");
    dirs.push(dir);
    const file = join(dir, "site.zip");
    const exportArgs = (url: string, description: string) => [
      "transfer",
      "export",
      "--url",
      url,
      "--user",
      "ada",
      "--content",
      "pages",
      "--locale",
      "de",
      "--omit-hidden-blocks",
      "--out",
      file,
      "--force",
      "--openapi",
      description,
      "--poll",
      "20",
    ];

    const plain = await server();
    const refused = await runWithInput(exportArgs(plain.url, plain.description), `${PASSWORD}\n`, dir);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      'omitHiddenBlocks has nothing to leave out, because no export route names block fields for "pages"',
    );

    const source = await server({ blockFields: ["body"] });
    expect(
      (
        await source.kestrel.run("seedPage", {
          trigger: { kind: "http", name: "test" },
          payload: { title: "Start", body },
        })
      ).status,
    ).toBe(200);
    const exported = await runWithInput(exportArgs(source.url, source.description), `${PASSWORD}\n`, dir);
    expect(exported.code, exported.stderr).toBe(0);
    const jobs = expectOk(
      await source.kestrel.contracts.get(PERSISTENCE).findMany("transfer_jobs", { kind: "export", phase: "finished" }),
    );
    expect(jobs.items.map((job) => job.manifest)).toMatchObject([
      { areas: { content: { pages: { count: 1, hiddenBlocksOmitted: ["body"] } } } },
    ]);
  });

  it("drops the hidden blocks of an unmarked file with import --omit-hidden-blocks, and prints the server's reason when no collection names its block fields", async () => {
    const trigger = { kind: "http" as const, name: "test" };
    const visible = { id: "intro", type: "text", props: { text: "Welcome" } };
    const stored = [visible, { id: "draft", type: "text", props: { text: "Draft" }, hidden: true }];
    const dir = tempDir("transfer-import-omit");
    dirs.push(dir);
    const file = join(dir, "site.json");
    const pages = { kind: "multi", locales: ["de"], fields: { title: "text", related: "ref", body: "json" }, count: 1 };
    const manifest = {
      format: "kestrel-transfer",
      formatVersion: 1,
      kestrelVersion: "6.1.0",
      createdAt: new Date().toISOString(),
      areas: { content: { pages } },
    };
    const write = (id: string) =>
      writeFileSync(
        file,
        JSON.stringify({
          manifest,
          content: { pages: [{ id, locales: { de: { title: "Start", related: null, body: stored } } }] },
        }),
      );
    const importArgs = (url: string, description: string, extra: string[]) => [
      "transfer",
      "import",
      file,
      "--url",
      url,
      "--user",
      "ada",
      "--mode",
      "migration",
      "--omit-hidden-blocks",
      ...extra,
      "--yes",
      "--openapi",
      description,
      "--poll",
      "20",
    ];

    const plain = await server();
    write("11111111-1111-4111-8111-111111111111");
    const refused = await runWithInput(importArgs(plain.url, plain.description, []), `${PASSWORD}\n`, dir);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      'omitHiddenBlocks has nothing to leave out, because no export route names a block field the file has for "pages"',
    );

    const fresh = await server({ blockFields: ["body"] });
    const created = await runWithInput(importArgs(fresh.url, fresh.description, []), `${PASSWORD}\n`, dir);
    expect(created.code, created.stderr).toBe(0);
    expect(
      expectOk(
        await fresh.kestrel.contracts
          .get(CONTENT)
          .get("pages", "11111111-1111-4111-8111-111111111111", { locale: "de" }),
      )?.body,
    ).toEqual([visible]);

    const target = await server({ blockFields: ["body"] });
    const id = boundaryCast<{ id: string }>(
      (await target.kestrel.run("seedPage", { trigger, payload: { title: "Alt", body: stored } })).result,
      "json",
    ).id;
    write(id);
    const body = async (): Promise<unknown> =>
      expectOk(await target.kestrel.contracts.get(CONTENT).get("pages", id, { locale: "de" }))?.body;
    const kept = await runWithInput(
      importArgs(target.url, target.description, ["--conflict", "overwrite"]),
      `${PASSWORD}\n`,
      dir,
    );
    expect(kept.code, kept.stderr).toBe(0);
    expect(kept.stderr).toContain(
      "1 entry is left as it is because the import leaves out the hidden blocks its stored document has; --remove-hidden-blocks replaces it as well.",
    );
    expect(kept.stderr).not.toContain("the file lacks");
    expect(await body()).toEqual(stored);
    const removed = await runWithInput(
      importArgs(target.url, target.description, ["--conflict", "overwrite", "--remove-hidden-blocks"]),
      `${PASSWORD}\n`,
      dir,
    );
    expect(removed.code, removed.stderr).toBe(0);
    expect(removed.stderr).toContain(
      "1 entry loses the hidden blocks of its stored document, which the import leaves out.",
    );
    expect(await body()).toEqual([visible]);
  });

  it.each([
    ["only the kind-scoped job and report steps", "scoped"],
    ["only the unscoped job and report steps", "unscoped"],
    ["both, through the kind-scoped ones while the unscoped ones refuse the caller", "both"],
  ] as const)(
    "exports and imports through the API description of a server that wires %s",
    async (_wiring, jobSteps) => {
      const site = await server({ jobSteps });
      await site.kestrel.run("seedPage", { trigger: { kind: "http", name: "test" }, payload: { title: "Start" } });
      const dir = tempDir(`transfer-${jobSteps}`);
      dirs.push(dir);
      const file = join(dir, "site.zip");
      const exported = await runWithInput(
        [
          "transfer",
          "export",
          "--url",
          site.url,
          "--user",
          "ada",
          "--content",
          "pages",
          "--locale",
          "de",
          "--out",
          file,
          "--openapi",
          site.description,
          "--poll",
          "20",
        ],
        `${PASSWORD}\n`,
        dir,
      );
      expect(exported.code, exported.stderr).toBe(0);
      const imported = await runWithInput(
        [
          "transfer",
          "import",
          file,
          "--url",
          site.url,
          "--user",
          "ada",
          "--mode",
          "import",
          "--openapi",
          site.description,
          "--poll",
          "20",
        ],
        `${PASSWORD}\n`,
        dir,
      );
      expect(imported.code, imported.stderr).toBe(0);
      expect(imported.stdout).toContain("imported 1 of 1 entries");
    },
  );

  it("refuses plain http to a server that is not this machine", async () => {
    const result = await runWithInput(
      ["transfer", "export", "--url", "http://example.org", "--user", "ada", "--users"],
      "",
      process.cwd(),
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unencrypted");
  });

  it("refuses an export without a choice and an import without a mode as usage errors", async () => {
    expect(
      (await runWithInput(["transfer", "export", "--url", "http://127.0.0.1:1", "--user", "ada"], "", process.cwd()))
        .code,
    ).toBe(2);
    expect(
      (
        await runWithInput(
          ["transfer", "import", "site.zip", "--url", "http://127.0.0.1:1", "--user", "ada"],
          "",
          process.cwd(),
        )
      ).code,
    ).toBe(2);
  });
});

describe("kestrel transfer: finding the job and report operations", () => {
  const description = (operations: Array<[string, string, string]>) => ({
    paths: Object.fromEntries(
      operations.map(([path, method, step]) => [
        path,
        { [method]: { "x-kestrel-steps": ["authn.requireUser", step] } },
      ]),
    ),
  });
  const UNSCOPED: Array<[string, string, string]> = [
    ["/transfer/jobs/{id}", "get", "transfer.job"],
    ["/transfer/jobs/{id}/report", "get", "transfer.report"],
  ];
  const SCOPED: Array<[string, string, string]> = [
    ["/transfer/imports/{id}", "get", "transfer.readJob:import"],
    ["/transfer/imports/{id}/report", "get", "transfer.readReport:import"],
    ["/transfer/exports/{id}", "get", "transfer.readJob:export"],
    ["/transfer/exports/{id}/report", "get", "transfer.readReport:export"],
  ];
  const paths = (api: unknown, step: TransferStep, kind?: "import" | "export") =>
    operationsFor(api, step, kind).found.map((op) => `${op.method} ${op.path}`);

  it("takes the kind-scoped operation of the command's kind when only those are wired", () => {
    const api = description(SCOPED);
    expect(paths(api, "transfer.job", "import")).toEqual(["GET /transfer/imports/{id}"]);
    expect(paths(api, "transfer.report", "import")).toEqual(["GET /transfer/imports/{id}/report"]);
    expect(paths(api, "transfer.job", "export")).toEqual(["GET /transfer/exports/{id}"]);
    expect(paths(api, "transfer.report", "export")).toEqual(["GET /transfer/exports/{id}/report"]);
  });

  it("takes the unscoped operations when only those are wired", () => {
    const api = description(UNSCOPED);
    expect(paths(api, "transfer.job", "import")).toEqual(["GET /transfer/jobs/{id}"]);
    expect(paths(api, "transfer.job", "export")).toEqual(["GET /transfer/jobs/{id}"]);
    expect(paths(api, "transfer.report", "import")).toEqual(["GET /transfer/jobs/{id}/report"]);
    expect(paths(api, "transfer.job")).toEqual(["GET /transfer/jobs/{id}"]);
  });

  it("prefers the kind-scoped operation of the command's kind when both are wired", () => {
    const api = description([...UNSCOPED, ...SCOPED]);
    expect(paths(api, "transfer.job", "import")).toEqual(["GET /transfer/imports/{id}"]);
    expect(paths(api, "transfer.job", "export")).toEqual(["GET /transfer/exports/{id}"]);
    expect(paths(api, "transfer.report", "import")).toEqual(["GET /transfer/imports/{id}/report"]);
    expect(paths(api, "transfer.job")).toEqual(["GET /transfer/jobs/{id}"]);
  });

  it("names both steps when neither is wired, and only the unscoped one for a step without a scoped form", () => {
    const api = description(SCOPED.filter(([, , step]) => step.endsWith(":export")));
    expect(operationsFor(api, "transfer.job", "import")).toEqual({
      found: [],
      names: "transfer.job or transfer.readJob:import",
    });
    expect(operationsFor(api, "transfer.check", "import")).toEqual({ found: [], names: "transfer.check" });
  });
});
