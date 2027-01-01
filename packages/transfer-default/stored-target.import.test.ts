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
import { CONTENT, type ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { EVENTS, type EventHandler, type Events } from "@michaelthielemann/kestrel-contracts/events";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "./derive.ts";
import type { ReportEntry } from "./control.ts";
import module from "./module.ts";

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => createFakeBlobstore(),
});

const eventsSideBySide = defineModule({
  name: "events/side-by-side",
  provides: [EVENTS],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup(): Promise<Events> {
    const handlers = new Map<string, EventHandler[]>();
    return {
      async emit(name, data) {
        for (const handler of handlers.get(name) ?? []) void handler(name, data);
      },
      on(name, handler) {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        return () => undefined;
      },
    };
  },
});

type Hook = (ctx: Context) => Promise<void>;
let beforeWrite: Hook | undefined;
let afterWrite: Hook | undefined;

const signIn = defineModule({
  name: "test/signin",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => ({}),
  steps: () => ({
    as: async (ctx: Context) =>
      ok({ ...ctx, identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: ["admin"] } } }),
    before: async (ctx: Context) => {
      await beforeWrite?.(ctx);
      return ok(ctx);
    },
    after: async (ctx: Context) => {
      await afterWrite?.(ctx);
      return ok(ctx);
    },
  }),
  describe: () => ({
    as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] },
    before: { summary: "what happens before the write", reads: [], writes: [] },
    after: { summary: "what happens after the write", reads: [], writes: [] },
  }),
});

const TYPES = {
  posts: {
    kind: "multi" as const,
    fields: {
      title: { type: "text" as const, required: true, localized: true },
      slug: { type: "slug" as const, unique: true },
      code: { type: "number" as const, unique: true },
      status: { type: "enum" as const, options: ["draft", "published"], required: true, localized: true },
      body: { type: "json" as const, localized: true },
    },
  },
  nodes: {
    kind: "multi" as const,
    fields: { title: { type: "text" as const, required: true }, next: { type: "ref" as const, to: "nodes" } },
  },
  settings: {
    kind: "single" as const,
    fields: { title: { type: "text" as const, required: true, localized: true }, owner: "text" as const },
  },
  links: {
    kind: "multi" as const,
    fields: {
      title: { type: "text" as const, required: true },
      post: { type: "ref" as const, to: "posts", required: true },
    },
  },
};

const SIGNED = ["authn.requireUser", "authz.requireRole"];
const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "createPost",
    steps: [...SIGNED, "authz.require:posts.write", { atomic: ["content.create:posts", "references.index:posts"] }],
  }),
  definePipeline({
    name: "updatePost",
    steps: [
      ...SIGNED,
      "authz.require:posts.write",
      "test.before",
      { atomic: ["content.update:posts", "references.index:posts"] },
      "test.after",
    ],
  }),
  definePipeline({
    name: "createNode",
    steps: [
      ...SIGNED,
      { atomic: ["references.check:nodes", "content.create:nodes", "references.index:nodes"] },
      "test.after",
    ],
  }),
  definePipeline({
    name: "updateNode",
    steps: [
      ...SIGNED,
      "test.before",
      { atomic: ["references.check:nodes", "content.update:nodes", "references.index:nodes"] },
    ],
  }),
  definePipeline({ name: "setSettings", steps: [...SIGNED, { atomic: ["content.set:settings"] }] }),
  definePipeline({
    name: "createLink",
    steps: [...SIGNED, { atomic: ["references.check:links", "content.create:links", "references.index:links"] }],
  }),
];

const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePost", save: "createPost", kind: "create", collection: "posts" },
  { pipeline: "importUpdatePost", save: "updatePost", kind: "update", collection: "posts" },
  { pipeline: "importCreateNode", save: "createNode", kind: "create", collection: "nodes" },
  { pipeline: "importUpdateNode", save: "updateNode", kind: "update", collection: "nodes" },
  { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
  { pipeline: "importCreateLink", save: "createLink", kind: "create", collection: "links" },
];

const TRANSFER: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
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

const LOOKUP = { moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]) };

const booted: Kestrel[] = [];

afterEach(async () => {
  beforeWrite = undefined;
  afterWrite = undefined;
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot({ stuckAfterSeconds = 60, sideBySide = false } = {}): Promise<Kestrel> {
  const derived = deriveTransferPipelines(SAVE, ROUTES, LOOKUP);
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { locales: ["de", "en", "fr"], defaultLocale: "de", types: TYPES },
        },
        {
          use: "@michaelthielemann/kestrel-references-default",
          config: {
            targets: { posts: { content: "posts" }, links: { content: "links" }, nodes: { content: "nodes" } },
          },
        },
        {
          use: "@michaelthielemann/kestrel-authz-roles",
          config: { roles: { writer: ["posts.*"], linker: ["links.*"] } },
        },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./signIn.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: "@michaelthielemann/kestrel-events-direct", config: {} },
        { use: "@michaelthielemann/kestrel-transfer-default", config: { routes: ROUTES, stuckAfterSeconds } },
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
      "@michaelthielemann/kestrel-events-inmemory": sideBySide ? eventsSideBySide : eventsInmemory,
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

const POST = "1b1b1b1b-0000-4000-8000-00000000001b";
const LINK = "1c1c1c1c-0000-4000-8000-00000000001c";

type Texts = Record<string, Record<string, unknown>>;
type Collections = Record<string, Array<{ id?: string; locales: Texts }>>;

const FIELDS: Record<string, Record<string, unknown>> = {
  posts: {
    kind: "multi",
    fields: { title: "text", slug: "slug", code: "number", status: "enum", body: "json" },
    hiddenBlocksOmitted: ["body"],
  },
  links: { kind: "multi", fields: { title: "text", post: "ref" } },
  nodes: { kind: "multi", fields: { title: "text", next: "ref" } },
  settings: { kind: "single", fields: { title: "text", owner: "text" } },
};

function transferFile(collections: Collections): Uint8Array {
  const areas = Object.fromEntries(
    Object.entries(collections).map(([name, documents]) => [
      name,
      { ...FIELDS[name], locales: ["de", "en", "fr"], count: documents.length },
    ]),
  );
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: { content: areas, users: { count: 0 } },
  };
  return new TextEncoder().encode(JSON.stringify({ manifest, content: collections, media: [], users: [] }));
}

const withLink = (post: Texts): Collections => ({
  posts: [{ id: POST, locales: post }],
  links: [{ id: LINK, locales: { de: { title: "Link", post: POST } } }],
});

interface Checked {
  report(): Promise<ReportEntry[]>;
  confirm(conflictMode: string): Promise<ReportEntry[]>;
  retry(): Promise<ReportEntry[]>;
}

const check = (kestrel: Kestrel, post: Texts, mode: string, role?: string): Promise<Checked> =>
  checkFile(kestrel, withLink(post), mode, role);

async function checkFile(
  kestrel: Kestrel,
  collections: Collections,
  mode = "migration",
  role = "writer",
): Promise<Checked> {
  const seeded = await kestrel.run("seedUser", {
    trigger: { kind: "event", name: "seed" },
    body: { username: `pat-${String(Math.random()).slice(2)}`, password: "a long enough password", roles: [role] },
  });
  const headers = { "x-user-id": String(record(seeded.result).id) };
  const data = transferFile(collections);
  const created = await kestrel.run("createUpload", {
    trigger: http,
    headers,
    body: { size: data.length, sha256: createHash("sha256").update(data).digest("hex") },
  });
  const params = { id: String(record(created.result).id) };
  const run = async (pipeline: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const done = await kestrel.run(pipeline, { trigger: http, headers, params, ...input });
    expect(done.status, `${pipeline}: ${done.error ?? ""}`).toBe(200);
    return record(done.result);
  };
  const until = async (phase: string): Promise<void> => {
    for (let round = 0; round < 1000; round++) {
      await kestrel.run("advanceTransfers", { trigger: { kind: "cron", name: "test" } });
      await new Promise((resolve) => setTimeout(resolve, 2));
      if ((await run("readJob")).phase === phase) return;
    }
    throw new Error(`the job never reached ${phase}`);
  };
  const report = async () =>
    boundaryCast<ReportEntry[]>((await run("readReport", { query: { limit: "500" } })).items, "json");
  await run("uploadPart", {
    payload: { part: "0" },
    files: [{ field: "file", filename: "site.json", contentType: "application/json", data }],
  });
  await run("stage");
  await run("checkTransfer", { body: { mode } });
  await until("checked");
  const finish = async (pipeline: string, input = {}) => {
    await run(pipeline, input);
    await until("finished");
    return report();
  };
  return {
    report,
    confirm: (conflictMode) => finish("confirmTransfer", { body: { conflictMode } }),
    retry: () => finish("retryTransfer"),
  };
}

const content = (kestrel: Kestrel) => kestrel.contracts.get(CONTENT);

async function store(kestrel: Kestrel, texts: Texts): Promise<string> {
  const { id } = expectOk(await content(kestrel).create("posts", texts.de ?? {}, { locale: "de" }));
  if (texts.en !== undefined) await edit(kestrel, id, "en", texts.en);
  return id;
}

const edit = async (
  kestrel: Kestrel,
  id: string,
  locale: string,
  fields: Record<string, unknown>,
  type = "posts",
): Promise<unknown> => expectOk(await content(kestrel).update(type, id, fields, { locale }));

const read = async (kestrel: Kestrel, id: string, locale: string): Promise<ContentDocument | null> =>
  expectOk(await content(kestrel).get("posts", id, { locale }));

const outcomes = (entries: ReportEntry[]) =>
  entries.map(({ outcome, reason }) => (outcome === "skipped" ? `${outcome}: ${String(reason)}` : outcome));

const GERMAN = { title: "Alt", slug: "alt", code: 1, status: "published" };
const ENGLISH = { title: "Old English", status: "published" };
const NEW_ENGLISH = { title: "New English", status: "draft" };
const OTHER = { title: "Andere", code: 7, status: "published" };

const FIRST = {
  refused: { title: "Neu", slug: "alt", status: "archived" },
  changed: { title: "Neu", slug: "alt", status: "published" },
  conflict: { title: "Neu", slug: "alt", code: 7, status: "published" },
  unchanged: { title: "Alt", slug: "alt", status: "published" },
};
const MODES = ["migration", "import"];
const CASES = MODES.flatMap((mode) =>
  (["refused", "changed", "unchanged"] as const).map((first) => [first, mode] as const),
);

describe("transfer/default importing a language of a document that is stored under another id", () => {
  it.each(CASES)(
    "leaves every stored text alone when nothing may be overwritten, the first language %s, mode %s",
    async (first, mode) => {
      const kestrel = await boot();
      const other = await store(kestrel, { de: OTHER });
      const id = await store(kestrel, { de: GERMAN, en: ENGLISH });
      const before = await Promise.all([read(kestrel, id, "de"), read(kestrel, id, "en"), read(kestrel, other, "de")]);
      const job = await check(kestrel, { de: FIRST[first], en: NEW_ENGLISH }, mode);
      const checked = await job.report();
      const written = await job.confirm("skip");
      expect(await Promise.all([read(kestrel, id, "de"), read(kestrel, id, "en"), read(kestrel, other, "de")])).toEqual(
        before,
      );
      expect(checked[1]?.check).toBe("changed");
      expect(outcomes(written)[1]).toBe("skipped: changed");
    },
  );

  it.each(CASES)(
    "adds a language that is empty there when nothing may be overwritten, the first language %s, mode %s",
    async (first, mode) => {
      const kestrel = await boot();
      await store(kestrel, { de: OTHER });
      const id = await store(kestrel, { de: GERMAN });
      const job = await check(kestrel, { de: FIRST[first], en: NEW_ENGLISH }, mode);
      expect((await job.report())[1]?.check).toBe("new");
      expect(outcomes(await job.confirm("skip"))[1]).toBe("updated");
      expect(await read(kestrel, id, "de")).toMatchObject(GERMAN);
      expect(await read(kestrel, id, "en")).toMatchObject(NEW_ENGLISH);
    },
  );

  it.each(
    CASES.flatMap(
      ([first, mode]) =>
        [
          [first, mode, "stored"],
          [first, mode, "empty"],
        ] as const,
    ),
  )("replaces it when it may overwrite, the first language %s, mode %s, the second %s", async (first, mode, second) => {
    const kestrel = await boot();
    await store(kestrel, { de: OTHER });
    const id = await store(kestrel, second === "stored" ? { de: GERMAN, en: ENGLISH } : { de: GERMAN });
    const job = await check(kestrel, { de: FIRST[first], en: NEW_ENGLISH }, mode);
    expect((await job.report())[1]?.overwrite?.action).toBe(second === "stored" ? "replace" : "write");
    const written = outcomes(await job.confirm("overwrite"));
    expect(written.slice(0, 2)).toEqual(
      {
        refused: ["skipped: check-failed", "updated"],
        changed: ["updated", "updated"],
        unchanged: ["unchanged", "updated"],
      }[first],
    );
    expect(await read(kestrel, id, "de")).toMatchObject(first === "changed" ? { ...GERMAN, title: "Neu" } : GERMAN);
    expect((await read(kestrel, id, "en"))?.title).toBe("New English");
  });

  const AMBIGUOUS = MODES.flatMap((mode) =>
    ["skip", "overwrite"].flatMap((conflictMode) =>
      ["stored", "empty"].map((second) => [mode, conflictMode, second] as const),
    ),
  );
  it.each(AMBIGUOUS)(
    "writes no language where two documents match the first one, and names both, mode %s, %s, the second language %s",
    async (mode, conflictMode, second) => {
      const kestrel = await boot();
      const other = await store(kestrel, { de: OTHER });
      const id = await store(kestrel, second === "stored" ? { de: GERMAN, en: ENGLISH } : { de: GERMAN });
      const texts = () =>
        Promise.all([id, other].flatMap((one) => ["de", "en"].map((locale) => read(kestrel, one, locale))));
      const before = await texts();
      const job = await check(kestrel, { de: FIRST.conflict, en: NEW_ENGLISH }, mode);
      const checked = await job.report();
      const written = await job.confirm(conflictMode);
      expect(await texts()).toEqual(before);
      expect(outcomes(written)).toEqual(["skipped: unique", "skipped: unique", "skipped: broken-reference"]);
      expect(
        checked.slice(0, 2).map((entry) => [entry.check, entry.problems.matches, entry.overwrite?.action]),
      ).toEqual([
        ["conflict", [id, other], "skip"],
        ["conflict", [id, other], "skip"],
      ]);
    },
  );

  it("calls a language unchanged that is stored there with the same values", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN, en: ENGLISH });
    const job = await check(kestrel, { de: FIRST.changed, en: ENGLISH }, "migration");
    expect((await job.report())[1]?.check).toBe("unchanged");
    expect(outcomes(await job.confirm("overwrite")).slice(0, 2)).toEqual(["updated", "unchanged"]);
    expect(await read(kestrel, id, "en")).toMatchObject(ENGLISH);
  });

  it("asks before it removes the hidden blocks that are stored in that language", async () => {
    const kestrel = await boot();
    const body = [{ type: "text", hidden: true }];
    const id = await store(kestrel, { de: GERMAN, en: { ...ENGLISH, body } });
    const job = await check(kestrel, { de: FIRST.unchanged, en: { ...NEW_ENGLISH, body: [] } }, "migration");
    const checked = await job.report();
    const written = await job.confirm("overwrite");
    expect(await read(kestrel, id, "en")).toMatchObject({ ...ENGLISH, body });
    expect(checked[1]?.problems.hiddenBlocks).toEqual([{ field: "body", count: 1 }]);
    expect(outcomes(written).slice(0, 2)).toEqual(["unchanged", "skipped: hidden-blocks"]);
  });

  it("leaves a field alone that all languages share, even when the language itself is empty", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN });
    const job = await check(kestrel, { de: FIRST.unchanged, en: { ...NEW_ENGLISH, code: 9 } }, "migration");
    const checked = await job.report();
    const written = await job.confirm("skip");
    expect(await read(kestrel, id, "de")).toMatchObject(GERMAN);
    expect(checked[1]?.check).toBe("changed");
    expect(outcomes(written).slice(0, 2)).toEqual(["unchanged", "skipped: changed"]);
    expect((await read(kestrel, id, "en"))?.title).toBeNull();
  });
});

describe("transfer/default importing a language of a document that is stored under the same id", () => {
  const same = async (kestrel: Kestrel, id: string, locales: Texts) => {
    const job = await checkFile(kestrel, { posts: [{ id, locales }] });
    const checked = (await job.report()).map((entry) => [entry.check, entry.targetId, entry.overwrite?.action]);
    return { id, checked, written: outcomes(await job.confirm("skip")) };
  };

  it.each(["was never translated", "was emptied on purpose"])(
    "calls a language new that %s, and fills it when nothing may be overwritten",
    async (why) => {
      const kestrel = await boot();
      const id = await store(kestrel, why === "was never translated" ? { de: GERMAN } : { de: GERMAN, en: ENGLISH });
      if (why === "was emptied on purpose") await edit(kestrel, id, "en", { title: null, status: null });
      const { checked, written } = await same(kestrel, id, { de: GERMAN, en: NEW_ENGLISH });
      expect(checked).toEqual([
        ["unchanged", id, "unchanged"],
        ["new", id, "write"],
      ]);
      expect(written).toEqual(["unchanged", "updated"]);
      expect(await read(kestrel, id, "en")).toMatchObject(NEW_ENGLISH);
    },
  );

  it("does so for the first language of the file too", async () => {
    const kestrel = await boot();
    const { id } = expectOk(await content(kestrel).create("posts", { ...GERMAN, ...ENGLISH }, { locale: "en" }));
    const { checked, written } = await same(kestrel, id, { de: GERMAN, en: ENGLISH });
    expect(checked).toEqual([
      ["new", id, "write"],
      ["unchanged", id, "unchanged"],
    ]);
    expect(written).toEqual(["updated", "unchanged"]);
    expect(await read(kestrel, id, "de")).toMatchObject(GERMAN);
  });

  it("calls it changed when a field differs that all languages share, and in a single", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN });
    const { checked, written } = await same(kestrel, id, { de: GERMAN, en: { ...NEW_ENGLISH, code: 9 } });
    expect([checked[1], written[1]]).toEqual([["changed", id, "replace"], "skipped: changed"]);
    expectOk(await content(kestrel).set("settings", { title: "Von Hand", owner: "Ada" }, { locale: "de" }));
    expect(
      outcomes(await (await checkFile(kestrel, { settings: [{ locales: { en: { title: "New" } } }] })).confirm("skip")),
    ).toEqual(["skipped: changed"]);
    expect(expectOk(await content(kestrel).get("settings", undefined, { locale: "de" }))).toMatchObject({
      title: "Von Hand",
      owner: "Ada",
    });
  });
});

describe("transfer/default finding the stored document of a refused entry", () => {
  const imported = async (kestrel: Kestrel, post: Record<string, unknown>, role?: string) => {
    const [, link] = await (await check(kestrel, { de: post }, "import", role)).confirm("overwrite");
    if (link === undefined) throw new Error("the report names no link");
    const stored = link.targetId === null ? null : expectOk(await content(kestrel).get("links", link.targetId));
    return { outcome: outcomes([link])[0], post: stored?.post ?? null };
  };

  it("finds it by a unique number too", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: OTHER });
    expect(await imported(kestrel, { title: "Neu", code: 7, status: "archived" })).toEqual({
      outcome: "created",
      post: id,
    });
  });

  it("names none when two unique fields lead to different documents", async () => {
    const kestrel = await boot();
    await store(kestrel, { de: OTHER });
    await store(kestrel, { de: GERMAN });
    expect(await imported(kestrel, { ...FIRST.conflict, status: "archived" })).toEqual({
      outcome: "skipped: broken-reference",
      post: null,
    });
  });

  it.each(MODES)(
    "tells somebody who may not write the collection nothing about a value they guess, mode %s",
    async (mode) => {
      const reports = [];
      for (const stored of [GERMAN, OTHER]) {
        const kestrel = await boot();
        await store(kestrel, { de: stored });
        const job = await check(kestrel, { de: { ...FIRST.changed, code: 1 }, en: NEW_ENGLISH }, mode, "linker");
        expect((await job.report())[0]?.failure?.code).toBe("FORBIDDEN");
        const entries = await job.confirm("overwrite");
        expect(outcomes(entries)).toEqual([
          "skipped: check-failed",
          "skipped: parent-not-imported",
          "skipped: broken-reference",
        ]);
        reports.push(entries.map((entry) => ({ ...entry, targetId: null })));
      }
      expect(reports[0]).toEqual(reports[1]);
    },
  );
});

describe("transfer/default going on with a job that notes no version of the stored documents", () => {
  const forget = async (kestrel: Kestrel) =>
    expectOk(await kestrel.contracts.get(PERSISTENCE).updateMany("transfer_entries", {}, { storedAt: null }));
  const NOT_NOTED = "version-not-noted";

  it("overwrites nothing, and names that as the cause", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN, en: ENGLISH });
    const job = await check(kestrel, { de: FIRST.unchanged, en: NEW_ENGLISH }, "migration");
    await forget(kestrel);
    expect(outcomes(await job.confirm("overwrite"))).toEqual(["unchanged", `skipped: ${NOT_NOTED}`, "created"]);
    expect(await read(kestrel, id, "en")).toMatchObject(ENGLISH);
  });

  it.each(
    MODES.flatMap((mode) => [
      [mode, "is as it was written"],
      [mode, "was changed"],
    ]),
  )(
    "mode %s, fills in the references that waited only where the rest of the document is unchanged: it %s",
    async (mode, rest) => {
      const kestrel = await boot();
      const job = await checkFile(
        kestrel,
        {
          nodes: [
            { id: POST, locales: { de: { title: "Eins", next: LINK } } },
            { id: LINK, locales: { de: { title: "Zwei", next: POST } } },
          ],
        },
        mode,
      );
      afterWrite = async (ctx) => {
        if (ctx.payload.title !== "Zwei") return;
        const first = expectOk(await content(kestrel).list("nodes", { title: "Eins" })).items[0]?.id ?? "";
        if (rest === "was changed") await edit(kestrel, first, "de", { title: "Von Hand" }, "nodes");
        await forget(kestrel);
      };
      const [first, second] = await job.confirm("skip");
      const stored = expectOk(await content(kestrel).get("nodes", first?.targetId ?? "", { locale: "de" }));
      expect([first?.outcome, first?.reason, stored?.title, stored?.next]).toEqual(
        rest === "was changed"
          ? ["deferred", NOT_NOTED, "Von Hand", null]
          : ["created", null, "Eins", second?.targetId],
      );
    },
  );
});

describe("transfer/default writing over what somebody changed after the check", () => {
  const SINCE = "skipped: changed-since-check";
  const EDITED = { title: "Edited English", status: "published" };
  const FRENCH = { title: "Nouveau", status: "draft" };

  it.each(MODES)("leaves a language alone that was empty in the check and is filled now, mode %s", async (mode) => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN });
    const job = await check(kestrel, { de: FIRST.unchanged, en: NEW_ENGLISH }, mode);
    expect((await job.report())[1]?.check).toBe("new");
    await edit(kestrel, id, "en", EDITED);
    const written = await job.confirm("skip");
    expect(await read(kestrel, id, "en")).toMatchObject(EDITED);
    expect(outcomes(written).slice(0, 2)).toEqual(["unchanged", SINCE]);
  });

  it("overwrites only the text the check compared with", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN, en: ENGLISH });
    const job = await check(kestrel, { de: FIRST.unchanged, en: NEW_ENGLISH }, "migration");
    await edit(kestrel, id, "en", EDITED);
    const written = await job.confirm("overwrite");
    expect(await read(kestrel, id, "en")).toMatchObject(EDITED);
    expect(outcomes(written).slice(0, 2)).toEqual(["unchanged", SINCE]);
  });

  it("notices it also when it wrote another language of the document since", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN });
    const job = await check(kestrel, { de: FIRST.unchanged, en: NEW_ENGLISH, fr: FRENCH }, "migration");
    await edit(kestrel, id, "fr", EDITED);
    beforeWrite = async (ctx) => {
      if (ctx.payload.title === FRENCH.title) throw new Error("the changed language is written");
    };
    const written = await job.confirm("skip");
    expect(outcomes(written).slice(0, 3)).toEqual(["unchanged", "updated", SINCE]);
    expect(await read(kestrel, id, "fr")).toMatchObject(EDITED);
  });

  it("still fills a language that is empty when only another one was changed", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN });
    const job = await check(kestrel, { de: FIRST.unchanged, en: NEW_ENGLISH }, "migration");
    await edit(kestrel, id, "de", { title: "Von Hand" });
    expect(outcomes(await job.confirm("skip")).slice(0, 2)).toEqual(["unchanged", "updated"]);
    expect(await read(kestrel, id, "en")).toMatchObject(NEW_ENGLISH);
    expect(await read(kestrel, id, "de")).toMatchObject({ title: "Von Hand" });
  });

  it("calls a language unchanged that somebody filled with the same values", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN });
    const job = await check(kestrel, { de: FIRST.unchanged, en: NEW_ENGLISH }, "migration");
    await edit(kestrel, id, "en", NEW_ENGLISH);
    expect(outcomes(await job.confirm("skip")).slice(0, 2)).toEqual(["unchanged", "unchanged"]);
  });

  it("notices a change between the start of the run and its write", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN });
    const job = await check(kestrel, { de: FIRST.unchanged, en: NEW_ENGLISH }, "migration");
    beforeWrite = async () => {
      beforeWrite = undefined;
      await edit(kestrel, id, "en", EDITED);
    };
    const written = await job.confirm("skip");
    expect(await read(kestrel, id, "en")).toMatchObject(EDITED);
    expect(outcomes(written).slice(0, 2)).toEqual(["unchanged", SINCE]);
  });

  it("leaves a single alone that was not stored in the check and is now", async () => {
    const kestrel = await boot();
    const job = await checkFile(kestrel, { settings: [{ locales: { de: { title: "Neu" }, en: { title: "New" } } }] });
    expectOk(await content(kestrel).set("settings", { title: "Von Hand", owner: "Ada" }, { locale: "de" }));
    const written = await job.confirm("skip");
    expect(expectOk(await content(kestrel).get("settings", undefined, { locale: "de" }))).toMatchObject({
      title: "Von Hand",
      owner: "Ada",
    });
    expect(outcomes(written)).toEqual([SINCE, SINCE]);
  });

  it("leaves a stored single alone that somebody changed after the check", async () => {
    const kestrel = await boot();
    const save = async (title: string) =>
      expectOk(await content(kestrel).set("settings", { title, owner: "Ada" }, { locale: "de" }));
    await save("Alt");
    const job = await checkFile(kestrel, { settings: [{ locales: { de: { title: "Neu", owner: "Ada" } } }] });
    await save("Von Hand");
    expect(outcomes(await job.confirm("overwrite"))).toEqual([SINCE]);
    expect(expectOk(await content(kestrel).get("settings", undefined, { locale: "de" }))).toMatchObject({
      title: "Von Hand",
    });
  });

  it("does not take its own writes for a change, with three languages side by side", async () => {
    const kestrel = await boot({ sideBySide: true });
    const id = await store(kestrel, { de: GERMAN, en: ENGLISH });
    let waiting = 2;
    let release = (): void => undefined;
    const both = new Promise<void>((resolve) => (release = resolve));
    beforeWrite = async (ctx) => {
      if (ctx.payload.title === "Neu") return;
      if (--waiting === 0) release();
      await both;
    };
    const job = await check(kestrel, { de: FIRST.changed, en: NEW_ENGLISH, fr: FRENCH }, "migration");
    expect(outcomes(await job.confirm("overwrite")).slice(0, 3)).toEqual(["updated", "updated", "updated"]);
    expect(await read(kestrel, id, "en")).toMatchObject(NEW_ENGLISH);
    expect(await read(kestrel, id, "fr")).toMatchObject(FRENCH);
  });

  it("does not take the write of a run that failed after it for a change, but takes a later one for it", async () => {
    const kestrel = await boot();
    const id = await store(kestrel, { de: GERMAN, en: ENGLISH });
    const job = await check(kestrel, { de: FIRST.changed, en: NEW_ENGLISH, fr: FRENCH }, "migration");
    afterWrite = async (ctx) => {
      if (ctx.payload.title !== "Neu") throw new Error("the step after the write fails");
    };
    expect(outcomes(await job.confirm("overwrite")).slice(0, 3)).toEqual(["updated", "failed", "failed"]);
    expect(await read(kestrel, id, "en")).toMatchObject(NEW_ENGLISH);
    afterWrite = undefined;
    expect(outcomes(await job.retry()).slice(0, 3)).toEqual(["updated", "updated", "updated"]);

    afterWrite = async () => {
      throw new Error("the step after the write fails");
    };
    const again = await check(kestrel, { de: FIRST.changed, en: { ...NEW_ENGLISH, title: "Newer English" } }, "import");
    expect(outcomes(await again.confirm("overwrite")).slice(0, 2)).toEqual(["unchanged", "failed"]);
    afterWrite = undefined;
    await edit(kestrel, id, "en", EDITED);
    expect(outcomes(await again.retry()).slice(0, 2)).toEqual(["unchanged", SINCE]);
    expect(await read(kestrel, id, "en")).toMatchObject(EDITED);
  });

  it("does not take the write of a run whose end never arrived for a change", async () => {
    const kestrel = await boot({ stuckAfterSeconds: 1, sideBySide: true });
    const id = await store(kestrel, { de: GERMAN });
    const job = await check(kestrel, { de: FIRST.changed, en: NEW_ENGLISH }, "migration");
    let runs = 0;
    let release = (): void => undefined;
    const lost = new Promise<void>((resolve) => (release = resolve));
    afterWrite = async (ctx) => {
      if (ctx.payload.title === "New English" && ++runs === 1) await lost;
    };
    const written = await job.confirm("overwrite");
    release();
    expect(runs).toBe(2);
    expect(outcomes(written).slice(0, 2)).toEqual(["updated", "updated"]);
    expect(await read(kestrel, id, "en")).toMatchObject(NEW_ENGLISH);
  });

  it.each(["before the run that fills in the references", "while it runs"])(
    "leaves a document alone that somebody changed %s",
    async (when) => {
      const kestrel = await boot();
      const job = await checkFile(kestrel, {
        nodes: [
          { id: POST, locales: { de: { title: "Eins", next: LINK } } },
          { id: LINK, locales: { de: { title: "Zwei", next: POST } } },
        ],
      });
      const change: Hook = async (ctx) => {
        if (ctx.params.id !== POST) return;
        beforeWrite = undefined;
        afterWrite = undefined;
        await edit(kestrel, POST, "de", { title: "Von Hand" }, "nodes");
      };
      if (when === "while it runs") beforeWrite = change;
      else afterWrite = change;
      const written = await job.confirm("skip");
      const stored = expectOk(await content(kestrel).get("nodes", POST, { locale: "de" }));
      expect(stored).toMatchObject({ title: "Von Hand", next: null });
      expect(written.map((entry) => [entry.outcome, entry.reason])).toEqual([
        ["deferred", "changed-since-check"],
        ["created", null],
      ]);
    },
  );
});
