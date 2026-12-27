import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import workflowModule from "@michaelthielemann/kestrel-workflow-default";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type Json = Record<string, unknown>;

const PASSWORD = "a-long-enough-password";
const json = (value: unknown): Json => boundaryCast<Json>(value, "json");

const HTML = { type: "string", format: "html" };
const BODY = {
  type: "array",
  items: {
    oneOf: [
      {
        type: "object",
        properties: { type: { const: "prose" }, text: HTML },
        required: ["type", "text"],
        "x-kestrel-filled": ["text"],
        additionalProperties: false,
      },
    ],
  },
};
const TAGS = { type: ["array", "null"], items: { type: "string" } };
const TODAY = {
  title: { type: "text", localized: true, required: true },
  bio: { type: "richtext", localized: true },
  body: { type: "json", localized: true },
  tags: "json",
};
const BEFORE = {
  ...TODAY,
  teaser: { type: "text", localized: true },
  note: "text",
  code: { type: "text", unique: true },
};
const PRESENT = ["draft", "published"];
const EARLIER = ["draft", "finished", "published"];
const DEEP = "<b>".repeat(600);

const SIGNED = ["authn.requireUser", "authz.requireRole", "authz.require:notes.write"];
const JUDGED = [
  "validate.check:notes.body",
  "validate.check:notes.tags",
  "validate.sanitize:notes.body",
  "validate.sanitizeHtml:bio",
];
const LOADED = (kind: string): string[] => [
  `content.loadTrash:notes?kind=${kind}`,
  "validate.findUnrestorable:notes?html=bio",
];
const RESTORABLE = "content.requireRestorable:notes?liveField=status&live=published&initial=draft";
const finishing = (options: readonly string[]) =>
  options.includes("finished")
    ? [
        definePipeline({
          name: "finishNote",
          steps: [...SIGNED, { atomic: ["workflow.apply:notes?transition=finish"] }],
        }),
      ]
    : [];
const back = (write: string) => ({
  atomic: [
    "workflow.guard:notes?origin=trash",
    "content.complete:notes?status=published&initial=draft&origin=trash",
    `${write}?origin=trash`,
    "content.dropTrash:notes",
  ],
});
const PIPELINES = [
  definePipeline({
    name: "createNote",
    steps: [...SIGNED, ...JUDGED, { atomic: ["workflow.guard:notes", "content.create:notes"] }],
  }),
  definePipeline({
    name: "updateNote",
    steps: [...SIGNED, ...JUDGED, { atomic: ["workflow.guard:notes", "content.update:notes"] }],
  }),
  definePipeline({
    name: "publishNote",
    steps: [...SIGNED, "authz.require:notes.publish", { atomic: ["workflow.apply:notes?transition=publish"] }],
  }),
  definePipeline({
    name: "deleteNote",
    steps: [...SIGNED, { atomic: ["content.trash:notes", "content.remove:notes", "workflow.remove:notes"] }],
  }),
  definePipeline({
    name: "deleteNoteTranslation",
    steps: [
      ...SIGNED,
      {
        atomic: [
          "workflow.guard:notes?write=removeTranslation",
          "content.trashTranslation:notes",
          "content.removeTranslation:notes",
        ],
      },
    ],
  }),
  definePipeline({ name: "listNotesTrash", steps: [...SIGNED, "content.listTrash:notes"] }),
  definePipeline({ name: "getNote", steps: [...SIGNED, "content.get:notes"] }),
  definePipeline({
    name: "restoreNote",
    steps: [
      ...SIGNED,
      ...LOADED("document"),
      "content.planImport:notes",
      RESTORABLE,
      ...JUDGED.map((step) => `${step}?origin=trash`),
      back("content.createWithId:notes"),
    ],
  }),
  definePipeline({
    name: "restoreNoteTranslation",
    steps: [
      ...SIGNED,
      ...LOADED("translation"),
      RESTORABLE,
      ...JUDGED.map((step) => `${step}?origin=trash`),
      back("content.update:notes"),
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

function site(file: string, fields: Json, options: string[]): Promise<Kestrel> {
  const bulk = deriveBulkPipelines(PIPELINES, ROUTES);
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
              notes: { kind: "multi", fields: { ...fields, status: { type: "enum", options, localized: true } } },
            },
          },
        },
        { use: "workflow", config: { collections: { notes: "default" } } },
        { use: "validate", config: { schemas: { "notes.body": BODY, "notes.tags": TAGS } } },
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
      workflow: workflowModule,
      validate: validateModule,
      authz: authzModule,
      authn: authnModule,
      events: eventsInmemory,
      delivery: eventsDirect,
      bulk: bulkModule,
    },
    pipelines: [
      ...PIPELINES,
      ...finishing(options),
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
  body?: Json;
  query?: Record<string, string>;
}

async function signedIn(kestrel: Kestrel): Promise<(pipeline: string, input?: Input) => Promise<RunResult>> {
  await kestrel.start();
  const trigger = { kind: "http" as const, name: "test" };
  const { token } = json(
    (await kestrel.run("login", { trigger, body: { username: "owner", password: PASSWORD } })).result,
  );
  return (pipeline, { params = {}, body = {}, query = {} } = {}) =>
    kestrel.run(pipeline, {
      trigger,
      headers: { authorization: `Bearer ${String(token)}` },
      params,
      body,
      query,
      payload: { ...query, ...body },
    });
}

const answered = (result: RunResult): Json => {
  expect(result.status, `${result.error ?? ""} ${JSON.stringify(result.details ?? {})}`).toBe(200);
  return json(result.result);
};

describe("bringing back an entry whose collection changed since it was deleted", { timeout: 60_000 }, () => {
  const dir = tempDir("kestrel-trash-removed-fields-");
  const file = join(dir, "site.db");
  let kestrel: Kestrel;
  let run: Awaited<ReturnType<typeof signedIn>>;
  const ids = new Map<string, string>();
  const idOf = (name: string): string => ids.get(name) ?? "";
  const db = () => kestrel.contracts.get(PERSISTENCE);

  const opened = async (fields: Json, options: string[]): Promise<void> => {
    await kestrel?.stop();
    kestrel = await site(file, fields, options);
    run = await signedIn(kestrel);
  };
  const created = async (name: string, more: Json = {}): Promise<string> => {
    ids.set(name, String(answered(await run("createNote", { body: { title: name, locale: "en", ...more } })).id));
    return idOf(name);
  };
  const removed = async (name: string, locale?: string) =>
    answered(
      await run(locale === undefined ? "deleteNote" : "deleteNoteTranslation", {
        params: { id: idOf(name), ...(locale === undefined ? {} : { locale }) },
      }),
    );
  const entryOf = async (name: string, kind = "document"): Promise<string> => {
    const found = boundaryCast<{ items: Json[] }>(answered(await run("listNotesTrash")), "json").items.find(
      (item) => item.documentId === idOf(name) && item.kind === kind,
    );
    expect(found, `${name} in the trash`).toBeDefined();
    return String(found?.id);
  };
  const restored = async (name: string, query: Record<string, string> = {}) =>
    run("restoreNote", { params: { entry: await entryOf(name) }, query });
  const beside = async (name: string): Promise<Json> => expectOk(await db().readUndeclared("notes", idOf(name)));

  beforeAll(async () => {
    await opened(BEFORE, EARLIER);
    for (const name of ["later", "earlier", "job"]) {
      await created(name, { teaser: "Teaser", note: "intern" });
      answered(
        await run("updateNote", { params: { id: idOf(name) }, body: { title: name, teaser: "Anriss", locale: "de" } }),
      );
    }
    await removed("later");
    await created("finished");
    await created("live", { body: [{ type: "prose", text: "<p>x</p>" }], bio: "<p>y</p>", tags: ["a"], code: "X-1" });
    await created("deep in a job", { bio: "<p>y</p>" });
    for (const name of ["finished", "job"]) answered(await run("finishNote", { params: { id: idOf(name) } }));
    answered(await run("publishNote", { params: { id: idOf("live") } }));
    for (const name of ["finished", "live", "deep in a job"]) await removed(name);
    await created("holder", { code: "X-1" });
    const entry = async (name: string): Promise<[string, Json]> => {
      const id = await entryOf(name);
      return [id, json(expectOk(await db().findOne("content_trash", { id }))?.fields)];
    };
    const [live, liveFields] = await entry("live");
    expectOk(
      await db().updateOne("content_trash", live, {
        fields: {
          ...liveFields,
          body: [
            { type: "prose", text: "<p>x</p>" },
            { type: "prose", text: DEEP },
            { type: "prose", text: 5 },
          ],
          bio: DEEP,
          tags: "a",
        },
      }),
    );
    const [inJob, jobFields] = await entry("deep in a job");
    expectOk(await db().updateOne("content_trash", inJob, { fields: { ...jobFields, bio: DEEP } }));
    await opened(TODAY, PRESENT);
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("puts the values of removed fields back where they stood, whether the fields went before or after the delete, and names them in no answer", async () => {
    const values = { teaser__en: "Teaser", teaser__de: "Anriss", note: "intern" };
    expect(await beside("earlier")).toEqual(values);
    await removed("earlier");
    for (const name of ["later", "earlier"]) {
      const answers = [
        answered(await restored(name)),
        answered(await run("restoreNoteTranslation", { params: { entry: await entryOf(name, "translation") } })),
      ];
      expect(JSON.stringify(answers)).not.toMatch(/teaser|Teaser|Anriss|intern/);
      expect(await beside(name)).toEqual(values);
    }
    await removed("earlier", "de");
    expect(await beside("earlier")).toEqual({ teaser__en: "Teaser", note: "intern" });
    answered(await run("restoreNoteTranslation", { params: { entry: await entryOf("earlier", "translation") } }));
    expect(await beside("earlier")).toEqual(values);
  });

  it("brings an entry back in the first state when its own is gone, and says so", async () => {
    const answer = answered(await restored("finished"));
    expect(answer).toMatchObject({
      status: "draft",
      _replaced: [{ locale: "en", path: "/status", value: "finished", written: "draft" }],
    });
    expect(answer).not.toHaveProperty("_unoffered");
  });

  it("asks once about everything that cannot come back, by its place, and leaves exactly that out", async () => {
    const omit = [
      { field: "code", reason: "value-taken" },
      { field: "body", path: "/body/1/text", reason: "markup-too-deep" },
      { field: "body", path: "/body/2", reason: "value-mismatch" },
      { field: "tags", reason: "value-mismatch" },
      { field: "bio", reason: "markup-too-deep" },
    ];
    const names = "code,/body/1/text,/body/2,tags,bio";
    for (const query of [{}, { confirmed: "true" }, { omitFields: "code,body,tags,bio" }]) {
      expect(await restored("live", query)).toMatchObject({ status: 409, details: { reason: "value-taken", omit } });
    }
    expect(await restored("live", { omitFields: names })).toMatchObject({
      status: 409,
      details: { reason: "confirm", written: "draft", gaps: [{ paths: ["/body/1/text"] }] },
    });
    const answer = answered(await restored("live", { omitFields: names, confirmed: "true" }));
    expect(answer).toMatchObject({
      status: "draft",
      bio: null,
      tags: null,
      body: [
        { type: "prose", text: "<p>x</p>" },
        { type: "prose", text: "" },
      ],
      _incomplete: { gaps: [{ paths: ["/body/1/text"] }], total: 1 },
    });
  });

  it("a job leaves such an entry in the trash with the reason and the way out, and names a state that is gone", async () => {
    await opened(TODAY, EARLIER);
    await removed("job");
    await opened(TODAY, PRESENT);
    const selection = {
      kind: "entries",
      entries: [{ id: await entryOf("job") }, { id: await entryOf("deep in a job") }],
    };
    expect(
      await run("startRestoreNotes", { body: { requestKey: "agreed", selection, query: { omitFields: "bio" } } }),
    ).toMatchObject({ status: 400, details: { reason: "omit-consent" } });
    const job = answered(await run("startRestoreNotes", { body: { requestKey: "restore", selection } }));
    let detail: Json = {};
    for (let round = 0; round < 200 && detail.state !== "finished"; round += 1) {
      await kestrel.run("advanceBulkJobs", { trigger: { kind: "cron", name: "test" } });
      await new Promise((resolve) => setTimeout(resolve, 5));
      detail = answered(await run("bulkJob", { params: { id: String(job.id) } }));
    }
    expect(detail).toMatchObject({
      done: 1,
      failed: 1,
      replaced: {
        items: [
          {
            documentId: idOf("job"),
            _replaced: [{ locale: "en", path: "/status", value: "finished", written: "draft" }],
          },
        ],
        total: 1,
      },
      failures: {
        items: [
          {
            id: selection.entries[1]?.id,
            details: { reason: "markup-too-deep", omit: [{ field: "bio", reason: "markup-too-deep" }] },
            fix: "restore the entry on its own, where omitFields agrees to leave out what cannot come back",
          },
        ],
      },
    });
    expect(await beside("job")).toEqual({ teaser__en: "Teaser", teaser__de: "Anriss", note: "intern" });
  });

  it("asks about a value whose column is gone, and does not write a part of the entry before", async () => {
    await removed("later");
    await kestrel.stop();
    const sqlite = new DatabaseSync(file);
    sqlite.exec('ALTER TABLE notes DROP COLUMN "note"');
    sqlite.close();
    await opened(TODAY, PRESENT);
    expect(await restored("later")).toMatchObject({
      status: 409,
      details: { reason: "no-field", omit: [{ field: "note", reason: "no-field" }] },
    });
    expect(expectOk(await db().findOne("notes", { id: idOf("later") }))).toBeNull();
    answered(await restored("later", { omitFields: "note" }));
    expect(await beside("later")).toEqual({ teaser__en: "Teaser" });
  });
});
