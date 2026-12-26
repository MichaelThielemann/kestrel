import { createHash } from "node:crypto";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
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
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";
import type { ReportEntry } from "./control.ts";
import { deriveTransferPipelines, moduleOfSteps, type ExportRoute, type TransferRoute } from "./derive.ts";
import module from "./module.ts";

const blobstore = defineModule({ name: "blobstore/test", provides: [BLOBSTORE], requires: [], configSchema: z.object({}).strict(), setup: async () => createFakeBlobstore() });

const signIn = defineModule({
  name: "test/signin",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => ({}),
  steps: () => ({ as: async (ctx: Context) => ok({ ...ctx, identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: ["admin"] } } }) }),
  describe: () => ({ as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] } }),
});

const PAGES = { kind: "multi", fields: { title: { type: "text", required: true, localized: true }, teaser: { type: "text", localized: true }, body: { type: "json", localized: true }, code: { type: "text" } } };
const BODY = { type: "array", items: { type: "object", properties: { text: { type: ["string", "null"] } } } };

const SIGNED = ["authn.requireUser", "authz.requireRole"];
const SAVE: PipelineDefinition[] = ["create", "update"].map((write) => definePipeline({ name: `${write}Page`, steps: [...SIGNED, "authz.require:pages.write", "validate.check:pages.body", { atomic: [`content.${write}:pages`] }] }));
const LIST = definePipeline({ name: "listAllPages", steps: [...SIGNED, "authz.require:pages.manage", "content.list:pages"] });
const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
];
const EXPORTS: ExportRoute[] = [{ pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages" }];
const TOOLS: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  ...["startExport", "exportPart", "createUpload", "uploadPart", "stage", "check", "confirm", "job", "report"].map((step) => definePipeline({ name: `t.${step}`, steps: ["test.as", `transfer.${step}`] })),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

const booted: Kestrel[] = [];
afterEach(async () => {
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

const http = { kind: "http" as const, name: "test" };
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

interface Target {
  kestrel: Kestrel;
  call: (pipeline: string, input?: Record<string, unknown>) => Promise<unknown>;
  until: (id: string, phase: string) => Promise<void>;
}

async function boot(): Promise<Target> {
  const derived = deriveTransferPipelines([...SAVE, LIST], ROUTES, { moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }, { name: "validate/jsonschema", steps: ["validate.check"] }]) }, EXPORTS);
  const modules = {
    "@michaelthielemann/kestrel-persistence-sqlite": { module: persistenceModule, config: { file: ":memory:" } },
    "./blobstore.ts": { module: blobstore, config: {} },
    "@michaelthielemann/kestrel-content-default": { module: contentModule, config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES } } },
    "@michaelthielemann/kestrel-validate-jsonschema": { module: validateModule, config: { schemas: { "pages.body": BODY } } },
    "@michaelthielemann/kestrel-authz-roles": { module: authzModule, config: { roles: { admin: ["*"] } } },
    "@michaelthielemann/kestrel-authn-multi": { module: authnModule, config: {} },
    "./signIn.ts": { module: signIn, config: {} },
    "@michaelthielemann/kestrel-events-inmemory": { module: eventsInmemory, config: {} },
    "@michaelthielemann/kestrel-events-direct": { module: eventsDirect, config: {} },
    "@michaelthielemann/kestrel-transfer-default": { module, config: { routes: ROUTES, exports: EXPORTS, stuckAfterSeconds: 60 } },
  };
  const kestrel = await bootKestrel({
    config: { modules: Object.entries(modules).map(([use, { config }]) => ({ use, config })), triggers: derived.triggers, http: null },
    modules: Object.fromEntries(Object.entries(modules).map(([use, entry]) => [use, entry.module])),
    pipelines: [...SAVE, LIST, ...derived.pipelines, ...TOOLS],
    logger: silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  const seeded = await kestrel.run("seedUser", { trigger: http, body: { username: "admin", password: "a long enough password", roles: ["admin"] } });
  const headers = { "x-user-id": String(record(seeded.result).id) };
  const call = async (pipeline: string, input: Record<string, unknown> = {}): Promise<unknown> => {
    const done = await kestrel.run(pipeline, { trigger: http, headers, ...input });
    expect(done.status, `${pipeline}: ${JSON.stringify(done.result ?? done.error)}`).toBe(200);
    return done.result;
  };
  const until = async (id: string, phase: string): Promise<void> => {
    for (let round = 0; round < 400; round++) {
      await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (record(await call("t.job", { params: { id } })).phase === phase) return;
    }
    throw new Error(`the job never reached ${phase}`);
  };
  return { kestrel, call, until };
}

async function exported({ call, until }: Target): Promise<Uint8Array> {
  const params = { id: String(record(await call("t.startExport", { body: { content: ["pages"] } })).id) };
  await until(params.id, "finished");
  return boundaryCast<{ data: Uint8Array }>(await call("t.exportPart", { params, payload: { part: "0" } }), "host").data;
}

async function imported({ call, until }: Target, file: Uint8Array): Promise<ReportEntry[]> {
  const params = { id: String(record(await call("t.createUpload", { body: { size: file.length, sha256: sha(file) } })).id) };
  await call("t.uploadPart", { params, payload: { part: "0" }, files: [{ field: "file", filename: "site.zip", contentType: "application/zip", data: file }] });
  await call("t.stage", { params });
  await call("t.check", { params, body: { mode: "migration" } });
  await until(params.id, "checked");
  await call("t.confirm", { params, body: { conflictMode: "overwrite" } });
  await until(params.id, "finished");
  return boundaryCast<ReportEntry[]>(record(await call("t.report", { params, query: { limit: "50" } })).items, "json");
}

const textsOf = (file: Uint8Array): Array<{ id: string; locales: Record<string, Record<string, unknown>> }> =>
  strFromU8(unzipSync(file)["content/pages.jsonl"] ?? new Uint8Array()).split("\n").filter((line) => line !== "").map((line) => boundaryCast(JSON.parse(line), "json"));

function asReleased(file: Uint8Array, kestrelVersion: string, change: (locales: Record<string, Record<string, unknown>>) => void): Uint8Array {
  const { "manifest.json": manifest = new Uint8Array() } = unzipSync(file);
  const entries = textsOf(file);
  for (const { locales } of entries) change(locales);
  const pages = strToU8(entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  const changed = { ...record(JSON.parse(strFromU8(manifest))), kestrelVersion, members: { "content/pages.jsonl": { sha256: sha(pages), bytes: pages.length } } };
  return zipSync({ "manifest.json": strToU8(JSON.stringify(changed)), "content/pages.jsonl": pages }, { level: 0 });
}

const EMPTIED = "Emptied";
const NEVER_ENTERED = "Never entered";

async function seed({ kestrel }: Target): Promise<void> {
  const content = kestrel.contracts.get(CONTENT);
  for (const [title, teaser] of [[EMPTIED, ""], [NEVER_ENTERED, undefined]] as const) {
    const { id } = expectOk(await content.create("pages", { title, teaser: "Ab 5", body: [{ text: "Hallo" }], code: "" }, { locale: "de" }));
    expectOk(await content.update("pages", id, { title, body: [{ text: "" }], ...(teaser === undefined ? {} : { teaser }) }, { locale: "en" }));
  }
}

async function shown({ kestrel }: Target): Promise<Record<string, unknown>> {
  const { items } = expectOk(await kestrel.contracts.get(CONTENT).list("pages", {}, { locale: "en", fallback: true }));
  return Object.fromEntries(items.map(({ title, teaser, body, code, _locales }) => [String(title), { teaser, body, code, _locales }]));
}

const SHOWN = {
  [EMPTIED]: { teaser: "", body: [{ text: null }], code: null, _locales: { title: "en", teaser: "en", body: "en" } },
  [NEVER_ENTERED]: { teaser: "Ab 5", body: [{ text: null }], code: null, _locales: { title: "en", teaser: "de", body: "en" } },
};

describe("transfer/default with an emptied text and one that was never entered in a further language", () => {
  it("keeps them apart through an export and an import, so a page shows the same afterwards", async () => {
    const source = await boot();
    await seed(source);
    expect(await shown(source)).toEqual(SHOWN);
    const file = await exported(source);
    expect(textsOf(file).map(({ locales }) => [locales.en?.title, locales.en?.teaser])).toEqual(expect.arrayContaining([[EMPTIED, ""], [NEVER_ENTERED, null]]));

    const target = await boot();
    expect((await imported(target, file)).map(({ failure }) => failure)).not.toContainEqual(expect.anything());
    expect(await shown(target)).toEqual(SHOWN);
    expect((await imported(target, await exported(source))).map(({ check }) => check)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged"]);
  });

  it("does so with a file of 6.1.0, which has the empty text where 7.0 stores null", async () => {
    const source = await boot();
    await seed(source);
    const file = asReleased(await exported(source), "6.1.0", ({ de = {}, en = {} }) => {
      for (const texts of [de, en]) Object.assign(texts, { code: "", ...(texts === en ? { body: [{ text: "" }] } : {}) });
    });
    const target = await boot();
    expect((await imported(target, file)).map(({ failure }) => failure)).not.toContainEqual(expect.anything());
    expect(await shown(target)).toEqual(SHOWN);
  });
});
