import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { runAtOnce } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { hiddenBlockArgument, omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { nestsTooDeep } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import { configSchema } from "./config.ts";
import { chosenBlockFields, omittedFields, storedHiddenBlocks } from "./hidden-blocks.ts";
import { planImportParts } from "./plan.ts";
import type { CompactRow } from "./rows.ts";
import type { ReportEntry } from "./control.ts";
import { deriveTransferPipelines, moduleOfSteps, type ExportRoute, type TransferRoute } from "./derive.ts";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const planImport = (...input: Parameters<typeof planImportParts>) => runAtOnce(planImportParts(...input));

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

const siteStub = defineModule({
  name: "site/stub",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    omitHiddenBlocks: stepFactory((arg: string) => {
      const parsed = hiddenBlockArgument(arg);
      if (!parsed.ok) throw new Error(parsed.problem);
      const omit = (value: unknown): unknown => (isRecord(value) ? omitHiddenBlocksIn(value, parsed.fields) : value);
      return async (ctx: Context) =>
        ok({
          ...ctx,
          result:
            isRecord(ctx.result) && Array.isArray(ctx.result.items)
              ? { ...ctx.result, items: ctx.result.items.map(omit) }
              : omit(ctx.result),
        });
    }),
  }),
  describe: () => ({
    omitHiddenBlocks: () => ({
      summary: "leaves the hidden blocks of the named fields out of the answer",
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
    slug: { type: "text" as const, unique: true },
    body: { type: "json" as const, localized: true },
  },
};
const NOTES = {
  kind: "multi" as const,
  fields: {
    title: { type: "text" as const, required: true },
    body: { type: "json" as const },
    related: { type: "ref" as const, to: "notes" },
  },
};
const SETTINGS = {
  kind: "single" as const,
  fields: { name: { type: "text" as const, localized: true }, footer: { type: "json" as const } },
};

const signedIn = ["authn.requireUser", "authz.requireRole"];
const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "createPage",
    steps: [
      ...signedIn,
      "authz.require:pages.write",
      { atomic: ["references.check:pages", "content.create:pages", "references.index:pages"] },
    ],
  }),
  definePipeline({
    name: "updatePage",
    steps: [
      ...signedIn,
      "authz.require:pages.write",
      { atomic: ["references.check:pages", "content.update:pages", "references.index:pages"] },
    ],
  }),
  definePipeline({ name: "setSettings", steps: [...signedIn, "authz.require:settings.write", "content.set:settings"] }),
  definePipeline({
    name: "createNote",
    steps: [
      ...signedIn,
      "authz.require:notes.write",
      { atomic: ["references.check:notes", "content.create:notes", "references.index:notes"] },
    ],
  }),
  definePipeline({
    name: "updateNote",
    steps: [
      ...signedIn,
      "authz.require:notes.write",
      { atomic: ["references.check:notes", "content.update:notes", "references.index:notes"] },
    ],
  }),
];
const READ: PipelineDefinition[] = [
  definePipeline({ name: "listAllPages", steps: [...signedIn, "authz.require:pages.manage", "content.list:pages"] }),
  definePipeline({
    name: "listPublicPages",
    steps: [...signedIn, "authz.require:pages.manage", "content.list:pages", "site.omitHiddenBlocks:pages?field=body"],
  }),
  definePipeline({ name: "listAllNotes", steps: [...signedIn, "authz.require:notes.manage", "content.list:notes"] }),
  definePipeline({
    name: "getAnySettings",
    steps: [...signedIn, "authz.require:settings.manage", "content.get:settings"],
  }),
];
const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
  { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
  { pipeline: "importCreateNote", save: "createNote", kind: "create", collection: "notes" },
  { pipeline: "importUpdateNote", save: "updateNote", kind: "update", collection: "notes" },
];
const EXPORTS: ExportRoute[] = [
  { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages", blockFields: ["body"] },
  {
    pipeline: "exportSettings",
    read: "getAnySettings",
    area: "content",
    collection: "settings",
    blockFields: ["footer"],
  },
];
const PLAIN: ExportRoute[] = EXPORTS.map(({ pipeline, read, area, collection }) => ({
  pipeline,
  read,
  area,
  collection,
}));

const as = ["test.as"];
const TOOLS: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  definePipeline({ name: "seedPage", steps: ["content.create:pages"] }),
  definePipeline({ name: "seedPageUpdate", steps: ["content.update:pages"] }),
  definePipeline({ name: "seedSettings", steps: ["content.set:settings"] }),
  ...[
    "startExport",
    "describeExport",
    "exportPart",
    "createUpload",
    "uploadPart",
    "stage",
    "check",
    "confirm",
    "job",
    "report",
  ].map((step) => definePipeline({ name: `t.${step}`, steps: [...as, `transfer.${step}`] })),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

const booted: Kestrel[] = [];

afterEach(async () => {
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot(exports: ExportRoute[] = EXPORTS, file = ":memory:"): Promise<Kestrel> {
  const derived = deriveTransferPipelines(
    [...SAVE, ...READ],
    ROUTES,
    { moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]) },
    exports,
  );
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file } },
        { use: "./blobstore.ts", config: {} },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: {
            locales: ["de", "en"],
            defaultLocale: "de",
            maxLimit: 2,
            types: { pages: PAGES, settings: SETTINGS, notes: NOTES },
          },
        },
        {
          use: "@michaelthielemann/kestrel-references-default",
          config: { targets: { pages: { content: "pages" }, notes: { content: "notes" } } },
        },
        {
          use: "@michaelthielemann/kestrel-authz-roles",
          config: { roles: { admin: ["pages.*", "settings.*", "notes.*"] } },
        },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./signIn.ts", config: {} },
        { use: "./site/stub.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: "@michaelthielemann/kestrel-events-queue", config: { pollMs: 5, relayMs: 0, backoffSeconds: [0] } },
        {
          use: "@michaelthielemann/kestrel-transfer-default",
          config: { routes: ROUTES, exports, stuckAfterSeconds: 60 },
        },
      ],
      triggers: derived.triggers,
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-content-default": contentModule,
      "@michaelthielemann/kestrel-references-default": referencesModule,
      "@michaelthielemann/kestrel-authz-roles": authzModule,
      "@michaelthielemann/kestrel-authn-multi": authnModule,
      "./signIn.ts": signIn,
      "./site/stub.ts": siteStub,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-queue": eventsQueue,
      "@michaelthielemann/kestrel-transfer-default": module,
    },
    pipelines: [...SAVE, ...READ, ...derived.pipelines, ...TOOLS],
    logger: silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

async function call(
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
    throw new Error(`${pipeline} answered ${done.status}: ${JSON.stringify(done.result ?? null)}`);
  return record(done.result);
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
    const job = await call(kestrel, "t.job", { headers, params: { id } });
    if (phases.includes(String(job.phase))) return job;
  }
  throw new Error(`the job never reached ${phases.join(" or ")}`);
}

const text = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: "text", props: { text: id }, ...extra });
const BODY = [
  text("intro"),
  {
    id: "cols",
    type: "columns",
    slots: {
      left: [text("draft", { hidden: true })],
      right: [
        { id: "note", type: "group", hidden: true, slots: { body: [text("deep", { hidden: true })] } },
        text("kept"),
      ],
    },
  },
  text("teaser", { hidden: true }),
];
const VISIBLE = [text("intro"), { id: "cols", type: "columns", slots: { left: [], right: [text("kept")] } }];
const BODY_EN = [text("hello"), text("later", { hidden: true })];
const FOOTER = [text("contact"), text("offer", { hidden: true })];

interface Site {
  admin: Record<string, string>;
  home: string;
  about: string;
}

async function seed(kestrel: Kestrel): Promise<Site> {
  const admin = {
    "x-user-id": String(
      (
        await call(kestrel, "seedUser", {
          trigger: { kind: "event", name: "seed" },
          body: { username: "admin", password: "a long enough password", roles: ["admin"] },
        })
      ).id,
    ),
  };
  const home = String(
    (
      await call(kestrel, "seedPage", {
        body: { title: "Start", slug: "start", body: BODY },
        payload: { locale: "de" },
      })
    ).id,
  );
  await call(kestrel, "seedPageUpdate", {
    params: { id: home },
    body: { title: "Home", body: BODY_EN },
    payload: { locale: "en" },
  });
  const about = String(
    (await call(kestrel, "seedPage", { body: { title: "Über uns", body: [text("plain")] }, payload: { locale: "de" } }))
      .id,
  );
  await call(kestrel, "seedSettings", { body: { name: "Seite", footer: FOOTER }, payload: { locale: "de" } });
  await call(kestrel, "seedSettings", { body: { name: "Site", footer: FOOTER }, payload: { locale: "en" } });
  return { admin, home, about };
}

async function exportFile(
  kestrel: Kestrel,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<{ job: Record<string, unknown>; file: Uint8Array; archive: Record<string, Uint8Array> }> {
  const id = String((await call(kestrel, "t.startExport", { headers, body })).id);
  const job = await until(kestrel, headers, id, ["finished", "failed"]);
  expect(job.phase).toBe("finished");
  const read = await kestrel.run("t.exportPart", { trigger: http, headers, params: { id }, payload: { part: "0" } });
  const file = boundaryCast<{ data: Uint8Array }>(read.result, "host").data;
  return { job, file, archive: unzipSync(file) };
}

const lines = (archive: Record<string, Uint8Array>, member: string): Record<string, unknown>[] =>
  strFromU8(archive[member] ?? new Uint8Array())
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => record(JSON.parse(line)));
const manifestOf = (archive: Record<string, Uint8Array>): Record<string, unknown> =>
  record(JSON.parse(strFromU8(archive["manifest.json"] ?? new Uint8Array())));
const collectionsOf = (manifest: unknown): Record<string, Record<string, unknown>> =>
  boundaryCast<Record<string, Record<string, unknown>>>(record(record(manifest).areas).content, "json");

async function stageFile(kestrel: Kestrel, headers: Record<string, string>, file: Uint8Array): Promise<string> {
  const id = String(
    (await call(kestrel, "t.createUpload", { headers, body: { size: file.length, sha256: sha(file) } })).id,
  );
  await call(kestrel, "t.uploadPart", {
    headers,
    params: { id },
    payload: { part: "0" },
    files: [{ field: "file", filename: "site.zip", contentType: "application/zip", data: file }],
  });
  await call(kestrel, "t.stage", { headers, params: { id } });
  return id;
}

async function checkFile(
  kestrel: Kestrel,
  headers: Record<string, string>,
  file: Uint8Array,
  mode: "migration" | "import",
  options: Record<string, unknown> = {},
): Promise<{ id: string; checked: Record<string, unknown> }> {
  const id = await stageFile(kestrel, headers, file);
  await call(kestrel, "t.check", { headers, params: { id }, body: { mode, ...options } });
  return { id, checked: await until(kestrel, headers, id, ["checked"]) };
}

async function importFile(
  kestrel: Kestrel,
  headers: Record<string, string>,
  file: Uint8Array,
  confirm: Record<string, unknown>,
  mode: "migration" | "import" = "migration",
  options: Record<string, unknown> = {},
): Promise<{ checked: Record<string, unknown>; report: ReportEntry[] }> {
  const { id, checked } = await checkFile(kestrel, headers, file, mode, options);
  await call(kestrel, "t.confirm", { headers, params: { id }, body: confirm });
  await until(kestrel, headers, id, ["finished"]);
  const report = boundaryCast<{ items: ReportEntry[] }>(
    await call(kestrel, "t.report", { headers, params: { id }, query: { limit: "500" }, payload: { limit: "500" } }),
    "json",
  ).items;
  return { checked, report };
}

async function stored(
  kestrel: Kestrel,
  type: string,
  id: string | undefined,
  locale: string,
): Promise<Record<string, unknown>> {
  const doc = await kestrel.contracts.get(CONTENT).get(type, id, { locale });
  if (!doc.ok || doc.value === null) throw new Error(`no ${type} ${id ?? ""}`);
  return record(doc.value);
}

const SEED_INDEX_WARNINGS = ["seedPage", "seedPageUpdate"].map((pipeline): unknown =>
  expect.objectContaining({
    code: "module-warning",
    module: "references/default",
    check: "write-without-reference-index",
    pipeline,
  }),
);

describe("transfer/default: hidden blocks in an export", () => {
  it("writes the same file as without the option when the option is off, with every hidden block and no marker", async () => {
    const source = await boot();
    const site = await seed(source);
    const off = await exportFile(source, site.admin, { content: ["pages", "settings"] });
    const explicit = await exportFile(source, site.admin, { content: ["pages", "settings"], omitHiddenBlocks: false });
    const plain = await boot(PLAIN);
    const plainSite = await seed(plain);
    const unconfigured = await exportFile(plain, plainSite.admin, { content: ["pages", "settings"] });
    for (const file of [off, explicit]) {
      expect(lines(file.archive, "content/pages.jsonl").find((entry) => entry.id === site.home)).toEqual({
        id: site.home,
        locales: {
          de: { title: "Start", slug: "start", body: BODY },
          en: { title: "Home", slug: "start", body: BODY_EN },
        },
      });
      expect(lines(file.archive, "content/settings.jsonl")).toEqual([
        { locales: { de: { name: "Seite", footer: FOOTER }, en: { name: "Site", footer: FOOTER } } },
      ]);
      for (const declared of Object.values(collectionsOf(manifestOf(file.archive))))
        expect(declared).not.toHaveProperty("hiddenBlocksOmitted");
      expect(file.archive["content/settings.jsonl"]).toEqual(unconfigured.archive["content/settings.jsonl"]);
    }
    expect(collectionsOf(manifestOf(off.archive))).toEqual(collectionsOf(manifestOf(unconfigured.archive)));
    expect(off.archive["content/pages.jsonl"]).toEqual(explicit.archive["content/pages.jsonl"]);
  });

  it("exports a body with 512 lists and objects inside each other, whole and without its hidden blocks, and both files import", async () => {
    const source = await boot();
    const { admin } = await seed(source);
    const nestedIn = (inner: Record<string, unknown>[]): unknown => {
      let body = inner;
      for (let level = 3; level < 510; level += 3) body = [{ type: "columns", slots: { main: body } }];
      return body;
    };
    const seen = text("seen", { list: [[[]]] });
    expect([nestedIn([seen]), [nestedIn([seen])]].map(nestsTooDeep)).toEqual([false, true]);
    const id = String(
      (
        await call(source, "seedPage", {
          body: { title: "Tief", body: nestedIn([seen, text("draft", { hidden: true })]) },
          payload: { locale: "de" },
        })
      ).id,
    );
    for (const [options, body] of [
      [{}, nestedIn([seen, text("draft", { hidden: true })])],
      [{ omitHiddenBlocks: true }, nestedIn([seen])],
    ] as const) {
      const { file, archive } = await exportFile(source, admin, { content: ["pages"], ...options });
      expect(lines(archive, "content/pages.jsonl").find((entry) => entry.id === id)?.locales).toMatchObject({
        de: { body },
      });
      const target = await boot();
      const owner = {
        "x-user-id": String(
          (
            await call(target, "seedUser", {
              trigger: { kind: "event", name: "seed" },
              body: { username: "owner", password: "a long enough password", roles: ["admin"] },
            })
          ).id,
        ),
      };
      const { report } = await importFile(target, owner, file, {});
      expect(report.filter((entry) => entry.outcome !== "created" && entry.outcome !== "updated")).toEqual([]);
      expect(await stored(target, "pages", id, "de")).toMatchObject({ body });
    }
  });

  it("names the entry and the field when a value stored before is deeper than a write takes, instead of a file no import reads", async () => {
    const source = await boot();
    const { admin, about } = await seed(source);
    expectOk(
      await source.contracts
        .get(PERSISTENCE)
        .updateOne("pages", about, { body__de: JSON.parse(`${"[".repeat(600)}${"]".repeat(600)}`) as unknown }),
    );
    const id = String((await call(source, "t.startExport", { headers: admin, body: { content: ["pages"] } })).id);
    const job = await until(source, admin, id, ["finished", "failed"]);
    expect(job).toMatchObject({
      phase: "failed",
      failure: {
        reason: "invalid-entry",
        message: expect.stringContaining(
          "locales.de.body: more than 512 lists and objects stand inside each other in it; take out",
        ) as unknown,
      },
    });
    expect(JSON.stringify(job.failure)).toContain(about);
  });

  it("leaves hidden subtrees out of the block fields, keeps an emptied slot, marks the collections, and the file passes its own import", async () => {
    const source = await boot();
    const site = await seed(source);
    const { job, file, archive } = await exportFile(source, site.admin, {
      content: ["pages", "settings"],
      omitHiddenBlocks: true,
    });
    expect(lines(archive, "content/pages.jsonl").find((entry) => entry.id === site.home)).toEqual({
      id: site.home,
      locales: {
        de: { title: "Start", slug: "start", body: VISIBLE },
        en: { title: "Home", slug: "start", body: [text("hello")] },
      },
    });
    expect(lines(archive, "content/settings.jsonl")).toEqual([
      {
        locales: { de: { name: "Seite", footer: [text("contact")] }, en: { name: "Site", footer: [text("contact")] } },
      },
    ]);
    expect(collectionsOf(manifestOf(archive))).toMatchObject({
      pages: { hiddenBlocksOmitted: ["body"] },
      settings: { hiddenBlocksOmitted: ["footer"] },
    });
    expect(collectionsOf(job.manifest)).toMatchObject({
      pages: { hiddenBlocksOmitted: ["body"] },
      settings: { hiddenBlocksOmitted: ["footer"] },
    });

    const target = await boot();
    const owner = {
      "x-user-id": String(
        (
          await call(target, "seedUser", {
            trigger: { kind: "event", name: "seed" },
            body: { username: "owner", password: "a long enough password", roles: ["admin"] },
          })
        ).id,
      ),
    };
    const { checked, report } = await importFile(target, owner, file, {});
    expect(checked.hiddenBlocks).toEqual({ pages: 0, settings: 0 });
    expect(report.filter((entry) => entry.outcome !== "created" && entry.outcome !== "updated")).toEqual([]);
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ body: VISIBLE });
    expect(await stored(target, "settings", undefined, "de")).toMatchObject({ footer: [text("contact")] });
  });

  it("refuses the option when no chosen collection names its block fields, and an option that is not a boolean", async () => {
    const source = await boot(PLAIN);
    const site = await seed(source);
    const refused = await source.run("t.startExport", {
      trigger: http,
      headers: site.admin,
      body: { content: ["pages"], omitHiddenBlocks: true },
    });
    expect(refused).toMatchObject({ status: 400 });
    expect(JSON.stringify(refused)).toMatch(
      /omitHiddenBlocks has nothing to leave out, because no export route names block fields for \\"pages\\"/,
    );
    expect(
      (
        await source.run("t.startExport", {
          trigger: http,
          headers: site.admin,
          body: { content: ["pages"], omitHiddenBlocks: "yes" },
        })
      ).status,
    ).toBe(400);
    const mixed = await boot([EXPORTS[0], PLAIN[1]].filter((route): route is ExportRoute => route !== undefined));
    const mixedSite = await seed(mixed);
    const { job, archive } = await exportFile(mixed, mixedSite.admin, {
      content: ["pages", "settings"],
      omitHiddenBlocks: true,
    });
    expect(job.omittableBlockFields).toEqual({ pages: ["body"] });
    expect(collectionsOf(manifestOf(archive)).settings).not.toHaveProperty("hiddenBlocksOmitted");
    expect(lines(archive, "content/settings.jsonl")[0]).toMatchObject({ locales: { de: { footer: FOOTER } } });
  });

  it("names before the start, for the chosen collections, the block fields the option applies to, and refuses exactly as the start does", async () => {
    const mixed = await boot([EXPORTS[0], PLAIN[1]].filter((route): route is ExportRoute => route !== undefined));
    const site = await seed(mixed);
    expect(
      await call(mixed, "t.describeExport", { headers: site.admin, body: { content: ["pages", "settings"] } }),
    ).toEqual({ omittableBlockFields: { pages: ["body"] } });
    expect(await call(mixed, "t.describeExport", { headers: site.admin, body: { content: ["settings"] } })).toEqual({
      omittableBlockFields: {},
    });
    const described = await mixed.run("t.describeExport", {
      trigger: http,
      headers: site.admin,
      body: { content: ["settings"], omitHiddenBlocks: true },
    });
    const started = await mixed.run("t.startExport", {
      trigger: http,
      headers: site.admin,
      body: { content: ["settings"], omitHiddenBlocks: true },
    });
    expect(described).toMatchObject({ status: 400 });
    expect(started).toMatchObject({ status: 400 });
    for (const refusal of [described, started])
      expect(JSON.stringify(refusal)).toMatch(
        /omitHiddenBlocks has nothing to leave out, because no export route names block fields for \\"settings\\"/,
      );
    expect(
      (await mixed.run("t.describeExport", { trigger: http, headers: site.admin, body: { content: ["unknown"] } }))
        .status,
    ).toBe(400);
    expect(
      (await mixed.run("t.describeExport", { trigger: http, headers: site.admin, body: { content: "pages" } })).status,
    ).toBe(400);
  });

  it("keeps the block fields an export resolved at its start when the export routes change", async () => {
    const dir = tempDir("kestrel-transfer-hidden-");
    try {
      const file = join(dir, "site.sqlite");
      const before = await boot(EXPORTS, file);
      const site = await seed(before);
      const { job } = await exportFile(before, site.admin, { content: ["pages", "settings"], omitHiddenBlocks: true });
      expect(job.omittableBlockFields).toEqual({ pages: ["body"], settings: ["footer"] });
      await booted.splice(booted.indexOf(before), 1)[0]?.stop();

      const after = await boot(PLAIN, file);
      expect(
        (await call(after, "t.job", { headers: site.admin, params: { id: String(job.id) } })).omittableBlockFields,
      ).toEqual({ pages: ["body"], settings: ["footer"] });
      expect(
        await call(after, "t.describeExport", { headers: site.admin, body: { content: ["pages", "settings"] } }),
      ).toEqual({ omittableBlockFields: {} });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses at boot a block field that is not a json field of the collection, and block fields on a route of another area or named twice", async () => {
    await expect(
      boot([
        { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages", blockFields: ["title"] },
      ]),
    ).rejects.toThrow(/exportPages names "title" in blockFields: "pages\.title" is not a json field/);
    await expect(
      boot([
        {
          pipeline: "exportPages",
          read: "listAllPages",
          area: "content",
          collection: "pages",
          blockFields: ["footer"],
        },
      ]),
    ).rejects.toThrow(/"pages" has no field "footer"/);
    expect(
      configSchema.safeParse({
        exports: [{ pipeline: "exportUsers", read: "listUsers", area: "users", blockFields: ["body"] }],
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        exports: [
          {
            pipeline: "exportPages",
            read: "listAllPages",
            area: "content",
            collection: "pages",
            blockFields: ["body", "body"],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        exports: [
          { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages", blockFields: [] },
        ],
      }).success,
    ).toBe(false);
  });

  it("marks the fields a filtering read leaves the hidden blocks out of, without the option", async () => {
    const exports: ExportRoute[] = [
      { pipeline: "exportPages", read: "listPublicPages", area: "content", collection: "pages" },
    ];
    const source = await boot(exports);
    const warnings = source.warnings.filter((warning) => warning.code === "module-warning");
    expect(warnings).toEqual([
      ...SEED_INDEX_WARNINGS,
      expect.objectContaining({ check: "export-omits-hidden-blocks", pipeline: "exportPages" }),
    ]);
    expect(warnings[2]?.message).toMatch(/removes them once its creator agrees$/);
    expect(warnings[2]?.hint).toBe(
      "export from a read that does not omit them, and name the block fields in blockFields, so that each export chooses with omitHiddenBlocks",
    );
    const site = await seed(source);
    const { archive } = await exportFile(source, site.admin, { content: ["pages"] });
    expect(collectionsOf(manifestOf(archive)).pages).toMatchObject({ hiddenBlocksOmitted: ["body"] });
    expect(lines(archive, "content/pages.jsonl").find((entry) => entry.id === site.home)).toMatchObject({
      locales: { de: { body: VISIBLE } },
    });
  });
});

describe("transfer/default: importing a file that lacks hidden blocks", () => {
  async function prepared(): Promise<{ target: Kestrel; site: Site; marked: Uint8Array; full: Uint8Array }> {
    const source = await boot();
    const site = await seed(source);
    const marked = (await exportFile(source, site.admin, { content: ["pages", "settings"], omitHiddenBlocks: true }))
      .file;
    const full = (await exportFile(source, site.admin, { content: ["pages", "settings"] })).file;
    const target = await boot();
    const owner = {
      "x-user-id": String(
        (
          await call(target, "seedUser", {
            trigger: { kind: "event", name: "seed" },
            body: { username: "owner", password: "a long enough password", roles: ["admin"] },
          })
        ).id,
      ),
    };
    await importFile(target, owner, full, {});
    await call(target, "seedPageUpdate", {
      params: { id: site.about },
      body: { title: "Wir" },
      payload: { locale: "de" },
    });
    return { target, site: { ...site, admin: owner }, marked, full };
  }

  it("counts the stored hidden blocks per entry, and an overwrite without consent skips those entries and keeps their hidden blocks", async () => {
    const { target, site, marked } = await prepared();
    const { checked, report } = await importFile(target, site.admin, marked, { conflictMode: "overwrite" });
    expect(checked).toMatchObject({ hiddenBlocks: { pages: 2, settings: 2 }, removeHiddenBlocks: false });
    const entry = (collection: string, locale: string, sourceId: string | null) =>
      report.find((line) => line.collection === collection && line.locale === locale && line.sourceId === sourceId);
    expect(entry("pages", "de", site.home)).toMatchObject({
      outcome: "skipped",
      reason: "hidden-blocks",
      problems: { hiddenBlocks: [{ field: "body", count: 3 }] },
    });
    expect(entry("pages", "en", site.home)).toMatchObject({
      outcome: "skipped",
      reason: "hidden-blocks",
      problems: { hiddenBlocks: [{ field: "body", count: 1 }] },
    });
    expect(entry("settings", "de", null)).toMatchObject({
      outcome: "skipped",
      reason: "hidden-blocks",
      problems: { hiddenBlocks: [{ field: "footer", count: 1 }] },
    });
    expect(entry("settings", "en", null)).toMatchObject({
      outcome: "skipped",
      reason: "hidden-blocks",
      problems: { hiddenBlocks: [{ field: "footer", count: 1 }] },
    });
    expect(entry("pages", "de", site.about)).toMatchObject({ outcome: "updated" });
    expect(entry("pages", "de", site.about)?.problems).not.toHaveProperty("hiddenBlocks");
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ body: BODY });
    expect(await stored(target, "pages", site.home, "en")).toMatchObject({ body: BODY_EN });
    expect(await stored(target, "settings", undefined, "de")).toMatchObject({ footer: FOOTER });
    expect(await stored(target, "pages", site.about, "de")).toMatchObject({ title: "Über uns" });
  });

  it("overwrites the stored hidden blocks when the creator agrees", async () => {
    const { target, site, marked } = await prepared();
    const { report } = await importFile(target, site.admin, marked, {
      conflictMode: "overwrite",
      removeHiddenBlocks: true,
    });
    expect(
      report
        .filter((line) => line.outcome !== "updated")
        .map((line) => [line.collection, line.locale, line.outcome, line.reason]),
    ).toEqual([]);
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ body: VISIBLE });
    expect(await stored(target, "pages", site.home, "en")).toMatchObject({ body: [text("hello")] });
    expect(await stored(target, "settings", undefined, "en")).toMatchObject({ footer: [text("contact")] });
  });

  it("finds nothing in a file without the marker and leaves the skip mode as it is", async () => {
    const { target, site, marked, full } = await prepared();
    const unmarked = await importFile(target, site.admin, full, { conflictMode: "overwrite" });
    expect(unmarked.checked.hiddenBlocks).toBeNull();
    expect(unmarked.report.filter((line) => line.problems.hiddenBlocks !== undefined)).toEqual([]);
    expect(unmarked.report.find((line) => line.sourceId === site.about)).toMatchObject({ outcome: "updated" });
    const skipped = await importFile(target, site.admin, marked, {});
    expect(skipped.report.find((line) => line.sourceId === site.home && line.locale === "de")).toMatchObject({
      outcome: "skipped",
      reason: "changed",
      problems: { hiddenBlocks: [{ field: "body", count: 3 }] },
    });
    expect(
      (
        await target.run("t.confirm", {
          trigger: http,
          headers: site.admin,
          params: { id: "x" },
          body: { removeHiddenBlocks: "yes" },
        })
      ).status,
    ).toBe(400);
  });

  it("leaves the stop mode as it is and refuses the consent outside the overwrite mode", async () => {
    const { target, site, marked } = await prepared();
    const { id, checked } = await checkFile(target, site.admin, marked, "migration");
    expect(checked.hiddenBlocks).toEqual({ pages: 2, settings: 2 });
    const confirm = (body: Record<string, unknown>) =>
      target.run("t.confirm", { trigger: http, headers: site.admin, params: { id }, body });
    expect(await confirm({ conflictMode: "stop" })).toMatchObject({ status: 409, details: { reason: "stop" } });
    for (const conflictMode of ["stop", "skip"]) {
      const refused = await confirm({ conflictMode, removeHiddenBlocks: true });
      expect(refused, conflictMode).toMatchObject({ status: 400, details: { reason: "remove-hidden-blocks" } });
      expect(JSON.stringify(refused)).toContain(
        `removeHiddenBlocks takes effect only with conflictMode overwrite; ${conflictMode} never writes over a stored document`,
      );
    }
    expect((await call(target, "t.job", { headers: site.admin, params: { id } })).phase).toBe("checked");
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ body: BODY });
  });

  it("counts the hidden blocks of a stored document that an import matches by its unique value, and skips it without consent", async () => {
    const { target, site, marked } = await prepared();
    const { checked, report } = await importFile(target, site.admin, marked, { conflictMode: "overwrite" }, "import");
    expect(checked.hiddenBlocks).toMatchObject({ pages: 2 });
    const home = report.filter((line) => line.collection === "pages" && line.sourceId === site.home);
    expect(
      home.map((line) => [line.locale, line.check, line.outcome, line.reason, line.problems.hiddenBlocks]),
    ).toEqual([
      ["de", "changed", "skipped", "hidden-blocks", [{ field: "body", count: 3 }]],
      ["en", "changed", "skipped", "hidden-blocks", [{ field: "body", count: 1 }]],
    ]);
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ body: BODY });
  });
});

describe("transfer/default: an import that drops the hidden blocks of a complete file", () => {
  const OMIT = { omitHiddenBlocks: true };

  async function prepared(): Promise<{ target: Kestrel; site: Site; full: Uint8Array }> {
    const source = await boot();
    const site = await seed(source);
    const full = (await exportFile(source, site.admin, { content: ["pages", "settings"] })).file;
    const target = await boot();
    const owner = {
      "x-user-id": String(
        (
          await call(target, "seedUser", {
            trigger: { kind: "event", name: "seed" },
            body: { username: "owner", password: "a long enough password", roles: ["admin"] },
          })
        ).id,
      ),
    };
    await importFile(target, owner, full, {});
    await call(target, "seedPageUpdate", {
      params: { id: site.about },
      body: { title: "Wir" },
      payload: { locale: "de" },
    });
    return { target, site: { ...site, admin: owner }, full };
  }

  it("writes new documents without the hidden blocks of the block fields, and the job shows the choice", async () => {
    const source = await boot();
    const site = await seed(source);
    const { file, archive } = await exportFile(source, site.admin, { content: ["pages", "settings"] });
    for (const declared of Object.values(collectionsOf(manifestOf(archive))))
      expect(declared).not.toHaveProperty("hiddenBlocksOmitted");
    const target = await boot();
    const owner = {
      "x-user-id": String(
        (
          await call(target, "seedUser", {
            trigger: { kind: "event", name: "seed" },
            body: { username: "owner", password: "a long enough password", roles: ["admin"] },
          })
        ).id,
      ),
    };
    const { checked, report } = await importFile(target, owner, file, {}, "migration", OMIT);
    expect(checked).toMatchObject({
      omitHiddenBlocks: true,
      omittableBlockFields: { pages: ["body"], settings: ["footer"] },
      hiddenBlocks: { pages: 0, settings: 0 },
    });
    expect(report.filter((entry) => entry.outcome !== "created" && entry.outcome !== "updated")).toEqual([]);
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ title: "Start", body: VISIBLE });
    expect(await stored(target, "pages", site.home, "en")).toMatchObject({ body: [text("hello")] });
    expect(await stored(target, "settings", undefined, "de")).toMatchObject({ footer: [text("contact")] });
    expect(await stored(target, "pages", site.about, "de")).toMatchObject({ body: [text("plain")] });
  });

  it("keeps every hidden block without the option, and the job shows that the option was not chosen", async () => {
    const source = await boot();
    const site = await seed(source);
    const { file } = await exportFile(source, site.admin, { content: ["pages"] });
    const target = await boot();
    const owner = {
      "x-user-id": String(
        (
          await call(target, "seedUser", {
            trigger: { kind: "event", name: "seed" },
            body: { username: "owner", password: "a long enough password", roles: ["admin"] },
          })
        ).id,
      ),
    };
    const { checked } = await importFile(target, owner, file, {}, "migration", { omitHiddenBlocks: false });
    expect(checked).toMatchObject({ omitHiddenBlocks: false, hiddenBlocks: null });
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ body: BODY });
  });

  it("counts the stored hidden blocks, and an overwrite without consent skips those entries and keeps them", async () => {
    const { target, site, full } = await prepared();
    const { checked, report } = await importFile(
      target,
      site.admin,
      full,
      { conflictMode: "overwrite" },
      "migration",
      OMIT,
    );
    expect(checked).toMatchObject({
      omitHiddenBlocks: true,
      hiddenBlocks: { pages: 2, settings: 2 },
      removeHiddenBlocks: false,
    });
    const entry = (collection: string, locale: string, sourceId: string | null) =>
      report.find((line) => line.collection === collection && line.locale === locale && line.sourceId === sourceId);
    expect(entry("pages", "de", site.home)).toMatchObject({
      check: "changed",
      outcome: "skipped",
      reason: "hidden-blocks",
      problems: { hiddenBlocks: [{ field: "body", count: 3 }] },
    });
    expect(entry("pages", "en", site.home)).toMatchObject({
      outcome: "skipped",
      reason: "hidden-blocks",
      problems: { hiddenBlocks: [{ field: "body", count: 1 }] },
    });
    expect(entry("settings", "de", null)).toMatchObject({
      outcome: "skipped",
      reason: "hidden-blocks",
      problems: { hiddenBlocks: [{ field: "footer", count: 1 }] },
    });
    expect(entry("pages", "de", site.about)).toMatchObject({ outcome: "updated" });
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ body: BODY });
    expect(await stored(target, "settings", undefined, "en")).toMatchObject({ footer: FOOTER });
    expect(await stored(target, "pages", site.about, "de")).toMatchObject({ title: "Über uns" });
  });

  it("removes the stored hidden blocks on overwrite when the creator agrees", async () => {
    const { target, site, full } = await prepared();
    const { report } = await importFile(
      target,
      site.admin,
      full,
      { conflictMode: "overwrite", removeHiddenBlocks: true },
      "migration",
      OMIT,
    );
    expect(
      report
        .filter((line) => line.outcome !== "updated")
        .map((line) => [line.collection, line.locale, line.outcome, line.reason]),
    ).toEqual([]);
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ body: VISIBLE });
    expect(await stored(target, "pages", site.home, "en")).toMatchObject({ body: [text("hello")] });
    expect(await stored(target, "settings", undefined, "de")).toMatchObject({ footer: [text("contact")] });
  });

  it("refuses the option when no collection of the file has an export route that names block fields, and an option that is not a boolean", async () => {
    const source = await boot();
    const site = await seed(source);
    const { file } = await exportFile(source, site.admin, { content: ["pages", "settings"] });
    const target = await boot(PLAIN);
    const owner = {
      "x-user-id": String(
        (
          await call(target, "seedUser", {
            trigger: { kind: "event", name: "seed" },
            body: { username: "owner", password: "a long enough password", roles: ["admin"] },
          })
        ).id,
      ),
    };
    const id = await stageFile(target, owner, file);
    expect((await call(target, "t.job", { headers: owner, params: { id } })).omittableBlockFields).toEqual({});
    const refused = await target.run("t.check", {
      trigger: http,
      headers: owner,
      params: { id },
      body: { mode: "migration", omitHiddenBlocks: true },
    });
    expect(refused).toMatchObject({ status: 400, details: { reason: "omit-hidden-blocks" } });
    expect(JSON.stringify(refused)).toContain(
      'omitHiddenBlocks has nothing to leave out, because no export route names a block field the file has for \\"pages\\", \\"settings\\"',
    );
    expect(
      (
        await target.run("t.check", {
          trigger: http,
          headers: owner,
          params: { id },
          body: { mode: "migration", omitHiddenBlocks: "yes" },
        })
      ).status,
    ).toBe(400);
    expect((await call(target, "t.job", { headers: owner, params: { id } })).phase).toBe("staged");
  });

  it("keeps the fields resolved at the check when the export routes change before the import", async () => {
    const dir = tempDir("kestrel-transfer-hidden-");
    try {
      const source = await boot();
      const site = await seed(source);
      const full = (await exportFile(source, site.admin, { content: ["pages", "settings"] })).file;
      const file = join(dir, "site.sqlite");
      const before = await boot(
        [EXPORTS[0], PLAIN[1]].filter((route): route is ExportRoute => route !== undefined),
        file,
      );
      const owner = {
        "x-user-id": String(
          (
            await call(before, "seedUser", {
              trigger: { kind: "event", name: "seed" },
              body: { username: "owner", password: "a long enough password", roles: ["admin"] },
            })
          ).id,
        ),
      };
      await importFile(before, owner, full, {});
      await call(before, "seedPageUpdate", {
        params: { id: site.home },
        body: { title: "Anfang" },
        payload: { locale: "de" },
      });
      await call(before, "seedSettings", { body: { name: "Andere" }, payload: { locale: "de" } });
      const { id, checked } = await checkFile(before, owner, full, "migration", OMIT);
      expect(checked).toMatchObject({ omitHiddenBlocks: true, hiddenBlocks: { pages: 2 } });
      await booted.splice(booted.indexOf(before), 1)[0]?.stop();

      const after = await boot(EXPORTS, file);
      await call(after, "t.confirm", {
        headers: owner,
        params: { id },
        body: { conflictMode: "overwrite", removeHiddenBlocks: true },
      });
      await until(after, owner, id, ["finished"]);
      expect(await stored(after, "pages", site.home, "de")).toMatchObject({ title: "Start", body: VISIBLE });
      expect(await stored(after, "settings", undefined, "de")).toMatchObject({ name: "Seite", footer: FOOTER });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the hidden blocks when the job is checked again without the option", async () => {
    const { target, site, full } = await prepared();
    await call(target, "seedPageUpdate", {
      params: { id: site.home },
      body: { title: "Anfang" },
      payload: { locale: "de" },
    });
    const { id, checked } = await checkFile(target, site.admin, full, "migration", OMIT);
    expect(checked).toMatchObject({ omitHiddenBlocks: true, hiddenBlocks: { pages: 2 } });
    await call(target, "t.check", { headers: site.admin, params: { id }, body: { mode: "migration" } });
    expect(await until(target, site.admin, id, ["checked"])).toMatchObject({
      omitHiddenBlocks: false,
      hiddenBlocks: null,
    });
    await call(target, "t.confirm", { headers: site.admin, params: { id }, body: { conflictMode: "overwrite" } });
    await until(target, site.admin, id, ["finished"]);
    expect(await stored(target, "pages", site.home, "de")).toMatchObject({ title: "Start", body: BODY });
  });

  it("drops the hidden blocks in the relink pass of a cut reference cycle as well", async () => {
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    const notes = { kind: "multi", locales: ["de"], fields: { title: "text", body: "json", related: "ref" }, count: 2 };
    const manifest = {
      format: "kestrel-transfer",
      formatVersion: 1,
      kestrelVersion: "6.1.0",
      createdAt: new Date().toISOString(),
      areas: { content: { notes } },
    };
    const entries = [
      { id: first, locales: { de: { title: "Eins", body: BODY, related: second } } },
      { id: second, locales: { de: { title: "Zwei", body: BODY, related: first } } },
    ];
    const file = new TextEncoder().encode(JSON.stringify({ manifest, content: { notes: entries } }));
    const target = await boot([
      ...EXPORTS,
      { pipeline: "exportNotes", read: "listAllNotes", area: "content", collection: "notes", blockFields: ["body"] },
    ]);
    const owner = {
      "x-user-id": String(
        (
          await call(target, "seedUser", {
            trigger: { kind: "event", name: "seed" },
            body: { username: "owner", password: "a long enough password", roles: ["admin"] },
          })
        ).id,
      ),
    };
    const { report } = await importFile(target, owner, file, {}, "migration", OMIT);
    expect(report.some((entry) => entry.passes.includes("relink"))).toBe(true);
    for (const [id, other] of [
      [first, second],
      [second, first],
    ] as const)
      expect(await stored(target, "notes", id, "de")).toMatchObject({ body: VISIBLE, related: other });
  });

  it("adds the chosen block fields to the fields a manifest marks, and only json fields the file declares", () => {
    const manifest = {
      areas: {
        content: {
          pages: { fields: { body: "json", title: "text" }, hiddenBlocksOmitted: ["body"] },
          settings: { fields: { footer: "text" } },
        },
      },
    };
    expect(chosenBlockFields(manifest, EXPORTS)).toEqual(new Map([["pages", ["body"]]]));
    expect(omittedFields(manifest, null)).toEqual(new Map([["pages", ["body"]]]));
    expect(omittedFields(manifest, { pages: ["body"], settings: ["footer"] })).toEqual(
      new Map([
        ["pages", ["body"]],
        ["settings", ["footer"]],
      ]),
    );
    expect(chosenBlockFields({ areas: { content: { pages: { fields: { body: "json" } } } } }, PLAIN)).toEqual(
      new Map(),
    );
  });
});

describe("transfer/default: a stored document the check cannot read", () => {
  const model = { types: { pages: PAGES, settings: SETTINGS }, locales: ["de", "en"], defaultLocale: "de" };
  const row = (n: number, existingId: string | undefined, status: "changed" | "invalid" = "changed"): CompactRow => ({
    id: `row-${n}`,
    n,
    area: "content",
    collection: "pages",
    locale: "de",
    sourceId: `source-${n}`,
    outcome: null,
    check: { status, ...(existingId === undefined ? {} : { existingId }) },
  });
  const failing = (retryable: boolean): Pick<Content, "model" | "get"> => ({
    model: () => model,
    get: async () => err(failure(retryable ? "TRANSIENT" : "VALIDATION", "the document cannot be read")),
  });

  it("names every marked field with an unknown count, so the entry needs the same consent as one with hidden blocks", async () => {
    const rows = [
      row(0, "11111111-1111-4111-8111-111111111111"),
      row(1, undefined),
      row(2, "22222222-2222-4222-8222-222222222222", "invalid"),
    ];
    const found = await storedHiddenBlocks(
      failing(false),
      rows,
      (entry) => entry.check,
      new Map([["pages", ["body", "body"]]]),
    );
    expect(found).toEqual(ok(new Map([[0, [{ field: "body", count: null }]]])));
    const checks = new Map(
      (found.ok ? [...found.value] : []).map(([n, hiddenBlocks]) => [
        n,
        {
          ...rows[n]?.check,
          status: "changed" as const,
          existingId: "11111111-1111-4111-8111-111111111111",
          hiddenBlocks,
        },
      ]),
    );
    const planned = (removeHiddenBlocks: boolean) =>
      planImport(
        rows.slice(0, 1).map((entry) => ({ ...entry, check: checks.get(entry.n) ?? entry.check })),
        ROUTES,
        { conflictMode: "overwrite", includeBroken: false, removeHiddenBlocks },
      ).decisions.get(0);
    expect(planned(false)).toEqual({ run: false, outcome: "skipped", reason: "hidden-blocks" });
    expect(planned(true)).toMatchObject({ run: true, route: "importUpdatePage" });
  });

  it("answers a failure of the store as it is, retryable or not, so the check pass tries again", async () => {
    const refused = storageFailure(
      "persistence: could not read",
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    expect(
      await storedHiddenBlocks(
        { model: () => model, get: async () => err(refused) },
        [row(0, "11111111-1111-4111-8111-111111111111")],
        (entry) => entry.check,
        new Map([["pages", ["body"]]]),
      ),
    ).toEqual(err(refused));
    const found = await storedHiddenBlocks(
      failing(true),
      [row(0, "11111111-1111-4111-8111-111111111111")],
      (entry) => entry.check,
      new Map([["pages", ["body"]]]),
    );
    expect(found).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
  });
});
