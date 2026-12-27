import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type Logger, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import authn from "@michaelthielemann/kestrel-authn-multi";
import authz from "@michaelthielemann/kestrel-authz-roles";
import blobstore from "@michaelthielemann/kestrel-blobstore-filesystem";
import bulk, { deriveBulkPipelines, type BulkRoute } from "@michaelthielemann/kestrel-bulk-default";
import content from "@michaelthielemann/kestrel-content-default";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import events from "@michaelthielemann/kestrel-events-inmemory";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import revisions from "@michaelthielemann/kestrel-revisions-default";
import transfer, {
  deriveTransferPipelines,
  moduleOfSteps,
  type TransferRoute,
} from "@michaelthielemann/kestrel-transfer-default";
import validate from "@michaelthielemann/kestrel-validate-jsonschema";
import workflow from "@michaelthielemann/kestrel-workflow-default";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const PASSWORD = "a-long-enough-password";
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const text = (more: Record<string, unknown> = {}) => ({ type: "text", localized: true, ...more });
const STATUS = { type: "enum", options: ["draft", "published"] };
const NOTED = { title: text({ required: true }), remark: text(), sku: { type: "text" } };
const TYPES = {
  posts: { kind: "multi", fields: { ...NOTED, body: "json" } },
  guides: { kind: "multi", fields: NOTED },
  pages: {
    kind: "multi",
    fields: { title: text({ required: true }), proof: text({ required: true }), status: STATUS },
  },
  tasks: {
    kind: "multi",
    fields: {
      title: text({ required: true }),
      proof: { type: "text", required: true },
      topic: { type: "enum", options: ["one"] },
      status: STATUS,
    },
  },
  settings: { kind: "single", fields: { name: text(), remark: text(), sku: { type: "text", required: true } } },
};
const ENTRY = ["id", "createdAt", "updatedAt", "_translations", "_corrected"];
const GRANTS = {
  posts: [...ENTRY, "title", "_incomplete", "restore"],
  guides: [...ENTRY, "title", "_appliedCopy"],
  pages: [...ENTRY, "title", "status", "_workflow"],
  tasks: [...ENTRY, "title", "status", "_incomplete", "_unoffered"],
  settings: [...ENTRY, "name", "restore"],
};

const APPLIED_WHOLE = {
  notice: {
    code: "applied-fields",
    message: "The working copy was applied whole, with the fields this account may not see as it holds them.",
  },
};

const may = (type: string, verb = "write") => [...SIGNED, `authz.require:${type}.${verb}`, `authz.keepFields:${type}`];
const cut = (type: string) => `authz.fields:${type}?shape=item`;
const pipeline = (name: string, steps: PipelineDefinition["steps"]) => definePipeline({ name, steps });

const CHECK = "validate.check:posts.body";
const SAVE = [
  pipeline("createPost", [
    ...may("posts"),
    CHECK,
    { atomic: ["content.create:posts", "revisions.record:posts"] },
    cut("posts"),
  ]),
  pipeline("updatePost", [
    ...may("posts"),
    CHECK,
    { atomic: ["content.update:posts", "revisions.record:posts"] },
    cut("posts"),
  ]),
  pipeline("restorePost", [
    ...may("posts"),
    "content.loadTrash:posts?kind=document",
    { atomic: ["content.createWithId:posts?origin=trash", "content.dropTrash:posts"] },
    cut("posts"),
  ]),
  pipeline("restoreTask", [
    ...may("tasks"),
    "content.loadTrash:tasks?kind=document",
    {
      atomic: [
        "content.complete:tasks?status=published&initial=draft&origin=trash",
        "content.createWithId:tasks?origin=trash",
        "content.dropTrash:tasks",
      ],
    },
    cut("tasks"),
  ]),
  pipeline("setSettings", [
    ...may("settings"),
    { atomic: ["content.set:settings", "revisions.record:settings"] },
    cut("settings"),
  ]),
];
const BULK: BulkRoute[] = [
  { pipeline: "bulkUpdatePost", source: "updatePost", kind: "change", collection: "posts" },
  { pipeline: "bulkRestorePost", source: "restorePost", kind: "restore", collection: "posts" },
  { pipeline: "bulkRestoreTask", source: "restoreTask", kind: "restore", collection: "tasks" },
];
const TRANSFER: TransferRoute[] = [
  { pipeline: "importCreatePost", save: "createPost", kind: "create", collection: "posts" },
  { pipeline: "importUpdatePost", save: "updatePost", kind: "update", collection: "posts" },
  { pipeline: "importSettings", save: "setSettings", kind: "set", collection: "settings" },
];
const TRANSLATE_BACK = "content.update:posts?origin=trash";
const PIPELINES = [
  pipeline("login", ["authn.login"]),
  pipeline("createUser", [...SIGNED, "authz.require:users.manage", "authn.createUser"]),
  ...Object.keys(TYPES).map((type) =>
    pipeline(`stored.${type}`, [...SIGNED, "authz.require:all.read", `content.get:${type}`]),
  ),
  pipeline("readPost", [...SIGNED, "authz.require:posts.write", "content.get:posts", cut("posts")]),
  pipeline("postVersions", [...SIGNED, "revisions.list:posts"]),
  pipeline("settingsVersions", [...SIGNED, "revisions.list:settings"]),
  pipeline("restorePostVersion", [
    ...may("posts"),
    "revisions.restore:posts",
    { atomic: ["content.update:posts", "revisions.record:posts"] },
    "revisions.reportRestore",
    cut("posts"),
  ]),
  pipeline("restoreSettingsVersion", [
    ...may("settings"),
    "revisions.restore:settings",
    { atomic: ["content.set:settings", "revisions.record:settings"] },
    "revisions.reportRestore",
    cut("settings"),
  ]),
  pipeline("createGuide", [...may("guides"), "content.create:guides", cut("guides")]),
  pipeline("saveCopy", [...may("guides"), "revisions.saveCopy:guides"]),
  pipeline("storedCopy", [...SIGNED, "authz.require:all.read", "revisions.readCopy:guides"]),
  pipeline("applyCopy", [
    ...may("guides"),
    "revisions.applyCopy:guides",
    { atomic: ["content.update:guides", "revisions.dropCopy:guides"] },
    "revisions.reportCopy",
    cut("guides"),
  ]),
  pipeline("trashPost", [
    ...SIGNED,
    "authz.require:posts.write",
    { atomic: ["content.trash:posts", "content.remove:posts"] },
  ]),
  pipeline("trashTranslation", [
    ...may("posts"),
    { atomic: ["content.trashTranslation:posts", "content.removeTranslation:posts"] },
    cut("posts"),
  ]),
  pipeline("restoreTranslation", [
    ...may("posts"),
    "content.loadTrash:posts?kind=translation",
    { atomic: [TRANSLATE_BACK, "content.dropTrash:posts"] },
    cut("posts"),
  ]),
  pipeline("storePost", [...may("posts", "import"), "persistence.updateOne:posts", cut("posts")]),
  pipeline("createTask", [...may("tasks"), "content.create:tasks", cut("tasks")]),
  pipeline("storeTask", [...may("tasks", "import"), "persistence.updateOne:tasks", cut("tasks")]),
  pipeline("trashTask", [
    ...SIGNED,
    "authz.require:tasks.write",
    { atomic: ["content.trash:tasks", "content.remove:tasks"] },
  ]),
  pipeline("listTaskTrash", [...SIGNED, "authz.require:all.read", "content.listTrash:tasks"]),
  pipeline("startRestoreTask", [...SIGNED, "bulk.start:bulkRestoreTask?action=restore"]),
  pipeline("listTrash", [...SIGNED, "authz.require:all.read", "content.listTrash:posts"]),
  pipeline("createPage", [...may("pages"), { atomic: ["workflow.guard:pages", "content.create:pages"] }, cut("pages")]),
  pipeline("updatePage", [...may("pages"), { atomic: ["workflow.guard:pages", "content.update:pages"] }, cut("pages")]),
  pipeline("publishPage", [
    ...may("pages", "publish"),
    { atomic: ["workflow.apply:pages?transition=publish"] },
    cut("pages"),
  ]),
  pipeline("unpublishPage", [
    ...may("pages", "publish"),
    { atomic: ["workflow.apply:pages?transition=unpublish"] },
    cut("pages"),
  ]),
  ...["Update", "Restore"].map((action) =>
    pipeline(`start${action}`, [...SIGNED, `bulk.start:bulk${action}Post?action=${action.toLowerCase()}`]),
  ),
  pipeline("bulkJob", [...SIGNED, "bulk.job"]),
  pipeline("advanceBulkJobs", ["bulk.advance"]),
  ...["createUpload", "uploadPart", "stage", "check", "confirm", "job", "report"].map((step) =>
    pipeline(`transfer.${step}`, [...SIGNED, `transfer.${step}`]),
  ),
  pipeline("advanceTransfers", ["transfer.advance"]),
];

const HIDDEN = { remark: "Hidden remark", sku: "Hidden sku" };
type Row = Record<string, unknown>;
type Input = {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Row;
  files?: Array<{ field: string; filename: string; contentType: string; data: Uint8Array }>;
};
type Who = "owner" | "editor";

const dir = tempDir("kestrel-kept-fields-");
const lines: string[] = [];
const note = (...args: unknown[]) => void lines.push(inspect(args, { depth: 8 }));
const logger: Logger = { ...silentLogger, step: note, warn: note, error: note };
let kestrel: Kestrel;
const tokens: Record<Who, string> = { owner: "", editor: "" };

const run = (who: Who, name: string, input: Input = {}) =>
  kestrel.run(name, {
    trigger: { kind: "http", name: "test" },
    headers: { authorization: `Bearer ${tokens[who]}` },
    ...input,
    payload: { ...input.query, ...input.body },
  });

async function done(who: Who, name: string, input: Input = {}): Promise<Row> {
  const answer = await run(who, name, input);
  expect(answer.status, `${name}: ${answer.error ?? ""}`).toBe(200);
  const result = boundaryCast<Row>(answer.result, "json");
  if (who === "editor")
    expect(JSON.stringify(result), name).not.toMatch(/Hidden (?:remark|sku|proof)|"(?:remark|sku|proof)"/);
  return result;
}

const saved = (name: string, id: string, body: Row, who: Who = "editor") =>
  done(who, name, { params: { id }, body: { locale: "de", ...body } });
const stored = (type: string, id?: string, locale = "de") =>
  done("owner", `stored.${type}`, { ...(id === undefined ? {} : { params: { id } }), query: { locale } });

async function refusedFor(name: string, input: Input): Promise<{ error: string; details: Row }> {
  lines.length = 0;
  const { status, error = "", details } = await run("editor", name, input);
  expect(status, error).toBe(400);
  return { error, details: boundaryCast<Row>(details, "json") };
}

const created = async (name: string): Promise<string> =>
  String((await done("owner", name, { body: { locale: "de", title: "Titel", ...HIDDEN } })).id);
const post = () => created("createPost");

async function tick(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    for (const name of ["advanceBulkJobs", "advanceTransfers"])
      await kestrel.run(name, { trigger: { kind: "cron", name } });
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeAll(async () => {
  const bulkPipelines = deriveBulkPipelines(SAVE, BULK);
  const transferPipelines = deriveTransferPipelines(SAVE, TRANSFER, {
    moduleOf: moduleOfSteps([
      { name: "authz/roles", steps: ["authz.requireRole", "authz.require", "authz.keepFields", "authz.fields"] },
      { name: "validate/jsonschema", steps: ["validate.check"] },
    ]),
  });
  const modules: Array<[string, ModuleDefinition, Row]> = [
    ["store", persistence, { file: join(dir, "site.db") }],
    ["blobs", blobstore, { root: join(dir, "blobs") }],
    ["events", events, {}],
    ["direct", eventsDirect, {}],
    ["content", content, { types: TYPES, locales: ["de", "en"], defaultLocale: "de", trashRetentionDays: 30 }],
    ["revisions", revisions, { workingCopies: ["guides"] }],
    ["workflow", workflow, { collections: { pages: "default" } }],
    [
      "validate",
      validate,
      {
        schemas: {
          "posts.body": {
            type: "array",
            items: {
              oneOf: [
                {
                  type: "object",
                  properties: { type: { const: "prose" }, text: { type: "string" } },
                  required: ["type"],
                  additionalProperties: false,
                },
              ],
            },
          },
        },
      },
    ],
    [
      "authz",
      authz,
      {
        roles: {
          admin: ["*"],
          editor: ["posts.write", "guides.write", "pages.write", "pages.publish", "tasks.write", "settings.write"],
        },
        fields: { editor: GRANTS },
      },
    ],
    ["authn", authn, { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } }],
    ["bulk", bulk, { routes: BULK }],
    ["transfer", transfer, { routes: TRANSFER }],
  ];
  kestrel = await boot({
    config: {
      modules: modules.map(([use, , config]) => ({ use, config })),
      triggers: [...bulkPipelines.triggers, ...transferPipelines.triggers],
      http: null,
    },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: [...SAVE, ...bulkPipelines.pipelines, ...transferPipelines.pipelines, ...PIPELINES],
    logger,
  });
  await kestrel.start();
  const login = async (username: string) =>
    String(
      boundaryCast<Row>(
        (
          await kestrel.run("login", {
            trigger: { kind: "http", name: "test" },
            body: { username, password: PASSWORD },
          })
        ).result,
        "json",
      ).token,
    );
  tokens.owner = await login("owner");
  await done("owner", "createUser", { body: { username: "edda", password: PASSWORD, roles: ["editor"] } });
  tokens.editor = await login("edda");
});

afterAll(async () => {
  await kestrel?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("a write by an account that sees an entry in part", () => {
  beforeEach(async () => {
    await done("owner", "setSettings", {
      body: { locale: "en", name: "Name EN", remark: "Hidden remark EN", sku: "Hidden sku" },
    });
    await done("owner", "setSettings", { body: { locale: "de", name: "Name", ...HIDDEN } });
  });

  it("keeps the fields it does not see in a single entry, in the language it saves and in the shared ones", async () => {
    await done("editor", "setSettings", { body: { locale: "de", name: "Neu" } });
    expect(await stored("settings")).toMatchObject({ name: "Neu", ...HIDDEN });
    await done("editor", "setSettings", { body: { locale: "en", name: "New" } });
    expect(await stored("settings", undefined, "en")).toMatchObject({
      name: "New",
      remark: "Hidden remark EN",
      sku: "Hidden sku",
    });
    expect(await stored("settings")).toMatchObject({ name: "Neu", ...HIDDEN });
  });

  it("keeps them when it changes an entry of a collection or a translation of it", async () => {
    const id = await post();
    await saved("updatePost", id, { title: "Neu" });
    await saved("updatePost", id, { title: "New", locale: "en" });
    expect(await stored("posts", id)).toMatchObject({ title: "Neu", ...HIDDEN });
    expect(await stored("posts", id, "en")).toMatchObject({ title: "New", remark: null, sku: "Hidden sku" });
  });

  it.each([
    ["updatePost", { remark: "x" }],
    ["updatePost", { sku: null }],
    ["createPost", { remark: "x" }],
    ["setSettings", { remark: "x" }],
  ])("is refused by %s when it sends %o, and names what it sent", async (name, body) => {
    const id = await post();
    const input: Input = { ...(name === "updatePost" ? { params: { id } } : {}), body: { locale: "de", ...body } };
    const { error, details } = await refusedFor(name, input);
    const [field = ""] = Object.keys(body);
    expect(details).toEqual({
      reason: "kept-field",
      fields: [{ field, message: "must not be changed by this account" }],
    });
    expect(error).toContain(`"${field}"`);
    expect(await stored("posts", id)).toMatchObject({ title: "Titel", ...HIDDEN });
  });

  it("creates an entry without them, and learns no name when one of them is required", async () => {
    const created = await done("editor", "createPost", { body: { locale: "de", title: "Neu" } });
    expect(await stored("posts", String(created.id))).toMatchObject({ title: "Neu", remark: null, sku: null });
    const { error, details } = await refusedFor("createPage", { body: { locale: "de", title: "Neu" } });
    expect(details).toEqual({ reason: "kept-required" });
    expect(error).not.toContain("proof");
    expect(lines.join("\n")).toContain("proof");
  });

  it("saves a working copy that holds them, and publishes it whole", async () => {
    const params = { id: await created("createGuide") };
    const { updatedAt } = await stored("guides", params.id);
    const query = { expectedUpdatedAt: String(updatedAt) };
    expect(
      (await refusedFor("saveCopy", { params, query, body: { locale: "de", title: "Kopie", remark: "x" } })).details,
    ).toMatchObject({ reason: "kept-field", fields: [{ field: "remark" }] });
    const copy = await done("editor", "saveCopy", { params, query, body: { locale: "de", title: "Kopie" } });
    expect(copy.snapshot).toEqual({ title: "Kopie" });
    expect(await done("owner", "storedCopy", { params, query: { locale: "de" } })).toMatchObject({
      snapshot: { title: "Kopie", ...HIDDEN },
    });
    expect(
      (
        await done("editor", "applyCopy", {
          params,
          query: { locale: "de", expectedUpdatedAt: String(copy.updatedAt) },
        })
      )._appliedCopy,
    ).toEqual(APPLIED_WHOLE);
    expect(await stored("guides", params.id)).toMatchObject({ title: "Kopie", ...HIDDEN });
  });

  it("publishes what another account changed in them in the working copy", async () => {
    const params = { id: await created("createGuide") };
    const { updatedAt } = await stored("guides", params.id);
    const first = await done("owner", "saveCopy", {
      params,
      query: { expectedUpdatedAt: String(updatedAt) },
      body: { locale: "de", title: "Kopie", remark: "Hidden remark, changed", sku: "Hidden sku" },
    });
    const second = await done("editor", "saveCopy", {
      params,
      query: { expectedUpdatedAt: String(first.updatedAt) },
      body: { locale: "de", title: "Kopie 2" },
    });
    expect(
      (
        await done("editor", "applyCopy", {
          params,
          query: { locale: "de", expectedUpdatedAt: String(second.updatedAt) },
        })
      )._appliedCopy,
    ).toEqual(APPLIED_WHOLE);
    expect(await stored("guides", params.id)).toMatchObject({
      title: "Kopie 2",
      remark: "Hidden remark, changed",
      sku: "Hidden sku",
    });
  });

  it.each([
    ["posts", "restorePostVersion"],
    ["settings", "restoreSettingsVersion"],
  ])(
    "restores a version of %s with today's state of them, and says so whether or not it differs",
    async (type, restore) => {
      const id = type === "posts" ? await post() : String((await stored("settings")).id);
      const save = (body: Row, who: Who) =>
        type === "posts"
          ? saved("updatePost", id, body, who)
          : done(who, "setSettings", { body: { locale: "de", ...body } });
      const shown = type === "posts" ? "title" : "name";
      await save({ [shown]: "Zwei", remark: "Hidden remark, later", sku: "Hidden sku" }, "owner");
      const { items } = await done("owner", type === "posts" ? "postVersions" : "settingsVersions", {
        params: { id },
        query: { locale: "de" },
      });
      const versions = boundaryCast<Array<{ id: string }>>(items, "json");
      const notice = {
        code: "kept-fields",
        message: "A restore leaves the fields this account may not see as they are.",
      };
      for (const [version, title] of [
        [versions[1]?.id, type === "posts" ? "Titel" : "Name"],
        [versions[0]?.id, "Zwei"],
      ] as const) {
        const answer = await done("editor", restore, {
          params: { id, revisionId: version ?? "" },
          query: { locale: "de" },
        });
        expect(answer).toMatchObject({
          [shown]: title,
          restore: { revisionId: version, dropped: [], missing: [], notice },
        });
        expect(await stored(type, type === "posts" ? id : undefined)).toMatchObject({
          [shown]: title,
          remark: "Hidden remark, later",
          sku: "Hidden sku",
        });
      }
      const whole = await done("owner", restore, {
        params: { id, revisionId: versions[1]?.id ?? "" },
        query: { locale: "de" },
      });
      expect(whole).toMatchObject({ remark: "Hidden remark", restore: { dropped: [] } });
      expect(whole.restore).not.toHaveProperty("notice");
    },
  );

  it("brings an entry and a translation back from the trash whole", async () => {
    const id = await post();
    await saved("updatePost", id, { title: "New", remark: "Hidden remark EN", locale: "en" }, "owner");
    const trashed = async (name: string, locale: string): Promise<string> => {
      await done("editor", name, { params: { id }, query: { locale } });
      const { items } = await done("owner", "listTrash");
      return (
        boundaryCast<Array<{ id: string; documentId: string }>>(items, "json").find(
          ({ documentId }) => documentId === id,
        )?.id ?? ""
      );
    };
    await done("editor", "restoreTranslation", { params: { entry: await trashed("trashTranslation", "en") } });
    expect(await stored("posts", id, "en")).toMatchObject({
      title: "New",
      remark: "Hidden remark EN",
      sku: "Hidden sku",
    });
    await done("editor", "restorePost", { params: { entry: await trashed("trashPost", "de") } });
    expect(await stored("posts", id)).toMatchObject({ title: "Titel", ...HIDDEN });
  });

  it("keeps them in a bulk job, whose entries with one of them fail with the reason", async () => {
    const id = await post();
    const back = await post();
    await done("owner", "trashPost", { params: { id: back } });
    const { items: trash } = await done("owner", "listTrash");
    const entry = boundaryCast<Array<{ id: string; documentId: string }>>(trash, "json").find(
      ({ documentId }) => documentId === back,
    )?.id;
    const job = async (name: string, entries: Row[], body?: Row): Promise<string> =>
      String(
        boundaryCast<Row>(
          (
            await run("editor", name, {
              body: {
                requestKey: randomUUID(),
                selection: { kind: "entries", entries },
                ...(body === undefined ? {} : { body }),
              },
            })
          ).result,
          "json",
        ).id,
      );
    const { updatedAt } = await stored("posts", id);
    const jobs = [
      await job("startUpdate", [{ id, updatedAt }], { title: "Viele" }),
      await job("startRestore", [{ id: entry }]),
      await job("startUpdate", [{ id, updatedAt }], { remark: "x" }),
    ];
    const views = async () => {
      await tick();
      return Promise.all(
        jobs.map(async (jobId) =>
          boundaryCast<{ done: number; failures: { items: Array<{ code: string; details?: Row }> } }>(
            (await run("editor", "bulkJob", { params: { id: jobId } })).result,
            "json",
          ),
        ),
      );
    };
    await expect
      .poll(async () =>
        (await views()).map(
          (view) => `${view.done} ${view.failures.items.map(({ details }) => String(details?.reason)).join()}`,
        ),
      )
      .toEqual(["1 ", "1 ", "0 kept-field"]);
    expect(await stored("posts", id)).toMatchObject({ title: "Viele", ...HIDDEN });
    expect(await stored("posts", back)).toMatchObject({ title: "Titel", ...HIDDEN });
  });

  it("learns from a bulk restore no name of a hidden field that came back empty or with a value no longer offered", async () => {
    const restored = async (who: Who): Promise<Row> => {
      const id = String(
        (
          await done("owner", "createTask", {
            body: { title: "Titel", proof: "Beleg", topic: "one", status: "published" },
          })
        ).id,
      );
      await done("owner", "storeTask", { params: { id }, body: { proof: "", topic: "gone" } });
      await done("owner", "trashTask", { params: { id } });
      const { items } = await done("owner", "listTaskTrash");
      const entry = boundaryCast<Array<{ id: string; documentId: string }>>(items, "json").find(
        ({ documentId }) => documentId === id,
      )?.id;
      const job = await run(who, "startRestoreTask", {
        body: { requestKey: randomUUID(), selection: { kind: "entries", entries: [{ id: entry }] } },
      });
      const view = async () => {
        await tick();
        return boundaryCast<Row>(
          (await run(who, "bulkJob", { params: { id: String(boundaryCast<Row>(job.result, "json").id) } })).result,
          "json",
        );
      };
      await expect.poll(async () => (await view()).done).toBe(1);
      return view();
    };
    const whole = await restored("owner");
    expect(whole).toMatchObject({
      incomplete: { items: [{ _incomplete: { gaps: [{ paths: ["/proof"] }] } }] },
      unoffered: { items: [{ _unoffered: { gaps: [{ paths: ["/topic"] }] } }] },
    });
    expect(JSON.stringify(await restored("editor"))).not.toMatch(/proof|topic|gone/);
  });

  async function importing(who: Who, posts: Row[], settings: Row[], choice: Row) {
    const file = new TextEncoder().encode(
      JSON.stringify({
        manifest: {
          format: "kestrel-transfer",
          formatVersion: 1,
          kestrelVersion: "6.1.0",
          createdAt: "2026-12-01T10:00:00.000Z",
          areas: {
            content: {
              posts: {
                kind: "multi",
                locales: ["de"],
                fields: { title: "text", remark: "text", body: "json" },
                count: posts.length,
              },
              ...(settings.length === 0
                ? {}
                : { settings: { kind: "single", locales: ["de"], fields: { name: "text" }, count: 1 } }),
            },
            users: { count: 0 },
          },
        },
        content: { posts, ...(settings.length === 0 ? {} : { settings }) },
        media: [],
        users: [],
      }),
    );
    const { id: upload } = await done(who, "transfer.createUpload", {
      body: { size: file.length, sha256: createHash("sha256").update(file).digest("hex") },
    });
    const params = { id: String(upload) };
    await run(who, "transfer.uploadPart", {
      params,
      body: { part: "0" },
      files: [{ field: "file", filename: "site.json", contentType: "application/json", data: file }],
    });
    await run(who, "transfer.stage", { params });
    await run(who, "transfer.check", { params, body: { mode: "migration" } });
    const phase = async () => {
      await tick();
      return boundaryCast<Row>((await run(who, "transfer.job", { params })).result, "json").phase;
    };
    const report = async () =>
      boundaryCast<{ items: Array<{ outcome: string | null; problems: unknown; failure?: { reason?: string } }> }>(
        (await run(who, "transfer.report", { params })).result,
        "json",
      ).items;
    await expect.poll(phase).toBe("checked");
    const checked = await report();
    await run(who, "transfer.confirm", { params, body: choice });
    await expect.poll(phase).toBe("finished");
    return { checked, imported: await report() };
  }

  it("keeps them in an import, whose check says the same", async () => {
    const id = await post();
    const other = await post();
    const entries = [
      { id, locales: { de: { title: "Aus der Datei" } } },
      { id: other, locales: { de: { title: "Mit Notiz", remark: "x" } } },
      { id: randomUUID(), locales: { de: { title: "Neu aus der Datei" } } },
    ];
    const { checked, imported } = await importing("editor", entries, [{ locales: { de: { name: "Aus der Datei" } } }], {
      conflictMode: "overwrite",
    });
    expect(checked.map(({ failure }) => failure?.reason)).toEqual([undefined, "kept-field", undefined, undefined]);
    expect(imported.map(({ outcome, failure }) => [outcome, failure?.reason])).toEqual([
      ["updated", undefined],
      ["skipped", "kept-field"],
      ["created", undefined],
      ["updated", undefined],
    ]);
    expect(await stored("posts", id)).toMatchObject({ title: "Aus der Datei", ...HIDDEN });
    expect(await stored("posts", other)).toMatchObject({ title: "Titel", ...HIDDEN });
    expect(await stored("settings")).toMatchObject({ name: "Aus der Datei", ...HIDDEN });
  });

  it("keeps in an import what such a field holds that the site does not declare, and does not say whether the file holds the same", async () => {
    const body = [{ type: "gone", text: "GONE" }];
    const ids = [await post(), await post(), await post()];
    for (const id of ids) await done("owner", "storePost", { params: { id }, body: { body } });
    const texts = [{ title: "Neu" }, { title: "Neu", body }, { title: "Neu", body: [...body, { type: "prose" }] }];
    const posts = texts.map((de, n) => ({ id: ids[n], locales: { de } }));
    const { checked, imported } = await importing("editor", posts, [], {
      conflictMode: "overwrite",
      removeUndeclared: true,
    });
    expect(checked.map(({ problems, failure }) => [problems, failure?.reason])).toEqual([
      [{}, undefined],
      [{}, "kept-field"],
      [{}, "kept-field"],
    ]);
    expect(imported.map(({ outcome, failure }) => [outcome, failure?.reason])).toEqual([
      ["updated", undefined],
      ["skipped", "kept-field"],
      ["skipped", "kept-field"],
    ]);
    for (const [n, title] of ["Neu", "Titel", "Titel"].entries())
      expect(await stored("posts", ids[n])).toMatchObject({ title, body, ...HIDDEN });
    const whole = await importing("owner", posts, [], { conflictMode: "overwrite" });
    expect(whole.imported.map(({ outcome }) => outcome)).toEqual(["unchanged", "updated", "skipped"]);
  });

  it("runs a transition, and learns no name when one of them keeps the entry offline", async () => {
    const { id } = await done("owner", "createPage", { body: { locale: "de", title: "Titel", proof: "Hidden proof" } });
    const params = { id: String(id) };
    await done("editor", "publishPage", { params });
    expect(await stored("pages", params.id)).toMatchObject({ proof: "Hidden proof", status: "published" });
    await done("editor", "unpublishPage", { params });
    await saved("updatePage", params.id, { proof: "" }, "owner");
    const { error, details } = await refusedFor("publishPage", { params });
    expect(details).toEqual({ reason: "kept-required" });
    expect(error).not.toContain("proof");
    expect(lines.join("\n")).toContain("proof");
  });
});
