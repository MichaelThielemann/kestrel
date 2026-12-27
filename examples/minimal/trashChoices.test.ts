import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import bulkModule, { deriveBulkPipelines, type BulkRoute } from "@michaelthielemann/kestrel-bulk-default";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type Schema = Record<string, unknown>;

const PASSWORD = "a-long-enough-password";
const SIGNED = ["authn.requireUser", "authz.requireRole", "authz.require:notes.write"];
const CHECKS = [
  "validate.check:notes.blocks",
  "validate.check:notes.tags",
  "validate.check:notes.link",
  "validate.check:notes.story",
];
const STORED = [...[...CHECKS, CHECKS[1] ?? ""].map((step) => `${step}?origin=trash`), "validate.sanitize:notes.story"];
const RESTORABLE = "content.requireRestorable:notes?liveField=status&live=published";

const SAVE = [
  definePipeline({
    name: "createNote",
    steps: [...SIGNED, ...CHECKS, "validate.sanitize:notes.story", { atomic: ["content.create:notes"] }],
  }),
  definePipeline({
    name: "updateNote",
    steps: [...SIGNED, ...CHECKS, "validate.sanitize:notes.story", { atomic: ["content.update:notes"] }],
  }),
  definePipeline({
    name: "deleteNote",
    steps: [...SIGNED, { atomic: ["content.trash:notes", "content.remove:notes"] }],
  }),
  definePipeline({
    name: "deleteNoteTranslation",
    steps: [...SIGNED, { atomic: ["content.trashTranslation:notes", "content.removeTranslation:notes"] }],
  }),
  definePipeline({ name: "listNotesTrash", steps: [...SIGNED, "content.listTrash:notes"] }),
  definePipeline({
    name: "restoreNote",
    steps: [
      ...SIGNED,
      "content.loadTrash:notes?kind=document",
      "content.planImport:notes",
      RESTORABLE,
      ...STORED,
      { atomic: ["content.createWithId:notes?origin=trash", "content.dropTrash:notes"] },
    ],
  }),
  definePipeline({
    name: "restoreNoteTranslation",
    steps: [
      ...SIGNED,
      "content.loadTrash:notes?kind=translation",
      RESTORABLE,
      ...STORED,
      { atomic: ["content.update:notes?expectedUpdatedAt=required&origin=trash", "content.dropTrash:notes"] },
    ],
  }),
];

const ROUTES: BulkRoute[] = [
  {
    pipeline: "bulkRestoreNote",
    source: "restoreNote",
    kind: "restore",
    collection: "notes",
    translations: "bulkRestoreNoteTranslation",
  },
  {
    pipeline: "bulkRestoreNoteTranslation",
    source: "restoreNoteTranslation",
    kind: "restoreTranslation",
    collection: "notes",
  },
];

const choice = (values: string[]): Schema => ({
  anyOf: [{ type: "string", enum: values, "x-kestrel-choice": true }, { type: "null" }],
});
const choices = (values: string[]): Schema => ({ type: ["array", "null"], items: { type: "string", enum: values } });
const NODE = { $ref: "#/$defs/node" };

const URL = { type: "string", pattern: "^https:" };
const kind = (name: string, more: Schema): Schema => ({
  type: "object",
  properties: { type: { type: "string", enum: [name] }, ...more },
  required: ["type"],
});

function linkSchema(strict: boolean): Schema {
  const url = strict ? URL : { type: "string" };
  const external = kind("external", { url });
  const told = { anyOf: [external, kind("note", { text: { type: "string" } })] };
  const quoted = {
    oneOf: [
      kind("quote", { text: { type: "string", ...(strict ? { maxLength: 3 } : {}) } }),
      kind("memo", { text: { type: "string" } }),
    ],
  };
  const conditional = {
    type: "object",
    properties: { type: { type: "string", enum: strict ? ["mail"] : ["mail", "ftp"] }, url: { type: "string" } },
    required: ["type"],
    if: { properties: { type: { const: "mail" } } },
    then: { properties: { url } },
  };
  return { type: "object", properties: { told, quoted, conditional }, additionalProperties: false };
}

function storySchema(offered: string[]): Schema {
  const card = {
    type: "object",
    properties: {
      type: { const: "card" },
      tone: { type: "string", enum: offered, "x-kestrel-choice": true },
      text: { type: "string" },
    },
    required: ["type"],
    additionalProperties: false,
  };
  const prose = {
    type: "object",
    properties: { type: { const: "prose" }, text: { type: "string", format: "html" } },
    required: ["type"],
    additionalProperties: false,
  };
  return { type: "array", items: { oneOf: [card, prose] } };
}

function schemas(offered: string[]): Record<string, Schema> {
  const card = {
    type: "object",
    properties: {
      type: { const: "card" },
      props: {
        type: "object",
        properties: {
          tone: choice(offered),
          tags: { type: "array", items: { type: "string", enum: offered, "x-kestrel-choice": true } },
          rows: {
            type: "array",
            items: { type: "object", properties: { tone: choice(offered) }, additionalProperties: false },
          },
        },
        additionalProperties: false,
      },
      slots: { type: "object", properties: { inner: { type: "array", items: NODE } }, additionalProperties: false },
    },
    required: ["type"],
    additionalProperties: false,
  };
  return {
    "notes.blocks": { type: "array", items: NODE, $defs: { node: { oneOf: [card] } } },
    "notes.tags": choices(offered),
    "notes.link": linkSchema(offered.length === 1),
    "notes.story": storySchema(offered),
  };
}

function site(file: string, offered: string[]): Promise<Kestrel> {
  const bulk = deriveBulkPipelines(SAVE, ROUTES);
  return boot({
    config: {
      modules: [
        { use: "persistence", config: { file } },
        {
          use: "content",
          config: {
            locales: ["en", "de"],
            defaultLocale: "en",
            trashRetentionDays: 30,
            types: {
              notes: {
                kind: "multi",
                fields: {
                  title: { type: "text", localized: true },
                  tone: { type: "enum", options: offered },
                  mood: { type: "enum", options: offered, localized: true },
                  status: { type: "enum", options: ["draft", "published"] },
                  tags: { type: "json" },
                  blocks: { type: "json", localized: true },
                  link: { type: "json" },
                  story: { type: "json" },
                },
              },
            },
          },
        },
        { use: "validate", config: { schemas: schemas(offered) } },
        { use: "authz", config: { roles: { admin: ["*"] } } },
        {
          use: "authn",
          config: { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } },
        },
        { use: "events", config: {} },
        { use: "delivery", config: {} },
        { use: "bulk", config: { routes: ROUTES } },
      ],
      triggers: [...bulk.triggers, { cron: "0 0 1 1 *", pipeline: "advanceBulkJobs" }],
      http: null,
    },
    modules: {
      persistence: persistenceModule,
      content: contentModule,
      validate: validateModule,
      authz: authzModule,
      authn: authnModule,
      events: eventsInmemory,
      delivery: eventsDirect,
      bulk: bulkModule,
    },
    pipelines: [
      ...SAVE,
      ...bulk.pipelines,
      definePipeline({ name: "login", steps: ["authn.login"] }),
      definePipeline({ name: "startRestoreNotes", steps: [...SIGNED, "bulk.start:bulkRestoreNote?action=restore"] }),
      definePipeline({ name: "bulkJob", steps: [...SIGNED, "bulk.job"] }),
      definePipeline({ name: "advanceBulkJobs", steps: ["bulk.advance"] }),
    ],
    logger: silentLogger,
    validateOutput: true,
  });
}

interface Input {
  params?: Record<string, string>;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
}

async function signedIn(kestrel: Kestrel): Promise<(pipeline: string, input?: Input) => Promise<RunResult>> {
  await kestrel.start();
  const http = { kind: "http" as const, name: "test" };
  const login = await kestrel.run("login", { trigger: http, body: { username: "owner", password: PASSWORD } });
  const { token } = boundaryCast<{ token: string }>(login.result, "json");
  return (pipeline, { params = {}, body = {}, query = {} } = {}) =>
    kestrel.run(pipeline, {
      trigger: http,
      headers: { authorization: `Bearer ${token}` },
      params,
      body,
      query,
      payload: { ...query, ...body },
    });
}

const answered = (result: RunResult): Record<string, unknown> => {
  expect(result.status, `${result.error ?? ""} ${JSON.stringify(result.details ?? {})}`).toBe(200);
  return boundaryCast<Record<string, unknown>>(result.result, "json");
};

const STORY = [{ type: "card", tone: "old", text: "if a <b then c" }];

const CONTENT = {
  tone: "old",
  mood: "old",
  tags: ["kept", "old"],
  blocks: [
    {
      type: "card",
      props: { tone: "old", tags: ["old", "kept"], rows: [{ tone: "kept" }, { tone: "old" }] },
      slots: { inner: [{ type: "card", props: { tone: "old" } }] },
    },
  ],
};
const BLOCK_PATHS = [
  "/blocks/0/props/tone",
  "/blocks/0/props/tags/0",
  "/blocks/0/props/rows/1/tone",
  "/blocks/0/slots/inner/0/props/tone",
];
const DOCUMENT_PATHS = ["/tone", "/mood", "/tags/1", ...BLOCK_PATHS];
const unoffered = (locale: string, paths: string[]) => ({
  locale,
  gaps: [{ locale, paths, total: paths.length }],
  total: paths.length,
});

describe("restoring from the trash choices that are no longer offered", () => {
  const dir = tempDir("kestrel-trash-choices-");
  const file = join(dir, "site.db");
  let kestrel: Kestrel;
  let run: Awaited<ReturnType<typeof signedIn>>;
  const entryIds = new Map<string, string>();

  const trashOf = async (): Promise<Array<{ id: string; documentId: string; kind: string }>> =>
    boundaryCast<{ items: Array<{ id: string; documentId: string; kind: string }> }>(
      answered(await run("listNotesTrash")),
      "json",
    ).items;

  const create = async (name: string): Promise<string> =>
    String(answered(await run("createNote", { body: { title: name, status: "draft", ...CONTENT, locale: "en" } })).id);
  const LINKS = {
    told: { told: { type: "external", url: "javascript:alert(1)" } },
    quoted: { quoted: { type: "quote", text: "long" } },
    conditional: { conditional: { type: "ftp", url: "javascript:x" } },
  };

  beforeAll(async () => {
    const before = await site(file, ["kept", "old"]);
    run = await signedIn(before);
    for (const name of ["single", "job"]) {
      const id = await create(name);
      answered(await run("deleteNote", { params: { id } }));
      entryIds.set(name, id);
    }
    const id = await create("translated");
    answered(
      await run("updateNote", {
        params: { id },
        body: { title: "Zweite", mood: "old", blocks: CONTENT.blocks, locale: "de" },
      }),
    );
    answered(await run("deleteNoteTranslation", { params: { id, locale: "de" } }));
    entryIds.set("translated", id);
    for (const [name, link] of Object.entries(LINKS)) {
      const note = String(
        answered(await run("createNote", { body: { title: name, status: "draft", link, locale: "en" } })).id,
      );
      answered(await run("deleteNote", { params: { id: note } }));
      entryIds.set(name, note);
    }
    const story = String(
      answered(await run("createNote", { body: { title: "story", status: "draft", story: STORY, locale: "en" } })).id,
    );
    answered(await run("deleteNote", { params: { id: story } }));
    entryIds.set("story", story);
    await before.stop();
    kestrel = await site(file, ["kept"]);
    run = await signedIn(kestrel);
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const entryId = async (name: string, kind: string): Promise<string> => {
    const found = (await trashOf()).find((item) => item.documentId === entryIds.get(name) && item.kind === kind);
    expect(found, `${name} in the trash`).toBeDefined();
    return found?.id ?? "";
  };

  it("brings an entry back as it was, names each value that is not offered, and judges it at the next save", async () => {
    const back = answered(await run("restoreNote", { params: { entry: await entryId("single", "document") } }));
    expect(back).toMatchObject({ ...CONTENT, _unoffered: unoffered("en", DOCUMENT_PATHS) });
    const id = String(back.id);
    for (const [field, value] of Object.entries(CONTENT)) {
      const refused = await run("updateNote", { params: { id }, body: { [field]: value, locale: "en" } });
      expect(refused.status, field).toBe(400);
      expect(JSON.stringify([refused.error, refused.details]), field).toContain(field);
    }
  });

  it.each(["told", "conditional"])("refuses a value an enum without the mark keeps out, %s", async (name) => {
    const entry = await entryId(name, "document");
    const refused = await run("restoreNote", { params: { entry } });
    expect(refused.status).toBe(400);
    expect(await entryId(name, "document")).toBe(entry);
  });

  it("leaves a plain text as it is beside a choice that is not offered", async () => {
    const back = answered(await run("restoreNote", { params: { entry: await entryId("story", "document") } }));
    expect(back).toMatchObject({ story: STORY, _unoffered: unoffered("en", ["/story/0/tone"]) });
  });

  it("brings back a value over a bound in a union an enum tells apart", async () => {
    const back = answered(await run("restoreNote", { params: { entry: await entryId("quoted", "document") } }));
    expect(back).toMatchObject({ link: LINKS.quoted });
    expect(back).not.toHaveProperty("_unoffered");
  });

  it("brings a translation back and names its values", async () => {
    const id = entryIds.get("translated") ?? "";
    const stored = expectOk(await kestrel.contracts.get(PERSISTENCE).findOne("notes", { id }));
    const back = answered(
      await run("restoreNoteTranslation", {
        params: { entry: await entryId("translated", "translation") },
        query: { expectedUpdatedAt: String(boundaryCast<{ updatedAt: number }>(stored, "host").updatedAt) },
      }),
    );
    expect(back).toMatchObject({
      mood: "old",
      blocks: CONTENT.blocks,
      _unoffered: unoffered("de", ["/mood", ...BLOCK_PATHS]),
    });
  });

  it("brings back an entry that a job restores", async () => {
    const entry = await entryId("job", "document");
    const job = answered(
      await run("startRestoreNotes", {
        body: { requestKey: "restore", selection: { kind: "entries", entries: [{ id: entry }] } },
      }),
    );
    let detail: Record<string, unknown> = {};
    for (let round = 0; round < 200 && detail.state !== "finished"; round += 1) {
      await kestrel.run("advanceBulkJobs", { trigger: { kind: "cron", name: "test" } });
      await new Promise((resolve) => setTimeout(resolve, 5));
      detail = answered(await run("bulkJob", { params: { id: String(job.id) } }));
    }
    expect(detail).toMatchObject({ state: "finished", done: 1, failed: 0 });
    expect(
      expectOk(await kestrel.contracts.get(PERSISTENCE).findOne("notes", { id: entryIds.get("job") ?? "" })),
    ).toMatchObject({ tone: "old" });
  });
});
