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
import { CONTENT, type Content, type ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import siteModule from "@michaelthielemann/kestrel-site-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import workflowModule from "@michaelthielemann/kestrel-workflow-default";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "./derive.ts";
import type { ReportEntry } from "./control.ts";
import type { BrokenSummary, IncompleteCounts, IncompleteSummary, OverwriteCounts } from "./plan.ts";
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

const REFUSED = "Refused by the target";
let beforeWrite: (() => Promise<void>) | undefined;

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
    accept: async (ctx: Context) => {
      await beforeWrite?.();
      return ctx.payload.title === REFUSED ? ctx.fail("VALIDATION", "refused by the target") : ok(ctx);
    },
  }),
  describe: () => ({
    as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] },
    accept: {
      summary: "refuses one title",
      reads: ["payload"],
      writes: [],
      input: { type: "object", properties: { title: {} }, additionalProperties: true },
    },
  }),
});

const status = { type: "enum" as const, options: ["draft", "published"], required: true };
const title = { type: "text" as const, required: true, localized: true };
const TYPES = {
  pages: { kind: "multi" as const, fields: { title, status: { ...status, localized: true } } },
  articles: { kind: "multi" as const, fields: { title, status } },
  news: { kind: "multi" as const, fields: { title, status: { ...status, localized: true } } },
  stories: {
    kind: "multi" as const,
    fields: { title, status: { ...status, localized: true }, body: { type: "json" as const, localized: true } },
  },
  essays: { kind: "multi" as const, fields: { title, status, body: { type: "json" as const, localized: true } } },
  settings: { kind: "single" as const, fields: { title } },
  posts: {
    kind: "multi" as const,
    fields: { title, slug: { type: "slug" as const, unique: true }, status: { ...status, localized: true } },
    completeWhen: { field: "status", equals: "published" },
  },
  events: {
    kind: "multi" as const,
    fields: { title, status: { ...status, localized: true } },
    completeWhen: { field: "status", equals: "published" },
  },
  links: {
    kind: "multi" as const,
    fields: {
      title: { type: "text" as const, required: true },
      post: { type: "ref" as const, to: "posts", required: true },
    },
  },
  notes: { kind: "multi" as const, fields: { title, rank: { type: "number" as const, required: true } } },
  guides: {
    kind: "multi" as const,
    fields: {
      title,
      slug: { type: "slug" as const, localized: true },
      code: { type: "text" as const, unique: true },
      status,
    },
  },
};

const upper = (name: string): string => `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
const STATE = "status=published&initial=draft";
const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "createPage",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      {
        atomic: [
          "references.check:pages",
          "workflow.guard:pages",
          `content.complete:pages?${STATE}&origin=new`,
          "content.create:pages",
          "references.index:pages",
        ],
      },
    ],
  }),
  definePipeline({
    name: "updatePage",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      {
        atomic: [
          "references.check:pages",
          "workflow.guard:pages",
          `content.complete:pages?${STATE}`,
          "content.update:pages",
          "references.index:pages",
        ],
      },
    ],
  }),
  ...["articles", "news"].flatMap((type) => [
    definePipeline({
      name: `create${upper(type)}`,
      steps: [
        "authn.requireUser",
        "authz.requireRole",
        "test.accept",
        { atomic: [`content.complete:${type}?${STATE}&origin=new`, `content.create:${type}`] },
      ],
    }),
    definePipeline({
      name: `update${upper(type)}`,
      steps: [
        "authn.requireUser",
        "authz.requireRole",
        "test.accept",
        { atomic: [`content.complete:${type}?${STATE}`, `content.update:${type}`] },
      ],
    }),
  ]),
  ...["stories", "essays"].flatMap((type) => [
    definePipeline({
      name: `create${upper(type)}`,
      steps: [
        "authn.requireUser",
        "authz.requireRole",
        {
          atomic: [
            `references.check:${type}`,
            `content.complete:${type}?${STATE}&origin=new`,
            `content.create:${type}`,
            `references.index:${type}`,
          ],
        },
      ],
    }),
    definePipeline({
      name: `update${upper(type)}`,
      steps: [
        "authn.requireUser",
        "authz.requireRole",
        {
          atomic: [
            `references.check:${type}`,
            `content.complete:${type}?${STATE}`,
            `content.update:${type}`,
            `references.index:${type}`,
          ],
        },
      ],
    }),
  ]),
  definePipeline({
    name: "createPost",
    steps: ["authn.requireUser", "authz.requireRole", { atomic: ["content.create:posts", "references.index:posts"] }],
  }),
  definePipeline({
    name: "updatePost",
    steps: ["authn.requireUser", "authz.requireRole", { atomic: ["content.update:posts", "references.index:posts"] }],
  }),
  definePipeline({
    name: "createEvent",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      {
        atomic: [
          "references.check:events",
          "workflow.guard:events",
          "content.create:events",
          "references.index:events",
        ],
      },
    ],
  }),
  definePipeline({
    name: "updateEvent",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      {
        atomic: [
          "references.check:events",
          "workflow.guard:events",
          "content.update:events",
          "references.index:events",
        ],
      },
    ],
  }),
  definePipeline({
    name: "createLink",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      { atomic: ["references.check:links", "content.create:links", "references.index:links"] },
    ],
  }),
  definePipeline({
    name: "createNote",
    steps: ["authn.requireUser", "authz.requireRole", { atomic: ["content.create:notes"] }],
  }),
  definePipeline({
    name: "updateNote",
    steps: ["authn.requireUser", "authz.requireRole", { atomic: ["content.update:notes"] }],
  }),
  definePipeline({
    name: "createGuide",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      { atomic: [`content.complete:guides?${STATE}&origin=new`, "content.create:guides", "site.indexPath:guides"] },
      "site.announcePaths",
    ],
  }),
  definePipeline({
    name: "updateGuide",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      { atomic: [`content.complete:guides?${STATE}`, "content.update:guides", "site.indexPath:guides"] },
      "site.announcePaths",
    ],
  }),
  definePipeline({
    name: "setSettings",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      { atomic: ["content.complete:settings", "content.set:settings"] },
    ],
  }),
];

const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
  ...["articles", "news", "stories", "essays"].flatMap((collection): TransferRoute[] => [
    { pipeline: `importCreate${upper(collection)}`, save: `create${upper(collection)}`, kind: "create", collection },
    { pipeline: `importUpdate${upper(collection)}`, save: `update${upper(collection)}`, kind: "update", collection },
  ]),
  { pipeline: "importCreatePost", save: "createPost", kind: "create", collection: "posts" },
  { pipeline: "importUpdatePost", save: "updatePost", kind: "update", collection: "posts" },
  { pipeline: "importCreateEvent", save: "createEvent", kind: "create", collection: "events" },
  { pipeline: "importUpdateEvent", save: "updateEvent", kind: "update", collection: "events" },
  { pipeline: "importCreateLink", save: "createLink", kind: "create", collection: "links" },
  { pipeline: "importCreateNote", save: "createNote", kind: "create", collection: "notes" },
  { pipeline: "importUpdateNote", save: "updateNote", kind: "update", collection: "notes" },
  { pipeline: "importCreateGuide", save: "createGuide", kind: "create", collection: "guides" },
  { pipeline: "importUpdateGuide", save: "updateGuide", kind: "update", collection: "guides" },
  { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
];

const TRANSFER: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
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

const LOOKUP = { moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]) };

const booted: Kestrel[] = [];

afterEach(async () => {
  beforeWrite = undefined;
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot(content: Record<string, unknown> = {}): Promise<Kestrel> {
  const derived = deriveTransferPipelines(SAVE, ROUTES, LOOKUP);
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { locales: ["de", "en"], defaultLocale: "de", types: TYPES, ...content },
        },
        {
          use: "@michaelthielemann/kestrel-references-default",
          config: {
            targets: {
              pages: { content: "pages" },
              events: { content: "events" },
              posts: { content: "posts" },
              links: { content: "links" },
              stories: { content: "stories" },
              essays: { content: "essays" },
            },
          },
        },
        {
          use: "@michaelthielemann/kestrel-site-default",
          config: { routes: { guides: { liveWhen: { status: "published" } } } },
        },
        { use: "@michaelthielemann/kestrel-authz-roles", config: { roles: { publisher: ["pages.*", "events.*"] } } },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./signIn.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: "@michaelthielemann/kestrel-events-direct", config: {} },
        {
          use: "@michaelthielemann/kestrel-workflow-default",
          config: { collections: { pages: "default", events: "default" } },
        },
        { use: "@michaelthielemann/kestrel-transfer-default", config: { routes: ROUTES, stuckAfterSeconds: 60 } },
      ],
      triggers: derived.triggers,
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-content-default": contentModule,
      "@michaelthielemann/kestrel-references-default": referencesModule,
      "@michaelthielemann/kestrel-site-default": siteModule,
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

const ONE = "1a1a1a1a-0000-4000-8000-00000000001a";
const TWO = "1b1b1b1b-0000-4000-8000-00000000001b";
const THREE = "1c1c1c1c-0000-4000-8000-00000000001c";
const LIVE = { title: "Voll", status: "published" };
const GAP = { title: "", status: "published" };

type Locales = Record<string, Record<string, unknown>>;
interface File {
  order?: string[];
  pages?: Record<string, Locales>;
  articles?: Record<string, Locales>;
  news?: Record<string, Locales>;
  stories?: Record<string, Locales>;
  essays?: Record<string, Locales>;
  posts?: Record<string, Locales>;
  events?: Record<string, Locales>;
  links?: Record<string, Locales>;
  notes?: Record<string, Locales>;
  guides?: Record<string, Locales>;
  settings?: Locales;
}

const FILE_FIELDS: Record<string, Record<string, string>> = {
  guides: { title: "text", slug: "slug", code: "text", status: "enum" },
  posts: { title: "text", slug: "slug", status: "enum" },
  notes: { title: "text", rank: "number" },
  links: { title: "text", post: "ref" },
  stories: { title: "text", status: "enum", body: "json" },
  essays: { title: "text", status: "enum", body: "json" },
};

function transferFile({ settings, order = ["de", "en"], ...collections }: File): Uint8Array {
  const multi = Object.entries(collections).map(
    ([name, documents]) => [name, Object.entries(documents).map(([id, locales]) => ({ id, locales }))] as const,
  );
  const areas = Object.fromEntries(
    multi.map(([name, documents]) => [
      name,
      {
        kind: "multi",
        locales: order,
        fields: FILE_FIELDS[name] ?? { title: "text", status: "enum" },
        count: documents.length,
        ...(name === "stories" ? { hiddenBlocksOmitted: ["body"] } : {}),
      },
    ]),
  );
  const content: Record<string, unknown> = {
    ...Object.fromEntries(multi),
    ...(settings === undefined ? {} : { settings: [{ locales: settings }] }),
  };
  const single =
    settings === undefined
      ? {}
      : { settings: { kind: "single", locales: ["de", "en"], fields: { title: "text" }, count: 1 } };
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: { content: { ...areas, ...single }, users: { count: 0 } },
  };
  return new TextEncoder().encode(JSON.stringify({ manifest, content, media: [], users: [] }));
}

class Job {
  readonly kestrel: Kestrel;
  private readonly as: Record<string, string>;
  private readonly id: string;

  private constructor(kestrel: Kestrel, as: Record<string, string>, id: string) {
    this.kestrel = kestrel;
    this.as = as;
    this.id = id;
  }

  static async checked(kestrel: Kestrel, file: File, mode = "migration"): Promise<Job> {
    const seeded = await kestrel.run("seedUser", {
      trigger: { kind: "event", name: "seed" },
      body: {
        username: `pat-${mode}-${String(Math.random()).slice(2)}`,
        password: "a long enough password",
        roles: ["publisher"],
      },
    });
    const as = { "x-user-id": String(record(seeded.result).id) };
    const data = transferFile(file);
    const created = await kestrel.run("createUpload", {
      trigger: http,
      headers: as,
      body: { size: data.length, sha256: createHash("sha256").update(data).digest("hex") },
    });
    const job = new Job(kestrel, as, String(record(created.result).id));
    await job.run("uploadPart", {
      payload: { part: "0" },
      files: [{ field: "file", filename: "site.json", contentType: "application/json", data }],
    });
    await job.run("stage");
    await job.run("checkTransfer", { body: { mode } });
    await job.until("checked");
    return job;
  }

  private async run(pipeline: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const done = await this.kestrel.run(pipeline, {
      trigger: http,
      headers: this.as,
      params: { id: this.id },
      ...input,
    });
    expect(done.status, `${pipeline}: ${done.error ?? ""}`).toBe(200);
    return record(done.result);
  }

  private async until(phase: string): Promise<void> {
    for (let round = 0; round < 400; round++) {
      await this.kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
      await new Promise((resolve) => setTimeout(resolve, 2));
      if ((await this.run("readJob")).phase === phase) return;
    }
    throw new Error(`the job never reached ${phase}`);
  }

  async confirm(
    conflictMode = "skip",
    options: { includeBroken?: boolean; removeHiddenBlocks?: boolean } = {},
  ): Promise<ReportEntry[]> {
    await this.run("confirmTransfer", { body: { conflictMode, ...options } });
    await this.until("finished");
    return this.report();
  }

  async cancel(): Promise<void> {
    await this.run("cancelTransfer");
  }

  async retry(): Promise<ReportEntry[]> {
    await this.run("retryTransfer");
    await this.until("finished");
    return this.report();
  }

  async start(conflictMode: string, end: string): Promise<ReportEntry[]> {
    await this.run("confirmTransfer", { body: { conflictMode } });
    await this.until(end);
    return this.report();
  }

  async report(): Promise<ReportEntry[]> {
    return boundaryCast<ReportEntry[]>((await this.run("readReport", { query: { limit: "500" } })).items, "json");
  }

  async job(): Promise<{ broken: BrokenSummary; incomplete: IncompleteSummary }> {
    return boundaryCast<{ broken: BrokenSummary; incomplete: IncompleteSummary }>(await this.run("readJob"), "json");
  }

  async counts(choice: keyof OverwriteCounts = "neither"): Promise<IncompleteCounts> {
    return (await this.job()).incomplete.total[choice];
  }

  async stored(type: string, id?: string, locale = "de"): Promise<ContentDocument | null> {
    return expectOk(await this.content().get(type, id, { locale }));
  }

  content(): Content {
    return this.kestrel.contracts.get(CONTENT);
  }
}

const outcomes = (entries: ReportEntry[]) =>
  entries.map(({ outcome, reason }) =>
    outcome === "skipped" || outcome === "failed" ? `${outcome}: ${String(reason)}` : outcome,
  );

describe("transfer/default importing entries with empty required fields", () => {
  it("names the entries, their fields and what becomes of them before anything is written", async () => {
    const job = await Job.checked(await boot(), {
      pages: { [ONE]: { de: GAP, en: LIVE }, [TWO]: { de: LIVE } },
      settings: { de: { title: "" } },
    });
    const [german, english, two, settings] = await job.report();
    expect(german?.problems.incomplete).toEqual({
      action: "offline",
      gaps: [{ locale: "de", paths: ["/title"], total: 1 }],
      total: 1,
    });
    expect(english?.problems.incomplete).toBeUndefined();
    expect(two?.problems.incomplete).toBeUndefined();
    expect(settings?.problems.incomplete).toMatchObject({ action: "skip" });
    expect(await job.counts()).toEqual({ skipped: 1, skippedOverwrite: 1, offline: 1, offlineOverwrite: 1 });
    expect(expectOk(await job.content().list("pages")).total).toBe(0);
  });

  it("lets the incomplete language arrive offline with a line in the report, and everything else live", async () => {
    const job = await Job.checked(await boot(), {
      pages: { [ONE]: { de: GAP, en: LIVE }, [TWO]: { de: LIVE } },
      settings: { de: { title: "" } },
    });
    const entries = await job.confirm();
    expect(outcomes(entries)).toEqual(["created", "updated", "created", "skipped: incomplete"]);
    expect(entries[0]?.notes).toEqual([
      { reason: "incomplete", document: ONE, locale: "de", field: "status", value: "published", written: "draft" },
    ]);
    expect(entries.slice(1).flatMap((entry) => entry.notes)).toEqual([]);
    expect(await job.stored("pages", ONE)).toMatchObject({ status: "draft", title: null });
    expect(await job.stored("pages", ONE, "en")).toMatchObject({ status: "published" });
    expect(await job.stored("pages", TWO)).toMatchObject({ status: "published" });
    expect(await job.stored("settings")).toBeNull();
  });

  it("replaces nothing that is live by something incomplete, not even when it may overwrite", async () => {
    const kestrel = await boot();
    const file = { news: { [ONE]: { de: LIVE }, [TWO]: { de: LIVE } }, settings: { de: { title: "Seite" } } };
    await (await Job.checked(kestrel, file)).confirm();
    const job = await Job.checked(kestrel, {
      news: { [ONE]: { de: GAP }, [TWO]: { de: { ...LIVE, title: "Neu" } } },
      settings: { de: { title: "" } },
    });
    expect(await job.counts()).toEqual({ skipped: 0, skippedOverwrite: 2, offline: 0, offlineOverwrite: 0 });
    const before = await job.stored("news", ONE);
    expect(outcomes(await job.confirm("overwrite"))).toEqual(["skipped: incomplete", "updated", "skipped: incomplete"]);
    expect(await job.stored("news", ONE)).toEqual(before);
    expect(await job.stored("news", TWO)).toMatchObject({ title: "Neu", status: "published" });
    expect(await job.stored("settings")).toMatchObject({ title: "Seite" });
  });

  it("says that a stored entry is changed, not incomplete, where the import does not overwrite", async () => {
    const kestrel = await boot();
    await (
      await Job.checked(kestrel, { news: { [ONE]: { de: LIVE } }, settings: { de: { title: "Seite" } } })
    ).confirm();
    const job = await Job.checked(kestrel, {
      news: { [ONE]: { de: GAP, en: GAP }, [TWO]: { de: LIVE } },
      settings: { de: { title: "" } },
    });
    expect((await job.report()).map((entry) => [entry.check, entry.problems.incomplete?.action])).toEqual([
      ["changed", "skip"],
      ["new", "offline"],
      ["new", undefined],
      ["changed", "skip"],
    ]);
    expect(await job.counts()).toEqual({ skipped: 0, skippedOverwrite: 2, offline: 1, offlineOverwrite: 1 });
    expect(outcomes(await job.confirm())).toEqual(["skipped: changed", "updated", "created", "skipped: changed"]);
    expect(await job.stored("news", ONE)).toMatchObject(LIVE);
    expect(await job.stored("news", ONE, "en")).toMatchObject({ title: "", status: "draft" });
    expect(await job.stored("settings")).toMatchObject({ title: "Seite" });
  });

  it("still takes the complete translation of a stored document whose own entry is left out", async () => {
    const kestrel = await boot();
    await (await Job.checked(kestrel, { news: { [ONE]: { de: LIVE } } })).confirm();
    const job = await Job.checked(kestrel, { news: { [ONE]: { de: GAP, en: LIVE } } });
    const planned = (await job.report()).map((entry) => entry.overwrite?.action);
    const entries = await job.confirm("overwrite");
    expect(outcomes(entries)).toEqual(["skipped: incomplete", "updated"]);
    expect(planned).toEqual(["skip", "write"]);
    expect(await job.stored("news", ONE)).toMatchObject({ title: "Voll", status: "published" });
    expect(await job.stored("news", ONE, "en")).toMatchObject({ status: "published" });
  });

  it("counts apart what only an overwriting import writes offline", async () => {
    const kestrel = await boot();
    await (await Job.checked(kestrel, { news: { [ONE]: { de: { title: "Alt", status: "draft" } } } })).confirm();
    const job = await Job.checked(kestrel, { news: { [ONE]: { de: GAP } } });
    expect(await job.counts()).toEqual({ skipped: 0, skippedOverwrite: 0, offline: 0, offlineOverwrite: 1 });
    expect(outcomes(await job.confirm("overwrite"))).toEqual(["updated"]);
    expect(await job.stored("news", ONE)).toMatchObject({ status: "draft", title: null });
  });

  it.each([
    ["skip", "neither", { includeBroken: false }, { broken: 2, skipped: 0, offline: 1 }],
    ["skip", "includeBroken", { includeBroken: true }, { broken: 0, skipped: 0, offline: 2 }],
    [
      "overwrite",
      "neither",
      { includeBroken: false, removeHiddenBlocks: false },
      { broken: 4, skipped: 2, offline: 1 },
    ],
    [
      "overwrite",
      "includeBroken",
      { includeBroken: true, removeHiddenBlocks: false },
      { broken: 0, skipped: 2, offline: 2 },
    ],
    [
      "overwrite",
      "removeHiddenBlocks",
      { includeBroken: false, removeHiddenBlocks: true },
      { broken: 4, skipped: 2, offline: 2 },
    ],
    ["overwrite", "both", { includeBroken: true, removeHiddenBlocks: true }, { broken: 0, skipped: 2, offline: 4 }],
  ] as const)(
    "counts for conflictMode %s with %s what the report of that import then says, every entry once",
    async (conflictMode, choice, options, expected) => {
      const kestrel = await boot();
      const uuid = (n: number): string => `1d1d1d1d-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const dead = { body: [{ type: "text", text: `kestrel:pages:${THREE}` }] };
      const hidden = { body: [{ type: "text", hidden: true }] };
      const stories = (entries: Record<string, unknown>[]) => ({
        stories: Object.fromEntries(entries.map((entry, n) => [uuid(n), { de: entry }])),
      });
      const draft = { title: "Alt", status: "draft" };
      await (
        await Job.checked(
          kestrel,
          stories([LIVE, { ...LIVE, ...hidden }, { ...draft, ...hidden }, { ...draft, ...hidden }, draft]),
        )
      ).confirm();
      const job = await Job.checked(
        kestrel,
        stories([
          GAP,
          { ...GAP, ...dead },
          GAP,
          { ...GAP, ...dead },
          { ...draft, ...dead },
          { ...GAP, ...dead },
          GAP,
          { ...LIVE, ...dead },
          LIVE,
        ]),
      );
      const { broken, incomplete } = await job.job();
      const counts = incomplete.total[choice];
      const entries = await job.confirm(conflictMode, options);
      const ended = (test: (entry: ReportEntry) => boolean): number => entries.filter(test).length;
      expect({
        broken: ended(({ reason }) => reason === "broken-reference"),
        skipped: ended(({ reason }) => reason === "incomplete"),
        offline: ended(({ notes }) => notes.some(({ reason }) => reason === "incomplete")),
      }).toEqual(expected);
      const counted =
        conflictMode === "overwrite"
          ? {
              broken: broken.total.skippedOverwrite,
              skipped: counts.skippedOverwrite,
              offline: counts.offlineOverwrite,
            }
          : { broken: broken.total.skipped, skipped: counts.skipped, offline: counts.offline };
      expect({ ...counted, ...(options.includeBroken ? { broken: 0 } : {}) }).toEqual(expected);
    },
  );

  it("holds a document offline as a whole, with all its languages, when they share the state", async () => {
    const job = await Job.checked(await boot(), {
      articles: { [ONE]: { de: LIVE, en: GAP }, [TWO]: { en: LIVE, de: LIVE } },
    });
    const checked = await job.report();
    expect(checked[0]?.problems.incomplete).toEqual({
      action: "offline",
      shared: true,
      gaps: [{ locale: "en", paths: ["/title"], total: 1 }],
      total: 1,
    });
    expect(await job.counts()).toMatchObject({ skipped: 0, skippedOverwrite: 0, offline: 2 });
    const entries = await job.confirm();
    expect(outcomes(entries)).toEqual(["created", "updated", "created", "updated"]);
    expect(entries[0]?.notes).toMatchObject([{ reason: "incomplete", locale: "de", written: "draft" }]);
    expect(await job.stored("articles", ONE)).toMatchObject({ status: "draft", title: "Voll" });
    expect(await job.stored("articles", ONE, "en")).toMatchObject({ title: "" });
    expect(await job.stored("articles", TWO)).toMatchObject({ status: "published" });
  });

  it("names the gaps under a new id in import mode, where every entry starts in the initial state", async () => {
    const job = await Job.checked(await boot(), { pages: { [ONE]: { de: GAP }, [TWO]: { de: LIVE } } }, "import");
    expect(await job.counts()).toEqual({ skipped: 0, skippedOverwrite: 0, offline: 1, offlineOverwrite: 1 });
    const entries = await job.confirm();
    expect(outcomes(entries)).toEqual(["created", "created"]);
    expect(entries.map((entry) => entry.notes.length)).toEqual([1, 0]);
    expect(expectOk(await job.content().list("pages", { status: "published" })).total).toBe(0);
  });

  it("leaves an entry alone whose document somebody took live after the check", async () => {
    const kestrel = await boot();
    await (await Job.checked(kestrel, { news: { [ONE]: { de: { title: "Alt", status: "draft" } } } })).confirm();
    const job = await Job.checked(kestrel, { news: { [ONE]: { de: GAP } } });
    expectOk(await job.content().update("news", ONE, { status: "published" }, { locale: "de" }));
    expect(outcomes(await job.confirm("overwrite"))).toEqual(["skipped: changed-since-check"]);
    expect(await job.stored("news", ONE)).toMatchObject({ title: "Alt", status: "published" });
  });

  it("leaves a new language with a gap out whose document went live between the check and the import", async () => {
    const kestrel = await boot();
    await (await Job.checked(kestrel, { articles: { [ONE]: { en: { title: "Old", status: "draft" } } } })).confirm();
    const job = await Job.checked(kestrel, { articles: { [ONE]: { de: { title: "" } } } });
    expectOk(await job.content().update("articles", ONE, { status: "published" }, { locale: "en" }));
    const entries = await job.confirm("overwrite");
    expect(outcomes(entries)).toEqual(["skipped: incomplete"]);
    expect(entries[0]?.problems.incomplete).toEqual({
      action: "skip",
      gaps: [{ locale: "de", paths: ["/title"], total: 1 }],
      total: 1,
    });
    expect(await job.stored("articles", ONE, "en")).toMatchObject({ title: "Old", status: "published" });
  });
});

describe("transfer/default completing a stored draft whose languages share the state", () => {
  const HELD = { reason: "incomplete", document: ONE, field: "status", value: "published", written: "draft" };
  const text = (title: string) => ({ title, status: "published" });

  async function draft(texts: Record<string, string>, locales = ["de", "en"]): Promise<Kestrel> {
    const kestrel = await boot({ locales });
    const stored = Object.fromEntries(
      Object.entries(texts).map(([locale, title]) => [locale, { title, status: "draft" }]),
    );
    await (await Job.checked(kestrel, { order: locales, articles: { [ONE]: stored } })).confirm();
    return kestrel;
  }

  const ORDERS = [
    ["de", "en"],
    ["en", "de"],
  ];

  it.each(ORDERS)(
    "takes it live with the entry that fills the last gap and leaves no note, listed %s, %s",
    async (...order) => {
      const kestrel = await draft({ de: "Alt", en: "" });
      const job = await Job.checked(kestrel, { order, articles: { [ONE]: { de: text("Neu"), en: text("New") } } });
      expect(await job.counts()).toEqual({ skipped: 0, skippedOverwrite: 0, offline: 0, offlineOverwrite: 0 });
      const entries = await job.confirm("overwrite");
      expect(entries.map((entry) => [entry.locale, entry.outcome, entry.notes])).toEqual([
        ["de", "updated", []],
        ["en", "updated", []],
      ]);
      expect(await job.stored("articles", ONE, "en")).toMatchObject({ title: "New", status: "published" });
    },
  );

  it.each([
    [false, ["updated", "skipped: broken-reference"], [{ ...HELD, locale: "de" }], "draft"],
    [true, ["updated", "updated"], [], "published"],
  ])(
    "names in the report, not in the counts, the entry that stays offline where the options leave out the language that fills the gap: includeBroken %s",
    async (includeBroken, ended, notes, state) => {
      const kestrel = await boot();
      await (
        await Job.checked(kestrel, {
          essays: { [ONE]: { de: { title: "Alt", status: "draft" }, en: { title: "", status: "draft" } } },
        })
      ).confirm();
      const job = await Job.checked(kestrel, {
        essays: {
          [ONE]: { de: text("Neu"), en: { ...text("New"), body: [{ type: "text", text: `kestrel:pages:${THREE}` }] } },
        },
      });
      expect(await job.counts(includeBroken ? "includeBroken" : "neither")).toEqual({
        skipped: 0,
        skippedOverwrite: 0,
        offline: 0,
        offlineOverwrite: 0,
      });
      const entries = await job.confirm("overwrite", { includeBroken });
      expect(outcomes(entries)).toEqual(ended);
      expect(entries.flatMap((entry) => entry.notes)).toEqual(notes);
      expect(await job.stored("essays", ONE)).toMatchObject({ title: "Neu", status: state });
    },
  );

  it.each(ORDERS)(
    "keeps it offline and says so when the entry with the missing text fails, listed %s, %s",
    async (...order) => {
      const kestrel = await draft({ de: "Alt", en: "" });
      const job = await Job.checked(kestrel, { order, articles: { [ONE]: { de: text("Neu"), en: text(REFUSED) } } });
      const entries = await job.confirm("overwrite");
      expect(entries.map((entry) => [entry.locale, entry.outcome, entry.notes])).toEqual([
        ["de", "updated", [{ ...HELD, locale: "de" }]],
        ["en", "failed", []],
      ]);
      expect(await job.stored("articles", ONE)).toMatchObject({ title: "Neu", status: "draft" });
      expect(await job.stored("articles", ONE, "en")).toMatchObject({ title: "" });
    },
  );

  it.each(ORDERS)(
    "keeps it offline and says so when the job is cancelled before that entry ran, listed %s, %s",
    async (...order) => {
      const kestrel = await draft({ de: "Alt", en: "" });
      const job = await Job.checked(kestrel, { order, articles: { [ONE]: { de: text("Neu"), en: text("New") } } });
      beforeWrite = async () => {
        beforeWrite = undefined;
        await job.cancel();
      };
      const running = () => job.report().then((entries) => entries.some((entry) => entry.outcome === null));
      await job.start("overwrite", "cancelled");
      await expect.poll(running).toBe(false);
      const entries = await job.report();
      expect(entries.map((entry) => [entry.locale, entry.outcome, entry.notes])).toEqual([
        ["de", "updated", [{ ...HELD, locale: "de" }]],
        ["en", "cancelled", []],
      ]);
      expect(await job.stored("articles", ONE)).toMatchObject({ title: "Neu", status: "draft" });
      expect(await job.stored("articles", ONE, "en")).toMatchObject({ title: "" });
    },
  );

  it("goes live with the retry of the failed entry, and the note is gone", async () => {
    const kestrel = await draft({ de: "Alt", en: "" });
    let refuse = true;
    const job = await Job.checked(kestrel, { articles: { [ONE]: { de: text("Neu"), en: text("New") } } });
    beforeWrite = async () => {
      if (refuse && (await job.stored("articles", ONE))?.title === "Neu") throw new Error("the target is down");
    };
    expect((await job.confirm("overwrite")).map((entry) => [entry.outcome, entry.notes.length])).toEqual([
      ["updated", 1],
      ["failed", 0],
    ]);
    refuse = false;
    expect((await job.retry()).map((entry) => [entry.outcome, entry.notes.length])).toEqual([
      ["updated", 0],
      ["updated", 0],
    ]);
    expect(await job.stored("articles", ONE)).toMatchObject({ status: "published" });
  });

  it("takes it live at once when no stored text has a gap, whatever becomes of the other entries", async () => {
    const kestrel = await draft({ de: "", en: "Old" });
    const job = await Job.checked(kestrel, { articles: { [ONE]: { de: text("Neu"), en: text(REFUSED) } } });
    expect((await job.confirm("overwrite")).map((entry) => [entry.outcome, entry.notes])).toEqual([
      ["updated", []],
      ["failed", []],
    ]);
    expect(await job.stored("articles", ONE, "en")).toMatchObject({ title: "Old", status: "published" });
  });

  it.each([
    ["live once all three languages are there", "Neuf", ["updated", "updated", "updated"], 0, "published"],
    ["offline while the third is missing", REFUSED, ["updated", "updated", "failed"], 1, "draft"],
  ])("takes a document in three languages %s", async (_, french, outcome, notes, state) => {
    const kestrel = await draft({ de: "Alt", en: "", fr: "" }, ["de", "en", "fr"]);
    const job = await Job.checked(kestrel, {
      order: ["de", "en", "fr"],
      articles: { [ONE]: { de: text("Neu"), en: text("New"), fr: text(french) } },
    });
    const entries = await job.confirm("overwrite");
    expect(entries.map((entry) => entry.outcome)).toEqual(outcome);
    expect(entries.map((entry) => entry.notes.length)).toEqual([notes, notes, 0]);
    expect(await job.stored("articles", ONE)).toMatchObject({ status: state });
  });

  it.each([
    ["Neu", ["created", "updated"], "published"],
    [REFUSED, ["failed: null", "skipped: parent-not-imported"], undefined],
  ])(
    "writes the default language of a new document first, wherever the file lists it: %s",
    async (german, outcome, state) => {
      const kestrel = await boot();
      const job = await Job.checked(kestrel, {
        order: ["en", "de"],
        articles: { [ONE]: { en: text("New"), de: text(german) } },
      });
      const entries = await job.confirm();
      expect(entries.map((entry) => entry.locale)).toEqual(["de", "en"]);
      expect(outcomes(entries)).toEqual(outcome);
      expect(entries.flatMap((entry) => entry.notes)).toEqual([]);
      expect((await job.stored("articles", ONE))?.status).toBe(state);
    },
  );
});

describe("transfer/default importing over a stored draft whose translation has a path and no title", () => {
  it("takes both languages live in one write with the imported texts, since the state is written with the last entry", async () => {
    const kestrel = await boot();
    await (
      await Job.checked(kestrel, {
        guides: {
          [ONE]: { de: { title: "Alt", slug: "alt", status: "draft" }, en: { slug: "about", status: "draft" } },
        },
      })
    ).confirm();
    const job = await Job.checked(kestrel, {
      guides: {
        [ONE]: {
          de: { title: "Neu", slug: "alt", status: "published" },
          en: { title: "About", slug: "about", status: "published" },
        },
      },
    });
    expect(outcomes(await job.confirm("overwrite"))).toEqual(["updated", "updated"]);
    expect(await job.stored("guides", ONE)).toMatchObject({
      title: "Neu",
      status: "published",
      _translations: { de: true, en: true },
    });
    expect(await job.stored("guides", ONE, "en")).toMatchObject({ title: "About", status: "published" });
  });
});

describe("transfer/default importing again over a language that has no address and no text", () => {
  it("leaves it alone, also where the document is found by a unique value", async () => {
    const guides = {
      ...TYPES.guides,
      fields: { ...TYPES.guides.fields, slug: { type: "slug", required: true, localized: true } },
    };
    const kestrel = await boot({ types: { ...TYPES, guides } });
    const file = (id: string) => ({
      guides: {
        [id]: {
          de: { title: "Alt", slug: "alt", code: "a", status: "draft" },
          en: { title: "", slug: null, status: "draft" },
        },
      },
    });
    expect(outcomes(await (await Job.checked(kestrel, file(ONE))).confirm())).toEqual(["created", "updated"]);
    for (const id of [ONE, TWO]) {
      const again = await Job.checked(kestrel, file(id));
      expect(
        (await again.report()).map(({ check }) => check),
        id,
      ).toEqual(["unchanged", "unchanged"]);
    }
  });
});

describe("transfer/default importing a type whose completeWhen refuses what its save pipelines do not judge", () => {
  const CLEARED_LIVE = { title: null, status: "published" };

  it("names the entry in the check that the import would refuse, new or over a stored draft, and writes the others", async () => {
    const kestrel = await boot();
    await (await Job.checked(kestrel, { posts: { [ONE]: { de: { title: "Alt", status: "draft" } } } })).confirm();
    const job = await Job.checked(kestrel, {
      posts: { [ONE]: { de: CLEARED_LIVE, en: LIVE }, [TWO]: { de: LIVE, en: CLEARED_LIVE } },
    });
    const checked = await job.report();
    expect(checked.map((entry) => entry.check)).toEqual(["invalid", "new", "new", "invalid"]);
    for (const entry of checked.filter(({ check }) => check === "invalid"))
      expect(entry.failure?.message).toContain('cannot be "published"');
    expect(outcomes(await job.confirm("overwrite"))).toEqual([
      "skipped: check-failed",
      "updated",
      "created",
      "skipped: check-failed",
    ]);
    expect(await job.stored("posts", ONE)).toMatchObject({ title: "Alt", status: "draft" });
    expect(await job.stored("posts", ONE, "en")).toMatchObject(LIVE);
  });

  it("imports a document whose required reference names a stored one that is refused, and none that names a refused new one", async () => {
    const kestrel = await boot();
    await (await Job.checked(kestrel, { posts: { [ONE]: { de: { title: "Alt", status: "draft" } } } })).confirm();
    const link = { de: { title: "Verweis", post: ONE } };
    const job = await Job.checked(kestrel, { posts: { [ONE]: { de: CLEARED_LIVE } }, links: { [TWO]: link } });
    expect(await job.report()).toMatchObject([{ check: "invalid" }, { check: "new" }]);
    expect(outcomes(await job.confirm("overwrite"))).toEqual(["skipped: check-failed", "created"]);
    const missing = await Job.checked(await boot(), { posts: { [ONE]: { de: CLEARED_LIVE } }, links: { [TWO]: link } });
    expect(await missing.report()).toMatchObject([
      { check: "invalid" },
      {
        check: "new",
        problems: { missing: [{ field: "post", target: "posts", id: ONE }] },
        overwrite: { action: "write", requires: ["includeBroken"] },
      },
    ]);
  });

  it("stores a relation to nothing with includeBroken and keeps the id, and without it skips the entry and what refers to it", async () => {
    const link = { de: { title: "Verweis", post: ONE } };
    const without = await Job.checked(await boot(), { links: { [TWO]: link } }, "migration");
    expect(outcomes(await without.confirm())).toEqual(["skipped: broken-reference"]);
    const job = await Job.checked(await boot(), { links: { [TWO]: link } }, "migration");
    const [entry] = await job.confirm("skip", { includeBroken: true });
    expect(entry).toMatchObject({
      outcome: "created",
      problems: { missing: [{ field: "post", target: "posts", id: ONE }] },
    });
    expect(await job.stored("links", TWO)).toMatchObject({ post: ONE });
  });

  it("leaves it to the import where workflow.guard still decides the state", async () => {
    const kestrel = await boot();
    const kept = await Job.checked(kestrel, { events: { [ONE]: { de: CLEARED_LIVE } } }, "import");
    expect((await kept.report()).map((entry) => entry.check)).toEqual(["new"]);
    expect(outcomes(await kept.confirm())).toEqual(["created"]);
    const job = await Job.checked(kestrel, { events: { [ONE]: { de: CLEARED_LIVE } } });
    const [entry] = await job.confirm();
    expect(entry).toMatchObject({ check: "new", outcome: "failed", failure: { code: "VALIDATION" } });
  });
});

describe("transfer/default refusing an entry in the check whose document is stored", () => {
  const STORED = { title: "Alt", slug: "alt", status: "draft" };
  const REFUSED_VALUE = { title: "Neu", slug: "alt", status: "archived" };
  const LINK = { [THREE]: { de: { title: "Verweis", post: TWO } } };

  async function storing(file: File): Promise<Kestrel> {
    const kestrel = await boot();
    await (await Job.checked(kestrel, file)).confirm();
    return kestrel;
  }

  it("imports its other languages and what refers to it, when the save refuses a value before anything reads what is stored", async () => {
    const job = await Job.checked(await storing({ posts: { [TWO]: { de: STORED } } }), {
      posts: { [TWO]: { de: REFUSED_VALUE, en: { title: "New", status: "draft" } } },
      links: LINK,
    });
    const checked = await job.report();
    expect(checked.map((entry) => entry.check)).toEqual(["invalid", "new", "new"]);
    expect(checked[0]?.failure?.message).toContain("status");
    expect(outcomes(await job.confirm("overwrite"))).toEqual(["skipped: check-failed", "updated", "created"]);
    expect(await job.stored("posts", TWO)).toMatchObject(STORED);
    expect(await job.stored("posts", TWO, "en")).toMatchObject({ title: "New" });
    expect(await job.stored("links", THREE)).toMatchObject({ post: TWO });
  });

  it("points a reference at the stored document with the same unique value, when the import gives new ids", async () => {
    const kestrel = await storing({ posts: { [ONE]: { de: STORED } } });
    const job = await Job.checked(kestrel, { posts: { [TWO]: { de: REFUSED_VALUE } }, links: LINK }, "import");
    expect((await job.report()).map((entry) => entry.check)).toEqual(["invalid", "new"]);
    const [, link] = await job.confirm("overwrite");
    expect(link?.outcome).toBe("created");
    expect(await job.stored("links", link?.targetId ?? "")).toMatchObject({ post: ONE });
  });

  it("imports the other language of a stored single", async () => {
    const job = await Job.checked(await storing({ settings: { de: { title: "Alt" } } }), {
      settings: { de: { title: null }, en: { title: "New" } },
    });
    expect(outcomes(await job.confirm("overwrite"))).toEqual(["skipped: incomplete", "updated"]);
    expect(await job.stored("settings")).toMatchObject({ title: "Alt" });
    expect(await job.stored("settings", undefined, "en")).toMatchObject({ title: "New" });
  });

  it("names the target as missing when nothing is stored", async () => {
    for (const mode of ["migration", "import"]) {
      const job = await Job.checked(
        await boot(),
        { posts: { [TWO]: { de: REFUSED_VALUE, en: { title: "New", status: "draft" } } }, links: LINK },
        mode,
      );
      expect(outcomes(await job.confirm())).toEqual([
        "skipped: check-failed",
        "skipped: parent-not-imported",
        "skipped: broken-reference",
      ]);
    }
  });
});

describe("transfer/default importing drafts whose required fields were cleared", () => {
  const CLEARED = { title: null, rank: 1 };

  it("lets a draft arrive under its id, in each language, as a save of the draft would leave it", async () => {
    const job = await Job.checked(await boot(), {
      notes: {
        [ONE]: { de: CLEARED, en: { title: "Full", rank: 1 } },
        [TWO]: { en: CLEARED, de: { title: "Voll", rank: 1 } },
      },
    });
    expect((await job.report()).map((entry) => entry.check)).toEqual(["new", "new", "new", "new"]);
    expect(outcomes(await job.confirm())).toEqual(["created", "updated", "created", "updated"]);
    expect(await job.stored("notes", ONE)).toMatchObject(CLEARED);
    expect(await job.stored("notes", ONE, "en")).toMatchObject({ title: "Full" });
    expect(await job.stored("notes", TWO)).toMatchObject({ title: "Voll" });
  });

  it.each([
    ["rank", "null in a shared field", { title: "Voll", rank: null }],
    ["rank", "a shared field the file leaves out", { title: "Voll" }],
    ["title", "a localized field the file leaves out", { rank: 1 }],
  ])("names %s in the check, which no save accepts empty: %s", async (field, _, de) => {
    const job = await Job.checked(await boot(), { notes: { [ONE]: { de }, [TWO]: { de: CLEARED } } });
    const checked = await job.report();
    expect(checked.map((entry) => entry.check)).toEqual(["invalid", "new"]);
    expect(checked[0]?.failure?.message).toContain(field);
    expect(outcomes(await job.confirm())).toEqual(["skipped: check-failed", "created"]);
  });

  it("takes null in a shared field where the target lets a save clear it", async () => {
    const job = await Job.checked(await boot({ rejectNullRequired: false }), {
      notes: { [ONE]: { de: { title: "Voll", rank: null } } },
    });
    expect(outcomes(await job.confirm())).toEqual(["created"]);
    expect(await job.stored("notes", ONE)).toMatchObject({ title: "Voll", rank: null });
  });

  it("lets a live entry with a cleared field arrive offline like one with an empty text", async () => {
    const job = await Job.checked(await boot(), { news: { [ONE]: { de: { title: null, status: "published" } } } });
    expect(await job.counts()).toEqual({ skipped: 0, skippedOverwrite: 0, offline: 1, offlineOverwrite: 1 });
    expect(outcomes(await job.confirm())).toEqual(["created"]);
    expect(await job.stored("news", ONE)).toMatchObject({ title: null, status: "draft" });
  });

  it.each([[null], [""]])("takes %j in a required text of every language as the empty text", async (title) => {
    const job = await Job.checked(await boot(), {
      posts: { [TWO]: { de: { title: "Alt", status: "draft" } } },
      links: { [ONE]: { de: { title, post: TWO } } },
    });
    expect(outcomes(await job.confirm())).toEqual(["created", "created"]);
    expect(await job.stored("links", ONE)).toMatchObject({ title: null, post: TWO });
  });

  it("names in the check a single whose required field the file leaves out, since no save of a single accepts that", async () => {
    const job = await Job.checked(await boot(), { settings: { de: {} } });
    const [entry] = await job.report();
    expect(entry?.check).toBe("invalid");
    expect(entry?.failure?.message).toMatch(/title/);
    expect(outcomes(await job.confirm())).toEqual(["skipped: check-failed"]);
  });
});
