import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, defineModule, silentLogger, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import authn from "@michaelthielemann/kestrel-authn-multi";
import authz from "@michaelthielemann/kestrel-authz-roles";
import bulk, { deriveBulkPipelines, type BulkRoute } from "@michaelthielemann/kestrel-bulk-default";
import content from "@michaelthielemann/kestrel-content-default";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import events from "@michaelthielemann/kestrel-events-inmemory";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import revisions from "@michaelthielemann/kestrel-revisions-default";
import validate from "@michaelthielemann/kestrel-validate-jsonschema";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const PASSWORD = "a-long-enough-password";
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const link = {
  type: ["object", "null"],
  required: ["type"],
  properties: {
    type: { type: "string" },
    url: { type: "string", pattern: "^(?:https:|/)", "x-kestrel-address": "url" },
  },
};
const blocksSchema = { type: "array", items: { type: "object", properties: { link } } };
const FIELDS = { title: { type: "text", required: true }, blocks: { type: "json" } };

const SAVE = [
  definePipeline({
    name: "updateNote",
    steps: [...SIGNED, "validate.check:notes.blocks", { atomic: ["content.update:notes"] }],
  }),
];
const BULK: BulkRoute[] = [{ pipeline: "bulkUpdateNote", source: "updateNote", kind: "change", collection: "notes" }];
const PIPELINES = [
  definePipeline({ name: "login", steps: ["authn.login"] }),
  definePipeline({ name: "createNote", steps: [...SIGNED, "content.create:notes"] }),
  definePipeline({ name: "getNote", steps: ["content.get:notes"] }),
  definePipeline({ name: "createDraft", steps: [...SIGNED, "content.create:drafts"] }),
  definePipeline({ name: "getDraft", steps: ["content.get:drafts"] }),
  definePipeline({ name: "saveCopy", steps: [...SIGNED, "validate.check:drafts.blocks", "revisions.saveCopy:drafts"] }),
  definePipeline({ name: "saveUnchecked", steps: [...SIGNED, "revisions.saveCopy:drafts"] }),
  definePipeline({
    name: "applyCopy",
    steps: [
      ...SIGNED,
      "revisions.applyCopy:drafts",
      "validate.check:drafts.blocks",
      { atomic: ["content.update:drafts", "revisions.dropCopy:drafts"] },
    ],
  }),
  definePipeline({ name: "startUpdate", steps: [...SIGNED, "bulk.start:bulkUpdateNote?action=update"] }),
  definePipeline({ name: "bulkJob", steps: [...SIGNED, "bulk.job"] }),
  definePipeline({ name: "advanceBulkJobs", steps: ["bulk.advance"] }),
];

let db: Persistence;
const storeAccess = defineModule({
  name: "test/stores",
  provides: [],
  requires: [PERSISTENCE],
  configSchema: z.object({}).strict(),
  async setup(_config, deps) {
    db = deps.get(PERSISTENCE);
    return db;
  },
});

const dir = tempDir("kestrel-link-copies-");
let kestrel: Kestrel;
let token = "";
const trigger = { kind: "http" as const, name: "test" };

type Input = {
  params?: Record<string, string>;
  query?: Record<string, string | number>;
  body?: Record<string, unknown>;
};

async function done(pipeline: string, input: Input = {}): Promise<Record<string, unknown>> {
  const answer = await kestrel.run(pipeline, {
    trigger,
    headers: { authorization: `Bearer ${token}` },
    ...input,
    payload: { ...input.query, ...input.body },
  });
  expect(answer.status, `${pipeline}: ${answer.error ?? ""}`).toBe(200);
  return boundaryCast<Record<string, unknown>>(answer.result, "json");
}

async function booted(save: PipelineDefinition[], file: string, routes: BulkRoute[] = BULK): Promise<Kestrel> {
  const derived = deriveBulkPipelines(save, routes);
  const modules: Array<[string, ModuleDefinition, Record<string, unknown>]> = [
    ["store", persistence, { file: join(dir, file) }],
    ["events", events, {}],
    ["direct", eventsDirect, {}],
    [
      "content",
      content,
      {
        types: { notes: { kind: "multi", fields: FIELDS }, drafts: { kind: "multi", fields: FIELDS } },
        locales: ["de"],
        defaultLocale: "de",
        trashRetentionDays: 30,
      },
    ],
    ["validate", validate, { schemas: { "notes.blocks": blocksSchema, "drafts.blocks": blocksSchema } }],
    ["revisions", revisions, { workingCopies: ["drafts"] }],
    ["authz", authz, { roles: { admin: ["*"] } }],
    ["authn", authn, { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } }],
    ["bulk", bulk, { routes }],
    ["access", storeAccess, {}],
  ];
  return boot({
    config: { modules: modules.map(([use, , config]) => ({ use, config })), triggers: derived.triggers, http: null },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: [...save, ...derived.pipelines, ...PIPELINES],
    logger: silentLogger,
  });
}

const addressWarnings = (of: Kestrel) =>
  of.warnings.flatMap((warning) =>
    warning.code === "module-warning" && warning.module === "validate/jsonschema"
      ? [`${warning.check} ${warning.pipeline ?? ""}`]
      : [],
  );

beforeAll(async () => {
  kestrel = await booted(SAVE, "site.db");
  await kestrel.start();
  token = String((await done("login", { body: { username: "owner", password: PASSWORD } })).token);
});

afterAll(async () => {
  await kestrel.stop();
  rmSync(dir, { recursive: true, force: true });
});

const blocks = (url: string) => [{ link: { type: "external", url } }];
const corrected = {
  corrections: [{ path: "/blocks/0/link/url", written: "/a", changes: ["edge-white-space"] }],
  total: 1,
};

async function draft(): Promise<{ id: string; expectedUpdatedAt: number }> {
  const created = await done("createDraft", { body: { title: "Draft", blocks: blocks("/old"), locale: "de" } });
  return { id: String(created.id), expectedUpdatedAt: Number(created.updatedAt) };
}

const save = (pipeline: string, { id, expectedUpdatedAt }: { id: string; expectedUpdatedAt: number }) =>
  done(pipeline, {
    params: { id },
    query: { locale: "de", expectedUpdatedAt },
    body: { title: "Draft", blocks: blocks(" /a ") },
  });

describe("a link address in a working copy", () => {
  it("is corrected when the copy is saved", async () => {
    const saved = await save("saveCopy", await draft());
    expect(saved._corrected).toEqual(corrected);
    expect(saved.snapshot).toMatchObject({ blocks: blocks("/a") });
  });

  it("is corrected when a copy that holds it as sent is applied", async () => {
    const entry = await draft();
    const saved = await save("saveUnchecked", entry);
    const applied = await done("applyCopy", {
      params: { id: entry.id },
      query: { locale: "de", expectedUpdatedAt: Number(saved.updatedAt) },
    });
    expect(applied._corrected).toEqual(corrected);
    expect((await done("getDraft", { params: { id: entry.id }, query: { locale: "de" } })).blocks).toEqual(
      blocks("/a"),
    );
  });
});

describe("a link address in the body of a bulk job", () => {
  it("is stored corrected in every entry, the job names each, and the boot warns about no pipeline", async () => {
    const entries = [];
    for (const title of ["one", "two"]) {
      const created = await done("createNote", { body: { title, locale: "de" } });
      entries.push({ id: String(created.id), updatedAt: Number(created.updatedAt) });
    }
    const job = await done("startUpdate", {
      body: {
        requestKey: randomUUID(),
        selection: { kind: "entries", entries },
        body: { blocks: blocks(" /a "), locale: "de" },
      },
    });
    const view = async () => {
      await kestrel.run("advanceBulkJobs", { trigger: { kind: "cron", name: "advanceBulkJobs" } });
      const { done: finished, failures } = await done("bulkJob", { params: { id: String(job.id) } });
      return { done: finished, failures };
    };
    await expect.poll(view).toEqual({ done: 2, failures: { items: [], total: 0 } });
    for (const { id } of entries)
      expect((await done("getNote", { params: { id }, query: { locale: "de" } })).blocks).toEqual(blocks("/a"));
    const named = {
      corrections: [{ path: "/blocks/0/link/url", changes: ["edge-white-space"], locale: "de" }],
      total: 1,
    };
    expect((await done("bulkJob", { params: { id: String(job.id) } })).corrected).toEqual({
      items: entries.map(({ id }) => ({ id, _corrected: named })),
      total: 2,
    });
    const rows = expectOk(await db.findMany("bulk_entries", { jobId: String(job.id) }));
    expect(rows.items.map((row) => row.corrected)).toEqual([named, named]);
    expect(addressWarnings(kestrel)).toEqual([]);
  });

  it("still boots a route whose source writes with a step of its own behind the write", async () => {
    const logged = (steps: string[]) => ({ atomic: steps });
    const save = [
      definePipeline({
        name: "updateNote",
        steps: [...SIGNED, logged(["content.update:notes"]), "persistence.createOne:logs"],
      }),
      definePipeline({
        name: "deleteNote",
        steps: [...SIGNED, logged(["content.trash:notes", "content.remove:notes"]), "persistence.createOne:logs"],
      }),
    ];
    const routes: BulkRoute[] = [
      ...BULK,
      { pipeline: "bulkDeleteNote", source: "deleteNote", kind: "delete", collection: "notes" },
    ];
    const other = await booted(save, "logged.db", routes);
    await other.stop();
  });

  it("warns at the boot when the check stands behind the step that records the write", async () => {
    const late = [
      definePipeline({
        name: "updateNote",
        steps: [...SIGNED, { atomic: ["content.update:notes"] }, "validate.check:notes.blocks"],
      }),
    ];
    const other = await booted(late, "late.db");
    expect(addressWarnings(other)).toEqual([
      "corrections-not-answered updateNote",
      "corrections-not-reported bulkUpdateNote",
    ]);
    await other.stop();
  });
});
