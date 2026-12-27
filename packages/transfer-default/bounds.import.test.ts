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
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";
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
    title: { type: "text" as const, required: true },
    score: { type: "number" as const },
    gallery: { type: "json" as const },
    meta: { type: "json" as const },
  },
};

const SCHEMAS = {
  "pages.title": { type: ["string", "null"], maxLength: 8 },
  "pages.score": { type: ["number", "null"], minimum: 1, maximum: 10, "x-kestrel-decimals": 1 },
  "pages.gallery": {
    type: ["array", "null"],
    items: { type: "string" },
    maxItems: 2,
    if: { minItems: 1 },
    then: { minItems: 2 },
  },
  "pages.meta": {
    type: ["object", "null"],
    patternProperties: { "^x-": { type: "string", maxLength: 8 } },
    if: { required: ["title"] },
    then: { properties: { title: { type: "string" } } },
  },
};

const SIGNED = ["authn.requireUser", "authz.requireRole", "authz.require:pages.write"];
const CHECKS = [
  "validate.check:pages.title",
  "validate.check:pages.score",
  "validate.check:pages.gallery",
  "validate.check:pages.meta",
];

const SAVE: PipelineDefinition[] = [
  definePipeline({ name: "createPage", steps: [...SIGNED, ...CHECKS, { atomic: ["content.create:pages"] }] }),
  definePipeline({ name: "updatePage", steps: [...SIGNED, ...CHECKS, { atomic: ["content.update:pages"] }] }),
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

const LOOKUP = {
  moduleOf: moduleOfSteps([
    { name: "authz/roles", steps: ["authz.requireRole", "authz.require"] },
    { name: "validate/jsonschema", steps: ["validate.check"] },
  ]),
};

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
          config: { locales: ["de"], defaultLocale: "de", types: { pages: PAGES } },
        },
        { use: "@michaelthielemann/kestrel-validate-jsonschema", config: { schemas: SCHEMAS } },
        { use: "@michaelthielemann/kestrel-authz-roles", config: { roles: { admin: ["*"] } } },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./signIn.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: "@michaelthielemann/kestrel-events-direct", config: {} },
        { use: "@michaelthielemann/kestrel-transfer-default", config: { routes: ROUTES, stuckAfterSeconds: 60 } },
      ],
      triggers: derived.triggers,
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-content-default": contentModule,
      "@michaelthielemann/kestrel-validate-jsonschema": validateModule,
      "@michaelthielemann/kestrel-authz-roles": authzModule,
      "@michaelthielemann/kestrel-authn-multi": authnModule,
      "./signIn.ts": signIn,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-direct": eventsDirect,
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

const FINE = "1a1a1a1a-0000-4000-8000-00000000001a";
const LONG_TITLE = "1b1b1b1b-0000-4000-8000-00000000001b";
const HIGH_SCORE = "1c1c1c1c-0000-4000-8000-00000000001c";
const LONG_GALLERY = "1d1d1d1d-0000-4000-8000-00000000001d";
const SHORT_GALLERY = "1e1e1e1e-0000-4000-8000-00000000001e";
const FINE_SCORE = "1f1f1f1f-0000-4000-8000-00000000001f";
const LONG_PATHS = "2a2a2a2a-0000-4000-8000-00000000002a";

function transferFile(): Uint8Array {
  const pages = [
    { id: FINE, data: { title: "Fine", score: 5, gallery: ["a", "b"], meta: { "x-code": "a" } } },
    { id: LONG_TITLE, data: { title: "A title past the limit", score: 5, gallery: [] } },
    { id: HIGH_SCORE, data: { title: "High", score: 99, gallery: [] } },
    { id: LONG_GALLERY, data: { title: "Gallery", score: 5, gallery: ["a", "b", "c"] } },
    { id: SHORT_GALLERY, data: { title: "Short", score: 5, gallery: ["a"] } },
    { id: FINE_SCORE, data: { title: "Exact", score: 5.25, gallery: [] } },
    {
      id: LONG_PATHS,
      data: {
        title: "Deep",
        score: 5,
        gallery: [],
        meta: { ["k".repeat(17_000)]: Array.from({ length: 500 }, () => "x") },
      },
    },
  ].map(({ id, data }) => ({ id, locales: { de: data } }));
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: {
      content: {
        pages: {
          kind: "multi",
          locales: ["de"],
          fields: { title: "text", score: "number", gallery: "json", meta: "json" },
          count: pages.length,
        },
      },
      users: { count: 0 },
    },
  };
  return new TextEncoder().encode(JSON.stringify({ manifest, content: { pages }, media: [], users: [] }));
}

async function seed(kestrel: Kestrel): Promise<string> {
  const seeded = await kestrel.run("seedUser", {
    trigger: { kind: "event", name: "seed" },
    body: { username: "pat", password: "a long enough password", roles: ["admin"] },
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

async function report(kestrel: Kestrel, as: Record<string, string>, id: string): Promise<ReportEntry[]> {
  const read = await kestrel.run("readReport", { trigger: http, headers: as, params: { id }, query: { limit: "500" } });
  return boundaryCast<{ items: ReportEntry[] }>(read.result, "json").items;
}

async function stage(kestrel: Kestrel, as: Record<string, string>): Promise<string> {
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
  return id;
}

describe("transfer/default importing content outside a configured field bound", () => {
  it("marks each entry outside a bound invalid in the check pass and names the field", async () => {
    const kestrel = await boot();
    const as = { "x-user-id": await seed(kestrel) };
    const id = await stage(kestrel, as);
    expect(
      (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "migration" } }))
        .status,
    ).toBe(200);
    await until(kestrel, as, id, "checked");
    const entries = await report(kestrel, as, id);
    const verdicts = new Map(entries.map((entry) => [entry.sourceId, entry]));
    expect(verdicts.get(FINE)?.check).not.toBe("invalid");
    for (const [source, field] of [
      [LONG_TITLE, "pages.title"],
      [HIGH_SCORE, "pages.score"],
      [LONG_GALLERY, "pages.gallery"],
      [SHORT_GALLERY, "pages.gallery"],
      [FINE_SCORE, "pages.score"],
      [LONG_PATHS, "pages.meta"],
    ] as const) {
      const entry = verdicts.get(source);
      expect(entry?.check).toBe("invalid");
      expect(JSON.stringify(entry?.failure ?? entry?.reason)).toContain(field);
    }
  });

  it("refuses an entry whose paths are too long to be read before anything builds them", async () => {
    const kestrel = await boot();
    const as = { "x-user-id": await seed(kestrel) };
    const id = await stage(kestrel, as);
    expect(
      (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "migration" } }))
        .status,
    ).toBe(200);
    await until(kestrel, as, id, "checked");
    const entry = (await report(kestrel, as, id)).find(({ sourceId }) => sourceId === LONG_PATHS);
    expect(JSON.stringify(entry?.failure ?? entry?.reason)).toContain("characters long together");
  });

  it("writes only the entries within the bounds and names the field of each one it refused", async () => {
    const kestrel = await boot();
    const as = { "x-user-id": await seed(kestrel) };
    const id = await stage(kestrel, as);
    expect(
      (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "migration" } }))
        .status,
    ).toBe(200);
    await until(kestrel, as, id, "checked");
    expect(
      (await kestrel.run("confirmTransfer", { trigger: http, headers: as, params: { id }, body: {} })).status,
    ).toBe(200);
    await until(kestrel, as, id, "finished");
    const entries = await report(kestrel, as, id);
    const byId = new Map(entries.map((entry) => [entry.sourceId, entry]));
    expect(byId.get(FINE)?.outcome).toBe("created");
    for (const source of [LONG_TITLE, HIGH_SCORE, LONG_GALLERY, SHORT_GALLERY, FINE_SCORE, LONG_PATHS])
      expect(byId.get(source)?.outcome).not.toBe("created");
    const stored = await kestrel.contracts.get(CONTENT).list("pages", {});
    if (!stored.ok) throw new Error(stored.error.message);
    expect(stored.value.items.map((page) => record(page).id)).toEqual([FINE]);
    expect(stored.value.items.map((page) => record(page).meta)).toEqual([{ "x-code": "a" }]);
  });
});
