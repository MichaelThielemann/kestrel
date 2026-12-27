import { createHash } from "node:crypto";
import { zipSync } from "fflate";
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
import { CORRECTIONS_LIMIT, unmergedCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import mediaModule from "@michaelthielemann/kestrel-media-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import redirectsModule from "@michaelthielemann/kestrel-redirects-default";
import sanitizeSvgModule from "@michaelthielemann/kestrel-sanitize-svg";
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";
import type { ReportEntry } from "./control.ts";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "./derive.ts";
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

const SIGNED = ["authn.requireUser", "authz.requireRole"];
const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "setRedirects",
    steps: [
      ...SIGNED,
      "authz.require:redirects.write",
      "redirects.validate",
      { atomic: ["content.set:redirects"] },
      "redirects.export",
    ],
  }),
  definePipeline({
    name: "uploadMedia",
    steps: [...SIGNED, "authz.require:media.write", "sanitize.svg", "media.upload"],
  }),
  ...["create", "update"].map((write) =>
    definePipeline({
      name: `${write}Note`,
      steps: [
        ...SIGNED,
        "authz.require:notes.write",
        "validate.check:notes.body",
        "validate.sanitize:notes.body",
        { atomic: [`content.${write}:notes`] },
      ],
    }),
  ),
  definePipeline({ name: "updateMedia", steps: [...SIGNED, "authz.require:media.write", "media.update"] }),
  definePipeline({
    name: "createUser",
    steps: [...SIGNED, "authz.require:users.manage", "authz.validateRoles:roles", "authn.createUser"],
  }),
  definePipeline({
    name: "updateUser",
    steps: [...SIGNED, "authz.require:users.manage", "authz.validateRoles:roles", { atomic: ["authn.updateUser"] }],
  }),
];
const ROUTES: TransferRoute[] = [
  { pipeline: "importSetRedirects", save: "setRedirects", kind: "set", collection: "redirects" },
  { pipeline: "importCreateNote", save: "createNote", kind: "create", collection: "notes" },
  { pipeline: "importUpdateNote", save: "updateNote", kind: "update", collection: "notes" },
  { pipeline: "importMedia", save: "uploadMedia", kind: "upload" },
  { pipeline: "importMediaDetails", save: "updateMedia", kind: "details" },
  { pipeline: "importUser", save: "createUser", kind: "user" },
  { pipeline: "importUpdateUser", save: "updateUser", kind: "updateUser" },
];
const READ: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  definePipeline({ name: "getRedirects", steps: ["content.get:redirects"] }),
  definePipeline({ name: "storeRedirects", steps: ["content.set:redirects"] }),
  definePipeline({ name: "recordMoves", steps: ["redirects.recordMoves"] }),
  definePipeline({ name: "removeAutoRedirect", steps: ["redirects.removeAuto"] }),
  definePipeline({ name: "getMedia", steps: ["media.get"] }),
  definePipeline({ name: "getNote", steps: ["content.get:notes"] }),
  definePipeline({ name: "getUser", steps: ["authn.getUser"] }),
  definePipeline({ name: "createUpload", steps: ["test.as", "transfer.createUpload"] }),
  definePipeline({ name: "uploadPart", steps: ["test.as", "transfer.uploadPart"] }),
  definePipeline({ name: "stage", steps: ["test.as", "transfer.stage"] }),
  definePipeline({ name: "checkTransfer", steps: ["test.as", "transfer.check"] }),
  definePipeline({ name: "confirmTransfer", steps: ["test.as", "transfer.confirm"] }),
  definePipeline({ name: "readJob", steps: ["test.as", "transfer.job"] }),
  definePipeline({ name: "readReport", steps: ["test.as", "transfer.report"] }),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

let kestrel: Kestrel | undefined;

afterEach(async () => {
  await kestrel?.stop();
  kestrel = undefined;
});

async function boot(): Promise<Kestrel> {
  const derived = deriveTransferPipelines(SAVE, ROUTES, {
    moduleOf: moduleOfSteps([
      { name: "authz/roles", steps: ["authz.requireRole", "authz.require", "authz.validateRoles"] },
      { name: "redirects/default", steps: ["redirects.correct", "redirects.validate"] },
      { name: "validate/jsonschema", steps: ["validate.check", "validate.sanitize"] },
      { name: "sanitize/svg", steps: ["sanitize.svg"] },
    ]),
  });
  const modules = {
    "@michaelthielemann/kestrel-persistence-sqlite": { module: persistenceModule, config: { file: ":memory:" } },
    "./blobstore.ts": { module: blobstore, config: {} },
    "@michaelthielemann/kestrel-content-default": {
      module: contentModule,
      config: {
        locales: ["de"],
        defaultLocale: "de",
        types: {
          redirects: { kind: "single", fields: { rules: "json" } },
          notes: { kind: "multi", fields: { title: "text", body: "json" } },
        },
      },
    },
    "@michaelthielemann/kestrel-validate-jsonschema": {
      module: validateModule,
      config: {
        schemas: {
          "notes.body": {
            type: "array",
            items: { type: "object", properties: { text: { type: "string", format: "html" } } },
          },
        },
      },
    },
    "@michaelthielemann/kestrel-sanitize-svg": { module: sanitizeSvgModule, config: {} },
    "@michaelthielemann/kestrel-redirects-default": { module: redirectsModule, config: {} },
    "@michaelthielemann/kestrel-media-default": {
      module: mediaModule,
      config: { locales: ["de"], defaultLocale: "de", deniedTypes: [] },
    },
    "@michaelthielemann/kestrel-authz-roles": {
      module: authzModule,
      config: { roles: { admin: ["*"], editor: ["media.*"] } },
    },
    "@michaelthielemann/kestrel-authn-multi": { module: authnModule, config: {} },
    "./signIn.ts": { module: signIn, config: {} },
    "@michaelthielemann/kestrel-events-inmemory": { module: eventsInmemory, config: {} },
    "@michaelthielemann/kestrel-events-direct": { module: eventsDirect, config: {} },
    "@michaelthielemann/kestrel-transfer-default": { module, config: { routes: ROUTES, stuckAfterSeconds: 60 } },
  };
  kestrel = await bootKestrel({
    config: {
      modules: Object.entries(modules).map(([use, { config }]) => ({ use, config })),
      triggers: derived.triggers,
      http: null,
    },
    modules: Object.fromEntries(Object.entries(modules).map(([use, entry]) => [use, entry.module])),
    pipelines: [...SAVE, ...derived.pipelines, ...READ],
    logger: silentLogger,
    validateOutput: true,
  });
  await kestrel.start();
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

const USER = "1a1a1a1a-0000-4000-8000-00000000001a";
const ITEM = "0e0e0e0e-0000-4000-8000-00000000000e";
const NOTE = "0d0d0d0d-0000-4000-8000-00000000000d";
const PDF = encode("%PDF-1.4\n");

type FileTexts = Record<string, Record<string, unknown>>;

function transferFile({
  locales = {},
  rules = [
    { from: "/a", to: "/b" },
    { from: "c ", to: "/d" },
  ],
  roles = ["editor "],
  active = true,
  filename = "plan.pdf",
  image,
  note,
}: {
  image?: string;
  note?: Record<string, unknown>;
  locales?: FileTexts;
  rules?: Array<Record<string, unknown>>;
  roles?: string[];
  active?: boolean;
  filename?: string;
} = {}): Uint8Array {
  const stored = image === undefined ? PDF : encode(image);
  const item = {
    id: ITEM,
    file: "files/0",
    filename,
    folder: " plans //2026",
    contentType: image === undefined ? "application/pdf" : "image/svg+xml",
    checksum: sha(stored),
    provenance: null,
    locales,
  };
  const files: Record<string, Uint8Array> = {
    "content/redirects.jsonl": encode(`${JSON.stringify({ locales: { de: { rules } } })}\n`),
    "media.jsonl": encode(`${JSON.stringify(item)}\n`),
    "users.jsonl": encode(`${JSON.stringify({ id: USER, username: "Ma\u0007x", roles, active })}\n`),
    "files/0": stored,
    ...(note === undefined
      ? {}
      : { "content/notes.jsonl": encode(`${JSON.stringify({ id: NOTE, locales: { de: note } })}\n`) }),
  };
  const members = Object.fromEntries(
    Object.entries(files).map(([name, data]) => [name, { sha256: sha(data), bytes: data.length }]),
  );
  const areas = {
    content: {
      redirects: { kind: "single", fields: { rules: "json" }, locales: ["de"], count: 1 },
      ...(note === undefined
        ? {}
        : { notes: { kind: "multi", fields: { title: "text", body: "json" }, locales: ["de"], count: 1 } }),
    },
    media: { count: 1 },
    users: { count: 1 },
  };
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas,
    members,
  };
  return zipSync({ "manifest.json": encode(JSON.stringify(manifest)), ...files }, { level: 0 });
}

async function checked(booted: Kestrel, userId: string, file: Uint8Array) {
  const headers = { "x-user-id": userId };
  const created = await booted.run("createUpload", {
    trigger: http,
    headers,
    body: { size: file.length, sha256: sha(file) },
  });
  const params = { id: String(record(created.result).id) };
  const run = async (pipeline: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const done = await booted.run(pipeline, { trigger: http, headers, params, ...input });
    expect(done.status, `${pipeline}: ${done.error ?? ""}`).toBe(200);
    return record(done.result);
  };
  const report = async () =>
    boundaryCast<ReportEntry[]>((await run("readReport", { query: { limit: "50" } })).items, "json");
  const until = async (phase: string): Promise<void> => {
    for (let round = 0; round < 400; round++) {
      await booted.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
      await new Promise((resolve) => setTimeout(resolve, 2));
      if ((await run("readJob")).phase === phase) return;
    }
    throw new Error(`the job never reached ${phase}: ${JSON.stringify(await report())}`);
  };
  await run("uploadPart", {
    payload: { part: "0" },
    files: [{ field: "file", filename: "site.zip", contentType: "application/zip", data: file }],
  });
  await run("stage");
  await run("checkTransfer", { body: { mode: "migration" } });
  await until("checked");
  const confirm = async (): Promise<void> => {
    await run("confirmTransfer", { body: { conflictMode: "overwrite" } });
    await until("finished");
  };
  return { run, report, confirm };
}

async function seededUser(booted: Kestrel): Promise<string> {
  return String(
    record(
      (
        await booted.run("seedUser", {
          trigger: { kind: "event", name: "seed" },
          body: { username: "admin", password: "a long enough password", roles: ["admin"] },
        })
      ).result,
    ).id,
  );
}

describe("transfer/default importing names and addresses that are stored in another form", () => {
  it("writes the corrected values and says so in the report, one line for each", async () => {
    const booted = await boot();
    const { run, report, confirm } = await checked(booted, await seededUser(booted), transferFile());
    expect((await report()).map((entry) => [entry.area, entry.check])).toEqual(
      expect.arrayContaining([
        ["content", "new"],
        ["media", "new"],
        ["users", "new"],
      ]),
    );
    await confirm();

    const entries = await report();
    expect(entries.map((entry) => entry.failure)).toEqual(entries.map(() => null));
    const notes = Object.fromEntries(entries.map((entry) => [entry.area, entry.notes]));
    expect(notes).toMatchObject({
      content: [{ reason: "corrected", document: "redirects", field: "rules", value: "c ", written: "/c" }],
      media: [{ reason: "corrected", document: ITEM, field: "folder", value: " plans //2026", written: "plans/2026" }],
      users: [
        { reason: "corrected", document: USER, field: "username", value: "Ma\u0007x", written: "Max" },
        { reason: "corrected", document: USER, field: "roles", value: "editor ", written: "editor" },
      ],
    });
    expect(await run("getRedirects", { params: {} })).toMatchObject({
      rules: [
        { from: "/a", to: "/b" },
        { from: "/c", to: "/d" },
      ],
    });
    expect(await run("getMedia", { params: { id: ITEM } })).toMatchObject({ folder: "plans/2026" });
    expect(await run("getUser", { params: { id: USER } })).toMatchObject({ username: "Max", roles: ["editor"] });
  });

  it("writes the texts of a medium as the file has them, and names what it takes out of one because no text column holds it", async () => {
    const booted = await boot();
    const typed = "One\nTwo\r\tand \u0007\u001b\u0085\u2028\ufffe";
    const origin = { kind: "ai", tool: `${typed}\u0000`, model: typed };
    const file = transferFile({
      locales: { de: { alt: typed, title: `\ud800${typed}`, textOrigin: { alt: origin } } },
    });
    const user = await seededUser(booted);
    const { run, report, confirm } = await checked(booted, user, file);
    await confirm();
    expect(await run("getMedia", { params: { id: ITEM } })).toMatchObject({
      alt: typed,
      title: typed,
      textOrigin: { alt: { kind: "ai", tool: typed, model: typed } },
    });
    const details = (await report()).find(({ area }) => area === "details");
    expect(details?.notes).toEqual([
      {
        reason: "corrected",
        document: ITEM,
        field: "title",
        value: `\ud800${typed}`,
        written: typed,
        path: "/title",
        changes: ["control-characters"],
        removed: ["U+D800"],
      },
      {
        reason: "corrected",
        document: ITEM,
        field: "textOrigin",
        value: `${typed}\u0000`,
        written: typed,
        path: "/textOrigin/alt/tool",
        changes: ["control-characters"],
        removed: ["U+0000"],
      },
    ]);
  });

  it("stores a file whose name is too long and holds a control character under a shorter one and says both in the report", async () => {
    const booted = await boot();
    const filename = `site plan ${"n".repeat(300)}\u0007.pdf`;
    const written = `site-plan-${"n".repeat(186)}.pdf`;
    const user = await seededUser(booted);
    const { run, report, confirm } = await checked(booted, user, transferFile({ filename }));
    await confirm();
    expect((await report()).find(({ area }) => area === "media")).toMatchObject({
      outcome: "created",
      failure: null,
      notes: [
        {
          reason: "corrected",
          document: ITEM,
          field: "filename",
          value: filename,
          written,
          path: "/filename",
          changes: ["control-characters", "address-form", "shortened"],
          removed: ["U+0007"],
        },
        { reason: "corrected", document: ITEM, field: "folder" },
      ],
    });
    expect(await run("getMedia", { params: { id: ITEM } })).toMatchObject({ filename: written });
    expect(
      (await (await checked(booted, user, transferFile({ filename }))).report()).find(({ area }) => area === "media"),
    ).toMatchObject({ check: "unchanged" });
  });

  it("names what cleaning took out of a text and of a file, and repeats neither", async () => {
    const booted = await boot();
    const markup = (...removed: Array<{ element: string; attribute?: string; count: number }>) => ({
      removed,
      total: removed.length,
    });
    const file = transferFile({
      filename: "a plan.svg",
      image: '<svg xmlns="http://www.w3.org/2000/svg"><rect onload="steal()"/></svg>',
      note: {
        title: "A\u0000",
        body: [{ text: "<p>fine<br></p>" }, { text: "<p>a\u0000</p><script>steal()</script>" }],
      },
    });
    const { run, report, confirm } = await checked(booted, await seededUser(booted), file);
    expect((await report()).flatMap(({ notes }) => notes)).toEqual([]);
    await confirm();
    const entries = await report();
    expect(entries.map(({ failure }) => failure)).toEqual(entries.map(() => null));
    expect(entries.find(({ collection }) => collection === "notes")?.notes).toEqual([
      {
        reason: "corrected",
        document: NOTE,
        field: "title",
        value: "A\u0000",
        written: "A",
        path: "/title",
        changes: ["control-characters"],
        removed: ["U+0000"],
      },
      {
        reason: "corrected",
        document: NOTE,
        field: "body",
        path: "/body/1/text",
        changes: ["control-characters", "disallowed-markup"],
        removed: ["U+0000"],
        markup: markup({ element: "script", count: 1 }),
      },
    ]);
    expect(entries.find(({ area }) => area === "media")?.notes).toEqual([
      {
        reason: "corrected",
        document: ITEM,
        field: "file",
        path: "/files/0",
        changes: ["disallowed-markup"],
        markup: markup({ element: "rect", attribute: "onload", count: 1 }),
      },
      {
        reason: "corrected",
        document: ITEM,
        field: "filename",
        value: "a plan.svg",
        written: "a-plan.svg",
        path: "/filename",
        changes: ["address-form"],
      },
      {
        reason: "corrected",
        document: ITEM,
        field: "folder",
        value: " plans //2026",
        written: "plans/2026",
        path: "/folder",
        changes: ["edge-white-space", "address-form"],
      },
    ]);
    expect(JSON.stringify(entries)).not.toContain("steal");
    expect(await run("getNote", { params: { id: NOTE } })).toMatchObject({
      title: "A",
      body: [{ text: "<p>fine<br /></p>" }, { text: "<p>a</p>" }],
    });
  });

  it("corrects the address of a link in a text and names it, and again from a file that has it as sent", async () => {
    const booted = await boot();
    const user = await seededUser(booted);
    const file = transferFile({ note: { title: "A", body: [{ text: '<p><a href=" /a ">x</a></p>' }] } });
    const { run, report, confirm } = await checked(booted, user, file);
    await confirm();
    expect((await report()).find(({ collection }) => collection === "notes")?.notes).toEqual([
      {
        reason: "corrected",
        document: NOTE,
        field: "body",
        value: '<p><a href=" /a ">x</a></p>',
        written: '<p><a href="/a">x</a></p>',
        path: "/body/0/text",
        changes: ["edge-white-space"],
      },
    ]);
    expect(await run("getNote", { params: { id: NOTE } })).toMatchObject({
      body: [{ text: '<p><a href="/a">x</a></p>' }],
    });
  });

  it("names a text and a drawing that nest too deep in the check already, and writes neither", async () => {
    const booted = await boot();
    const deep = (element: string) => `<${element}>`.repeat(600);
    const file = transferFile({
      filename: "plan.svg",
      image: `<svg>${deep("g")}`,
      note: { title: "A", body: [{ text: "<p>fine</p>" }, { text: deep("b") }] },
    });
    const { run, report, confirm } = await checked(booted, await seededUser(booted), file);
    const refused = { status: "invalid", reason: "check-failed" };
    const entries = await report();
    const of = (area: string) => entries.find((entry) => entry.area === area && entry.collection !== "redirects");
    expect(of("content")).toMatchObject({
      check: refused.status,
      reason: refused.reason,
      failure: { code: "VALIDATION", step: "validate.sanitize:notes.body", reason: "markup-too-deep" },
    });
    expect(of("content")?.failure?.message).toContain(
      "the HTML at /body/1/text was not stored, because it has more than 512 elements inside each other",
    );
    expect(of("media")).toMatchObject({
      check: refused.status,
      reason: refused.reason,
      failure: { code: "VALIDATION", step: "sanitize.svg", reason: "markup-too-deep" },
    });
    await confirm();
    expect((await booted.run("getNote", { trigger: http, params: { id: NOTE } })).status).toBe(404);
    expect((await booted.run("getMedia", { trigger: http, params: { id: ITEM } })).status).toBe(404);
    expect(await run("getRedirects", { params: {} })).toMatchObject({ rules: [{ from: "/a" }, { from: "/c" }] });
  });

  it("finds nothing changed in a file whose corrected values are the stored ones, in every area", async () => {
    const booted = await boot();
    const user = await seededUser(booted);
    await (await checked(booted, user, transferFile())).confirm();
    const again = await (await checked(booted, user, transferFile({ active: false }))).report();
    expect(again.map((entry) => [entry.area, entry.check])).toEqual(
      expect.arrayContaining([
        ["content", "unchanged"],
        ["media", "unchanged"],
        ["users", "unchanged"],
      ]),
    );
  });

  const redirects = (entries: ReportEntry[]) => entries.find(({ area }) => area === "content");
  const done = async (booted: Kestrel, pipeline: string, input: Record<string, unknown>) =>
    expect((await booted.run(pipeline, { trigger: http, ...input })).status).toBe(200);

  it("finds a stored list the file repeats as it is unchanged, also with addresses a write would correct or refuse", async () => {
    const booted = await boot();
    const rules = [
      { from: " /a", to: "/b" },
      { from: "/ /", to: "/c" },
      { from: "/d", to: "e" },
      { from: 7, to: "/f" },
    ];
    await done(booted, "storeRedirects", { body: { rules } });
    const user = await seededUser(booted);
    expect(redirects(await (await checked(booted, user, transferFile({ rules }))).report())).toMatchObject({
      check: "unchanged",
      failure: null,
    });
    expect(
      redirects(
        await (
          await checked(booted, user, transferFile({ rules: [{ from: "/a", to: "/b" }, ...rules.slice(1)] }))
        ).report(),
      ),
    ).toMatchObject({ check: "changed", failure: null });
  });

  it("leaves the refusal of an address to the import", async () => {
    const booted = await boot();
    const { report, confirm } = await checked(
      booted,
      await seededUser(booted),
      transferFile({ rules: [{ from: "/ /", to: "/b" }] }),
    );
    expect(redirects(await report())).toMatchObject({ check: "new", failure: null });
    await confirm();
    expect(redirects(await report())).toMatchObject({
      outcome: "failed",
      failure: { code: "VALIDATION", step: "redirects.validate", reason: "only-slashes" },
    });
  });

  it("writes a redirect onto the address of an automatic one that is gone before the import", async () => {
    const booted = await boot();
    await done(booted, "recordMoves", {
      body: { moves: [{ type: "pages", id: "p1", locale: "de", from: "/promo", to: "/offers", seq: 1 }] },
    });
    const { run, report, confirm } = await checked(
      booted,
      await seededUser(booted),
      transferFile({ rules: [{ from: "p", to: "/promo" }] }),
    );
    expect(redirects(await report())).toMatchObject({ check: "new", failure: null });
    await done(booted, "removeAutoRedirect", { params: { path: "promo" } });
    await confirm();
    expect(redirects(await report())).toMatchObject({ outcome: "created", failure: null });
    expect(await run("getRedirects", { params: {} })).toMatchObject({ rules: [{ from: "/p", to: "/promo" }] });
  });

  it("holds the report of an entry with 100,000 corrections to the first ones and their number", async () => {
    const booted = await boot();
    const { report, confirm } = await checked(
      booted,
      await seededUser(booted),
      transferFile({ roles: Array.from({ length: 99_999 }, () => "editor ") }),
    );
    await confirm();
    const entry = (await report()).find(({ area }) => area === "users");
    expect(entry).toMatchObject({ outcome: "created", failure: null });
    expect(entry?.notes).toHaveLength(CORRECTIONS_LIMIT + 1);
    expect(entry?.notes.slice(0, 2)).toEqual([
      {
        reason: "corrected",
        document: USER,
        field: "username",
        value: "Ma\u0007x",
        written: "Max",
        path: "/username",
        changes: ["control-characters"],
        removed: ["U+0007"],
      },
      {
        reason: "corrected",
        document: USER,
        field: "roles",
        value: "editor ",
        written: "editor",
        path: "/roles/0",
        changes: ["edge-white-space"],
      },
    ]);
    expect(entry?.notes.at(-1)).toEqual({
      reason: "corrected-more",
      document: USER,
      value: "100000 corrected values, each as sent in the file",
      written: "each as stored in the entry; changes: 99999 edge-white-space, 1 control-characters",
      total: 100_000,
      counts: { "edge-white-space": 99_999, "control-characters": 1 },
    });
    expect(JSON.stringify(entry).length).toBeLessThan(10_000);
  }, 60_000);

  it("answers every correction in the pipelines it derives", async () => {
    const manifest = (await boot()).describe();
    const correcting = manifest.pipelines
      .filter(({ steps }) => steps.some(({ description }) => description.writes.includes("corrections?")))
      .map(({ name }) => name);
    expect(correcting).toEqual(
      expect.arrayContaining([
        "importSetRedirects",
        "importCreateNote",
        "importUpdateNote",
        "importMedia",
        "importUser",
        "importUpdateUser",
      ]),
    );
    expect(unmergedCorrections(manifest)).toEqual([]);
  });
});
