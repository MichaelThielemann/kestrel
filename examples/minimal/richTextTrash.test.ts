import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import authn from "@michaelthielemann/kestrel-authn-multi";
import authz from "@michaelthielemann/kestrel-authz-roles";
import bulk, { deriveBulkPipelines, type BulkRoute } from "@michaelthielemann/kestrel-bulk-default";
import content from "@michaelthielemann/kestrel-content-default";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import events from "@michaelthielemann/kestrel-events-inmemory";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import validate from "@michaelthielemann/kestrel-validate-jsonschema";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const PASSWORD = "a long enough password";
const html = { type: "string", format: "html" };
const link = {
  type: "object",
  required: ["type"],
  properties: { type: { type: "string" }, url: { type: "string", "x-kestrel-address": "url" } },
};
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const stored = (query: string) => [
  `validate.check:notes.blocks${query}`,
  `validate.sanitize:notes.blocks${query}`,
  `validate.check:notes.blocks${query}`,
  `validate.sanitizeHtml:body${query}`,
];
const restore = (kind: "document" | "translation") => [
  ...SIGNED,
  `content.loadTrash:notes?kind=${kind}`,
  ...stored("?origin=trash"),
  {
    atomic: [
      kind === "document" ? "content.createWithId:notes?origin=trash" : "content.update:notes?origin=trash",
      "content.dropTrash:notes",
    ],
  },
];
const SAVE = [
  definePipeline({ name: "restoreNote", steps: restore("document") }),
  definePipeline({ name: "restoreTranslation", steps: restore("translation") }),
];
const ROUTES: BulkRoute[] = [
  { pipeline: "bulkRestoreNote", source: "restoreNote", kind: "restore", collection: "notes" },
];
const PIPELINES = [
  definePipeline({ name: "login", steps: ["authn.login"] }),
  definePipeline({ name: "createNote", steps: ["content.create:notes"] }),
  definePipeline({ name: "translate", steps: ["content.update:notes"] }),
  definePipeline({ name: "getNote", steps: ["content.get:notes"] }),
  definePipeline({ name: "trashNote", steps: [{ atomic: ["content.trash:notes", "content.remove:notes"] }] }),
  definePipeline({
    name: "trashTranslation",
    steps: [{ atomic: ["content.trashTranslation:notes", "content.removeTranslation:notes"] }],
  }),
  definePipeline({ name: "listTrash", steps: ["content.listTrash:notes"] }),
  definePipeline({ name: "startRestore", steps: [...SIGNED, "bulk.start:bulkRestoreNote?action=restore"] }),
  definePipeline({ name: "bulkJob", steps: [...SIGNED, "bulk.job"] }),
  definePipeline({ name: "advance", steps: ["bulk.advance"] }),
];

let kestrel: Kestrel;
let token = "";

type Input = { params?: Record<string, string>; query?: Record<string, string>; body?: Record<string, unknown> };

async function done(pipeline: string, input: Input = {}): Promise<Record<string, unknown>> {
  const answer = await kestrel.run(pipeline, {
    trigger: { kind: "http", name: "test" },
    headers: { authorization: `Bearer ${token}` },
    ...input,
    payload: { ...input.query, ...input.body },
  });
  expect(answer.status, `${pipeline}: ${answer.error ?? ""}`).toBe(200);
  return boundaryCast<Record<string, unknown>>(answer.result, "json");
}

beforeAll(async () => {
  const derived = deriveBulkPipelines(SAVE, ROUTES);
  const reason = "a test stores the text as sent";
  const modules: Array<[string, ModuleDefinition, Record<string, unknown>]> = [
    ["store", persistence, { file: join(tempDir("kestrel-trash-links-"), "site.db") }],
    ["events", events, {}],
    ["direct", eventsDirect, {}],
    [
      "content",
      content,
      {
        types: {
          notes: {
            kind: "multi",
            fields: { body: { type: "richtext", localized: true }, blocks: { type: "json", localized: true } },
          },
        },
        locales: ["de", "en"],
        defaultLocale: "de",
        trashRetentionDays: 30,
      },
    ],
    [
      "validate",
      validate,
      {
        rawHtml: { "notes.blocks": reason },
        schemas: { "notes.blocks": { type: "array", items: { type: "object", properties: { text: html, link } } } },
      },
    ],
    ["authz", authz, { roles: { admin: ["*"] } }],
    ["authn", authn, { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } }],
    ["bulk", bulk, { routes: ROUTES }],
  ];
  kestrel = await boot({
    config: { modules: modules.map(([use, , config]) => ({ use, config })), triggers: derived.triggers, http: null },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: [...SAVE, ...derived.pipelines, ...PIPELINES],
    logger: silentLogger,
  });
  await kestrel.start();
  token = String((await done("login", { body: { username: "owner", password: PASSWORD } })).token);
});

afterAll(() => kestrel.stop());

const text = '<p><a href=" /a " title="t">x</a></p>';
const note = {
  body: `${text}<script>x()</script>`,
  blocks: [{ text: `${text}<script>x()</script>`, link: { type: "external", url: " /a " } }],
};
const kept = { body: text, blocks: [{ text, link: { type: "external", url: " /a " } }] };
const changesOf = (answer: Record<string, unknown>) =>
  boundaryCast<{ corrections: Array<{ path: string; changes: string[] }> }>(answer._corrected, "json").corrections.map(
    ({ path, changes }) => [path, changes],
  );
const cleanedOnly = [
  ["/body", ["disallowed-markup"]],
  ["/blocks/0/text", ["disallowed-markup"]],
];

async function trashed(pipeline: string, id: string, query?: Record<string, string>): Promise<string> {
  await done(pipeline, { params: { id }, ...(query === undefined ? {} : { query }) });
  const { items } = await done("listTrash");
  return (
    boundaryCast<Array<{ id: string; documentId: string }>>(items, "json").find(({ documentId }) => documentId === id)
      ?.id ?? ""
  );
}

describe("a restore from the trash", () => {
  it("stores the addresses of an entry as the trash holds them, in a text as in a link field, and still cleans", async () => {
    const id = String((await done("createNote", { body: { ...note, locale: "de" } })).id);
    const entry = await trashed("trashNote", id);
    expect(changesOf(await done("restoreNote", { params: { entry } }))).toEqual(cleanedOnly);
    expect(await done("getNote", { params: { id }, query: { locale: "de" } })).toMatchObject(kept);
  });

  it("does so for a translation", async () => {
    const id = String((await done("createNote", { body: { body: "", blocks: [], locale: "de" } })).id);
    await done("translate", { params: { id }, body: { ...note, locale: "en" } });
    const entry = await trashed("trashTranslation", id, { locale: "en" });
    expect(changesOf(await done("restoreTranslation", { params: { entry } }))).toEqual(cleanedOnly);
    expect(await done("getNote", { params: { id }, query: { locale: "en" } })).toMatchObject(kept);
  });

  it("refuses an entry with a text that nests too deep, which then stays in the trash as it was", async () => {
    const id = String(
      (await done("createNote", { body: { ...note, blocks: [{ text: "<b>".repeat(513) }], locale: "de" } })).id,
    );
    const entry = await trashed("trashNote", id);
    const refused = await kestrel.run("restoreNote", {
      trigger: { kind: "http", name: "test" },
      headers: { authorization: `Bearer ${token}` },
      params: { entry },
      payload: {},
    });
    expect(refused).toMatchObject({
      status: 400,
      error: expect.stringContaining("the HTML at /blocks/0/text keeps the entry in the trash") as unknown,
      details: { reason: "markup-too-deep", field: "blocks", path: "/blocks/0/text" },
    });
    expect((await done("listTrash")).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: entry, documentId: id })]),
    );
  });

  it("does so in a bulk job", async () => {
    const id = String((await done("createNote", { body: { ...note, locale: "de" } })).id);
    const entry = await trashed("trashNote", id);
    const job = String(
      (
        await done("startRestore", {
          body: { requestKey: randomUUID(), selection: { kind: "entries", entries: [{ id: entry }] } },
        })
      ).id,
    );
    await expect
      .poll(async () => {
        await kestrel.run("advance", { trigger: { kind: "cron", name: "test" } });
        return (await done("bulkJob", { params: { id: job } })).done;
      })
      .toBe(1);
    expect(await done("getNote", { params: { id }, query: { locale: "de" } })).toMatchObject(kept);
    expect(JSON.stringify((await done("bulkJob", { params: { id: job } })).corrected)).not.toContain("white-space");
  });
});
