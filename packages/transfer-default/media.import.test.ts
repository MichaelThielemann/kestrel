import { createHash } from "node:crypto";
import { zipSync, type Zippable } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import imagesModule from "@michaelthielemann/kestrel-images-default";
import mediaModule from "@michaelthielemann/kestrel-media-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import type { ReportEntry } from "./control.ts";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "./derive.ts";
import module from "./module.ts";

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    stored = createFakeBlobstore();
    return stored;
  },
});

let stored = createFakeBlobstore();

async function withoutTransferFiles(): Promise<void> {
  const listed = expectOk(await stored.list("transfer/"));
  expect(listed.length).toBeGreaterThan(0);
  for (const blob of listed) expectOk(await stored.remove(blob.key));
}

const framed = new Set<string>();
const refused = new Set<string>();

const helpers = defineModule({
  name: "test/helpers",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    as: async (ctx: Context) =>
      ok({ ...ctx, identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: ["admin"] } } }),
    refuseOnce: async (ctx: Context) => {
      const key = `${ctx.params.id ?? ""}:${String(ctx.payload.locale)}`;
      if (refused.has(key)) return ok(ctx);
      refused.add(key);
      return ctx.fail(failure("VALIDATION", "not now"));
    },
    refuseFraming: async (ctx: Context) => {
      const id = ctx.params.id ?? "";
      if (refused.has(id)) return ok(ctx);
      refused.add(id);
      return ctx.fail(failure("VALIDATION", "not now"));
    },
    notYet: async (ctx: Context) => {
      const id = ctx.params.id ?? "";
      if (framed.has(id)) return ok(ctx);
      framed.add(id);
      return ctx.fail(failure("NOT_FOUND", "the image is not processed yet"));
    },
  }),
  describe: () => ({
    refuseOnce: {
      summary: "refuses the first write of the texts of a medium in a locale",
      reads: ["params.id", "payload"],
      writes: [],
    },
    as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] },
    refuseFraming: { summary: "refuses the first write of the framing of a medium", reads: ["params.id"], writes: [] },
    notYet: { summary: "answers 404 the first time it sees a medium", reads: ["params.id"], writes: [] },
  }),
});

const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "uploadMedia",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:media.write",
      "authz.keepFields:media",
      "media.upload",
      "authz.fields:media?shape=item",
    ],
  }),
  definePipeline({
    name: "updateMedia",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:media.write",
      "media.expectTexts",
      "authz.keepFields:media",
      "media.update",
      "authz.fields:media?shape=item",
    ],
  }),
  definePipeline({
    name: "frameMedia",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:media.write",
      "test.notYet",
      "authz.keepFields:media",
      "images.setFraming",
    ],
  }),
];

const ROUTES: TransferRoute[] = [
  { pipeline: "importMedia", save: "uploadMedia", kind: "upload" },
  { pipeline: "importMediaDetails", save: "updateMedia", kind: "details" },
  { pipeline: "importFraming", save: "frameMedia", kind: "framing" },
];

const DERIVED = deriveTransferPipelines(SAVE, ROUTES, {
  moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require", "authz.keepFields"] }]),
});

const TRANSFER: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  definePipeline({ name: "readMedia", steps: ["media.get"] }),
  definePipeline({ name: "storeMedia", steps: ["media.uploadWithId"] }),
  definePipeline({ name: "readFramed", steps: ["media.get", "images.attach"] }),
  definePipeline({ name: "typeTexts", steps: ["media.update"] }),
  definePipeline({ name: "typeFraming", steps: ["images.setFraming"] }),
  definePipeline({ name: "createUpload", steps: ["test.as", "transfer.createUpload"] }),
  definePipeline({ name: "uploadPart", steps: ["test.as", "transfer.uploadPart"] }),
  definePipeline({ name: "stage", steps: ["test.as", "transfer.stage"] }),
  definePipeline({ name: "checkTransfer", steps: ["test.as", "transfer.check"] }),
  definePipeline({ name: "confirmTransfer", steps: ["test.as", "transfer.confirm"] }),
  definePipeline({ name: "retryTransfer", steps: ["test.as", "transfer.retry"] }),
  definePipeline({ name: "readJob", steps: ["test.as", "transfer.job"] }),
  definePipeline({ name: "readReport", steps: ["test.as", "transfer.report"] }),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

const booted: Kestrel[] = [];

afterEach(async () => {
  framed.clear();
  refused.clear();
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

const FRAMING_CUT: PipelineDefinition[] = [
  ...SAVE.filter((pipeline) => pipeline.name !== "frameMedia"),
  definePipeline({
    name: "setMediaFraming",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:media.write",
      "authz.keepFields:media",
      "images.setFraming",
      "authz.fields:media?shape=item",
    ],
  }),
];

const FRAMING_CUT_ROUTES: TransferRoute[] = [
  ...ROUTES.filter((route) => route.kind !== "framing"),
  { pipeline: "importMediaFraming", save: "setMediaFraming", kind: "framing" },
];

const FRAMING_REFUSED: PipelineDefinition[] = SAVE.map((pipeline) =>
  pipeline.name === "frameMedia"
    ? definePipeline({
        name: "frameMedia",
        steps: [
          "authn.requireUser",
          "authz.requireRole",
          "authz.require:media.write",
          "test.refuseFraming",
          "images.expectFraming",
          "images.setFraming",
        ],
      })
    : pipeline,
);

const DETAILS_REFUSED: PipelineDefinition[] = SAVE.map((pipeline) =>
  pipeline.name === "updateMedia"
    ? definePipeline({
        name: "updateMedia",
        steps: [
          "authn.requireUser",
          "authz.requireRole",
          "authz.require:media.write",
          "test.refuseOnce",
          "media.expectTexts",
          "media.update",
        ],
      })
    : pipeline,
);

interface Setup {
  save: PipelineDefinition[];
  routes: TransferRoute[];
  authz: Record<string, unknown>;
}

const PLAIN: Setup = { save: SAVE, routes: ROUTES, authz: { roles: { admin: ["media.*", "users.*"] } } };

async function boot(setup: Setup = PLAIN): Promise<Kestrel> {
  const derived =
    setup === PLAIN
      ? DERIVED
      : deriveTransferPipelines(setup.save, setup.routes, {
          moduleOf: moduleOfSteps([
            { name: "authz/roles", steps: ["authz.requireRole", "authz.require", "authz.keepFields", "authz.fields"] },
          ]),
        });
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        { use: "@michaelthielemann/kestrel-media-default", config: { locales: ["de", "en"], defaultLocale: "de" } },
        { use: "@michaelthielemann/kestrel-images-default", config: {} },
        { use: "@michaelthielemann/kestrel-authz-roles", config: setup.authz },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./helpers.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: "@michaelthielemann/kestrel-events-queue", config: { pollMs: 5, relayMs: 0, backoffSeconds: [0] } },
        { use: "@michaelthielemann/kestrel-transfer-default", config: { routes: setup.routes, stuckAfterSeconds: 60 } },
      ],
      triggers: derived.triggers,
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-media-default": mediaModule,
      "@michaelthielemann/kestrel-images-default": imagesModule,
      "@michaelthielemann/kestrel-authz-roles": authzModule,
      "@michaelthielemann/kestrel-authn-multi": authnModule,
      "./helpers.ts": helpers,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-queue": eventsQueue,
      "@michaelthielemann/kestrel-transfer-default": module,
    },
    pipelines: [...setup.save, ...derived.pipelines, ...TRANSFER],
    logger: silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

const IMAGE = "0e0e0e0e-0000-4000-8000-00000000000e";
const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const OTHER_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAI0lEQVR4nGNgiDrxXyTq+H+NqGP/GRijTvwXjTr+XzPq2H8AoVANPKNqzvkAAAAASUVORK5CYII=",
    "base64",
  ),
);
const FOCUS = { x: 0.1, y: 0.2, w: 0.3, h: 0.3 };

const TEXTS = { de: { alt: "Garten" }, en: { alt: "Garden" } };

function transferFile(locales: Record<string, Record<string, string>> = TEXTS, filename = "garden.png"): Uint8Array {
  const entry = {
    id: IMAGE,
    file: "files/0",
    filename,
    folder: "photos",
    contentType: "image/png",
    checksum: sha(PNG),
    provenance: { origin: "human" },
    locales,
    framing: { focus: FOCUS, crops: {} },
  };
  const files: Record<string, Uint8Array> = { "media.jsonl": encode(JSON.stringify(entry) + "\n"), "files/0": PNG };
  const members = Object.fromEntries(
    Object.entries(files).map(([name, data]) => [name, { sha256: sha(data), bytes: data.length }]),
  );
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: { media: { count: 1 } },
    members,
  };
  const zippable: Zippable = { "manifest.json": encode(JSON.stringify(manifest)), ...files };
  return zipSync(zippable);
}

async function until(kestrel: Kestrel, as: Record<string, string>, id: string, phase: string): Promise<void> {
  for (let round = 0; round < 400; round++) {
    await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const job = await kestrel.run("readJob", { trigger: http, headers: as, params: { id } });
    if (record(job.result).phase === phase) return;
  }
  const report = await kestrel.run("readReport", {
    trigger: http,
    headers: as,
    params: { id },
    query: { limit: "50" },
  });
  throw new Error(`the job never reached ${phase}: ${JSON.stringify(report.result)}`);
}

async function reportOf(kestrel: Kestrel, as: Record<string, string>, id: string): Promise<ReportEntry[]> {
  return boundaryCast<{ items: ReportEntry[] }>(
    (await kestrel.run("readReport", { trigger: http, headers: as, params: { id }, query: { limit: "50" } })).result,
    "json",
  ).items;
}

async function stageFile(
  kestrel: Kestrel,
  locales?: Record<string, Record<string, string>>,
  filename?: string,
): Promise<{ as: Record<string, string>; id: string }> {
  const seeded = await kestrel.run("seedUser", {
    trigger: { kind: "event", name: "seed" },
    body: { username: "admin", password: "a long enough password", roles: ["admin"] },
  });
  const as = { "x-user-id": String(record(seeded.result).id) };
  const file = transferFile(locales, filename);
  const created = await kestrel.run("createUpload", {
    trigger: http,
    headers: as,
    body: { size: file.length, sha256: sha(file) },
  });
  const id = String(record(created.result).id);
  expect(
    (
      await kestrel.run("uploadPart", {
        trigger: http,
        headers: as,
        params: { id },
        payload: { part: "0" },
        files: [{ field: "file", filename: "site.zip", contentType: "application/zip", data: file }],
      })
    ).status,
  ).toBe(200);
  expect((await kestrel.run("stage", { trigger: http, headers: as, params: { id } })).status).toBe(200);
  return { as, id };
}

async function prepareFile(
  kestrel: Kestrel,
  locales?: Record<string, Record<string, string>>,
  filename?: string,
): Promise<{ as: Record<string, string>; id: string }> {
  const { as, id } = await stageFile(kestrel, locales, filename);
  expect(
    (await kestrel.run("checkTransfer", { trigger: http, headers: as, params: { id }, body: { mode: "migration" } }))
      .status,
  ).toBe(200);
  await until(kestrel, as, id, "checked");
  return { as, id };
}

async function importFile(
  kestrel: Kestrel,
  locales?: Record<string, Record<string, string>>,
  filename?: string,
): Promise<{ report: ReportEntry[]; as: Record<string, string>; id: string }> {
  const { as, id } = await prepareFile(kestrel, locales, filename);
  expect((await kestrel.run("confirmTransfer", { trigger: http, headers: as, params: { id }, body: {} })).status).toBe(
    200,
  );
  await until(kestrel, as, id, "finished");
  return { report: await reportOf(kestrel, as, id), as, id };
}

describe("transfer/default media import", () => {
  it("uploads a medium with its provenance under its id, writes its texts per locale and retries its framing until the image is ready", async () => {
    const kestrel = await boot();
    const { report } = await importFile(kestrel);
    expect(report.find((entry) => entry.area === "media")).toMatchObject({
      outcome: "created",
      targetId: IMAGE,
      failure: null,
    });
    expect(report.filter((entry) => entry.area === "details").map((entry) => [entry.locale, entry.outcome])).toEqual([
      ["de", "updated"],
      ["en", "updated"],
    ]);
    expect(report.find((entry) => entry.area === "framing")).toMatchObject({
      outcome: "updated",
      attempts: 2,
      failure: null,
    });
    const de = record(
      (await kestrel.run("readMedia", { trigger: http, params: { id: IMAGE }, query: { locale: "de" } })).result,
    );
    const en = record(
      (await kestrel.run("readMedia", { trigger: http, params: { id: IMAGE }, query: { locale: "en" } })).result,
    );
    expect(de).toMatchObject({ id: IMAGE, alt: "Garten", folder: "photos", provenance: { origin: "human" } });
    expect(en).toMatchObject({ alt: "Garden" });
  });

  it.each(["report.v2.png", "Garten-фото", "x-html.bin"])(
    "gives a medium the name %j it has in the file, so that it keeps it over export and import",
    async (filename) => {
      const kestrel = await boot();
      const { report } = await importFile(kestrel, undefined, filename);
      expect(report.find((entry) => entry.area === "media")).toMatchObject({
        outcome: "created",
        failure: null,
        notes: [],
      });
      expect(
        record(
          (await kestrel.run("readMedia", { trigger: http, params: { id: IMAGE }, query: { locale: "de" } })).result,
        ),
      ).toMatchObject({ filename });
    },
  );

  it.each([IMAGE, "0f0f0f0f-0000-4000-8000-00000000000f"])(
    "replaces no medium that somebody stored after the check in its place, with the id %s",
    async (stored) => {
      const kestrel = await boot();
      const { as, id } = await prepareFile(kestrel);
      const theirs = { field: "file", filename: "garden.png", contentType: "image/png", data: OTHER_PNG };
      expect(
        (
          await kestrel.run("storeMedia", {
            trigger: { kind: "event", name: "seed" },
            params: { id: stored },
            payload: { folder: "photos" },
            files: [theirs],
          })
        ).status,
      ).toBe(200);
      const body = { conflictMode: "overwrite" };
      expect((await kestrel.run("confirmTransfer", { trigger: http, headers: as, params: { id }, body })).status).toBe(
        200,
      );
      await until(kestrel, as, id, "finished");
      const report = await reportOf(kestrel, as, id);
      expect(report.filter(({ outcome }) => outcome === "created" || outcome === "updated")).toEqual([]);
      const read = (await kestrel.run("readMedia", { trigger: http, params: { id: stored } })).result;
      expect(record(read)).toMatchObject({ id: stored, size: OTHER_PNG.length, alt: null });
    },
  );

  it("keeps a text somebody typed before the texts of the file are written again, and says so in the report", async () => {
    const kestrel = await boot({ ...PLAIN, save: DETAILS_REFUSED });
    const { report, as, id } = await importFile(kestrel);
    expect(report.filter((entry) => entry.area === "details").map((entry) => entry.outcome)).toEqual([
      "failed",
      "failed",
    ]);
    const typed = { locale: "de", alt: "Beet im Sommer" };
    expect(
      (await kestrel.run("typeTexts", { trigger: http, params: { id: IMAGE }, body: typed, payload: typed })).status,
    ).toBe(200);
    expect((await kestrel.run("retryTransfer", { trigger: http, headers: as, params: { id } })).status).toBe(200);
    await until(kestrel, as, id, "finished");
    const again = (await reportOf(kestrel, as, id)).filter((entry) => entry.area === "details");
    expect(
      again.map(({ locale, outcome, reason, notes, failure: failed }) => ({ locale, outcome, reason, notes, failed })),
    ).toEqual([
      {
        locale: "de",
        outcome: "skipped",
        reason: "text-kept",
        notes: [
          {
            reason: "text-kept",
            document: IMAGE,
            locale: "de",
            field: "alt",
            value: "Garten",
            written: "Beet im Sommer",
          },
        ],
        failed: null,
      },
      { locale: "en", outcome: "updated", reason: null, notes: [], failed: null },
    ]);
    expect(
      record(
        (await kestrel.run("readMedia", { trigger: http, params: { id: IMAGE }, query: { locale: "de" } })).result,
      ),
    ).toMatchObject({ alt: "Beet im Sommer" });
    expect(
      record(
        (await kestrel.run("readMedia", { trigger: http, params: { id: IMAGE }, query: { locale: "en" } })).result,
      ),
    ).toMatchObject({ alt: "Garden" });
  });

  it("skips an entry of which it wrote no text, because one is kept and the others are the ones of the file", async () => {
    const kestrel = await boot({ ...PLAIN, save: DETAILS_REFUSED });
    const { as, id } = await importFile(kestrel, { de: { alt: "Garten", title: "Unser Garten" } });
    const typed = { locale: "de", alt: "Beet im Sommer", title: "Unser Garten" };
    expect(
      (await kestrel.run("typeTexts", { trigger: http, params: { id: IMAGE }, body: typed, payload: typed })).status,
    ).toBe(200);
    expect((await kestrel.run("retryTransfer", { trigger: http, headers: as, params: { id } })).status).toBe(200);
    await until(kestrel, as, id, "finished");
    const [entry] = (await reportOf(kestrel, as, id)).filter((candidate) => candidate.area === "details");
    expect(entry).toMatchObject({
      outcome: "skipped",
      reason: "text-kept",
      notes: [
        {
          reason: "text-kept",
          document: IMAGE,
          locale: "de",
          field: "alt",
          value: "Garten",
          written: "Beet im Sommer",
        },
      ],
    });
    expect(entry?.notes).toHaveLength(1);
  });

  it("updates an entry of which it wrote a text next to one it kept", async () => {
    const kestrel = await boot({ ...PLAIN, save: DETAILS_REFUSED });
    const { as, id } = await importFile(kestrel, { de: { alt: "Garten", title: "Unser Garten" } });
    const typed = { locale: "de", alt: "Beet im Sommer" };
    expect(
      (await kestrel.run("typeTexts", { trigger: http, params: { id: IMAGE }, body: typed, payload: typed })).status,
    ).toBe(200);
    expect((await kestrel.run("retryTransfer", { trigger: http, headers: as, params: { id } })).status).toBe(200);
    await until(kestrel, as, id, "finished");
    const [entry] = (await reportOf(kestrel, as, id)).filter((candidate) => candidate.area === "details");
    expect(entry).toMatchObject({ outcome: "updated", reason: null, notes: [{ field: "alt" }] });
    expect(
      record(
        (await kestrel.run("readMedia", { trigger: http, params: { id: IMAGE }, query: { locale: "de" } })).result,
      ),
    ).toMatchObject({ alt: "Beet im Sommer", title: "Unser Garten" });
  });

  it("keeps a crop somebody set before the framing of the file is written again, and says so in the report", async () => {
    const kestrel = await boot({ ...PLAIN, save: FRAMING_REFUSED });
    const { report, as, id } = await importFile(kestrel);
    expect(report.find((entry) => entry.area === "framing")).toMatchObject({ outcome: "failed" });
    const typed = { focus: { x: 0.5, y: 0.5, w: 0.1, h: 0.1 } };
    expect(
      (await kestrel.run("typeFraming", { trigger: http, params: { id: IMAGE }, body: typed, payload: typed })).status,
    ).toBe(200);
    expect((await kestrel.run("retryTransfer", { trigger: http, headers: as, params: { id } })).status).toBe(200);
    await until(kestrel, as, id, "finished");
    const again = (await reportOf(kestrel, as, id)).find((entry) => entry.area === "framing");
    expect(again).toMatchObject({
      outcome: "skipped",
      reason: "framing-kept",
      notes: [{ reason: "framing-kept", document: IMAGE, field: "framing" }],
      failure: null,
    });
    const read = record((await kestrel.run("readMedia", { trigger: http, params: { id: IMAGE } })).result);
    expect(read).toMatchObject({ id: IMAGE });
    expect((await kestrel.run("readFramed", { trigger: http, params: { id: IMAGE } })).result).toMatchObject({
      framing: { focus: typed.focus },
    });
  });

  it("runs a repeated framing import through when nothing changed", async () => {
    const kestrel = await boot({ ...PLAIN, save: FRAMING_REFUSED });
    const { as, id } = await importFile(kestrel);
    const same = { focus: FOCUS, crops: {} };
    expect(
      (await kestrel.run("typeFraming", { trigger: http, params: { id: IMAGE }, body: same, payload: same })).status,
    ).toBe(200);
    expect((await kestrel.run("retryTransfer", { trigger: http, headers: as, params: { id } })).status).toBe(200);
    await until(kestrel, as, id, "finished");
    expect((await reportOf(kestrel, as, id)).find((entry) => entry.area === "framing")).toMatchObject({
      outcome: "updated",
      reason: null,
      failure: null,
    });
  });

  it("boots and runs a framing import whose save pipeline cuts the answer to the media field grants", async () => {
    const kestrel = await boot({
      save: FRAMING_CUT,
      routes: FRAMING_CUT_ROUTES,
      authz: {
        roles: { admin: ["media.*", "users.*"] },
        anonymous: ["media.read"],
        anonymousFields: { media: ["id"] },
        fields: { admin: { media: ["id", "framing", "folder", "filename", "provenance"] } },
      },
    });
    const { report } = await importFile(kestrel);
    expect(report.find((entry) => entry.area === "framing")).toMatchObject({
      outcome: "updated",
      targetId: IMAGE,
      failure: null,
    });
  });

  const LOST = "the staged files of 1 of 1 media items are missing from the blobstore, so nothing was imported";

  it("ends a prepared import whose files a restore did not bring back as a failed job with its cause, and writes nothing", async () => {
    const kestrel = await boot();
    const { as, id } = await prepareFile(kestrel);
    await withoutTransferFiles();
    const confirmed = await kestrel.run("confirmTransfer", { trigger: http, headers: as, params: { id }, body: {} });
    expect(confirmed.status).toBe(409);
    expect(confirmed).toMatchObject({
      code: "CONFLICT",
      error: `transfer/default: ${LOST}`,
      details: { reason: "file-missing" },
    });
    const job = record((await kestrel.run("readJob", { trigger: http, headers: as, params: { id } })).result);
    expect(job).toMatchObject({ phase: "failed", failure: { reason: "file-missing", message: LOST } });
    expect(
      (await kestrel.run("readMedia", { trigger: http, params: { id: IMAGE }, query: { locale: "de" } })).status,
    ).toBe(404);
  });

  it("ends a staged import whose files are gone the same way when it is checked", async () => {
    const kestrel = await boot();
    const { as, id } = await stageFile(kestrel);
    await withoutTransferFiles();
    const checked = await kestrel.run("checkTransfer", {
      trigger: http,
      headers: as,
      params: { id },
      body: { mode: "migration" },
    });
    expect(checked.status).toBe(409);
    expect(record((await kestrel.run("readJob", { trigger: http, headers: as, params: { id } })).result)).toMatchObject(
      { phase: "failed", failure: { reason: "file-missing" } },
    );
  });

  it("does not say that nothing was imported when another request started the import meanwhile", async () => {
    const kestrel = await boot();
    const { as, id } = await prepareFile(kestrel);
    const confirm = () => kestrel.run("confirmTransfer", { trigger: http, headers: as, params: { id }, body: {} });
    const list = stored.list.bind(stored);
    vi.spyOn(stored, "list").mockImplementationOnce(async (prefix) => {
      expect((await confirm()).status).toBe(200);
      await withoutTransferFiles();
      return list(prefix);
    });
    const late = await confirm();
    expect(late).toMatchObject({ status: 409, code: "CONFLICT", details: { reason: "phase", phase: "importing" } });
    expect(record((await kestrel.run("readJob", { trigger: http, headers: as, params: { id } })).result)).toMatchObject(
      { phase: "importing", failure: null },
    );
  });

  it("answers a second request with the same cause when both found the files missing", async () => {
    const kestrel = await boot();
    const { as, id } = await prepareFile(kestrel);
    const confirm = () => kestrel.run("confirmTransfer", { trigger: http, headers: as, params: { id }, body: {} });
    await withoutTransferFiles();
    const list = stored.list.bind(stored);
    vi.spyOn(stored, "list").mockImplementationOnce(async (prefix) => {
      expect((await confirm()).status).toBe(409);
      return list(prefix);
    });
    expect(await confirm()).toMatchObject({ status: 409, details: { reason: "file-missing" } });
  });

  it("names the missing file at the entry when the import was already running", async () => {
    const kestrel = await boot();
    const { as, id } = await prepareFile(kestrel);
    expect(
      (await kestrel.run("confirmTransfer", { trigger: http, headers: as, params: { id }, body: {} })).status,
    ).toBe(200);
    await withoutTransferFiles();
    await until(kestrel, as, id, "finished");
    expect((await reportOf(kestrel, as, id)).find((entry) => entry.area === "media")).toMatchObject({
      outcome: "failed",
      failure: { reason: "file-missing" },
    });
  });
});
