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
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import revisionsModule from "@michaelthielemann/kestrel-revisions-default";
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type Json = Record<string, unknown>;

const PASSWORD = "a-long-enough-password";
const json = (value: unknown): Json => boundaryCast<Json>(value, "json");

const HTML = { type: "string", format: "html" };
const tone = (offered: string[]): Json => ({ tone: { type: "string", enum: offered, "x-kestrel-choice": true } });
const block = (type: string, more: Json): Json => ({
  type: "object",
  properties: { type: { const: type }, ...more },
  required: ["type"],
  additionalProperties: false,
});
const listOf = (...blocks: Json[]): Json => ({ type: "array", items: { oneOf: blocks } });
const BEFORE = listOf(
  block("prose", { text: HTML, footnote: { type: "string" }, hidden: { type: "boolean" }, ...tone(["warm", "cold"]) }),
  block("teaser", { text: { type: "string" } }),
);
const TODAY = listOf(block("prose", { text: HTML, ...tone(["warm"]) }), block("quote", { text: HTML }));

const TEASER = { type: "teaser", text: "if a <b then c" };
const OLD = [
  TEASER,
  { type: "prose", text: "<p>kept</p>", footnote: "if a <b then c" },
  TEASER,
  { type: "prose", text: "<p>draft</p>", hidden: true },
];
const PLACES = [
  { path: "/body/0", kind: "type", name: "teaser" },
  { path: "/body/1/footnote", kind: "member", name: "footnote" },
  { path: "/body/2", kind: "type", name: "teaser" },
  { path: "/body/3/hidden", kind: "member", name: "hidden" },
];
const undeclared = (locale: string) => ({ locale, places: PLACES, total: 4 });
const COLD = [...OLD.slice(0, 3), { ...OLD[3], tone: "cold" }];

const SIGNED = ["authn.requireUser", "authz.requireRole", "authz.require:notes.write"];
const judged = (origin = ""): string[] =>
  ["validate.check", "validate.sanitize", "validate.check"].map((step) => `${step}:notes.body${origin}`);
const RESTORABLE = "content.requireRestorable:notes";
const PIPELINES = [
  definePipeline({
    name: "createNote",
    steps: [...SIGNED, ...judged(), { atomic: ["content.create:notes", "revisions.record:notes"] }],
  }),
  definePipeline({
    name: "updateNote",
    steps: [...SIGNED, ...judged(), { atomic: ["content.update:notes", "revisions.record:notes"] }],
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
  definePipeline({ name: "listNoteRevisions", steps: [...SIGNED, "revisions.list:notes"] }),
  definePipeline({ name: "getNote", steps: [...SIGNED, "content.get:notes"] }),
  definePipeline({
    name: "restoreNote",
    steps: [
      ...SIGNED,
      "content.loadTrash:notes?kind=document",
      "content.planImport:notes",
      RESTORABLE,
      ...judged("?origin=trash"),
      { atomic: ["content.createWithId:notes?origin=trash", "content.dropTrash:notes"] },
    ],
  }),
  definePipeline({
    name: "restoreNoteTranslation",
    steps: [
      ...SIGNED,
      "content.loadTrash:notes?kind=translation",
      RESTORABLE,
      ...judged("?origin=trash"),
      { atomic: ["content.update:notes?origin=trash", "content.dropTrash:notes"] },
    ],
  }),
  definePipeline({
    name: "restoreNoteRevision",
    steps: [
      ...SIGNED,
      "revisions.restore:notes",
      ...judged("?origin=revision"),
      { atomic: ["content.update:notes", "revisions.record:notes"] },
      "revisions.reportRestore",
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

function site(file: string, body: Json): Promise<Kestrel> {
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
              notes: {
                kind: "multi",
                fields: { title: { type: "text", localized: true }, body: { type: "json", localized: true } },
              },
            },
          },
        },
        { use: "revisions", config: {} },
        { use: "validate", config: { schemas: { "notes.body": body } } },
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
      revisions: revisionsModule,
      validate: validateModule,
      authz: authzModule,
      authn: authnModule,
      events: eventsInmemory,
      delivery: eventsDirect,
      bulk: bulkModule,
    },
    pipelines: [
      ...PIPELINES,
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
const itemsOf = (result: RunResult): Json[] => boundaryCast<{ items: Json[] }>(answered(result), "json").items;

describe("bringing back an entry that holds parts the site no longer declares", { timeout: 60_000 }, () => {
  const dir = tempDir("kestrel-undeclared-restore-");
  let kestrel: Kestrel;
  let run: Awaited<ReturnType<typeof signedIn>>;
  const ids = new Map<string, string>();
  const idOf = (name: string): string => ids.get(name) ?? "";

  const stored = async (id: string, locale = "en"): Promise<Json> =>
    answered(await run("getNote", { params: { id }, query: { locale } }));
  const entryOf = async (name: string, kind = "document"): Promise<string> => {
    const found = itemsOf(await run("listNotesTrash")).find(
      (item) => item.documentId === idOf(name) && item.kind === kind,
    );
    expect(found, `${name} in the trash`).toBeDefined();
    return String(found?.id);
  };

  beforeAll(async () => {
    kestrel = await site(join(dir, "site.db"), BEFORE);
    run = await signedIn(kestrel);
    const create = async (name: string, body: unknown): Promise<string> => {
      ids.set(name, String(answered(await run("createNote", { body: { title: name, body, locale: "en" } })).id));
      return idOf(name);
    };
    const remove = async (id: string): Promise<Json> => answered(await run("deleteNote", { params: { id } }));
    for (const [name, body] of [
      ["single", OLD],
      ["cold", COLD],
      ["broken", [TEASER, { type: "prose", text: "<p>x</p>" }]],
    ] as const)
      await remove(await create(name, body));
    const job = await create("job", OLD);
    answered(await run("updateNote", { params: { id: job }, body: { title: "Auftrag", body: OLD, locale: "de" } }));
    await remove(job);
    const translated = await create("translated", []);
    answered(
      await run("updateNote", { params: { id: translated }, body: { title: "Zweite", body: OLD, locale: "de" } }),
    );
    answered(await run("deleteNoteTranslation", { params: { id: translated, locale: "de" } }));
    for (const [name, body] of [
      ["version", OLD],
      ["cold version", COLD],
    ] as const) {
      const id = await create(name, body);
      answered(await run("updateNote", { params: { id }, body: { body: [], locale: "en" } }));
    }
    await kestrel.stop();
    kestrel = await site(join(dir, "site.db"), TODAY);
    run = await signedIn(kestrel);
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a deleted entry comes back as it was and names them, and the next save asks for them", async () => {
    const back = answered(await run("restoreNote", { params: { entry: await entryOf("single") } }));
    expect(back).toMatchObject({ body: OLD, _undeclared: undeclared("en") });
    expect(back).not.toHaveProperty("_unoffered");
    expect(back).not.toHaveProperty("_corrected");
    expect((await stored(idOf("single"))).body).toEqual(OLD);
    expect(await run("updateNote", { params: { id: idOf("single") }, body: { body: [], locale: "en" } })).toMatchObject(
      { status: 409, details: { reason: "undeclared", total: 4 } },
    );
  });

  it("a value that is not offered is named where it stands in the entry, not in what was judged", async () => {
    const back = answered(await run("restoreNote", { params: { entry: await entryOf("cold") } }));
    expect(back).toMatchObject({
      body: COLD,
      _undeclared: undeclared("en"),
      _unoffered: { gaps: [{ paths: ["/body/3/tone"], total: 1 }], total: 1 },
    });
  });

  it("a translation names its own language", async () => {
    const back = answered(
      await run("restoreNoteTranslation", { params: { entry: await entryOf("translated", "translation") } }),
    );
    expect(back).toMatchObject({ title: "Zweite", body: OLD, _undeclared: undeclared("de") });
    expect((await stored(idOf("translated"), "de")).body).toEqual(OLD);
  });

  const restoreFirst = async (name: string): Promise<RunResult> =>
    run("restoreNoteRevision", {
      params: {
        id: idOf(name),
        revisionId: String(itemsOf(await run("listNoteRevisions", { params: { id: idOf(name) } })).at(-1)?.id),
      },
    });

  it("an older version comes back as it was and names them", async () => {
    const back = answered(await restoreFirst("version"));
    expect(back).toMatchObject({ body: OLD, _undeclared: undeclared("en") });
    expect((await stored(idOf("version"))).body).toEqual(OLD);
  });

  it("an older version is judged like a save in everything the site declares", async () => {
    const refused = await restoreFirst("cold version");
    expect(refused).toMatchObject({ status: 400, details: { problems: [{ path: "/3/tone" }] } });
    expect(refused.details).not.toHaveProperty("unknownProperties");
    expect(refused.error).not.toContain("not declared");
    expect((await stored(idOf("cold version"))).body).toEqual([]);
  });

  it("a job that brings back many names them per entry with the language of each", async () => {
    const job = answered(
      await run("startRestoreNotes", {
        body: { requestKey: "restore", selection: { kind: "entries", entries: [{ id: await entryOf("job") }] } },
      }),
    );
    let detail: Json = {};
    for (let round = 0; round < 200 && detail.state !== "finished"; round += 1) {
      await kestrel.run("advanceBulkJobs", { trigger: { kind: "cron", name: "test" } });
      await new Promise((resolve) => setTimeout(resolve, 5));
      detail = answered(await run("bulkJob", { params: { id: String(job.id) } }));
    }
    const places = ["en", "de"].flatMap((locale) => PLACES.map((place) => ({ ...place, locale })));
    expect(detail).toMatchObject({
      done: 1,
      failed: 0,
      undeclared: { items: [{ documentId: idOf("job"), _undeclared: { places, total: 8 } }], total: 1 },
    });
    for (const locale of ["en", "de"]) expect((await stored(idOf("job"), locale)).body).toEqual(OLD);
  });
});
