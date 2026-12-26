import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import blobstoreModule from "@michaelthielemann/kestrel-blobstore-filesystem";
import bulkModule, { deriveBulkPipelines, type BulkRoute } from "@michaelthielemann/kestrel-bulk-default";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import revisionsModule from "@michaelthielemann/kestrel-revisions-default";
import transferModule, { deriveTransferPipelines, type ExportRoute, type TransferRoute } from "@michaelthielemann/kestrel-transfer-default";
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";
import { tempDir } from "../../test-fixtures/tempDir.ts";

type Json = Record<string, unknown>;

const PASSWORD = "a-long-enough-password";
const json = (value: unknown): Json => boundaryCast<Json>(value, "json");

const block = (type: string, more: Json = {}): Json => ({ type: "object", properties: { type: { const: type }, text: { type: "string" }, ...more }, required: ["type"], additionalProperties: false });
const BEFORE = { type: "array", items: { oneOf: [block("prose", { hidden: { type: "boolean" }, footnote: { type: "string" } }), block("teaser")] } };
const TODAY = { type: "array", items: { oneOf: [block("prose"), block("quote")] } };

const prose = (text: string, more: Json = {}): Json => ({ type: "prose", text, ...more });
const OLD = [{ type: "teaser", text: "GONE" }, prose("kept", { footnote: "GONE" }), prose("draft", { hidden: true })];
const NEW = [prose("kept"), prose("draft")];
const PLACES = [
  { path: "/body/0", kind: "type", name: "teaser" },
  { path: "/body/1/footnote", kind: "member", name: "footnote" },
  { path: "/body/2/hidden", kind: "member", name: "hidden" },
];
const LOSS = { places: PLACES, total: 3, unhidden: 1 };
const REFUSED = { status: 409, code: "CONFLICT", details: { reason: "undeclared", ...LOSS }, error: expect.stringMatching(/deletes 3 stored parts the site no longer declares: .*a hidden block becomes visible to visitors; .* send dropUndeclared=3 to delete them$/) as unknown };

const SIGNED = ["authn.requireUser", "authz.requireRole", "authz.require:notes.write"];
const CHECK = "validate.check:notes.body";
const PIPELINES = [
  definePipeline({ name: "createNote", steps: [...SIGNED, CHECK, { atomic: ["content.create:notes", "revisions.record:notes"] }] }),
  definePipeline({ name: "createNoteAs", steps: [...SIGNED, CHECK, "content.createWithId:notes"] }),
  definePipeline({ name: "updateNote", steps: [...SIGNED, CHECK, { atomic: ["revisions.keepLive:notes", "content.update:notes", "revisions.record:notes"] }] }),
  definePipeline({ name: "listNotes", steps: [...SIGNED, "content.list:notes"] }),
  definePipeline({ name: "getNote", steps: [...SIGNED, "content.get:notes"] }),
  definePipeline({ name: "saveNoteCopy", steps: [...SIGNED, CHECK, "revisions.saveCopy:notes"] }),
  definePipeline({ name: "applyNoteCopy", steps: [...SIGNED, "revisions.applyCopy:notes", CHECK, { atomic: ["content.update:notes", "revisions.record:notes", "revisions.dropCopy:notes"] }] }),
  definePipeline({ name: "readNoteCopy", steps: [...SIGNED, "revisions.readCopy:notes"] }),
  definePipeline({ name: "listNoteRevisions", steps: [...SIGNED, "revisions.list:notes"] }),
  definePipeline({ name: "restoreNoteRevision", steps: [...SIGNED, "revisions.restore:notes", CHECK, { atomic: ["revisions.keepLive:notes", "content.update:notes", "revisions.record:notes"] }] }),
];
const TOOLS = [
  definePipeline({ name: "login", steps: ["authn.login"] }),
  ...["startExport", "exportPart", "createUpload", "uploadPart", "stage", "check", "confirm", "job", "report"].map((step) => definePipeline({ name: `transfer-${step}`, steps: [...SIGNED, `transfer.${step}`] })),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
  definePipeline({ name: "publishNotes", steps: [...SIGNED, "bulk.start:bulkUpdateNote?action=publish&set.status=published"] }),
  definePipeline({ name: "replaceNotes", steps: [...SIGNED, "bulk.start:bulkUpdateNote?action=replace"] }),
  definePipeline({ name: "bulkJob", steps: [...SIGNED, "bulk.job"] }),
  definePipeline({ name: "advanceBulkJobs", steps: ["bulk.advance"] }),
];
const IMPORTS: TransferRoute[] = [
  { pipeline: "importCreateNote", save: "createNote", kind: "create", collection: "notes" },
  { pipeline: "importUpdateNote", save: "updateNote", kind: "update", collection: "notes" },
];
const EXPORTS: ExportRoute[] = [{ pipeline: "exportNotes", read: "listNotes", area: "content", collection: "notes" }];
const BULK: BulkRoute[] = [{ pipeline: "bulkUpdateNote", source: "updateNote", kind: "change", collection: "notes" }];

const MODULES = { persistence: persistenceModule, blobs: blobstoreModule, content: contentModule, revisions: revisionsModule, validate: validateModule, authz: authzModule, authn: authnModule, events: eventsInmemory, queue: eventsQueue, bulk: bulkModule, transfer: transferModule };

async function site(dir: string, body: Json): Promise<Kestrel> {
  const bulk = deriveBulkPipelines(PIPELINES, BULK);
  const transfer = deriveTransferPipelines(PIPELINES, IMPORTS, { moduleOf: (step) => ({ authz: "authz/roles", validate: "validate/jsonschema" })[step.split(".")[0] ?? ""] }, EXPORTS);
  const localized = { localized: true };
  return boot({
    config: {
      modules: [
        { use: "persistence", config: { file: join(dir, "site.db") } },
        { use: "blobs", config: { root: join(dir, "blobs") } },
        { use: "content", config: { locales: ["de", "en"], defaultLocale: "de", types: { notes: { kind: "multi", fields: { title: { type: "text", ...localized }, status: { type: "enum", options: ["draft", "published"] }, body: { type: "json", ...localized } } } } } },
        { use: "revisions", config: { workingCopies: ["notes"] } },
        { use: "validate", config: { schemas: { "notes.body": body } } },
        { use: "authz", config: { roles: { admin: ["notes.*"] }, permissionlessPipelines: ["login"] } },
        { use: "authn", config: { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } } },
        { use: "events", config: {} },
        { use: "queue", config: { pollMs: 5, relayMs: 0, backoffSeconds: [0], lanes: { bulk: ["bulkUpdateNote"] } } },
        { use: "bulk", config: { routes: BULK } },
        { use: "transfer", config: { routes: IMPORTS, exports: EXPORTS, stuckAfterSeconds: 60 } },
      ],
      triggers: [...bulk.triggers, ...transfer.triggers, { cron: "0 0 1 1 *", pipeline: "advanceBulkJobs" }],
      http: null,
    },
    modules: MODULES,
    pipelines: [...PIPELINES, ...bulk.pipelines, ...transfer.pipelines, ...TOOLS],
    logger: silentLogger,
    validateOutput: true,
  });
}

interface Input {
  params?: Record<string, string>;
  body?: Json;
  query?: Record<string, string>;
  files?: { field: string; filename: string; contentType: string; data: Uint8Array }[];
}
type Run = (pipeline: string, input?: Input) => Promise<RunResult>;

async function signedIn(kestrel: Kestrel): Promise<Run> {
  await kestrel.start();
  const trigger = { kind: "http" as const, name: "test" };
  const { token } = boundaryCast<{ token: string }>((await kestrel.run("login", { trigger, body: { username: "owner", password: PASSWORD } })).result, "json");
  return (pipeline, { params = {}, body = {}, query = {}, files } = {}) => kestrel.run(pipeline, { trigger, headers: { authorization: `Bearer ${token}` }, params, body, query, payload: { ...query, ...body }, ...(files === undefined ? {} : { files }) });
}

const answered = (result: RunResult): Json => {
  expect(result.status, `${result.error ?? ""} ${JSON.stringify(result.details ?? {})}`).toBe(200);
  return json(result.result);
};

describe("replacing a stored entry that holds parts the site no longer declares", { timeout: 60_000 }, () => {
  const dir = tempDir("kestrel-undeclared-writes-");
  const notes: string[] = [];
  let kestrel: Kestrel;
  let run: Run;
  let id = "";
  let file: Uint8Array = new Uint8Array();

  const stored = async (note = id, locale = "de"): Promise<Json> => answered(await run("getNote", { params: { id: note }, query: { locale } }));
  const until = async (job: Input, pipeline: string, advance: string, phase: string): Promise<Json> => {
    for (let round = 0; round < 1000; round++) {
      await kestrel.run(advance, { trigger: { kind: "cron", name: "test" } });
      const state = answered(await run(pipeline, job));
      if ((state.phase ?? state.state) === phase) return state;
      if (state.phase === "failed") throw new Error(JSON.stringify(state));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`the job never reached ${phase}: ${JSON.stringify(answered(await run(pipeline, job)))}`);
  };
  const transferred = (job: string, phase: string): Promise<Json> => until({ params: { id: job } }, "transfer-job", "advanceTransfers", phase);

  beforeAll(async () => {
    kestrel = await site(join(dir, "site"), BEFORE);
    run = await signedIn(kestrel);
    for (let n = 0; n < 7; n++) {
      const note = String(answered(await run("createNote", { body: { title: `Note ${n}`, status: "draft", body: NEW } })).id);
      if (n !== 1) answered(await run("updateNote", { params: { id: note }, body: { body: OLD } }));
      notes.push(note);
    }
    await kestrel.stop();

    kestrel = await site(join(dir, "source"), TODAY);
    run = await signedIn(kestrel);
    for (const [n, note] of notes.slice(0, 2).entries()) answered(await run("createNoteAs", { params: { id: note }, body: { title: `Imported ${n}`, status: "draft", body: NEW } }));
    const job = String(answered(await run("transfer-startExport", { body: { content: ["notes"] } })).id);
    await transferred(job, "finished");
    file = boundaryCast<{ data: Uint8Array }>((await run("transfer-exportPart", { params: { id: job }, query: { part: "0" } })).result, "host").data;
    await kestrel.stop();

    kestrel = await site(join(dir, "site"), TODAY);
    run = await signedIn(kestrel);
  });

  beforeEach(() => {
    id = notes.pop() ?? "";
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("sending them back unchanged is refused with their places and the way out", async () => {
    const refused = await run("updateNote", { params: { id }, body: { body: OLD } });
    expect(refused).toMatchObject({ status: 400, details: { unknownProperties: expect.arrayContaining([{ path: "/2", property: "hidden" }]) as unknown }, error: expect.stringMatching(/; 3 parts of it are not declared: leave them out, and where the stored entry holds them, send dropUndeclared with the number the save then names$/) as unknown });
    expect((await stored()).body).toEqual(OLD);
  });

  it("a working copy is stored without a question, and applying it asks", async () => {
    const { updatedAt } = await stored();
    const copy = answered(await run("saveNoteCopy", { params: { id }, body: { title: "Copy", body: NEW }, query: { expectedUpdatedAt: String(updatedAt) } }));
    expect((await stored()).body).toEqual(OLD);
    const apply = (query: Record<string, string> = {}) => run("applyNoteCopy", { params: { id }, query: { expectedUpdatedAt: String(copy.updatedAt), ...query } });
    expect(await apply()).toMatchObject(REFUSED);
    expect(await stored()).toMatchObject({ body: OLD, updatedAt });
    expect(answered(await run("readNoteCopy", { params: { id } }))).toMatchObject({ snapshot: { title: "Copy", body: NEW } });
    expect(answered(await apply({ dropUndeclared: "3" }))).toMatchObject({ title: "Copy", body: NEW, _droppedUndeclared: 3 });
  });

  it("an older version asks", async () => {
    const { items } = boundaryCast<{ items: { id: string }[] }>(answered(await run("listNoteRevisions", { params: { id } })), "json");
    const restore = (query: Record<string, string> = {}) => run("restoreNoteRevision", { params: { id, revisionId: items.at(-1)?.id ?? "" }, query });
    expect(await restore()).toMatchObject(REFUSED);
    expect((await stored()).body).toEqual(OLD);
    expect(answered(await restore({ dropUndeclared: "3" }))).toMatchObject({ body: NEW, _droppedUndeclared: 3 });
  });

  it("a translation asks about the language it writes, and the first save of a new one does not", async () => {
    const save = (locale: string, body: Json, query: Record<string, string> = {}) => run("updateNote", { params: { id }, body: { locale, ...body }, query });
    const first = answered(await save("en", { title: "Note", body: NEW }));
    expect(first).toMatchObject({ body: NEW });
    expect(first).not.toHaveProperty("_droppedUndeclared");
    expect(await stored()).toMatchObject({ body: OLD });
    expect(await save("de", { body: NEW })).toMatchObject(REFUSED);
    expect(answered(await save("de", { body: NEW }, { dropUndeclared: "3" }))).toMatchObject({ _droppedUndeclared: 3 });
  });

  it("a bulk action that does not write the field runs and applies no working copy, and one that does is refused per entry like a save and ends", async () => {
    const started = async (pipeline: string, body: Json = {}): Promise<Json> => {
      const job = String(answered(await run(pipeline, { body: { requestKey: randomUUID(), selection: { kind: "entries", entries: [{ id, updatedAt: (await stored()).updatedAt }] }, ...body } })).id);
      return until({ params: { id: job } }, "bulkJob", "advanceBulkJobs", "finished");
    };
    const { error } = await run("updateNote", { params: { id }, body: { body: NEW } });
    const failure = { id, retryable: false, code: "CONFLICT", step: "content.update:notes", message: error, details: { reason: "undeclared", ...LOSS }, fix: expect.stringMatching(/^open the entry and save it there/) as unknown };
    expect(await started("replaceNotes", { body: { body: NEW } })).toMatchObject({ done: 0, failed: 1, retryable: 0, failures: { items: [failure], total: 1 } });
    expect((await stored()).body).toEqual(OLD);
    answered(await run("saveNoteCopy", { params: { id }, body: { title: "Copy", body: NEW }, query: { expectedUpdatedAt: String((await stored()).updatedAt) } }));
    expect(await started("publishNotes")).toMatchObject({ done: 1, failed: 0 });
    expect(await stored()).toMatchObject({ status: "published", body: OLD });
    expect(answered(await run("readNoteCopy", { params: { id } }))).toMatchObject({ snapshot: { title: "Copy", body: NEW } });
  });

  describe("an import over an existing entry", () => {
    let target = "";
    let clean = "";
    const checked = async (): Promise<Json> => {
      const sha256 = createHash("sha256").update(file).digest("hex");
      const job = String(answered(await run("transfer-createUpload", { body: { size: file.length, sha256 } })).id);
      answered(await run("transfer-uploadPart", { params: { id: job }, body: { part: "0" }, files: [{ field: "file", filename: "site.zip", contentType: "application/zip", data: file }] }));
      answered(await run("transfer-stage", { params: { id: job } }));
      answered(await run("transfer-check", { params: { id: job }, body: { mode: "migration" } }));
      return transferred(job, "checked");
    };
    const confirm = (job: Json, choice: Json) => run("transfer-confirm", { params: { id: String(job.id) }, body: choice });
    const report = async (job: Json): Promise<Json[]> => boundaryCast<{ items: Json[] }>(answered(await run("transfer-report", { params: { id: String(job.id) } })), "json").items;
    const lineOf = async (job: Json, note: string): Promise<Json | undefined> => (await report(job)).find(({ sourceId }) => sourceId === note);

    beforeAll(() => {
      [target = "", clean = ""] = notes;
    });

    it("names the entries, their places and the numbers before the run, and leaves them alone without the consent", async () => {
      const job = await checked();
      const counts = (n: number) => ({ total: { neither: n, includeBroken: n, removeHiddenBlocks: n, both: n } });
      expect(job).toMatchObject({ removeUndeclared: false, overwrite: counts(1), undeclared: { entries: 1, parts: 3, unhidden: 1, overwrite: counts(2) } });
      expect(await lineOf(job, target)).toMatchObject({ check: "changed", problems: { undeclared: LOSS }, overwrite: { action: "replace", requires: ["removeUndeclared"] } });
      expect((await lineOf(job, clean))?.problems).not.toHaveProperty("undeclared");
      for (const conflictMode of ["skip", "stop"]) expect(await confirm(job, { conflictMode, removeUndeclared: true })).toMatchObject({ status: 400, details: { reason: "remove-undeclared" } });
      answered(await confirm(job, { conflictMode: "overwrite" }));
      await transferred(String(job.id), "finished");
      expect(await lineOf(job, target)).toMatchObject({ outcome: "skipped", reason: "undeclared-content" });
      expect(await lineOf(job, clean)).toMatchObject({ outcome: "updated" });
      expect((await stored(target)).body).toEqual(OLD);
      expect(await stored(clean)).toMatchObject({ title: "Imported 1", body: NEW });
    });

    it("replaces them with the consent for the whole run, and the report names what was deleted", async () => {
      const job = await checked();
      expect(answered(await confirm(job, { conflictMode: "overwrite", removeUndeclared: true }))).toMatchObject({ removeUndeclared: true });
      await transferred(String(job.id), "finished");
      expect(await lineOf(job, target)).toMatchObject({ outcome: "updated", problems: { undeclared: LOSS } });
      expect(await stored(target)).toMatchObject({ title: "Imported 0", body: NEW });
    });
  });
});
