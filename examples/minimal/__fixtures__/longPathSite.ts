import { join } from "node:path";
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
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import mediaModule from "@michaelthielemann/kestrel-media-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import revisionsModule from "@michaelthielemann/kestrel-revisions-default";
import validateModule from "@michaelthielemann/kestrel-validate-jsonschema";

export type Json = Record<string, unknown>;

export interface SiteInput {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Json;
  files?: Array<{ field: string; filename: string; contentType: string; data: Uint8Array }>;
}

export interface LongPathSite {
  kestrel: Kestrel;
  run: (pipeline: string, input?: SiteInput) => Promise<RunResult>;
}

const PASSWORD = "a-long-enough-password";
const SIGNED = ["authn.requireUser", "authz.requireRole", "authz.require:notes.write"];

const PIPELINES = [
  definePipeline({ name: "createUnchecked", steps: [...SIGNED, { atomic: ["content.create:notes", "revisions.record:notes"] }] }),
  definePipeline({ name: "saveNote", steps: [...SIGNED, "validate.check:notes.body", { atomic: ["content.create:notes", "revisions.record:notes"] }] }),
  definePipeline({ name: "saveNoteCopy", steps: [...SIGNED, "revisions.saveCopy:notes"] }),
  definePipeline({ name: "uploadMedia", steps: [...SIGNED, "media.upload"] }),
  definePipeline({ name: "updateMedia", steps: [...SIGNED, "media.update"] }),
  definePipeline({ name: "deleteNote", steps: [...SIGNED, { atomic: ["content.trash:notes", "content.remove:notes"] }] }),
  definePipeline({ name: "listNotesTrash", steps: [...SIGNED, "content.listTrash:notes"] }),
  definePipeline({ name: "listNoteRevisions", steps: [...SIGNED, "revisions.list:notes"] }),
  definePipeline({ name: "restoreNote", steps: [...SIGNED, "content.loadTrash:notes?kind=document", "content.planImport:notes", "validate.check:notes.body?origin=trash", { atomic: ["content.createWithId:notes?origin=trash", "content.dropTrash:notes"] }] }),
  definePipeline({ name: "restoreNoteRevision", steps: [...SIGNED, "revisions.restore:notes", "validate.check:notes.body?origin=revision", { atomic: ["revisions.keepLive:notes", "content.update:notes"] }] }),
];
const ROUTES: BulkRoute[] = [{ pipeline: "bulkRestoreNote", source: "restoreNote", kind: "restore", collection: "notes" }];

/** A started site in `dir` whose type `notes` has the field `body` with a schema and the field `seo` without one, and `run` with the rights of its owner; `limits` are those of the check. */
export async function longPathSite(dir: string, limits: { maxNodes?: number } = {}): Promise<LongPathSite> {
  const bulk = deriveBulkPipelines(PIPELINES, ROUTES);
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: { file: join(dir, "site.db") } },
        { use: "blobstore", config: { root: join(dir, "blobs") } },
        { use: "content", config: { trashRetentionDays: 30, types: { notes: { kind: "multi", fields: { title: { type: "text" }, body: { type: "json" }, seo: { type: "json" } } } } } },
        { use: "revisions", config: { workingCopies: ["notes"] } },
        { use: "media", config: {} },
        { use: "validate", config: { ...limits, schemas: { "notes.body": { type: ["object", "array"] } } } },
        { use: "authz", config: { roles: { admin: ["*"] } } },
        { use: "authn", config: { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } } },
        { use: "events", config: {} },
        { use: "delivery", config: {} },
        { use: "bulk", config: { routes: ROUTES } },
      ],
      triggers: [...bulk.triggers, { cron: "0 0 1 1 *", pipeline: "advanceBulkJobs" }],
      http: null,
    },
    modules: { persistence: persistenceModule, blobstore: blobstoreModule, content: contentModule, revisions: revisionsModule, media: mediaModule, validate: validateModule, authz: authzModule, authn: authnModule, events: eventsInmemory, delivery: eventsDirect, bulk: bulkModule },
    pipelines: [
      ...PIPELINES,
      ...bulk.pipelines,
      definePipeline({ name: "login", steps: ["authn.login"] }),
      definePipeline({ name: "startRestoreNotes", steps: [...SIGNED, "bulk.start:bulkRestoreNote?action=restore"] }),
      definePipeline({ name: "bulkJob", steps: [...SIGNED, "bulk.job"] }),
      definePipeline({ name: "advanceBulkJobs", steps: ["bulk.advance"] }),
    ],
    logger: silentLogger,
  });
  await kestrel.start();
  const trigger = { kind: "http" as const, name: "test" };
  const login = await kestrel.run("login", { trigger, body: { username: "owner", password: PASSWORD } });
  const { token } = boundaryCast<{ token: string }>(login.result, "json");
  return {
    kestrel,
    run: (pipeline, { params = {}, query = {}, body = {}, files = [] } = {}) => kestrel.run(pipeline, { trigger, headers: { authorization: `Bearer ${token}` }, params, query, body, files, payload: { ...query, ...body } }),
  };
}
