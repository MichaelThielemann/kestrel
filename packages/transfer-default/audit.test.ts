import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import auditModule from "@michaelthielemann/kestrel-audit-persistence";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import { deriveTransferPipelines, type ExportRoute } from "./derive.ts";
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

const ADMIN = "5b0e2f1c-7a3d-4e6b-9c8a-1d2e3f4a5b6c";
const PAGES = { kind: "multi" as const, fields: { title: { type: "text" as const, required: true } } };
const READ: PipelineDefinition[] = [definePipeline({ name: "listAllPages", steps: ["content.list:pages"] })];
const EXPORTS: ExportRoute[] = [
  { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages" },
];
const TOOLS: PipelineDefinition[] = [
  definePipeline({ name: "startExport", steps: ["test.as", "transfer.startExport"] }),
  definePipeline({ name: "job", steps: ["test.as", "transfer.job"] }),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
  definePipeline({ name: "auditTransfer", steps: ["audit.recordModuleEvent:userId"] }),
  definePipeline({ name: "listAudit", steps: ["audit.list"] }),
  definePipeline({ name: "deliveryStatus", steps: ["events.readDeliveryStatus"] }),
];

const booted: Kestrel[] = [];

afterEach(async () => {
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot(): Promise<Kestrel> {
  const derived = deriveTransferPipelines(READ, [], {}, EXPORTS);
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { locales: ["en"], defaultLocale: "en", types: { pages: PAGES } },
        },
        { use: "./signIn.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        {
          use: "@michaelthielemann/kestrel-events-queue",
          config: { pollMs: 5, relayMs: 0, backoffSeconds: [0], maxAttempts: 2 },
        },
        { use: "@michaelthielemann/kestrel-audit-persistence", config: { securityEvents: false } },
        { use: "@michaelthielemann/kestrel-transfer-default", config: { exports: EXPORTS } },
      ],
      triggers: [...derived.triggers, { event: "transfer.finished", pipeline: "auditTransfer" }],
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-content-default": contentModule,
      "./signIn.ts": signIn,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-queue": eventsQueue,
      "@michaelthielemann/kestrel-audit-persistence": auditModule,
      "@michaelthielemann/kestrel-transfer-default": module,
    },
    pipelines: [...READ, ...derived.pipelines, ...TOOLS],
    logger: silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const headers = { "x-user-id": ADMIN };
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

async function call(
  kestrel: Kestrel,
  pipeline: string,
  input: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const done = await kestrel.run(pipeline, { trigger: http, headers, ...input });
  if (done.status !== 200) throw new Error(`${pipeline} answered ${done.status}: ${done.error ?? ""}`);
  return record(done.result);
}

interface Entry {
  eventId: string | null;
  event: string;
  identityId: string | null;
  params: Record<string, string>;
}

async function auditEntries(kestrel: Kestrel): Promise<{ entries: Entry[]; dead: number }> {
  for (let round = 0; round < 400; round++) {
    await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const entries = boundaryCast<{ items: Entry[] }>(
      await call(kestrel, "listAudit", { payload: { event: "transfer.finished" } }),
      "json",
    ).items;
    const dead = Number((await call(kestrel, "deliveryStatus")).dead);
    if (entries.length > 0 || dead > 0) return { entries, dead };
  }
  throw new Error("transfer.finished was neither recorded nor given up");
}

describe("transfer/default with audit/persistence behind events/queue", () => {
  it("records a finished export as the queue delivers transfer.finished, once, with who ran it and its counts", async () => {
    const kestrel = await boot();
    const id = String(
      (await call(kestrel, "startExport", { body: { content: ["pages"] }, payload: { content: ["pages"] } })).id,
    );
    const { entries, dead } = await auditEntries(kestrel);
    expect(dead).toBe(0);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({
      event: "transfer.finished",
      identityId: ADMIN,
      params: { jobId: id, kind: "export" },
    });
    expect(entry?.eventId).toEqual(expect.any(String));
    expect(Object.keys(entry?.params ?? {}).sort()).toEqual(["counts", "failed", "jobId", "kind"]);
    const job = await call(kestrel, "job", { params: { id } });
    expect(job.phase).toBe("finished");
    expect(JSON.parse(entry?.params.counts ?? "null")).toEqual(job.counts);
  });
});
