import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, ContextInput } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { failure } from "@michaelthielemann/kestrel/errors";
import { ok } from "@michaelthielemann/kestrel/result";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { PERSISTENCE, type Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import { deriveTransferPipelines, moduleOfSteps, scheduledEvent, type TransferRoute } from "./derive.ts";
import type { ReportEntry } from "./control.ts";
import module from "./module.ts";
import { ENTRIES, type EntryRow } from "./store.ts";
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

const LOCKED = new Set<string>();
const FLAKY = new Set<string>();
const REFUSED = new Map<string, Error>();
const BROKEN = new Set<string>();
const NOTED = new Map<string, number>();
const titleOf = (ctx: Context): unknown =>
  typeof ctx.body === "object" && ctx.body !== null && "title" in ctx.body ? ctx.body.title : undefined;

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
    lock: async (ctx: Context) => {
      const title = titleOf(ctx);
      const refused = typeof title === "string" ? REFUSED.get(title) : undefined;
      if (refused !== undefined) return ctx.fail(storageFailure("store: could not write", refused));
      return typeof title === "string" && LOCKED.has(title)
        ? ctx.fail(failure("CONFLICT", "the page is locked", { details: { reason: "locked" } }))
        : ok(ctx);
    },
    note: async (ctx: Context) => {
      const title = titleOf(ctx);
      const seen = typeof title === "string" ? NOTED.get(title) : undefined;
      if (typeof title === "string" && seen !== undefined && ctx.transferJob !== undefined) {
        NOTED.set(title, seen + 1);
        ctx.transferJob.report({
          reason: "noted",
          document: ctx.params.id ?? "",
          value: ctx.transferJob.mode,
          written: String(seen + 1),
        });
      }
      return ok(ctx);
    },
    flaky: async (ctx: Context) => {
      const title = titleOf(ctx);
      if (typeof title === "string" && FLAKY.delete(title))
        return ctx.fail(failure("TRANSIENT", "the answer was lost"));
      if (typeof title === "string" && BROKEN.delete(title))
        return ctx.fail(failure("INTERNAL", "the run broke after the write"));
      return ok(ctx);
    },
  }),
  describe: () => ({
    as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] },
    lock: { summary: "refuses a page whose title is locked or refused by the store", reads: ["body"], writes: [] },
    note: {
      summary: "adds a line to the job report for a page whose title is noted, counting the runs that saw it",
      reads: ["body", "params.id?", "transferJob?"],
      writes: [],
    },
    flaky: {
      summary: "fails once, after the write, for a page whose title is flaky or broken",
      reads: ["body"],
      writes: [],
    },
  }),
});

const PAGES = {
  kind: "multi" as const,
  fields: {
    title: { type: "text" as const, required: true, localized: true },
    parent: { type: "ref" as const, to: "pages" },
    related: { type: "ref" as const, to: "pages" },
    body: { type: "json" as const },
  },
};

const SETTINGS = {
  kind: "single" as const,
  fields: {
    title: { type: "text" as const, localized: true },
    claim: { type: "text" as const, localized: true },
    phone: { type: "text" as const },
    owner: { type: "text" as const, required: true },
  },
};

const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "setSettings",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.write",
      "authz.keepFields:settings",
      { atomic: ["content.complete:settings", "content.set:settings"] },
      "authz.fields:settings?shape=item",
    ],
  }),
  definePipeline({
    name: "createPage",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.write",
      "test.note",
      "test.lock",
      { atomic: ["references.check:pages", "content.create:pages", "references.index:pages"] },
      "test.flaky",
    ],
  }),
  definePipeline({
    name: "updatePage",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.write",
      { atomic: ["references.check:pages", "content.update:pages", "references.index:pages"] },
    ],
  }),
  definePipeline({
    name: "createUser",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:users.manage",
      "authn.requireRecentAuth:300",
      "authn.createUser",
    ],
  }),
  definePipeline({
    name: "updateUser",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:users.manage",
      "authn.requireRecentAuth:300",
      { atomic: ["authn.updateUser"] },
    ],
  }),
  definePipeline({
    name: "activateUser",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:users.manage",
      "authn.requireRecentAuth:300",
      "authn.activateUser",
    ],
  }),
  definePipeline({
    name: "deactivateUser",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:users.manage",
      "authn.requireRecentAuth:300",
      { atomic: ["authn.deactivateUser"] },
    ],
  }),
];

const ROUTES: TransferRoute[] = [
  { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
  { pipeline: "importUser", save: "createUser", kind: "user" },
  { pipeline: "importUpdateUser", save: "updateUser", kind: "updateUser" },
  { pipeline: "importActivateUser", save: "activateUser", kind: "activateUser" },
  { pipeline: "importDeactivateUser", save: "deactivateUser", kind: "deactivateUser" },
];

const TRANSFER: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  definePipeline({
    name: "getSettings",
    steps: ["authn.identifyUser", "content.get:settings", "authz.fields:settings?shape=item"],
  }),
  definePipeline({ name: "createUpload", steps: ["test.as", "transfer.createUpload"] }),
  definePipeline({ name: "uploadPart", steps: ["test.as", "transfer.uploadPart"] }),
  definePipeline({ name: "stage", steps: ["test.as", "transfer.stage"] }),
  definePipeline({ name: "checkTransfer", steps: ["test.as", "transfer.check"] }),
  definePipeline({ name: "confirmTransfer", steps: ["test.as", "transfer.confirm"] }),
  definePipeline({ name: "cancelTransfer", steps: ["test.as", "transfer.cancel"] }),
  definePipeline({ name: "retryTransfer", steps: ["test.as", "transfer.retry"] }),
  definePipeline({ name: "readJob", steps: ["test.as", "transfer.job"] }),
  definePipeline({ name: "readReport", steps: ["test.as", "transfer.report"] }),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

const LOOKUP = {
  moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require", "authz.keepFields"] }]),
};

type Delivery = "direct" | "queue" | "queue that retries on call";
const booted: Kestrel[] = [];

afterEach(async () => {
  LOCKED.clear();
  FLAKY.clear();
  REFUSED.clear();
  BROKEN.clear();
  NOTED.clear();
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot(
  delivery: Delivery = "direct",
  save: PipelineDefinition[] = SAVE,
  derived: PipelineDefinition[] = deriveTransferPipelines(SAVE, ROUTES, LOOKUP).pipelines,
  beforeStart?: (kestrel: Kestrel) => void,
  crons: Array<{ cron: string; pipeline: string }> = [],
): Promise<Kestrel> {
  const triggers = [...deriveTransferPipelines(SAVE, ROUTES, LOOKUP).triggers, ...crons];
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES, settings: SETTINGS } },
        },
        { use: "@michaelthielemann/kestrel-references-default", config: { targets: { pages: { content: "pages" } } } },
        {
          use: "@michaelthielemann/kestrel-authz-roles",
          config: {
            roles: { owner: ["*"], admin: ["pages.*", "users.*"], editor: ["pages.*"], clerk: ["pages.*"] },
            fields: { clerk: { settings: ["title", "claim", "owner"] } },
          },
        },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./signIn.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        delivery === "direct"
          ? { use: "@michaelthielemann/kestrel-events-direct", config: {} }
          : {
              use: "@michaelthielemann/kestrel-events-queue",
              config: { pollMs: 5, relayMs: 0, backoffSeconds: [delivery === "queue" ? 0 : 3600] },
            },
        { use: "@michaelthielemann/kestrel-transfer-default", config: { routes: ROUTES, stuckAfterSeconds: 60 } },
      ],
      triggers,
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
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      ...(delivery === "direct"
        ? { "@michaelthielemann/kestrel-events-direct": eventsDirect }
        : { "@michaelthielemann/kestrel-events-queue": eventsQueue }),
      "@michaelthielemann/kestrel-transfer-default": module,
    },
    pipelines: [...save, ...derived, ...TRANSFER],
    logger: silentLogger,
  });
  booted.push(kestrel);
  beforeStart?.(kestrel);
  await kestrel.start();
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

const A = "0a0a0a0a-0000-4000-8000-00000000000a";
const B = "0b0b0b0b-0000-4000-8000-00000000000b";
const C = "0c0c0c0c-0000-4000-8000-00000000000c";
const CLARA = "0d0d0d0d-0000-4000-8000-00000000000d";

function transferFile(users: unknown[]): Uint8Array {
  const pages = [
    {
      id: A,
      locales: { de: { title: "Start", parent: null, related: B }, en: { title: "Home", parent: null, related: B } },
    },
    { id: B, locales: { de: { title: "Team", parent: A, related: null } } },
    { id: C, locales: { de: { title: "Kontakt", parent: B, related: A } } },
  ];
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: {
      content: {
        pages: {
          kind: "multi",
          locales: ["de", "en"],
          fields: { title: "text", parent: "ref", related: "ref" },
          count: pages.length,
        },
      },
      users: { count: users.length },
    },
  };
  return encode(JSON.stringify({ manifest, content: { pages }, media: [], users }));
}

async function seedAdmin(kestrel: Kestrel): Promise<string> {
  const seeded = await kestrel.run("seedUser", {
    trigger: { kind: "event", name: "seed" },
    body: { username: "admin", password: "a long enough password", roles: ["admin"] },
  });
  expect(seeded.status).toBe(200);
  return String(record(seeded.result).id);
}

async function staged(kestrel: Kestrel, user: string, file: Uint8Array): Promise<string> {
  const as = { "x-user-id": user };
  const created = await kestrel.run("createUpload", {
    trigger: http,
    headers: as,
    body: { size: file.length, sha256: createHash("sha256").update(file).digest("hex") },
  });
  expect(created.status).toBe(200);
  const id = String(record(created.result).id);
  const part = await kestrel.run("uploadPart", {
    trigger: http,
    headers: as,
    params: { id },
    payload: { part: "0" },
    files: [{ field: "file", filename: "site.json", contentType: "application/json", data: file }],
  });
  expect(part.status).toBe(200);
  const stage = await kestrel.run("stage", { trigger: http, headers: as, params: { id } });
  expect(stage.status).toBe(200);
  return id;
}

async function until(kestrel: Kestrel, user: string, id: string, phase: string): Promise<Record<string, unknown>> {
  let last: unknown = null;
  for (let round = 0; round < 400; round++) {
    last = await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const job = await kestrel.run("readJob", { trigger: http, headers: { "x-user-id": user }, params: { id } });
    if (record(job.result).phase === phase) return record(job.result);
  }
  const job = await kestrel.run("readJob", { trigger: http, headers: { "x-user-id": user }, params: { id } });
  const rows = await report(kestrel, user, id);
  throw new Error(
    `the job never reached ${phase}: ${JSON.stringify(last)} ${JSON.stringify(job.result)} ${JSON.stringify(rows)}`,
  );
}

async function report(kestrel: Kestrel, user: string, id: string): Promise<ReportEntry[]> {
  const read = await kestrel.run("readReport", {
    trigger: http,
    headers: { "x-user-id": user },
    params: { id },
    query: { limit: "500" },
  });
  expect(read.status).toBe(200);
  return boundaryCast<{ items: ReportEntry[] }>(read.result, "json").items;
}

interface Delivered extends Document {
  pipeline: string;
  state: string;
  attempts: number;
  error: string | null;
}

async function failedOnce(kestrel: Kestrel): Promise<Delivered[]> {
  const rows = await kestrel.contracts
    .get(PERSISTENCE)
    .findMany<Delivered>(
      "events_queue",
      { state: "pending", attempts: { gt: 0 } },
      { sort: { createdAt: "asc" }, limit: 50 },
    );
  return expectOk(rows).items;
}

async function retryNow(kestrel: Kestrel, { id, attempts }: Delivered): Promise<Delivered> {
  const db = kestrel.contracts.get(PERSISTENCE);
  expectOk(await db.updateMany("events_queue", { id, state: "pending" }, { availableAt: 0 }));
  for (let round = 0; round < 400; round++) {
    const row = expectOk(await db.findOne<Delivered>("events_queue", { id }));
    if (
      row !== null &&
      (row.state === "done" || row.state === "dead" || (row.state === "pending" && row.attempts > attempts))
    )
      return row;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the retry never ran");
}

async function page(kestrel: Kestrel, id: string, locale = "de"): Promise<Record<string, unknown> | null> {
  const doc = await kestrel.contracts.get(CONTENT).get("pages", id, { locale });
  if (!doc.ok) throw new Error(doc.error.message);
  return doc.value === null ? null : record(doc.value);
}

async function run(
  kestrel: Kestrel,
  admin: string,
  file: Uint8Array,
  mode: "migration" | "import",
  conflictMode = "skip",
  includeBroken = false,
): Promise<{ id: string; job: Record<string, unknown>; entries: ReportEntry[] }> {
  const id = await staged(kestrel, admin, file);
  const as = { "x-user-id": admin };
  expect(
    (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode } })).status,
  ).toBe(200);
  await until(kestrel, admin, id, "checked");
  expect(
    (
      await kestrel.run("confirmTransfer", {
        trigger: http,
        headers: as,
        params: { id },
        body: { conflictMode, includeBroken },
      })
    ).status,
  ).toBe(200);
  const job = await until(kestrel, admin, id, "finished");
  return { id, job, entries: await report(kestrel, admin, id) };
}

describe("transfer/default import of a file that leaves fields out", () => {
  type Values = Record<string, unknown>;

  const fileOf = (settings: Record<string, Values>): Uint8Array => {
    const manifest = {
      format: "kestrel-transfer",
      formatVersion: 1,
      kestrelVersion: "6.1.0",
      createdAt: "2026-12-01T10:00:00.000Z",
      areas: {
        content: {
          settings: {
            kind: "single",
            locales: ["de", "en"],
            fields: { title: "text", claim: "text", phone: "text", owner: "text" },
            count: 1,
          },
        },
      },
    };
    return encode(JSON.stringify({ manifest, content: { settings: [{ locales: settings }] } }));
  };

  const full = {
    de: { title: "T", claim: "C", phone: "1", owner: "O" },
    en: { title: "Te", claim: "Ce", phone: "1", owner: "O" },
  };

  async function stored() {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    await run(kestrel, admin, fileOf(full), "migration", "overwrite", true);
    const content = kestrel.contracts.get(CONTENT);
    const read = async (locale: string) => {
      const settings = expectOk(await content.get("settings", undefined, { locale }));
      return { title: settings?.title, claim: settings?.claim, phone: settings?.phone, owner: settings?.owner };
    };
    const imported = async (file: Record<string, Values>) =>
      (await run(kestrel, admin, fileOf(file), "migration", "overwrite", true)).entries.map(
        ({ locale, check, outcome }) => ({ locale, check, outcome }),
      );
    return { read, imported };
  }

  it("reports a single entry that differs only by what the file leaves out as unchanged", async () => {
    const { read, imported } = await stored();

    expect(await imported({ de: { title: "T" }, en: { title: "Te" } })).toEqual([
      { locale: "de", check: "unchanged", outcome: "unchanged" },
      { locale: "en", check: "unchanged", outcome: "unchanged" },
    ]);
    expect(await read("de")).toEqual(full.de);
  });

  it("keeps the fields the file leaves out when another field of a single entry differs, required and shared ones included", async () => {
    const { read, imported } = await stored();

    expect(await imported({ de: { title: "T2" }, en: { claim: "Ce2" } })).toEqual([
      { locale: "de", check: "changed", outcome: "updated" },
      { locale: "en", check: "changed", outcome: "updated" },
    ]);
    expect(await read("de")).toEqual({ ...full.de, title: "T2" });
    expect(await read("en")).toEqual({ ...full.en, claim: "Ce2" });
  });

  it("leaves a language of a single entry alone that the file leaves out", async () => {
    const { read, imported } = await stored();

    expect(await imported({ de: { title: "T3" } })).toEqual([{ locale: "de", check: "changed", outcome: "updated" }]);
    expect(await read("de")).toEqual({ ...full.de, title: "T3" });
    expect(await read("en")).toEqual(full.en);
  });

  it("takes a second language that leaves a shared required field out of a single that is not stored yet", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);

    const { entries } = await run(
      kestrel,
      admin,
      fileOf({ de: full.de, en: { title: "Te" } }),
      "migration",
      "overwrite",
      true,
    );

    expect(entries.map(({ locale, check, outcome }) => ({ locale, check, outcome }))).toEqual([
      { locale: "de", check: "new", outcome: "created" },
      { locale: "en", check: "new", outcome: "created" },
    ]);
    const english = expectOk(await kestrel.contracts.get(CONTENT).get("settings", undefined, { locale: "en" }));
    expect(english).toMatchObject({ title: "Te", owner: "O" });
  });

  it("treats an entry of a collection the same way", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const pageFile = (de: Values): Uint8Array => {
      const manifest = {
        format: "kestrel-transfer",
        formatVersion: 1,
        kestrelVersion: "6.1.0",
        createdAt: "2026-12-01T10:00:00.000Z",
        areas: {
          content: { pages: { kind: "multi", locales: ["de"], fields: { title: "text", body: "json" }, count: 1 } },
        },
      };
      return encode(JSON.stringify({ manifest, content: { pages: [{ id: A, locales: { de } }] } }));
    };
    await run(kestrel, admin, pageFile({ title: "P", body: "x" }), "migration", "overwrite", true);

    await run(kestrel, admin, pageFile({ title: "P2" }), "migration", "overwrite", true);
    expect(await page(kestrel, A, "de")).toMatchObject({ title: "P2", body: "x" });

    await run(kestrel, admin, pageFile({ body: null }), "migration", "overwrite", true);
    expect(await page(kestrel, A, "de")).toMatchObject({ title: "P2", body: null });
  });

  it("empties the fields of a single entry that the file names empty", async () => {
    const { read, imported } = await stored();

    await imported({ de: { claim: null, phone: "" }, en: { claim: "" } });

    expect(await read("de")).toEqual({ ...full.de, claim: null, phone: null });
    expect(await read("en")).toEqual({ ...full.en, claim: "", phone: null });
  });

  it("keeps a field the importing account does not see, and names its value nowhere", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const hidden = "0171 555";
    await run(kestrel, admin, fileOf({ de: { ...full.de, phone: hidden } }), "migration", "overwrite", true);
    const seeded = await kestrel.run("seedUser", {
      trigger: { kind: "event", name: "seed" },
      body: { username: "clerk", password: "a long enough password", roles: ["clerk"] },
    });

    const done = await run(
      kestrel,
      String(record(seeded.result).id),
      fileOf({ de: { title: "Clerk" } }),
      "migration",
      "overwrite",
      true,
    );

    expect(done.entries.map(({ check, outcome }) => ({ check, outcome }))).toEqual([
      { check: "changed", outcome: "updated" },
    ]);
    expect(JSON.stringify([done.job, done.entries])).not.toContain(hidden);
    expect(expectOk(await kestrel.contracts.get(CONTENT).get("settings", undefined, { locale: "de" }))).toMatchObject({
      title: "Clerk",
      phone: hidden,
    });
  });
});

describe("transfer/default import", () => {
  it("migrates pages with their ids, cuts the cycle of optional references and relinks it", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const { entries } = await run(
      kestrel,
      admin,
      transferFile([{ id: CLARA, username: "clara", roles: ["editor"], active: true }]),
      "migration",
    );
    expect(entries.filter((entry) => entry.area === "content").map((entry) => entry.outcome)).toEqual([
      "created",
      "updated",
      "created",
      "created",
    ]);
    expect(entries.find((entry) => entry.sourceId === B)?.passes).toEqual(["import", "relink"]);
    expect(await page(kestrel, A)).toMatchObject({ id: A, title: "Start", related: B });
    expect(await page(kestrel, A, "en")).toMatchObject({ title: "Home" });
    expect(await page(kestrel, B)).toMatchObject({ id: B, parent: A });
    expect(await page(kestrel, C)).toMatchObject({ parent: B, related: A });
    expect(entries.find((entry) => entry.area === "users")).toMatchObject({
      outcome: "created",
      targetId: CLARA,
      label: "clara",
    });
  });

  it("creates no account with a role that has rights the user of the job does not have", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const { entries } = await run(
      kestrel,
      admin,
      transferFile([{ id: CLARA, username: "clara", roles: ["editor", "owner"], active: true }]),
      "migration",
    );
    expect(entries.find((entry) => entry.area === "users")).toMatchObject({
      check: "invalid",
      outcome: "skipped",
      failure: { step: "authn.planImport", code: "FORBIDDEN", reason: "role-beyond-rights" },
    });
    expect(expectOk(await kestrel.contracts.get(PERSISTENCE).findOne("authn_users", { id: CLARA }))).toBeNull();
  });

  it("gives every page a new id in an import and rewrites the references to them", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const { entries } = await run(kestrel, admin, transferFile([]), "import");
    const target = (source: string): string =>
      entries.find((entry) => entry.sourceId === source && entry.area === "content")?.targetId ?? "";
    expect(target(A)).not.toBe(A);
    expect(await page(kestrel, A)).toBeNull();
    expect(await page(kestrel, target(B))).toMatchObject({ parent: target(A) });
    expect(await page(kestrel, target(C))).toMatchObject({ parent: target(B), related: target(A) });
    expect(await page(kestrel, target(A))).toMatchObject({ related: target(B) });
  });

  it("fills a cut reference to an unchanged entry that links to nothing", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const pages = [
      { id: A, locales: { de: { title: "Start", parent: null, related: B, body: null } } },
      { id: B, locales: { de: { title: "Team", parent: A, related: null, body: [`kestrel:pages:${C}`] } } },
    ];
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
            fields: { title: "text", parent: "ref", related: "ref", body: "json" },
            count: pages.length,
          },
        },
      },
    };
    const file = encode(JSON.stringify({ manifest, content: { pages } }));
    await run(kestrel, admin, file, "migration", "skip", true);
    expectOk(await kestrel.contracts.get(CONTENT).remove("pages", A));
    const { entries } = await run(kestrel, admin, file, "migration");
    expect(entries.map((entry) => [entry.sourceId, entry.outcome, entry.reason, entry.passes])).toEqual([
      [A, "created", null, ["import", "relink"]],
      [B, "unchanged", null, []],
    ]);
    expect(entries[1]?.problems.broken).toMatchObject([{ field: "body", id: C }]);
    expect(await page(kestrel, A)).toMatchObject({ title: "Start", related: B });
  });

  it("leaves unchanged entries alone and skips changed ones unless the job overwrites them", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    await run(kestrel, admin, transferFile([]), "migration");
    const second = await run(kestrel, admin, transferFile([]), "migration");
    expect(second.entries.filter((entry) => entry.area === "content").map((entry) => entry.outcome)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
    const changed = encode(new TextDecoder().decode(transferFile([])).replace('"Kontakt"', '"Kontakt und Anfahrt"'));
    const skipped = await run(kestrel, admin, changed, "migration");
    expect(skipped.entries.find((entry) => entry.sourceId === C)).toMatchObject({
      check: "changed",
      outcome: "skipped",
      reason: "changed",
    });
    expect(await page(kestrel, C)).toMatchObject({ title: "Kontakt" });
    const overwritten = await run(kestrel, admin, changed, "migration", "overwrite");
    expect(overwritten.entries.find((entry) => entry.sourceId === C)).toMatchObject({ outcome: "updated" });
    expect(await page(kestrel, C)).toMatchObject({ title: "Kontakt und Anfahrt" });
  });

  it("states in the checked job and its report what an overwrite import does, and the import does exactly that", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const as = { "x-user-id": admin };
    await run(kestrel, admin, transferFile([]), "migration");
    const changed = encode(new TextDecoder().decode(transferFile([])).replace('"Kontakt"', '"Kontakt und Anfahrt"'));
    const id = await staged(kestrel, admin, changed);
    expect(
      (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "migration" } }))
        .status,
    ).toBe(200);
    const checked = await until(kestrel, admin, id, "checked");
    const once = { neither: 1, includeBroken: 1, removeHiddenBlocks: 1, both: 1 };
    expect(checked).toMatchObject({
      blocking: 1,
      stopBlocked: true,
      overwrite: { total: once, areas: { "content.pages": once } },
      broken: { total: { skipped: 0, skippedOverwrite: 0 }, areas: {} },
    });
    const planned = (await report(kestrel, admin, id)).filter((entry) => entry.area === "content");
    expect(planned.find((entry) => entry.sourceId === C)?.overwrite).toEqual({
      action: "replace",
      reason: null,
      requires: [],
    });
    expect(planned.filter((entry) => entry.sourceId !== C).map((entry) => entry.overwrite?.action)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
    const stopped = await kestrel.run("confirmTransfer", {
      trigger: http,
      headers: as,
      params: { id },
      body: { conflictMode: "stop" },
    });
    expect(stopped).toMatchObject({ status: 409, code: "CONFLICT" });
    expect(
      (
        await kestrel.run("confirmTransfer", {
          trigger: http,
          headers: as,
          params: { id },
          body: { conflictMode: "overwrite" },
        })
      ).status,
    ).toBe(200);
    const finished = await until(kestrel, admin, id, "finished");
    expect(finished).toMatchObject({ blocking: null, stopBlocked: null });
    const done = (await report(kestrel, admin, id)).filter((entry) => entry.area === "content");
    expect(done.filter((entry) => entry.outcome === "updated").map((entry) => entry.entry)).toEqual(
      planned.filter((entry) => entry.overwrite?.action === "replace").map((entry) => entry.entry),
    );
  });

  it.each(["direct", "queue"] as const)(
    "runs from the check to the relinked end without its schedule (%s)",
    async (delivery) => {
      const kestrel = await boot(delivery);
      const admin = await seedAdmin(kestrel);
      const as = { "x-user-id": admin };
      const id = await staged(
        kestrel,
        admin,
        transferFile([{ id: CLARA, username: "clara", roles: ["editor"], active: true }]),
      );
      const read = async (): Promise<unknown> =>
        record((await kestrel.run("readJob", { trigger: http, headers: as, params: { id } })).result).phase;
      expect(
        (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "import" } }))
          .status,
      ).toBe(200);
      await expect.poll(read, { interval: 5, timeout: 10_000 }).toBe("checked");
      expect(
        (
          await kestrel.run("confirmTransfer", {
            trigger: http,
            headers: as,
            params: { id },
            body: { conflictMode: "skip" },
          })
        ).status,
      ).toBe(200);
      await expect.poll(read, { interval: 5, timeout: 10_000 }).toBe("finished");
      const entries = await report(kestrel, admin, id);
      expect(entries.filter((entry) => entry.outcome === "failed" || entry.outcome === "deferred")).toEqual([]);
      expect(entries.some((entry) => entry.passes.includes("relink"))).toBe(true);
    },
  );

  it("counts the waves of a running import as steps of the total it planned", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const as = { "x-user-id": admin };
    const id = await staged(
      kestrel,
      admin,
      transferFile([{ id: CLARA, username: "clara", roles: ["editor"], active: true }]),
    );
    expect(
      (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "migration" } }))
        .status,
    ).toBe(200);
    expect((await until(kestrel, admin, id, "checked")).step).toBeNull();
    const confirmed = await kestrel.run("confirmTransfer", {
      trigger: http,
      headers: as,
      params: { id },
      body: { conflictMode: "skip" },
    });
    expect(record(confirmed.result).step).toBeNull();
    const seen: Array<{ phase: unknown; step: unknown }> = [];
    for (let round = 0; round < 4000; round++) {
      await new Promise((resolve) => setImmediate(resolve));
      const job = record((await kestrel.run("readJob", { trigger: http, headers: as, params: { id } })).result);
      seen.push({ phase: job.phase, step: job.step });
      if (job.phase === "finished") break;
    }
    expect(seen.at(-1)).toEqual({ phase: "finished", step: null });
    const steps = seen.flatMap(({ step }) =>
      step === null ? [] : [boundaryCast<{ current: number; total: number }>(step, "json")],
    );
    const totals = new Set(steps.map((step) => step.total));
    expect(totals.size).toBe(1);
    const total = steps[0]?.total ?? 0;
    expect(total).toBeGreaterThan(1);
    expect([...new Set(steps.map((step) => step.current))]).toEqual(
      Array.from({ length: total }, (_, index) => index + 1),
    );
    expect(seen.filter(({ phase }) => phase !== "importing").every(({ step }) => step === null)).toBe(true);
  });

  it("never changes the importing account itself, and reports the entry", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const { entries } = await run(
      kestrel,
      admin,
      transferFile([{ id: admin, username: "admin", roles: ["editor"], active: false }]),
      "migration",
      "overwrite",
    );
    expect(entries.find((entry) => entry.area === "users")).toMatchObject({
      check: "changed",
      outcome: "skipped",
      reason: "own-account",
    });
    expect(entries.find((entry) => entry.area === "flag")).toMatchObject({ outcome: "skipped", reason: "own-account" });
    const roles = await kestrel.run("readJob", {
      trigger: http,
      headers: { "x-user-id": admin },
      params: { id: randomUUID() },
    });
    expect(roles.status).toBe(404);
  });

  it("keeps checking and confirming a job to the user who created it, and lets another user cancel it", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const other = { "x-user-id": randomUUID() };
    const id = await staged(kestrel, admin, transferFile([]));
    expect(
      (
        await kestrel.run("checkTransfer", {
          trigger: http,
          headers: other,
          params: { id },
          body: { mode: "migration" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await kestrel.run("checkTransfer", {
          trigger: http,
          headers: { "x-user-id": admin },
          params: { id },
          body: { mode: "migration" },
        })
      ).status,
    ).toBe(200);
    await until(kestrel, admin, id, "checked");
    const refused = await kestrel.run("confirmTransfer", { trigger: http, headers: other, params: { id }, body: {} });
    expect(refused.status).toBe(403);
    const cancelled = await kestrel.run("cancelTransfer", { trigger: http, headers: other, params: { id } });
    expect(record(cancelled.result).phase).toBe("cancelled");
    expect(
      (
        await kestrel.run("confirmTransfer", {
          trigger: http,
          headers: { "x-user-id": admin },
          params: { id },
          body: {},
        })
      ).status,
    ).toBe(409);
    provesObjectBinding("transfer/default", "check");
    provesObjectBinding("transfer/default", "confirm");
  });

  it("writes an entry once when its event is delivered twice at the same time", async () => {
    const duplicates: Array<ReturnType<Kestrel["run"]>> = [];
    const kestrel = await boot("direct", SAVE, deriveTransferPipelines(SAVE, ROUTES, LOOKUP).pipelines, (instance) => {
      instance.contracts.get(EVENTS).on(scheduledEvent("importCreatePage"), async (_name, data) => {
        duplicates.push(
          instance.run("importCreatePage", {
            trigger: { kind: "event", name: scheduledEvent("importCreatePage") },
            payload: { ...data },
          }),
        );
      });
    });
    const admin = await seedAdmin(kestrel);
    const { id, entries } = await run(kestrel, admin, transferFile([]), "migration");
    const answers = await Promise.all(duplicates);
    expect(answers).toHaveLength(3);
    expect(answers.every((answer) => answer.status === 200)).toBe(true);
    const rows = expectOk(
      await kestrel.contracts.get(PERSISTENCE).findMany<EntryRow>(ENTRIES, { jobId: id, route: "importCreatePage" }),
    ).items;
    const claims = rows.reduce((sum, row) => sum + row.claims, 0);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.claims === 1)).toBe(true);
    expect(claims).toBe(3);
    expect(
      entries
        .filter((entry) => entry.area === "content" && entry.outcome === "created")
        .every((entry) => entry.failure === null),
    ).toBe(true);
    expect(entries.filter((entry) => entry.area === "content" && entry.outcome === "created")).toHaveLength(3);
  });

  it("refuses an import run that its own events did not start", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    const event = { kind: "event" as const, name: scheduledEvent("importCreatePage") };
    const envelope: ContextInput = {
      trigger: event,
      payload: {
        eventId: randomUUID(),
        event: event.name,
        at: 1,
        identity: { id: admin },
        ip: null,
        data: { title: "Forged" },
      },
    };
    expect((await kestrel.run("importCreatePage", envelope)).status).toBe(403);
    expect(
      (
        await kestrel.run("importCreatePage", {
          trigger: http,
          payload: { jobId: randomUUID(), entry: 0, pass: "import", nonce: "x", generation: 1 },
        })
      ).status,
    ).toBe(403);
    expect(
      (await kestrel.run("importCreatePage", { trigger: { kind: "event", name: "page.created" }, payload: {} })).status,
    ).toBe(403);
  });

  it("lets the server answer between two entries of the check and of the import with events-direct", async () => {
    let raised = 0;
    const kestrel = await boot("direct", SAVE, deriveTransferPipelines(SAVE, ROUTES, LOOKUP).pipelines, (instance) => {
      for (const { event } of deriveTransferPipelines(SAVE, ROUTES, LOOKUP).triggers)
        instance.contracts.get(EVENTS).on(event, async () => void (raised += 1));
    });
    const admin = await seedAdmin(kestrel);
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    let seen = 0;
    let most = 0;
    let watching = true;
    const watch = (): void => {
      most = Math.max(most, raised - seen);
      seen = raised;
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    try {
      await run(kestrel, admin, transferFile([]), "migration");
    } finally {
      watching = false;
      now.mockRestore();
    }
    most = Math.max(most, raised - seen);
    expect(raised).toBeGreaterThanOrEqual(7);
    expect(most).toBe(1);
  });

  it("writes no further entry once a cancel is answered between two entries with events-direct", async () => {
    let written = 0;
    const kestrel = await boot("direct", SAVE, deriveTransferPipelines(SAVE, ROUTES, LOOKUP).pipelines, (instance) => {
      instance.contracts.get(EVENTS).on(scheduledEvent("importCreatePage"), async () => void (written += 1));
    });
    const admin = await seedAdmin(kestrel);
    const as = { "x-user-id": admin };
    const id = await staged(kestrel, admin, transferFile([]));
    expect(
      (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "migration" } }))
        .status,
    ).toBe(200);
    await until(kestrel, admin, id, "checked");
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    try {
      const cancelled = new Promise<number>((resolve) => {
        const cancel = (): void => {
          if (written === 0) return void setImmediate(cancel);
          const at = written;
          void kestrel.run("cancelTransfer", { trigger: http, headers: as, params: { id } }).then(() => resolve(at));
        };
        setImmediate(cancel);
      });
      expect(
        (
          await kestrel.run("confirmTransfer", {
            trigger: http,
            headers: as,
            params: { id },
            body: { conflictMode: "skip" },
          })
        ).status,
      ).toBe(200);
      expect(await cancelled).toBe(1);
      await until(kestrel, admin, id, "cancelled");
    } finally {
      now.mockRestore();
    }
    const stored = [await page(kestrel, A), await page(kestrel, B), await page(kestrel, C)].filter(
      (one) => one !== null,
    );
    expect(stored).toHaveLength(1);
  });

  it("lets the server answer between two entries it stages", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    let turns = 0;
    let watching = true;
    const watch = (): void => {
      turns += 1;
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    try {
      await staged(kestrel, admin, transferFile([{ id: CLARA, username: "clara", roles: ["editor"], active: true }]));
    } finally {
      watching = false;
      now.mockRestore();
    }
    expect(turns).toBeGreaterThanOrEqual(4);
  });

  it("imports through events-queue as through events-direct", async () => {
    const kestrel = await boot("queue");
    const admin = await seedAdmin(kestrel);
    const { entries } = await run(kestrel, admin, transferFile([]), "migration");
    expect(entries.filter((entry) => entry.area === "content").map((entry) => entry.outcome)).toEqual([
      "created",
      "updated",
      "created",
      "created",
    ]);
    expect(await page(kestrel, B)).toMatchObject({ parent: A });
  });

  describe("the retry of a run whose entry has moved on", () => {
    const LATE = "queue that retries on call";
    const CLARA_IN_FILE = { id: CLARA, username: "clara", roles: ["editor"], active: true };
    const giveRole = async (kestrel: Kestrel, user: string, role: string): Promise<void> =>
      void expectOk(
        await kestrel.contracts.get(PERSISTENCE).updateMany("authn_users", { id: user }, { roles: [role] }),
      );
    const jobOf = async (kestrel: Kestrel, user: string, id: string): Promise<unknown> =>
      (await kestrel.run("readJob", { trigger: http, headers: { "x-user-id": user }, params: { id } })).result;
    const entriesOf = async (kestrel: Kestrel): Promise<EntryRow[]> =>
      expectOk(
        await kestrel.contracts.get(PERSISTENCE).findMany<EntryRow>(ENTRIES, {}, { sort: { n: "asc" }, limit: 50 }),
      ).items;
    const check = async (kestrel: Kestrel, user: string, id: string): Promise<void> => {
      expect(
        (
          await kestrel.run("checkTransfer", {
            trigger: http,
            headers: { "x-user-id": user },
            params: { id },
            body: { mode: "migration" },
          })
        ).status,
      ).toBe(200);
      await until(kestrel, user, id, "checked");
    };

    it("is left out when a refused check comes again after the import was confirmed, and changes nothing", async () => {
      const kestrel = await boot(LATE);
      const admin = await seedAdmin(kestrel);
      const id = await staged(kestrel, admin, transferFile([CLARA_IN_FILE]));
      await giveRole(kestrel, admin, "editor");
      await check(kestrel, admin, id);
      const [refused, ...others] = await failedOnce(kestrel);
      expect([refused?.pipeline, others]).toEqual(["checkUser", []]);
      expect(
        (
          await kestrel.run("confirmTransfer", {
            trigger: http,
            headers: { "x-user-id": admin },
            params: { id },
            body: { conflictMode: "skip", includeBroken: false },
          })
        ).status,
      ).toBe(200);
      const job = await until(kestrel, admin, id, "finished");
      const rows = await entriesOf(kestrel);
      expect(rows.find((row) => row.area === "users")).toMatchObject({
        pass: "import",
        outcome: "skipped",
        check: { status: "invalid" },
      });
      expect(await retryNow(kestrel, refused!)).toMatchObject({ state: "done", error: null, attempts: 1 });
      expect(await entriesOf(kestrel)).toEqual(rows);
      expect(await jobOf(kestrel, admin, id)).toEqual(job);
    });

    it("is left out when a refused check comes again after a second check", async () => {
      const kestrel = await boot(LATE);
      const admin = await seedAdmin(kestrel);
      const id = await staged(kestrel, admin, transferFile([CLARA_IN_FILE]));
      await giveRole(kestrel, admin, "editor");
      await check(kestrel, admin, id);
      const [refused] = await failedOnce(kestrel);
      await giveRole(kestrel, admin, "admin");
      await check(kestrel, admin, id);
      const [rows, job] = [await entriesOf(kestrel), await jobOf(kestrel, admin, id)];
      expect(rows.find((row) => row.area === "users")).toMatchObject({ state: "settled", check: { status: "new" } });
      expect(await retryNow(kestrel, refused!)).toMatchObject({ state: "done", error: null, attempts: 1 });
      expect(await entriesOf(kestrel)).toEqual(rows);
      expect(await jobOf(kestrel, admin, id)).toEqual(job);
    });

    it("is left out when a write whose answer was lost comes again after the relink pass", async () => {
      const kestrel = await boot(LATE);
      const admin = await seedAdmin(kestrel);
      const id = await staged(kestrel, admin, transferFile([]));
      await check(kestrel, admin, id);
      FLAKY.add("Team");
      expect(
        (
          await kestrel.run("confirmTransfer", {
            trigger: http,
            headers: { "x-user-id": admin },
            params: { id },
            body: { conflictMode: "skip", includeBroken: false },
          })
        ).status,
      ).toBe(200);
      let lost: Delivered | undefined;
      for (let round = 0; lost === undefined && round < 400; round++) {
        await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
        await new Promise((resolve) => setTimeout(resolve, 5));
        [lost] = await failedOnce(kestrel);
      }
      const known = await retryNow(kestrel, lost!);
      expect(known).toMatchObject({ pipeline: "importCreatePage", state: "pending", attempts: 2 });
      const job = await until(kestrel, admin, id, "finished");
      const rows = await entriesOf(kestrel);
      expect(rows.find((row) => row.sourceId === B)).toMatchObject({ passes: ["import", "relink"], state: "settled" });
      expect(await retryNow(kestrel, known)).toMatchObject({ state: "done", error: null, attempts: 2 });
      expect(await entriesOf(kestrel)).toEqual(rows);
      expect(await jobOf(kestrel, admin, id)).toEqual(job);
    });

    it("is refused when the event carries another nonce", async () => {
      const kestrel = await boot(LATE);
      const admin = await seedAdmin(kestrel);
      const id = await staged(kestrel, admin, transferFile([CLARA_IN_FILE]));
      await check(kestrel, admin, id);
      await check(kestrel, admin, id);
      const rows = await entriesOf(kestrel);
      const user = rows.find((row) => row.area === "users");
      const event = { jobId: id, entry: user?.n, pass: "check", nonce: randomUUID(), generation: 1 };
      expect(
        (
          await kestrel.run("checkUser", {
            trigger: { kind: "event", name: scheduledEvent("checkUser") },
            payload: event,
          })
        ).status,
      ).toBe(403);
      expect(await entriesOf(kestrel)).toEqual(rows);
    });
  });

  it("reports a locked entry with its reason, stops at it, holds the reference it leaves unlinked, and finishes on retry", async () => {
    const finished: Array<Record<string, unknown>> = [];
    const kestrel = await boot("direct", SAVE, deriveTransferPipelines(SAVE, ROUTES, LOOKUP).pipelines, (instance) => {
      instance.contracts.get(EVENTS).on("transfer.finished", async (_name, data) => {
        finished.push({ ...data });
      });
    });
    const admin = await seedAdmin(kestrel);
    LOCKED.add("Start");
    const { id, entries } = await run(kestrel, admin, transferFile([]), "migration", "stop");
    expect(finished).toEqual([expect.objectContaining({ jobId: id, kind: "import", failed: 1 })]);
    const content = (source: string, locale = "de") =>
      entries.find((entry) => entry.area === "content" && entry.sourceId === source && entry.locale === locale);
    expect(content(A)).toMatchObject({ outcome: "failed", failure: { code: "CONFLICT", reason: "locked" } });
    expect(content(A, "en")).toMatchObject({ outcome: "skipped", reason: "stopped" });
    expect(content(C)).toMatchObject({ outcome: "skipped", reason: "stopped" });
    expect(content(B)).toMatchObject({
      outcome: "deferred",
      reason: "target-not-imported",
      problems: { defer: ["parent"] },
    });
    expect(await page(kestrel, B)).toMatchObject({ parent: null });
    LOCKED.clear();
    expect(
      (await kestrel.run("retryTransfer", { trigger: http, headers: { "x-user-id": admin }, params: { id } })).status,
    ).toBe(200);
    await until(kestrel, admin, id, "finished");
    const retried = await report(kestrel, admin, id);
    expect(
      retried
        .filter((entry) => entry.area === "content")
        .every(
          (entry) =>
            entry.outcome !== "failed" && entry.outcome !== "skipped" && entry.reason !== "target-not-imported",
        ),
    ).toBe(true);
    expect(await page(kestrel, A)).toMatchObject({ related: B });
    expect(await page(kestrel, B)).toMatchObject({ parent: A });
    expect(await page(kestrel, C)).toMatchObject({ parent: B, related: A });
  });

  it("settles an entry whose write landed before its result was lost as created, and says this job may have written it", async () => {
    const kestrel = await boot("queue");
    const admin = await seedAdmin(kestrel);
    FLAKY.add("Kontakt");
    const { entries } = await run(kestrel, admin, transferFile([]), "migration");
    expect(entries.find((entry) => entry.area === "content" && entry.sourceId === C)).toMatchObject({
      outcome: "created",
      reason: "exists-possibly-written-by-this-job",
      failure: null,
    });
    expect(await page(kestrel, C)).toMatchObject({ title: "Kontakt", parent: B });
  });

  it("keeps the report lines of the run that settles an entry, and drops those of a run that failed", async () => {
    const kestrel = await boot("queue");
    const admin = await seedAdmin(kestrel);
    NOTED.set("Start", 0).set("Kontakt", 0);
    FLAKY.add("Kontakt");
    const { entries } = await run(kestrel, admin, transferFile([]), "migration");
    const notes = (source: string) =>
      entries.find((entry) => entry.area === "content" && entry.sourceId === source && entry.locale === "de")?.notes;
    expect(notes(A)).toEqual([{ reason: "noted", document: A, value: "migration", written: "1" }]);
    expect(notes(C)).toEqual([{ reason: "noted", document: C, value: "migration", written: "2" }]);
    expect(notes(B)).toEqual([]);
  });

  it.each([
    ["EACCES", "storage-access-denied"],
    ["ENOSPC", "storage-full"],
  ])(
    "settles an entry the store refuses for good with %s after one attempt, and one retry of the job writes it after the fix",
    async (code, reason) => {
      const kestrel = await boot("queue");
      const admin = await seedAdmin(kestrel);
      REFUSED.set("Kontakt", Object.assign(new Error("refused"), { code }));
      const { id, entries } = await run(kestrel, admin, transferFile([]), "import");
      const contact = (rows: ReportEntry[]) => rows.find((entry) => entry.area === "content" && entry.sourceId === C);
      expect(contact(entries)).toMatchObject({
        outcome: "failed",
        attempts: 1,
        failure: { code: "TRANSIENT", reason },
      });
      REFUSED.clear();
      expect(
        (await kestrel.run("retryTransfer", { trigger: http, headers: { "x-user-id": admin }, params: { id } })).status,
      ).toBe(200);
      await until(kestrel, admin, id, "finished");
      expect(contact(await report(kestrel, admin, id))).toMatchObject({ outcome: "created", failure: null });
    },
  );

  it("repeats an entry that a store refuses for now, up to maxAttempts", async () => {
    const kestrel = await boot("queue");
    const admin = await seedAdmin(kestrel);
    REFUSED.set("Kontakt", Object.assign(new Error("busy"), { code: "EBUSY" }));
    const { entries } = await run(kestrel, admin, transferFile([]), "import");
    const contact = entries.find((entry) => entry.area === "content" && entry.sourceId === C);
    expect(contact).toMatchObject({ outcome: "failed", failure: { code: "TRANSIENT", reason: "storage-busy" } });
    expect(contact?.attempts).toBeGreaterThan(1);
  });

  it("still knows on retry that the job wrote an entry before, though retry starts its attempts anew", async () => {
    const kestrel = await boot();
    const admin = await seedAdmin(kestrel);
    BROKEN.add("Kontakt");
    const { id, entries } = await run(kestrel, admin, transferFile([]), "import");
    const contact = (rows: ReportEntry[]) => rows.find((entry) => entry.area === "content" && entry.sourceId === C);
    expect(contact(entries)).toMatchObject({ outcome: "failed", failure: { code: "INTERNAL" } });
    expect(
      (await kestrel.run("retryTransfer", { trigger: http, headers: { "x-user-id": admin }, params: { id } })).status,
    ).toBe(200);
    await until(kestrel, admin, id, "finished");
    const retried = contact(await report(kestrel, admin, id));
    expect(retried).toMatchObject({
      outcome: "created",
      reason: "written-before-lost-outcome",
      attempts: 1,
      failure: null,
    });
    expect(await page(kestrel, retried?.targetId ?? "")).toMatchObject({ title: "Kontakt" });
  });

  it("stops the boot when a derived pipeline has a cron trigger", async () => {
    await expect(
      boot("direct", SAVE, deriveTransferPipelines(SAVE, ROUTES, LOOKUP).pipelines, undefined, [
        { cron: "0 3 * * *", pipeline: "importCreatePage" },
      ]),
    ).rejects.toThrow(/importCreatePage must not have a cron trigger/);
  });

  it("stops the boot when an import pipeline differs from its save pipeline", async () => {
    const derived = deriveTransferPipelines(SAVE, ROUTES, LOOKUP).pipelines.map((pipeline) =>
      pipeline.name === "importCreatePage"
        ? { ...pipeline, steps: pipeline.steps.filter((step) => step !== "authz.require:pages.write") }
        : pipeline,
    );
    await expect(boot("direct", SAVE, derived)).rejects.toThrow(/importCreatePage differs from its save pipeline/);
  });

  it("carries a replaced save pipeline into its import pipeline", async () => {
    const replaced = SAVE.map((pipeline) =>
      pipeline.name === "createPage"
        ? definePipeline({
            name: "createPage",
            steps: [
              "authn.requireUser",
              "authz.requireRole",
              "authz.require:pages.publish",
              { atomic: ["references.check:pages", "content.create:pages", "references.index:pages"] },
            ],
          })
        : pipeline,
    );
    const derived = deriveTransferPipelines(replaced, ROUTES, LOOKUP).pipelines;
    expect(derived.find((pipeline) => pipeline.name === "importCreatePage")?.steps).toContain(
      "authz.require:pages.publish",
    );
    await expect(boot("direct", replaced, deriveTransferPipelines(SAVE, ROUTES, LOOKUP).pipelines)).rejects.toThrow(
      /importCreatePage differs/,
    );
    await expect(boot("direct", replaced, derived)).resolves.toBeDefined();
  });
});
