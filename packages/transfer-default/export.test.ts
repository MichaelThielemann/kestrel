import { createHash } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore, type FakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import imagesModule from "@michaelthielemann/kestrel-images-default";
import mediaModule from "@michaelthielemann/kestrel-media-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import type { ReportEntry } from "./control.ts";
import { deriveTransferPipelines, moduleOfSteps, type ExportRoute, type TransferRoute } from "./derive.ts";
import module from "./module.ts";
import { JOBS } from "./store.ts";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakeBlobstore();
  },
});

const signIn = defineModule({
  name: "test/signin",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    as: async (ctx: Context) =>
      ok({
        ...ctx,
        identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: [ctx.headers["x-role"] ?? "admin"] } },
      }),
    page: async (ctx: Context) => ok({ ...ctx, result: { items: [], total: 0 } }),
    pageOrNothing: async (ctx: Context) => ok({ ...ctx, result: { items: [], total: 0 } }),
    thing: async (ctx: Context) => ok({ ...ctx, result: {} }),
    pageOnTop: async (ctx: Context) => ok({ ...ctx, result: { items: [], total: 0 } }),
  }),
  describe: () => ({
    as: { summary: "the caller named by the x-user-id header, in the role of x-role", reads: [], writes: ["identity"] },
    page: {
      summary: "an empty page of a list that takes no limit",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: { items: { type: "array", items: { type: "object" } }, total: { type: "integer" } },
        required: ["items", "total"],
      },
    },
    pageOrNothing: {
      summary: "an empty page, declared as one branch of a union",
      reads: [],
      writes: ["result"],
      output: {
        oneOf: [
          { type: "null" },
          {
            type: "object",
            properties: { items: { type: "array", items: { type: "object" } }, total: { type: "integer" } },
            required: ["items", "total"],
          },
        ],
      },
    },
    thing: {
      summary: "an empty answer",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: {}, required: [] },
    },
    pageOnTop: {
      summary: "an empty page, declared as an extension of the answer before it",
      reads: [],
      writes: ["result"],
      extendsOutput: {
        type: "object",
        properties: { items: { type: "array", items: { type: "object" } }, total: { type: "integer" } },
        required: ["items", "total"],
      },
    },
  }),
});

const siteStub = defineModule({
  name: "site/stub",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({ omitHiddenBlocks: stepFactory(() => async (ctx: Context) => ok({ ...ctx, result: ctx.result })) }),
  describe: () => ({
    omitHiddenBlocks: () => ({
      summary: "leaves the answer as it is",
      reads: ["result"],
      writes: ["result"],
      extendsItems: { type: "object", properties: {}, required: [] },
    }),
  }),
});

const PAGES = {
  kind: "multi" as const,
  fields: {
    title: { type: "text" as const, required: true, localized: true },
    parent: { type: "ref" as const, to: "pages" },
    related: { type: "ref" as const, to: "pages" },
  },
};
const SITE = { kind: "single" as const, fields: { name: { type: "text" as const, localized: true } } };

const signedIn = ["authn.requireUser", "authz.requireRole"];
const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "createPage",
    steps: [
      ...signedIn,
      "authz.require:pages.write",
      "authz.keepFields:pages",
      { atomic: ["references.check:pages", "content.create:pages", "references.index:pages"] },
      "authz.fields:pages?shape=item",
    ],
  }),
  definePipeline({
    name: "updatePage",
    steps: [
      ...signedIn,
      "authz.require:pages.write",
      "authz.keepFields:pages",
      { atomic: ["references.check:pages", "content.update:pages", "references.index:pages"] },
      "authz.fields:pages?shape=item",
    ],
  }),
  definePipeline({
    name: "setSite",
    steps: [...signedIn, "authz.require:site.write", { atomic: ["content.set:site"] }],
  }),
  definePipeline({
    name: "uploadMedia",
    steps: [
      ...signedIn,
      "authz.require:media.write",
      "authz.keepFields:media",
      "media.upload",
      "authz.fields:media?shape=item",
    ],
  }),
  definePipeline({
    name: "updateMedia",
    steps: [
      ...signedIn,
      "authz.require:media.write",
      "authz.keepFields:media",
      "media.update",
      "authz.fields:media?shape=item",
    ],
  }),
  definePipeline({
    name: "frameMedia",
    steps: [
      ...signedIn,
      "authz.require:media.write",
      "authz.keepFields:media",
      "images.setFraming",
      "authz.fields:media?shape=item",
    ],
  }),
  definePipeline({
    name: "createUser",
    steps: [...signedIn, "authz.require:users.manage", "authn.requireRecentAuth:300", "authn.createUser"],
  }),
  definePipeline({
    name: "updateUser",
    steps: [...signedIn, "authz.require:users.manage", "authn.requireRecentAuth:300", { atomic: ["authn.updateUser"] }],
  }),
  definePipeline({
    name: "activateUser",
    steps: [...signedIn, "authz.require:users.manage", "authn.requireRecentAuth:300", "authn.activateUser"],
  }),
  definePipeline({
    name: "deactivateUser",
    steps: [
      ...signedIn,
      "authz.require:users.manage",
      "authn.requireRecentAuth:300",
      { atomic: ["authn.deactivateUser"] },
    ],
  }),
];

const READ: PipelineDefinition[] = [
  definePipeline({
    name: "listAllPages",
    steps: [...signedIn, "authz.require:pages.manage", "content.list:pages", "authz.fields:pages?shape=list"],
  }),
  definePipeline({ name: "getAnySite", steps: [...signedIn, "authz.require:site.manage", "content.get:site"] }),
  definePipeline({
    name: "listMedia",
    steps: [
      "authn.identifyUser",
      "authz.require:media.read",
      "media.list",
      "images.attach",
      "authz.fields:media?shape=list",
    ],
  }),
  definePipeline({ name: "listUsers", steps: [...signedIn, "authz.require:users.manage", "authn.listUsers"] }),
];

const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
  { pipeline: "importSetSite", save: "setSite", kind: "set", collection: "site" },
  { pipeline: "importMedia", save: "uploadMedia", kind: "upload" },
  { pipeline: "importMediaDetails", save: "updateMedia", kind: "details" },
  { pipeline: "importFraming", save: "frameMedia", kind: "framing" },
  { pipeline: "importUser", save: "createUser", kind: "user" },
  { pipeline: "importUpdateUser", save: "updateUser", kind: "updateUser" },
  { pipeline: "importActivateUser", save: "activateUser", kind: "activateUser" },
  { pipeline: "importDeactivateUser", save: "deactivateUser", kind: "deactivateUser" },
];

const EXPORTS: ExportRoute[] = [
  { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages" },
  { pipeline: "exportSite", read: "getAnySite", area: "content", collection: "site" },
  { pipeline: "exportMedia", read: "listMedia", area: "media" },
  { pipeline: "exportUsers", read: "listUsers", area: "users" },
];

const as = ["test.as"];
const TOOLS: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  definePipeline({ name: "seedPage", steps: ["content.create:pages"] }),
  definePipeline({ name: "seedPageUpdate", steps: ["content.update:pages"] }),
  definePipeline({ name: "seedSite", steps: ["content.set:site"] }),
  definePipeline({
    name: "seedMedia",
    steps: [...as, "authz.keepFields:media", "media.upload", "authz.fields:media?shape=item"],
  }),
  definePipeline({ name: "seedMediaTexts", steps: ["media.update"] }),
  definePipeline({ name: "seedFraming", steps: ["images.setFraming"] }),
  definePipeline({ name: "resumeImages", steps: ["images.resume"] }),
  definePipeline({ name: "seedTrash", steps: [...as, "media.trash"] }),
  definePipeline({ name: "readFramed", steps: ["media.get", "images.attach"] }),
  definePipeline({ name: "readUsers", steps: ["authn.listUsers"] }),
  definePipeline({ name: "startExport", steps: [...as, "transfer.startExport"] }),
  definePipeline({ name: "exportPart", steps: [...as, "transfer.exportPart"] }),
  definePipeline({ name: "createUpload", steps: [...as, "transfer.createUpload"] }),
  definePipeline({ name: "uploadPart", steps: [...as, "transfer.uploadPart"] }),
  definePipeline({ name: "stage", steps: [...as, "transfer.stage"] }),
  definePipeline({ name: "checkTransfer", steps: [...as, "transfer.check"] }),
  definePipeline({ name: "confirmTransfer", steps: [...as, "transfer.confirm"] }),
  definePipeline({ name: "cancelTransfer", steps: [...as, "transfer.cancel"] }),
  definePipeline({ name: "readJob", steps: [...as, "transfer.job"] }),
  definePipeline({ name: "readReport", steps: [...as, "transfer.report"] }),
  definePipeline({ name: "sweepTransfers", steps: ["transfer.sweep"] }),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

const booted: Kestrel[] = [];

afterEach(async () => {
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot(
  options: {
    partBytes?: number;
    exports?: ExportRoute[];
    read?: PipelineDefinition[];
    delayMs?: Record<string, number>;
    logger?: Logger;
  } = {},
): Promise<Kestrel> {
  const exports = options.exports ?? EXPORTS;
  const read = [...READ, ...(options.read ?? [])];
  const derived = deriveTransferPipelines(
    [...SAVE, ...read],
    ROUTES,
    {
      moduleOf: moduleOfSteps([
        {
          name: "authz/roles",
          steps: ["authz.requireRole", "authz.require", "authz.keepFields", "authz.keepFields", "authz.fields"],
        },
      ]),
    },
    exports,
  );
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { locales: ["de", "en"], defaultLocale: "de", maxLimit: 2, types: { pages: PAGES, site: SITE } },
        },
        { use: "@michaelthielemann/kestrel-references-default", config: { targets: { pages: { content: "pages" } } } },
        { use: "@michaelthielemann/kestrel-media-default", config: { locales: ["de", "en"], defaultLocale: "de" } },
        { use: "@michaelthielemann/kestrel-images-default", config: {} },
        {
          use: "@michaelthielemann/kestrel-authz-roles",
          config: {
            roles: { admin: ["pages.*", "site.*", "media.*", "users.*"], editor: ["pages.*", "media.*"] },
            fields: { editor: { pages: ["id", "title", "parent", "_corrected"], media: ["id", "path", "_corrected"] } },
          },
        },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./signIn.ts", config: {} },
        { use: "./site/stub.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        {
          use: "@michaelthielemann/kestrel-events-queue",
          config: { pollMs: 5, relayMs: 0, backoffSeconds: [0], delayMs: options.delayMs ?? {} },
        },
        {
          use: "@michaelthielemann/kestrel-transfer-default",
          config: {
            routes: ROUTES,
            exports,
            stuckAfterSeconds: 60,
            ...(options.partBytes === undefined ? {} : { exportPartBytes: options.partBytes }),
          },
        },
      ],
      triggers: [...derived.triggers, { cron: "0 0 1 1 *", pipeline: "resumeImages" }],
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-content-default": contentModule,
      "@michaelthielemann/kestrel-references-default": referencesModule,
      "@michaelthielemann/kestrel-media-default": mediaModule,
      "@michaelthielemann/kestrel-images-default": imagesModule,
      "@michaelthielemann/kestrel-authz-roles": authzModule,
      "@michaelthielemann/kestrel-authn-multi": authnModule,
      "./signIn.ts": signIn,
      "./site/stub.ts": siteStub,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-queue": eventsQueue,
      "@michaelthielemann/kestrel-transfer-default": module,
    },
    pipelines: [...SAVE, ...read, ...derived.pipelines, ...TOOLS],
    logger: options.logger ?? silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const FOCUS = { x: 0.1, y: 0.2, w: 0.3, h: 0.3 };

async function run(
  kestrel: Kestrel,
  pipeline: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const body = record(input.body ?? {});
  const done = await kestrel.run(pipeline, {
    trigger: http,
    ...input,
    payload: { ...body, ...record(input.payload ?? {}) },
  });
  if (done.status !== 200)
    throw new Error(
      `${pipeline} answered ${done.status}: ${JSON.stringify(done.result ?? null)} ${JSON.stringify(done.details ?? null)}`,
    );
  return record(done.result);
}

async function user(kestrel: Kestrel, username: string, roles: string[]): Promise<string> {
  return String(
    (
      await run(kestrel, "seedUser", {
        trigger: { kind: "event", name: "seed" },
        body: { username, password: "a long enough password", roles },
      })
    ).id,
  );
}

async function until(
  kestrel: Kestrel,
  headers: Record<string, string>,
  id: string,
  phases: string[],
): Promise<Record<string, unknown>> {
  for (let round = 0; round < 400; round++) {
    await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const job = await run(kestrel, "readJob", { headers, params: { id } });
    if (phases.includes(String(job.phase))) return job;
  }
  throw new Error(
    `the job never reached ${phases.join(" or ")}: ${JSON.stringify(await run(kestrel, "readJob", { headers, params: { id } }))}`,
  );
}

async function exported(
  kestrel: Kestrel,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<{ id: string; job: Record<string, unknown> }> {
  const id = String((await run(kestrel, "startExport", { headers, body })).id);
  return { id, job: await until(kestrel, headers, id, ["finished", "failed"]) };
}

async function download(
  kestrel: Kestrel,
  headers: Record<string, string>,
  id: string,
  parts: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for (let part = 0; part < parts; part++) {
    const read = await kestrel.run("exportPart", {
      trigger: http,
      headers,
      params: { id },
      query: { part: String(part) },
      payload: { part: String(part) },
    });
    expect(read.status).toBe(200);
    chunks.push(boundaryCast<{ data: Uint8Array }>(read.result, "host").data);
  }
  return Uint8Array.from(Buffer.concat(chunks));
}

function lines(archive: Record<string, Uint8Array>, member: string): Record<string, unknown>[] {
  const data = archive[member];
  if (data === undefined) return [];
  return strFromU8(data)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => record(JSON.parse(line)));
}

interface Site {
  pages: { home: string; team: string; contact: string };
  image: string;
  trashed: string;
  clara: string;
}

async function seed(kestrel: Kestrel, admin: string): Promise<Site> {
  const clara = await user(kestrel, "clara", ["editor"]);
  const home = String((await run(kestrel, "seedPage", { body: { title: "Start" }, payload: { locale: "de" } })).id);
  await run(kestrel, "seedPageUpdate", { params: { id: home }, body: { title: "Home" }, payload: { locale: "en" } });
  const team = String(
    (await run(kestrel, "seedPage", { body: { title: "Team", parent: home }, payload: { locale: "de" } })).id,
  );
  const contact = String(
    (
      await run(kestrel, "seedPage", {
        body: { title: "Kontakt", parent: team, related: home },
        payload: { locale: "de" },
      })
    ).id,
  );
  await run(kestrel, "seedPageUpdate", { params: { id: home }, body: { related: team }, payload: { locale: "de" } });
  await run(kestrel, "seedSite", { body: { name: "Seite" }, payload: { locale: "de" } });
  await run(kestrel, "seedSite", { body: { name: "Site" }, payload: { locale: "en" } });
  const headers = { "x-user-id": admin };
  const upload = (filename: string) =>
    run(kestrel, "seedMedia", {
      headers,
      body: { folder: "photos", provenance: "human" },
      payload: { folder: "photos", provenance: "human" },
      files: [{ field: "file", filename, contentType: "image/png", data: PNG }],
    });
  const image = String((await upload("garden.png")).id);
  await run(kestrel, "seedMediaTexts", {
    params: { id: image },
    body: { alt: "Garten" },
    payload: { alt: "Garten", locale: "de" },
  });
  await run(kestrel, "seedMediaTexts", {
    params: { id: image },
    body: { alt: "Garden" },
    payload: { alt: "Garden", locale: "en" },
  });
  await run(kestrel, "seedFraming", {
    params: { id: image },
    body: { focus: FOCUS, crops: {} },
    payload: { focus: FOCUS, crops: {} },
  });
  const trashed = String((await upload("old.png")).id);
  await run(kestrel, "seedTrash", { headers, body: { ids: [trashed] }, payload: { ids: [trashed] } });
  return { pages: { home, team, contact }, image, trashed, clara };
}

async function migrate(kestrel: Kestrel, headers: Record<string, string>, file: Uint8Array): Promise<ReportEntry[]> {
  const id = String(
    (await run(kestrel, "createUpload", { headers, body: { size: file.length, sha256: sha(file) } })).id,
  );
  await run(kestrel, "uploadPart", {
    headers,
    params: { id },
    payload: { part: "0" },
    files: [{ field: "file", filename: "site.zip", contentType: "application/zip", data: file }],
  });
  await run(kestrel, "stage", { headers, params: { id } });
  await run(kestrel, "checkTransfer", { headers, params: { id }, body: { mode: "migration" } });
  await until(kestrel, headers, id, ["checked"]);
  await run(kestrel, "confirmTransfer", { headers, params: { id }, body: {} });
  await until(kestrel, headers, id, ["finished"]);
  return boundaryCast<{ items: ReportEntry[] }>(
    await run(kestrel, "readReport", { headers, params: { id }, query: { limit: "500" }, payload: { limit: "500" } }),
    "json",
  ).items;
}

const SEED_WARNINGS = ["write-without-reference-index", "write-without-reference-check"].flatMap((check) =>
  ["seedPage", "seedPageUpdate"].map((pipeline): unknown =>
    expect.objectContaining({ code: "module-warning", module: "references/default", check, pipeline }),
  ),
);

describe("transfer/default export", () => {
  it("exports through the read pipelines in chunks and parts, and a migration of the file restores the content, references, media with framing and users", async () => {
    const source = await boot({ partBytes: 512 });
    const admin = await user(source, "admin", ["admin"]);
    const site = await seed(source, admin);
    const headers = { "x-user-id": admin };
    const { id, job } = await exported(source, headers, { content: ["pages", "site"], media: true, users: true });
    expect(job).toMatchObject({
      kind: "export",
      phase: "finished",
      counts: { content: { pages: 3, site: 1 }, media: 1, framing: 1, users: 2 },
      failure: null,
      progress: { total: 7, settled: 7 },
    });
    expect(Number(job.parts)).toBeGreaterThan(1);
    const file = await download(source, headers, id, Number(job.parts));
    expect(file.length).toBe(job.size);
    expect(sha(file)).toBe(job.sha256);

    const archive = unzipSync(file);
    expect(Object.keys(archive).filter((name) => name.startsWith("files/"))).toEqual(["files/0"]);
    expect(lines(archive, "media.jsonl").map((entry) => entry.id)).toEqual([site.image]);
    for (const entry of lines(archive, "users.jsonl"))
      expect(Object.keys(entry).sort()).toEqual(["active", "id", "roles", "username"]);
    expect(lines(archive, "content/pages.jsonl").find((entry) => entry.id === site.pages.home)).toEqual({
      id: site.pages.home,
      locales: {
        de: { title: "Start", parent: null, related: site.pages.team },
        en: { title: "Home", parent: null, related: site.pages.team },
      },
    });

    const target = await boot();
    const owner = { "x-user-id": await user(target, "owner", ["admin"]) };
    const report = await migrate(target, owner, file);
    expect(report.filter((entry) => entry.outcome === "failed")).toEqual([]);
    const page = async (id: string, locale = "de") => {
      const doc = await target.contracts.get(CONTENT).get("pages", id, { locale });
      if (!doc.ok || doc.value === null) throw new Error(`no page ${id}`);
      return record(doc.value);
    };
    expect(await page(site.pages.home)).toMatchObject({ title: "Start", related: site.pages.team });
    expect(await page(site.pages.home, "en")).toMatchObject({ title: "Home" });
    expect(await page(site.pages.team)).toMatchObject({ title: "Team", parent: site.pages.home });
    expect(await page(site.pages.contact)).toMatchObject({ parent: site.pages.team, related: site.pages.home });
    const name = async (locale: string) => {
      const doc = await target.contracts.get(CONTENT).get("site", undefined, { locale });
      return doc.ok && doc.value !== null ? doc.value.name : undefined;
    };
    expect([await name("de"), await name("en")]).toEqual(["Seite", "Site"]);
    const framed = await run(target, "readFramed", { params: { id: site.image }, payload: { locale: "en" } });
    expect(framed).toMatchObject({
      id: site.image,
      filename: "garden.png",
      folder: "photos",
      alt: "Garden",
      provenance: { origin: "human" },
      framing: { focus: FOCUS },
    });
    expect((await target.run("readFramed", { trigger: http, params: { id: site.trashed } })).status).toBe(404);
    const users = boundaryCast<Array<{ id: string; username: string; roles: string[] }>>(
      (await target.run("readUsers", { trigger: http })).result,
      "json",
    );
    expect(users.find((entry) => entry.username === "clara")).toMatchObject({ id: site.clara, roles: ["editor"] });
  });

  it("fails when accounts or media are longer than a transfer file holds, names every one with its fields, and leaves no file", async () => {
    const warned: Array<{ message: string; data: unknown }> = [];
    const source = await boot({
      logger: { ...silentLogger, warn: (message: string, data?: unknown) => void warned.push({ message, data }) },
    });
    const admin = await user(source, "admin", ["admin"]);
    const site = await seed(source, admin);
    const held = await user(source, "dora", ["editor"]);
    await user(source, "\u{1F600}".repeat(200), ["r".repeat(200)]);
    const db = source.contracts.get(PERSISTENCE);
    expectOk(
      await db.updateOne("media_items", site.image, {
        folder: "f".repeat(1025),
        provenance: { origin: "ai", tool: "t".repeat(201) },
      }),
    );
    expectOk(await db.updateOne("authn_users", site.clara, { username: "c".repeat(320) }));
    expectOk(await db.updateOne("authn_users", held, { roles: ["editor", "r".repeat(201)] }));
    const headers = { "x-user-id": admin };
    const { id, job } = await exported(source, headers, { content: ["pages"], media: true, users: true });
    const over = (field: string, length: number, limit: number) => ({
      field,
      message: `has ${length} characters, more than the ${limit} allowed`,
      limit,
    });
    const found = [
      {
        member: "media.jsonl",
        id: site.image,
        fields: [over("folder", 1025, 1024), over("provenance.tool", 201, 200)],
      },
      ...[
        { member: "users.jsonl", id: site.clara, fields: [over("username", 320, 200)] },
        { member: "users.jsonl", id: held, fields: [over("roles.1", 201, 200)] },
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    ];
    const text = (fields: Array<{ field: string; message: string }>): string =>
      fields.map(({ field, message }) => `${field}: ${message}`).join("; ");
    const message = `3 entries would not be read back: ${found.map((entry) => `${entry.member} ${entry.id}: ${text(entry.fields)}`).join("; ")}`;
    expect(job).toMatchObject({
      phase: "failed",
      failure: { reason: "invalid-entry", message, member: "media.jsonl" },
      parts: 0,
      size: 0,
      summary: null,
    });
    const kept = expectOk(await source.contracts.get(BLOBSTORE).list("")).filter(({ key }) => key.includes(id));
    expect(kept).toEqual([]);

    const report = boundaryCast<{ items: ReportEntry[]; total: number }>(
      await run(source, "readReport", { headers, params: { id } }),
      "json",
    );
    expect(report.total).toBe(3);
    expect(report.items.map((entry) => entry.sourceId).sort()).toEqual(found.map((entry) => entry.id).sort());
    for (const { id: sourceId, fields } of found) {
      expect(report.items.find((entry) => entry.sourceId === sourceId)).toMatchObject({
        outcome: "failed",
        reason: null,
        failure: { code: "VALIDATION", reason: "invalid-entry", message: text(fields), fields },
      });
    }
    expect(warned.filter((line) => line.message.includes("has no file"))).toEqual([
      {
        message: `transfer/default: the export failed and has no file: ${message}`,
        data: {
          jobId: id,
          reason: "invalid-entry",
          hint: "change what is named for each entry: shorten a value that is too long, choose the entry again or empty the field where a value is not an id, replace the file of a media item that lost it or delete the item, let the read pipeline show a member that is missing; then export again",
        },
      },
    ]);

    expectOk(await db.updateOne("media_items", site.image, { folder: "photos", provenance: null }));
    expectOk(await db.updateOne("authn_users", site.clara, { username: "clara" }));
    expectOk(await db.updateOne("authn_users", held, { roles: ["editor"] }));
    expect((await exported(source, headers, { content: ["pages"], media: true, users: true })).job).toMatchObject({
      phase: "finished",
      counts: { media: 1, users: 4 },
    });

    expectOk(await db.updateOne(JOBS, id, { expiresAt: 1 }));
    await source.run("sweepTransfers", { trigger: { kind: "cron", name: "test" } });
    expect(expectOk(await db.count("transfer_entries", { jobId: id }))).toBe(0);
  });

  it("fails when the store has lost the file of a media item, and exports again once the item is deleted", async () => {
    const source = await boot();
    const admin = await user(source, "admin", ["admin"]);
    const { image } = await seed(source, admin);
    const headers = { "x-user-id": admin };
    const blobs = source.contracts.get(BLOBSTORE);
    const originals = expectOk(await blobs.list("")).filter(({ key }) => key.includes(image));
    expect(originals.length).toBeGreaterThan(0);
    for (const { key } of originals) expectOk(await blobs.remove(key));
    const { id, job } = await exported(source, headers, { media: true });
    expect(job).toMatchObject({
      phase: "failed",
      parts: 0,
      failure: { reason: "media-file-missing", member: "media.jsonl" },
    });
    const report = boundaryCast<{ items: ReportEntry[]; total: number }>(
      await run(source, "readReport", { headers, params: { id } }),
      "json",
    );
    expect(report).toMatchObject({
      total: 1,
      items: [
        {
          area: "media",
          sourceId: image,
          label: "garden.png",
          outcome: "failed",
          failure: { reason: "media-file-missing", message: "file: garden.png is missing in the store" },
        },
      ],
    });
    expectOk(await source.contracts.get(PERSISTENCE).deleteOne("media_items", image));
    expect((await exported(source, headers, { media: true })).job).toMatchObject({
      phase: "finished",
      counts: { media: 0 },
    });
  });

  it("fails when a ref field holds a value that is not an id, names every entry and field with the value and the fix, and leaves no file", async () => {
    const warned: Array<{ message: string; data: unknown }> = [];
    const source = await boot({
      logger: { ...silentLogger, warn: (message: string, data?: unknown) => void warned.push({ message, data }) },
    });
    const admin = await user(source, "admin", ["admin"]);
    const { pages, clara } = await seed(source, admin);
    const db = source.contracts.get(PERSISTENCE);
    expectOk(await db.updateOne("pages", pages.home, { related: "no id" }));
    expectOk(await db.updateOne("pages", pages.contact, { related: "x".repeat(300) }));
    const headers = { "x-user-id": admin };
    const { id, job } = await exported(source, headers, { content: ["pages", "site"], users: true });
    const wrong = (locale: string, value: string) => ({
      field: `locales.${locale}.related`,
      message: `${value} is not an id (a lower-case UUID)`,
    });
    const found = [
      { id: pages.home, fields: [wrong("de", '"no id"'), wrong("en", '"no id"')] },
      { id: pages.contact, fields: [wrong("de", `"${"x".repeat(60)}\u2026"`)] },
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    const text = (fields: Array<{ field: string; message: string }>): string =>
      fields.map(({ field, message }) => `${field}: ${message}`).join("; ");
    const fix = "choose the entry again in each of these fields or empty it, then export again";
    const message = `2 entries hold a value in a ref field that is not an id: ${found.map((entry) => `content/pages.jsonl ${entry.id}: ${text(entry.fields)}`).join("; ")}; ${fix}`;
    expect(job).toMatchObject({
      phase: "failed",
      failure: { reason: "not-a-reference", message, member: "content/pages.jsonl" },
      parts: 0,
      size: 0,
    });
    expect(expectOk(await source.contracts.get(BLOBSTORE).list("")).filter(({ key }) => key.includes(id))).toEqual([]);

    const report = boundaryCast<{ items: ReportEntry[]; total: number }>(
      await run(source, "readReport", { headers, params: { id } }),
      "json",
    );
    expect(report.total).toBe(2);
    for (const { id: sourceId, fields } of found) {
      expect(report.items.find((entry) => entry.sourceId === sourceId)).toMatchObject({
        outcome: "failed",
        failure: { code: "VALIDATION", reason: "not-a-reference", message: text(fields), fields },
      });
    }
    expect(warned.filter((line) => line.message.includes("has no file"))).toEqual([
      {
        message: `transfer/default: the export failed and has no file: ${message}`,
        data: { jobId: id, reason: "not-a-reference", hint: fix },
      },
    ]);

    expectOk(await db.updateOne("pages", pages.contact, { related: null }));
    const one = await exported(source, headers, { content: ["pages"] });
    expect(record(one.job.failure).message).toBe(
      `content/pages.jsonl: the entry ${pages.home} holds a value in a ref field that is not an id: ${text([wrong("de", '"no id"'), wrong("en", '"no id"')])}; ${fix}`,
    );

    expectOk(await db.updateOne("authn_users", clara, { username: "c".repeat(320) }));
    const mixed = await exported(source, headers, { content: ["pages"], users: true });
    expect(mixed.job).toMatchObject({ failure: { reason: "invalid-entry", member: "content/pages.jsonl" } });
    expect(record(mixed.job.failure).message).toMatch(
      /^2 entries would not be read back: content\/pages\.jsonl .* is not an id .*; users\.jsonl .* characters, more than the 200 allowed$/,
    );

    expectOk(await db.updateOne("authn_users", clara, { username: "clara" }));
    expectOk(await db.updateOne("pages", pages.home, { related: pages.team }));
    expect((await exported(source, headers, { content: ["pages", "site"], users: true })).job).toMatchObject({
      phase: "finished",
      counts: { content: { pages: 3, site: 1 } },
    });
  });

  it("names the first 20 entries it could not write in the failure and every one in the report", async () => {
    const source = await boot();
    const admin = await user(source, "admin", ["admin"]);
    const db = source.contracts.get(PERSISTENCE);
    for (let n = 0; n < 25; n++)
      expectOk(
        await db.updateOne("authn_users", await user(source, `user-${n}`, ["editor"]), {
          username: `${n}-${"c".repeat(300)}`,
        }),
      );
    const headers = { "x-user-id": admin };
    const { id, job } = await exported(source, headers, { users: true });
    const message = String(record(job.failure).message);
    expect(message.match(/username: has/g)).toHaveLength(20);
    expect(message).toMatch(/^25 entries would not be read back: .*; and 5 more, which the report names$/);
    expect(await run(source, "readReport", { headers, params: { id } })).toMatchObject({ total: 25 });
  });

  it("carries a draft whose required texts were cleared, in every language it has, and the references to it", async () => {
    const source = await boot();
    const admin = await user(source, "admin", ["admin"]);
    const { pages } = await seed(source, admin);
    await run(source, "seedPageUpdate", {
      params: { id: pages.team },
      body: { title: null },
      payload: { locale: "de" },
    });
    await run(source, "seedPageUpdate", {
      params: { id: pages.home },
      body: { title: null },
      payload: { locale: "de" },
    });
    const headers = { "x-user-id": admin };
    const { id, job } = await exported(source, headers, { content: ["pages"] });
    const file = await download(source, headers, id, Number(job.parts));
    const entries = lines(unzipSync(file), "content/pages.jsonl");
    expect(entries.map((entry) => entry.id).sort()).toEqual(Object.values(pages).sort());
    expect(entries.find((entry) => entry.id === pages.team)?.locales).toEqual({
      de: { title: null, parent: pages.home, related: null },
    });
    expect(entries.find((entry) => entry.id === pages.home)?.locales).toEqual({
      de: { title: null, parent: null, related: pages.team },
      en: { title: "Home", parent: null, related: pages.team },
    });

    const target = await boot();
    const owner = { "x-user-id": await user(target, "owner", ["admin"]) };
    const report = await migrate(target, owner, file);
    expect(report.map((entry) => entry.outcome).sort()).toEqual(["created", "created", "created", "updated"]);
    const page = async (pageId: string, locale = "de") =>
      record(expectOk(await target.contracts.get(CONTENT).get("pages", pageId, { locale })));
    expect(await page(pages.team)).toMatchObject({ title: null, parent: pages.home });
    expect(await page(pages.contact)).toMatchObject({ title: "Kontakt", parent: pages.team });
    expect(await page(pages.home, "en")).toMatchObject({
      title: "Home",
      related: pages.team,
      _translations: { de: true, en: true },
    });
  });

  it("takes no text of the default language for a translation where the read fills empty fields with it", async () => {
    const read = [
      definePipeline({
        name: "listFilledPages",
        steps: [
          ...signedIn,
          "authz.require:pages.manage",
          "content.list:pages?fallback=true",
          "authz.fields:pages?shape=list",
        ],
      }),
    ];
    const source = await boot({
      read,
      exports: EXPORTS.map((route) =>
        route.pipeline === "exportPages" ? { ...route, read: "listFilledPages" } : route,
      ),
    });
    const admin = await user(source, "admin", ["admin"]);
    const { pages } = await seed(source, admin);
    const headers = { "x-user-id": admin };
    const { id, job } = await exported(source, headers, { content: ["pages"] });
    const entries = lines(unzipSync(await download(source, headers, id, Number(job.parts))), "content/pages.jsonl");
    expect(Object.keys(record(entries.find((entry) => entry.id === pages.team)?.locales))).toEqual(["de"]);
    expect(Object.keys(record(entries.find((entry) => entry.id === pages.home)?.locales))).toEqual(["de", "en"]);
  });

  it("carries the origin of a media text through an export and a migration, in its locale only", async () => {
    const source = await boot();
    const admin = await user(source, "admin", ["admin"]);
    const site = await seed(source, admin);
    const origin = { kind: "ai", tool: "Caption helper", model: "vision-small-2" };
    const texts = { alt: "Ein Garten im Licht", textOrigin: { alt: origin } };
    await run(source, "seedMediaTexts", {
      params: { id: site.image },
      body: texts,
      payload: { ...texts, locale: "de" },
    });
    const headers = { "x-user-id": admin };
    const { id, job } = await exported(source, headers, { media: true });
    expect(job).toMatchObject({ phase: "finished", counts: { media: 1 } });
    const file = await download(source, headers, id, Number(job.parts));
    expect(lines(unzipSync(file), "media.jsonl")[0]?.locales).toEqual({
      de: { alt: "Ein Garten im Licht", textOrigin: { alt: origin } },
      en: { alt: "Garden" },
    });

    const target = await boot();
    const owner = { "x-user-id": await user(target, "owner", ["admin"]) };
    const report = await migrate(target, owner, file);
    expect(report.filter((entry) => entry.outcome === "failed")).toEqual([]);
    expect(await run(target, "readFramed", { params: { id: site.image }, payload: { locale: "de" } })).toMatchObject({
      alt: "Ein Garten im Licht",
      textOrigin: { alt: origin, title: null, description: null },
    });
    expect(await run(target, "readFramed", { params: { id: site.image }, payload: { locale: "en" } })).toMatchObject({
      alt: "Garden",
      textOrigin: { alt: null, title: null, description: null },
    });
  });

  it("applies the rights of the read pipelines to the user who started the export, and fails where that user sees an area in part", async () => {
    const source = await boot();
    const admin = await user(source, "admin", ["admin"]);
    const site = await seed(source, admin);
    const editor = { "x-user-id": site.clara, "x-role": "editor" };

    const pages = await exported(source, editor, { content: ["pages"] });
    expect(pages.job).toMatchObject({
      phase: "failed",
      failure: { reason: "withheld-fields", member: "content/pages.jsonl" },
      parts: 0,
    });
    expect(JSON.stringify(pages.job)).not.toContain("related");
    expect((await exported(source, { "x-user-id": admin, "x-role": "admin" }, { content: ["pages"] })).job.phase).toBe(
      "finished",
    );

    const failedEvents: unknown[] = [];
    source.contracts.get(EVENTS).on("transfer.failed", async (_name, data) => {
      failedEvents.push({ ...data });
    });
    const users = await exported(source, editor, { users: true });
    expect(users.job).toMatchObject({
      phase: "failed",
      failure: { reason: "forbidden", member: "users.jsonl" },
      parts: 0,
    });
    expect(failedEvents).toEqual([
      expect.objectContaining({ jobId: users.id, userId: site.clara, kind: "export", reason: "forbidden" }),
    ]);

    const media = await exported(source, editor, { media: true });
    expect(media.job).toMatchObject({
      phase: "failed",
      failure: { reason: "withheld-fields", member: "media.jsonl" },
      parts: 0,
    });
  });

  it("refuses at boot an export whose read answers pages without declaring the most it answers at once", async () => {
    const read = [
      definePipeline({ name: "listThings", steps: [...signedIn, "authz.require:users.manage", "test.page"] }),
    ];
    await expect(
      boot({ read, exports: [{ pipeline: "exportUsers", read: "listThings", area: "users" }] }),
    ).rejects.toThrow(/exportUsers answer pages/);
  });

  it("refuses at boot an export whose read declares its page as a branch of a union or as an extension of an earlier answer", async () => {
    for (const steps of [["test.pageOrNothing"], ["test.thing", "test.pageOnTop"]]) {
      const read = [
        definePipeline({ name: "listThings", steps: [...signedIn, "authz.require:users.manage", ...steps] }),
      ];
      await expect(
        boot({ read, exports: [{ pipeline: "exportUsers", read: "listThings", area: "users" }] }),
        steps.join(),
      ).rejects.toThrow(/exportUsers answer pages/);
    }
  });

  it("warns at boot about an export whose read leaves hidden blocks out, since an import that overwrites with its file removes them", async () => {
    expect((await boot()).warnings.filter((warning) => warning.code === "module-warning")).toEqual(SEED_WARNINGS);
    const read = [
      definePipeline({
        name: "listPublicPages",
        steps: [
          ...signedIn,
          "authz.require:pages.manage",
          "content.list:pages",
          "site.omitHiddenBlocks:pages?field=body",
          "authz.fields:pages?shape=list",
        ],
      }),
    ];
    const exports = EXPORTS.map((route) =>
      route.pipeline === "exportPages" ? { ...route, read: "listPublicPages" } : route,
    );
    const kestrel = await boot({ read, exports });
    expect(kestrel.warnings).toEqual([
      ...SEED_WARNINGS,
      expect.objectContaining({
        code: "module-warning",
        module: "transfer/default",
        check: "export-omits-hidden-blocks",
        pipeline: "exportPages",
      }),
    ]);
    expect(kestrel.describe().warnings).toEqual(kestrel.warnings);
  });

  it.each([
    [
      "at once when the store refuses the read of a file for good",
      Object.assign(new Error("Access Denied"), { name: "AccessDenied" }),
      "access denied",
      (attempts: number) => attempts === 1,
    ],
    [
      "after several attempts when the store cannot answer the read of a file for now",
      Object.assign(new Error("Slow Down"), { name: "SlowDown" }),
      "busy",
      (attempts: number) => attempts > 1,
    ],
  ])("fails an export %s, and the next one succeeds after the fix", async (_when, cause, text, expectedAttempts) => {
    const source = await boot();
    const admin = await user(source, "admin", ["admin"]);
    await seed(source, admin);
    const headers = { "x-user-id": admin };
    const blobs = boundaryCast<FakeBlobstore>(source.contracts.get(BLOBSTORE), "host");
    blobs.failWith(cause);
    const { id, job } = await exported(source, headers, { media: true });
    expect(job).toMatchObject({ phase: "failed", failure: { message: expect.stringContaining(text) as unknown } });
    const row = expectOk(
      await source.contracts.get(PERSISTENCE).findOne<{ id: string; attempts: number }>(JOBS, { id }),
    );
    expect(row?.attempts).toSatisfy(expectedAttempts);
    blobs.recover();
    expect((await exported(source, headers, { media: true })).job).toMatchObject({
      phase: "finished",
      counts: { media: 1 },
    });
  });

  it("starts one export per user when two starts race", async () => {
    const source = await boot();
    const headers = { "x-user-id": await user(source, "admin", ["admin"]) };
    const started = await Promise.all(
      [1, 2].map(() => source.run("startExport", { trigger: http, headers, body: { users: true } })),
    );
    expect(started.map((answer) => answer.status).sort()).toEqual([200, 409]);
  });

  it("lets only the user who started an export download it, and removes a cancelled one at the next sweep", async () => {
    const source = await boot();
    const admin = await user(source, "admin", ["admin"]);
    const other = await user(source, "other", ["admin"]);
    const site = await seed(source, admin);
    const headers = { "x-user-id": admin };
    const { id, job } = await exported(source, headers, { media: true });
    expect(job).toMatchObject({ phase: "finished", counts: { media: 1 } });
    expect((await run(source, "readJob", { headers: { "x-user-id": other }, params: { id } })).phase).toBe("finished");
    const refused = await source.run("exportPart", {
      trigger: http,
      headers: { "x-user-id": other },
      params: { id },
      payload: { part: "0" },
    });
    expect(refused).toMatchObject({ status: 403, details: { reason: "creator" } });
    expect(site.image).toBeTruthy();

    const started = await run(source, "startExport", { headers, body: { content: ["pages"] } });
    const again = await source.run("startExport", { trigger: http, headers, body: { users: true } });
    expect(again).toMatchObject({ status: 409, details: { reason: "export-running" } });
    expect(
      (await run(source, "cancelTransfer", { headers: { "x-user-id": other }, params: { id: String(started.id) } }))
        .phase,
    ).toBe("cancelled");
    expect((await source.run("startExport", { trigger: http, headers, body: { users: true } })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const swept = await run(source, "sweepTransfers", { trigger: { kind: "cron", name: "test" } });
    expect(swept.removed).toBe(1);
    expect((await source.run("readJob", { trigger: http, headers, params: { id: String(started.id) } })).status).toBe(
      404,
    );
    provesObjectBinding("transfer/default", "exportPart");
  });

  it("refuses an export of nothing, of a collection no export pipeline reads and of a locale the site does not have", async () => {
    const source = await boot();
    const headers = { "x-user-id": await user(source, "admin", ["admin"]) };
    for (const body of [{}, { content: ["news"] }, { content: ["pages"], locales: ["fr"] }, { media: "yes" }]) {
      expect((await source.run("startExport", { trigger: http, headers, body })).status).toBe(400);
    }
  });

  it("leaves no dead event behind when a cancelled export is swept before its chunk is read", async () => {
    const source = await boot({ delayMs: { exportUsers: 3_600_000 } });
    const headers = { "x-user-id": await user(source, "admin", ["admin"]) };
    const id = String((await run(source, "startExport", { headers, body: { users: true } })).id);
    const db = source.contracts.get(PERSISTENCE);
    const delivered = async () => expectOk(await db.findOne("events_queue", { pipeline: "exportUsers" }));
    await expect.poll(delivered).toMatchObject({ state: "pending", attempts: 0 });
    await run(source, "cancelTransfer", { headers, params: { id } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await run(source, "sweepTransfers", { trigger: { kind: "cron", name: "test" } })).toMatchObject({
      removed: 1,
    });
    expectOk(await db.updateMany("events_queue", { pipeline: "exportUsers" }, { availableAt: 0 }));
    await expect.poll(async () => (await delivered())?.state).not.toMatch(/pending|running/);
    expect(await delivered()).toMatchObject({ state: "done", attempts: 0, error: null });
  });

  it("refuses a chunk run that its own export did not raise", async () => {
    const source = await boot();
    const headers = { "x-user-id": await user(source, "admin", ["admin"]) };
    const id = String((await run(source, "startExport", { headers, body: { users: true } })).id);
    const event = { kind: "event" as const, name: "transfer.exportUsers.scheduled" };
    expect(
      (await source.run("exportUsers", { trigger: http, payload: { jobId: id, nonce: "x", generation: 1 } })).status,
    ).toBe(403);
    expect(
      (await source.run("exportUsers", { trigger: event, payload: { jobId: id, nonce: "forged", generation: 1 } }))
        .status,
    ).toBe(403);
    expect(
      (await source.run("exportUsers", { trigger: event, payload: { id: "an envelope", identity: null } })).status,
    ).toBe(403);
    expect(
      (
        await source.run("exportUsers", {
          trigger: { kind: "event" as const, name: "transfer.exportMedia.scheduled" },
          payload: { jobId: id, nonce: "x", generation: 1 },
        })
      ).status,
    ).toBe(403);
  });
});
