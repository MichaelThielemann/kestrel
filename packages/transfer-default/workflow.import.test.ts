import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import workflowModule from "@michaelthielemann/kestrel-workflow-default";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "./derive.ts";
import type { ReportEntry } from "./control.ts";
import module from "./module.ts";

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
      ok({ ...ctx, identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: ["admin"] } } }),
  }),
  describe: () => ({ as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] } }),
});

const PAGES = {
  kind: "multi" as const,
  fields: {
    title: { type: "text" as const, required: true, localized: true },
    status: { type: "enum" as const, options: ["draft", "published"], localized: true },
  },
};

const SIGNED = ["authn.requireUser", "authz.requireRole", "authz.require:pages.write"];

const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "createPage",
    steps: [...SIGNED, { atomic: ["workflow.guard:pages", "content.create:pages"] }],
  }),
  definePipeline({
    name: "updatePage",
    steps: [...SIGNED, { atomic: ["workflow.guard:pages", "content.update:pages"] }],
  }),
];

const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
];

const TRANSFER: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  definePipeline({ name: "createUpload", steps: ["test.as", "transfer.createUpload"] }),
  definePipeline({ name: "uploadPart", steps: ["test.as", "transfer.uploadPart"] }),
  definePipeline({ name: "stage", steps: ["test.as", "transfer.stage"] }),
  definePipeline({ name: "checkTransfer", steps: ["test.as", "transfer.check"] }),
  definePipeline({ name: "confirmTransfer", steps: ["test.as", "transfer.confirm"] }),
  definePipeline({ name: "readJob", steps: ["test.as", "transfer.job"] }),
  definePipeline({ name: "readReport", steps: ["test.as", "transfer.report"] }),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

const LOOKUP = { moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]) };

const booted: Kestrel[] = [];

afterEach(async () => {
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot(): Promise<Kestrel> {
  const derived = deriveTransferPipelines(SAVE, ROUTES, LOOKUP);
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES } },
        },
        {
          use: "@michaelthielemann/kestrel-authz-roles",
          config: { roles: { publisher: ["pages.*"], editor: ["pages.write"] } },
        },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./signIn.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: "@michaelthielemann/kestrel-events-direct", config: {} },
        { use: "@michaelthielemann/kestrel-workflow-default", config: { collections: { pages: "default" } } },
        { use: "@michaelthielemann/kestrel-transfer-default", config: { routes: ROUTES, stuckAfterSeconds: 60 } },
      ],
      triggers: derived.triggers,
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-content-default": contentModule,
      "@michaelthielemann/kestrel-authz-roles": authzModule,
      "@michaelthielemann/kestrel-authn-multi": authnModule,
      "./signIn.ts": signIn,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-direct": eventsDirect,
      "@michaelthielemann/kestrel-workflow-default": workflowModule,
      "@michaelthielemann/kestrel-transfer-default": module,
    },
    pipelines: [...SAVE, ...derived.pipelines, ...TRANSFER],
    logger: silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

const NEWS = "1a1a1a1a-0000-4000-8000-00000000001a";
const TEAM = "1b1b1b1b-0000-4000-8000-00000000001b";

function transferFile(): Uint8Array {
  const pages = [
    {
      id: NEWS,
      locales: { de: { title: "Neuigkeiten", status: "published" }, en: { title: "News", status: "draft" } },
    },
    { id: TEAM, locales: { de: { title: "Team", status: "draft" } } },
  ];
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: {
      content: {
        pages: { kind: "multi", locales: ["de", "en"], fields: { title: "text", status: "enum" }, count: pages.length },
      },
      users: { count: 0 },
    },
  };
  return new TextEncoder().encode(JSON.stringify({ manifest, content: { pages }, media: [], users: [] }));
}

async function seed(kestrel: Kestrel, username: string, role: string): Promise<string> {
  const seeded = await kestrel.run("seedUser", {
    trigger: { kind: "event", name: "seed" },
    body: { username, password: "a long enough password", roles: [role] },
  });
  expect(seeded.status).toBe(200);
  return String(record(seeded.result).id);
}

async function until(kestrel: Kestrel, as: Record<string, string>, id: string, phase: string): Promise<void> {
  for (let round = 0; round < 400; round++) {
    await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (record((await kestrel.run("readJob", { trigger: http, headers: as, params: { id } })).result).phase === phase)
      return;
  }
  throw new Error(`the job never reached ${phase}`);
}

async function migrate(kestrel: Kestrel, user: string): Promise<ReportEntry[]> {
  const as = { "x-user-id": user };
  const file = transferFile();
  const created = await kestrel.run("createUpload", {
    trigger: http,
    headers: as,
    body: { size: file.length, sha256: createHash("sha256").update(file).digest("hex") },
  });
  const id = String(record(created.result).id);
  expect(
    (
      await kestrel.run("uploadPart", {
        trigger: http,
        headers: as,
        params: { id },
        payload: { part: "0" },
        files: [{ field: "file", filename: "site.json", contentType: "application/json", data: file }],
      })
    ).status,
  ).toBe(200);
  expect((await kestrel.run("stage", { trigger: http, headers: as, params: { id } })).status).toBe(200);
  expect(
    (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "migration" } }))
      .status,
  ).toBe(200);
  await until(kestrel, as, id, "checked");
  expect((await kestrel.run("confirmTransfer", { trigger: http, headers: as, params: { id }, body: {} })).status).toBe(
    200,
  );
  await until(kestrel, as, id, "finished");
  const read = await kestrel.run("readReport", { trigger: http, headers: as, params: { id }, query: { limit: "500" } });
  return boundaryCast<{ items: ReportEntry[] }>(read.result, "json").items;
}

async function statusOf(kestrel: Kestrel, id: string, locale: string): Promise<unknown> {
  const doc = await kestrel.contracts.get(CONTENT).get("pages", id, { locale });
  if (!doc.ok) throw new Error(doc.error.message);
  return doc.value === null ? null : record(doc.value).status;
}

describe("transfer/default migrating a workflow collection", () => {
  it("keeps the file's states for a job creator who holds the permission of a transition into them", async () => {
    const kestrel = await boot();
    const entries = await migrate(kestrel, await seed(kestrel, "pat", "publisher"));
    expect(entries.map((entry) => entry.outcome)).toEqual(["created", "updated", "created"]);
    expect(entries.flatMap((entry) => entry.notes)).toEqual([]);
    expect(await statusOf(kestrel, NEWS, "de")).toBe("published");
  });

  it("starts a state the job creator may not set in the initial state and names document, locale and state in the report", async () => {
    const kestrel = await boot();
    const entries = await migrate(kestrel, await seed(kestrel, "eve", "editor"));
    expect(entries.map((entry) => entry.outcome)).toEqual(["created", "updated", "created"]);
    const news = entries.find((entry) => entry.sourceId === NEWS && entry.locale === "de");
    expect(news?.notes).toEqual([
      { reason: "state-not-kept", document: NEWS, locale: "de", field: "status", value: "published", written: "draft" },
    ]);
    expect(entries.filter((entry) => entry !== news).flatMap((entry) => entry.notes)).toEqual([]);
    expect(await statusOf(kestrel, NEWS, "de")).toBe("draft");
  });
});
