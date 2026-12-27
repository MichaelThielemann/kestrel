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
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";
import type { ReportEntry } from "./control.ts";
import { deriveTransferPipelines, moduleOfSteps, type ExportRoute, type TransferRoute } from "./derive.ts";
import module from "./module.ts";

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => createFakeBlobstore(),
});

const signIn = defineModule({
  name: "test/signin",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => ({}),
  steps: () => ({
    as: async (ctx: Context) =>
      ok({ ...ctx, identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: ["admin"] } } }),
  }),
  describe: () => ({ as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] } }),
});

const PAGES = {
  kind: "multi",
  fields: {
    title: { type: "text", required: true, localized: true },
    teaser: { type: "text", localized: true },
    body: { type: "json", localized: true },
    code: { type: "text" },
  },
};
const SETTINGS = {
  kind: "single",
  fields: { claim: { type: "text", localized: true }, phone: { type: "text" }, note: { type: "text" } },
};
const BODY = { type: "array", items: { type: "object", properties: { text: { type: ["string", "null"] } } } };

const SIGNED = ["authn.requireUser", "authz.requireRole"];
const SAVE: PipelineDefinition[] = ["create", "update"].map((write) =>
  definePipeline({
    name: `${write}Page`,
    steps: [
      ...SIGNED,
      "authz.require:pages.write",
      "validate.check:pages.body",
      { atomic: [`content.${write}:pages`] },
    ],
  }),
);
const SAVE_SETTINGS = definePipeline({
  name: "setSettings",
  steps: [...SIGNED, "authz.require:pages.write", { atomic: ["content.set:settings"] }],
});
const GET_SETTINGS = definePipeline({
  name: "getAllSettings",
  steps: [...SIGNED, "authz.require:pages.manage", "content.get:settings"],
});
const LIST = definePipeline({
  name: "listAllPages",
  steps: [...SIGNED, "authz.require:pages.manage", "content.list:pages"],
});
const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
  { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
];
const EXPORTS: ExportRoute[] = [
  { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages" },
  { pipeline: "exportSettings", read: "getAllSettings", area: "content", collection: "settings" },
];
const TOOLS: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  ...["startExport", "exportPart", "createUpload", "uploadPart", "stage", "check", "confirm", "job", "report"].map(
    (step) => definePipeline({ name: `t.${step}`, steps: ["test.as", `transfer.${step}`] }),
  ),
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
  const derived = deriveTransferPipelines(
    [...SAVE, SAVE_SETTINGS, LIST, GET_SETTINGS],
    ROUTES,
    {
      moduleOf: moduleOfSteps([
        { name: "authz/roles", steps: ["authz.requireRole", "authz.require"] },
        { name: "validate/jsonschema", steps: ["validate.check"] },
      ]),
    },
    EXPORTS,
  );
  const modules = {
    "@michaelthielemann/kestrel-persistence-sqlite": { module: persistenceModule, config: { file: ":memory:" } },
    "./blobstore.ts": { module: blobstore, config: {} },
    "@michaelthielemann/kestrel-content-default": {
      module: contentModule,
      config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES, settings: SETTINGS } },
    },
    "@michaelthielemann/kestrel-validate-jsonschema": {
      module: validateModule,
      config: { schemas: { "pages.body": BODY } },
    },
    "@michaelthielemann/kestrel-authz-roles": { module: authzModule, config: { roles: { admin: ["*"] } } },
    "@michaelthielemann/kestrel-authn-multi": { module: authnModule, config: {} },
    "./signIn.ts": { module: signIn, config: {} },
    "@michaelthielemann/kestrel-events-inmemory": { module: eventsInmemory, config: {} },
    "@michaelthielemann/kestrel-events-direct": { module: eventsDirect, config: {} },
    "@michaelthielemann/kestrel-transfer-default": {
      module,
      config: { routes: ROUTES, exports: EXPORTS, stuckAfterSeconds: 60 },
    },
  };
  const kestrel = await bootKestrel({
    config: {
      modules: Object.entries(modules).map(([use, { config }]) => ({ use, config })),
      triggers: derived.triggers,
      http: null,
    },
    modules: Object.fromEntries(Object.entries(modules).map(([use, entry]) => [use, entry.module])),
    pipelines: [...SAVE, SAVE_SETTINGS, LIST, GET_SETTINGS, ...derived.pipelines, ...TOOLS],
    logger: silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  const seeded = await kestrel.run("seedUser", {
    trigger: { kind: "event", name: "seed" },
    body: { username: "admin", password: "a long enough password", roles: ["admin"] },
  });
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

async function exported({ call, until }: Target, collections: string[] = ["pages"]): Promise<Uint8Array> {
  const params = { id: String(record(await call("t.startExport", { body: { content: collections } })).id) };
  await until(params.id, "finished");
  return boundaryCast<{ data: Uint8Array }>(await call("t.exportPart", { params, payload: { part: "0" } }), "host")
    .data;
}

async function imported({ call, until }: Target, file: Uint8Array): Promise<ReportEntry[]> {
  const params = {
    id: String(record(await call("t.createUpload", { body: { size: file.length, sha256: sha(file) } })).id),
  };
  await call("t.uploadPart", {
    params,
    payload: { part: "0" },
    files: [{ field: "file", filename: "site.zip", contentType: "application/zip", data: file }],
  });
  await call("t.stage", { params });
  await call("t.check", { params, body: { mode: "migration" } });
  await until(params.id, "checked");
  await call("t.confirm", { params, body: { conflictMode: "overwrite" } });
  await until(params.id, "finished");
  return boundaryCast<ReportEntry[]>(record(await call("t.report", { params, query: { limit: "50" } })).items, "json");
}

const textsOf = (file: Uint8Array): Array<{ id: string; locales: Record<string, Record<string, unknown>> }> =>
  strFromU8(unzipSync(file)["content/pages.jsonl"] ?? new Uint8Array())
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => boundaryCast(JSON.parse(line), "json"));

function asReleased(
  file: Uint8Array,
  kestrelVersion: string,
  change: (locales: Record<string, Record<string, unknown>>) => void,
): Uint8Array {
  const { "manifest.json": manifest = new Uint8Array() } = unzipSync(file);
  const entries = textsOf(file);
  for (const { locales } of entries) change(locales);
  const pages = strToU8(entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  const changed = {
    ...record(JSON.parse(strFromU8(manifest))),
    kestrelVersion,
    members: { "content/pages.jsonl": { sha256: sha(pages), bytes: pages.length } },
  };
  return zipSync({ "manifest.json": strToU8(JSON.stringify(changed)), "content/pages.jsonl": pages }, { level: 0 });
}

const EMPTIED = "Emptied";
const NEVER_ENTERED = "Never entered";

async function seed({ kestrel }: Target): Promise<void> {
  const content = kestrel.contracts.get(CONTENT);
  for (const [title, teaser] of [
    [EMPTIED, ""],
    [NEVER_ENTERED, undefined],
  ] as const) {
    const { id } = expectOk(
      await content.create("pages", { title, teaser: "Ab 5", body: [{ text: "Hallo" }], code: "" }, { locale: "de" }),
    );
    expectOk(
      await content.update(
        "pages",
        id,
        { title, body: [{ text: "" }], ...(teaser === undefined ? {} : { teaser }) },
        { locale: "en" },
      ),
    );
  }
}

async function shown({ kestrel }: Target): Promise<Record<string, unknown>> {
  const { items } = expectOk(await kestrel.contracts.get(CONTENT).list("pages", {}, { locale: "en", fallback: true }));
  return Object.fromEntries(
    items.map(({ title, teaser, body, code, _locales }) => [String(title), { teaser, body, code, _locales }]),
  );
}

const SHOWN = {
  [EMPTIED]: { teaser: "", body: [{ text: null }], code: null, _locales: { title: "en", teaser: "en", body: "en" } },
  [NEVER_ENTERED]: {
    teaser: "Ab 5",
    body: [{ text: null }],
    code: null,
    _locales: { title: "en", teaser: "de", body: "en" },
  },
};

describe("transfer/default with an emptied text and one that was never entered in a further language", () => {
  it("keeps them apart through an export and an import, so a page shows the same afterwards", async () => {
    const source = await boot();
    await seed(source);
    expect(await shown(source)).toEqual(SHOWN);
    const file = await exported(source);
    expect(textsOf(file).map(({ locales }) => [locales.en?.title, locales.en?.teaser])).toEqual(
      expect.arrayContaining([
        [EMPTIED, ""],
        [NEVER_ENTERED, null],
      ]),
    );

    const target = await boot();
    expect((await imported(target, file)).map(({ failure }) => failure)).not.toContainEqual(expect.anything());
    expect(await shown(target)).toEqual(SHOWN);
    expect((await imported(target, await exported(source))).map(({ check }) => check)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
  });

  it("does so with a file of 6.1.0, which has the empty text where 7.0 stores null", async () => {
    const source = await boot();
    await seed(source);
    const file = asReleased(await exported(source), "6.1.0", ({ de = {}, en = {} }) => {
      for (const texts of [de, en])
        Object.assign(texts, { code: "", ...(texts === en ? { body: [{ text: "" }] } : {}) });
    });
    const target = await boot();
    expect((await imported(target, file)).map(({ failure }) => failure)).not.toContainEqual(expect.anything());
    expect(await shown(target)).toEqual(SHOWN);
  });
});

describe("transfer/default replacing filled fields with an export that has them empty", () => {
  const read = async ({ kestrel }: Target) => {
    const content = kestrel.contracts.get(CONTENT);
    const settings = expectOk(await content.get("settings", undefined, { locale: "de" }));
    const { items } = expectOk(await content.list("pages", {}, { locale: "de" }));
    return {
      settings: [settings?.claim, settings?.phone, settings?.note],
      pages: items.map(({ teaser, code }) => [teaser, code]),
    };
  };

  it("empties them in an entry and in a single and reports both as changed", async () => {
    const source = await boot();
    const content = source.kestrel.contracts.get(CONTENT);
    const { id } = expectOk(
      await content.create("pages", { title: "Page", teaser: "Old teaser", code: "Old code" }, { locale: "de" }),
    );
    expectOk(await content.set("settings", { claim: "Old claim", phone: "1" }, { locale: "de" }));
    const target = await boot();
    await imported(target, await exported(source, ["pages", "settings"]));
    expect(await read(target)).toEqual({ settings: ["Old claim", "1", null], pages: [["Old teaser", "Old code"]] });

    expectOk(await content.update("pages", id, { teaser: "", code: null }, { locale: "de" }));
    expectOk(await content.set("settings", { claim: "", phone: null }, { locale: "de" }));
    const file = await exported(source, ["pages", "settings"]);
    const report = await imported(target, file);

    expect(report.map(({ collection, check, outcome }) => [collection, check, outcome])).toEqual(
      expect.arrayContaining([
        ["pages", "changed", "updated"],
        ["settings", "changed", "updated"],
      ]),
    );
    expect(await read(target)).toEqual(await read(source));
    expect(await read(target)).toEqual({ settings: [null, null, null], pages: [[null, null]] });
  });
});

describe("transfer/default with languages whose texts were emptied", () => {
  const ROWS = {
    "every german text empty": {
      title__de: null,
      teaser__de: null,
      title__en: "Prices",
      _changed__de: 5,
      _changed__en: 6,
    },
    "german stored by 6.x with an empty title": {
      title__de: null,
      teaser__de: "Ab 5",
      title__en: "Prices",
      _changed__de: 0,
    },
    "every english text empty": {
      title__de: "Preise",
      title__en: "",
      teaser__en: "",
      _changed__de: 5,
      _changed__en: 6,
    },
    "english emptied with null": {
      title__de: "Preise",
      title__en: null,
      teaser__en: null,
      _changed__de: 5,
      _changed__en: 6,
    },
    "english never stored": { title__de: "Preise", _changed__de: 5 },
    "english begun in 6.x and never saved since": { title__de: "Preise", teaser__en: "From 5" },
  };
  const EXPECTED = Object.fromEntries(Object.keys(ROWS).map((name) => [name, { de: true, en: !/never/.test(name) }]));
  const languages = async ({ kestrel }: Target): Promise<Record<string, unknown>> => {
    const { items } = expectOk(await kestrel.contracts.get(CONTENT).list("pages", {}, { locale: "de" }));
    return Object.fromEntries(items.map(({ code, _translations }) => [String(code), _translations]));
  };

  it("brings every language an entry has into an empty database, and has the one that was only begun in 6.x there as well, since the import saves it", async () => {
    const source = await boot();
    const db = source.kestrel.contracts.get(PERSISTENCE);
    for (const [code, row] of Object.entries(ROWS))
      expectOk(await db.createOne("pages", { ...row, code, createdAt: 1, updatedAt: 2 }));
    expect(await languages(source)).toEqual(EXPECTED);
    const target = await boot();
    const file = await exported(source);
    expect((await imported(target, file)).map(({ failure }) => failure)).not.toContainEqual(expect.anything());
    expect(await languages(target)).toEqual({
      ...EXPECTED,
      "english begun in 6.x and never saved since": { de: true, en: true },
    });
    expect(new Set((await imported(target, file)).map(({ check }) => check))).toEqual(new Set(["unchanged"]));
  });
});
