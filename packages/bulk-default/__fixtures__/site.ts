import { join } from "node:path";
import { z } from "zod";
import { boot, defineModule, type Kestrel, type Logger, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { err, failure, ok, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import auditModule from "@michaelthielemann/kestrel-audit-persistence";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { NOTES_CORRECTIONS, noteCorrections, pointerTo } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { CONTENT, type ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import mediaModule from "@michaelthielemann/kestrel-media-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import workflowModule from "@michaelthielemann/kestrel-workflow-default";
import { tempDir } from "../../../test-fixtures/tempDir.ts";
import type { BulkJob, BulkJobDetail } from "../control.ts";
import { deriveBulkPipelines, type BulkRoute } from "../derive.ts";
import bulkModule from "../module.ts";
import { ENTRIES, JOBS, type EntryRow, type JobRow } from "../store.ts";

const PASSWORD = "a-long-enough-password";
const PASSWORD_HASH = hashPassword(PASSWORD);
const SIGNED = ["authn.requireUser", "authz.requireRole"];

const RESTORABLE = "content.requireRestorable:notes?liveField=status&live=published";

/** The pipelines a site boots for one entry. */
export const SAVE: PipelineDefinition[] = [
  definePipeline({ name: "createPage", steps: [...SIGNED, "authz.require:pages.write", { atomic: ["workflow.guard:pages", "content.create:pages", "references.index:pages"] }] }),
  definePipeline({ name: "updatePage", steps: [...SIGNED, "authz.require:pages.write", "test.hook:before", { atomic: ["workflow.guard:pages", "content.update:pages?expectedUpdatedAt=required", "references.index:pages"] }, "test.hook:after", "events.emit:page.updated"] }),
  definePipeline({ name: "publishPage", steps: [...SIGNED, "authz.require:pages.publish", "test.hook:before", { atomic: ["workflow.apply:pages?transition=publish"] }, "test.hook:after", "events.emit:page.updated"] }),
  definePipeline({ name: "unpublishPage", steps: [...SIGNED, "authz.require:pages.publish", { atomic: ["workflow.apply:pages?transition=unpublish"] }, "events.emit:page.updated"] }),
  definePipeline({ name: "deletePage", steps: [...SIGNED, "authz.require:pages.delete", "test.hook:before", { atomic: ["references.guard:pages", "content.remove:pages", "references.unindex:pages", "workflow.remove:pages"] }, "test.hook:after", "events.emit:page.deleted"] }),
  definePipeline({ name: "createNote", steps: [...SIGNED, "authz.require:notes.write", { atomic: ["references.check:notes", "content.create:notes", "references.index:notes"] }] }),
  definePipeline({ name: "updateNote", steps: [...SIGNED, "authz.require:notes.write", { atomic: ["references.check:notes", "content.update:notes", "references.index:notes"] }] }),
  definePipeline({ name: "deleteNote", steps: [...SIGNED, "authz.require:notes.delete", { atomic: ["references.guard:notes", "content.trash:notes", "content.remove:notes", "references.unindex:notes"] }, "events.emit:note.deleted"] }),
  definePipeline({ name: "deleteNoteTranslation", steps: [...SIGNED, "authz.require:notes.write", { atomic: ["content.trashTranslation:notes", "content.removeTranslation:notes"] }] }),
  definePipeline({ name: "listNotesTrash", steps: [...SIGNED, "authz.require:notes.write", "content.listTrash:notes"] }),
  definePipeline({ name: "restoreNote", steps: [...SIGNED, "authz.require:notes.write", "content.loadTrash:notes?kind=document", "content.planImport:notes", RESTORABLE, "test.hook:before", { atomic: ["references.check:notes", "content.createWithId:notes?origin=trash", "content.dropTrash:notes", "references.index:notes"] }, "test.hook:after", "events.emit:note.restored"] }),
  definePipeline({ name: "restoreNoteTranslation", steps: [...SIGNED, "authz.require:notes.write", "content.loadTrash:notes?kind=translation", RESTORABLE, "test.hook:before", { atomic: ["references.check:notes", "content.update:notes?expectedUpdatedAt=required&origin=trash", "content.dropTrash:notes", "references.index:notes"] }, "test.hook:after", "events.emit:note.updated"] }),
  definePipeline({ name: "uploadMedia", steps: [...SIGNED, "authz.require:media.write", "media.upload"] }),
  definePipeline({ name: "updateMedia", steps: [...SIGNED, "authz.require:media.write", "test.hook:before", "media.update", "test.hook:after", "events.emit:media.updated", "test.hook:end"] }),
  definePipeline({ name: "trashMedia", steps: [...SIGNED, "authz.require:media.delete", "media.trash"] }),
  definePipeline({ name: "restoreMedia", steps: [...SIGNED, "authz.require:media.write", "media.restore"] }),
  definePipeline({ name: "deleteTrashedMedia", steps: [...SIGNED, "authz.require:media.delete", "test.hook:before", "media.removeTrashed", "test.hook:after", "events.emit:media.deleted", "test.hook:end"] }),
  definePipeline({ name: "deleteMedia", steps: [...SIGNED, "authz.require:media.delete", "test.hook:before", "media.remove", "test.hook:after", "events.emit:media.deleted", "test.hook:end"] }),
];

/** The bulk actions of the site. */
export const ROUTES: BulkRoute[] = [
  { pipeline: "bulkUpdatePage", source: "updatePage", kind: "change", collection: "pages" },
  { pipeline: "bulkPublishPage", source: "publishPage", kind: "change", collection: "pages" },
  { pipeline: "bulkUnpublishPage", source: "unpublishPage", kind: "change", collection: "pages" },
  { pipeline: "bulkDeletePage", source: "deletePage", kind: "delete", collection: "pages" },
  { pipeline: "bulkDeleteNote", source: "deleteNote", kind: "delete", collection: "notes" },
  { pipeline: "bulkRestoreNote", source: "restoreNote", kind: "restore", collection: "notes", translations: "bulkRestoreNoteTranslation" },
  { pipeline: "bulkRestoreNoteTranslation", source: "restoreNoteTranslation", kind: "restoreTranslation", collection: "notes" },
  { pipeline: "bulkMoveMedia", source: "updateMedia", kind: "moveMedia" },
  { pipeline: "bulkDeleteMedia", source: "deleteMedia", kind: "deleteMedia" },
  { pipeline: "bulkDeleteTrashedMedia", source: "deleteTrashedMedia", kind: "deleteMedia" },
];

const CONTROL: PipelineDefinition[] = [
  definePipeline({ name: "login", steps: ["authn.login"] }),
  definePipeline({ name: "createUser", steps: [...SIGNED, "authz.require:users.manage", "authn.createUser"] }),
  definePipeline({ name: "updateUser", steps: [...SIGNED, "authz.require:users.manage", { atomic: ["authn.updateUser"] }] }),
  definePipeline({ name: "deactivateUser", steps: [...SIGNED, "authz.require:users.manage", { atomic: ["authn.deactivateUser"] }] }),
  definePipeline({ name: "activateUser", steps: [...SIGNED, "authz.require:users.manage", "authn.activateUser"] }),
  definePipeline({ name: "deleteUser", steps: [...SIGNED, "authz.require:users.manage", { atomic: ["authn.deleteUser"] }, "events.emit:user.deleted?with=result"] }),
  ...ROUTES.filter(({ kind }) => kind !== "restoreTranslation").map(({ pipeline }) => definePipeline({ name: `start${pipeline.slice(4)}s`, steps: [...SIGNED, `bulk.start:${pipeline}?action=${pipeline.replace(/^bulk([A-Z][a-z]+).*$/, "$1").toLowerCase()}`] })),
  definePipeline({ name: "bulkJobs", steps: [...SIGNED, "bulk.list"] }),
  definePipeline({ name: "bulkJob", steps: [...SIGNED, "bulk.job"] }),
  definePipeline({ name: "cancelBulkJob", steps: [...SIGNED, "bulk.cancel"] }),
  definePipeline({ name: "retryBulkJob", steps: [...SIGNED, "bulk.retry"] }),
  definePipeline({ name: "removeBulkJob", steps: [...SIGNED, "bulk.remove"] }),
  definePipeline({ name: "advanceBulkJobs", steps: ["bulk.advance"] }),
  definePipeline({ name: "removeUserBulkJobs", steps: ["bulk.removeUser"] }),
  definePipeline({ name: "auditChange", steps: ["test.note", "audit.record"] }),
  definePipeline({ name: "noteFinished", steps: ["test.note"] }),
];

/** What a test does before the write of an entry and after it, by the id of the entry. */
export interface Hooks {
  before?: (id: string) => Promise<KestrelError | void> | KestrelError | void;
  after?: (id: string) => Promise<KestrelError | void> | KestrelError | void;
  /** Runs behind the last step of an action on a medium, before the end of the run is known to anyone. */
  end?: (id: string) => Promise<KestrelError | void> | KestrelError | void;
}

export interface SiteOptions {
  delivery?: "direct" | "queue";
  /** How long the queue leaves the events of a run to its `events.relay`. */
  relayMs?: number;
  /** The database file two sites after each other share, as a server does before and after a restart. */
  file?: string;
  blobs?: Blobstore;
  /** The store in place of a database file. */
  store?: Persistence;
  /** The workflow of the pages, `default` without it. */
  workflow?: string | Record<string, unknown>;
  localStart?: boolean;
  bulk?: Record<string, unknown>;
  routes?: BulkRoute[];
  /** Changes the pipelines of the single entry before the bulk ones are derived from them. */
  saved?: (pipelines: PipelineDefinition[]) => PipelineDefinition[];
  /** The control pipelines nothing starts, such as one the site forgot to give a trigger. */
  untriggered?: readonly string[];
  /** More pipelines that start a job, by name with the argument of their `bulk.start`. */
  starts?: Record<string, string>;
  /** Changes the derived pipelines before the boot. */
  derived?: (pipelines: PipelineDefinition[]) => PipelineDefinition[];
  /** More modules the site knows and does not configure are left out, such as media. */
  media?: boolean;
  logger?: Logger;
}

interface RunInput {
  params?: Record<string, string>;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
}

/** A booted instance with accounts, pages under a workflow, media, an audit log and bulk jobs. */
export interface Site {
  kestrel: Kestrel;
  hooks: Hooks;
  /** Every change event and every `bulk.finished` that reached its pipeline in this process, in order. */
  delivered: Array<{ name: string; data: Record<string, unknown> }>;
  /** Runs a pipeline as `user`, who signs in when needed. */
  run(pipeline: string, user: string, input?: RunInput): Promise<RunResult>;
  /** Like `run`, and throws unless the run answered 200. */
  answered<T = Record<string, unknown>>(pipeline: string, user: string, input?: RunInput): Promise<T>;
  addUser(name: string, roles: string[]): Promise<string>;
  /** Stores draft pages with these titles, and answers their ids and versions as a list shows them. */
  addPages(titles: readonly string[], body?: Record<string, unknown>): Promise<Array<{ id: string; updatedAt: number }>>;
  page(id: string): Promise<Record<string, unknown> | null>;
  /** A note as it is stored in one language, `null` when it is gone. */
  note(id: string, locale: string): Promise<ContentDocument | null>;
  addMedia(name: string): Promise<string>;
  /** The media with these ids and their versions as a list shows them. */
  listed(ids: readonly string[]): Promise<Array<{ id: string; updatedAt: number }>>;
  /** Starts a job on `entries` as `user`. */
  start(pipeline: string, user: string, entries: ReadonlyArray<{ id: string; updatedAt?: number; translationOf?: string; breakReferences?: number }>, more?: { body?: Record<string, unknown>; query?: Record<string, string>; requestKey?: string }): Promise<BulkJob>;
  job(user: string, id: string): Promise<BulkJobDetail>;
  /** Runs the cron pipeline once. */
  advance(): Promise<RunResult>;
  /** Runs the cron pipeline until the job is in `state`. */
  until(user: string, id: string, state: string): Promise<BulkJobDetail>;
  jobRows(): Promise<JobRow[]>;
  entryRows(jobId: string): Promise<EntryRow[]>;
  /** The recorded audit entries as `event id`, in order. */
  audited(): Promise<string[]>;
  /** Makes every job look as if nothing had moved it for a day. */
  age(): Promise<void>;
  /** Whether the media library has the medium, and in which folder. */
  folder(id: string): Promise<string | null>;
  /** Nothing the process does reaches the store from now on, as after its end. */
  kill(): void;
  stop(): Promise<void>;
}

const open = new Set<Site>();
let requestKeys = 0;

/** Stops every site a test left running. */
export async function stopSites(): Promise<void> {
  for (const site of open) await site.stop();
}

const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

function mortal(state: { dead: boolean }, store?: Persistence): ModuleDefinition {
  return {
    ...persistenceModule,
    async setup(config, deps) {
      const db = boundaryCast<Record<string, unknown>>(store === undefined ? await persistenceModule.setup(config, deps) : { ...store }, "host");
      for (const method of ["createOne", "createMany", "findOne", "findMany", "count", "updateOne", "updateMany", "deleteOne", "deleteMany"]) {
        const call = db[method];
        if (typeof call !== "function") throw new Error(`the store has no method ${method}`);
        db[method] = async (...args: unknown[]): Promise<unknown> => (state.dead ? err(failure("TRANSIENT", "the process has ended")) : (Reflect.apply(call, db, args) as unknown));
      }
      return boundaryCast<Persistence>(db, "host");
    },
  };
}

/** Boots the site. */
export async function bootSite(options: SiteOptions = {}): Promise<Site> {
  const { delivery = "direct", relayMs = 0, file = ":memory:", blobs = createFakeBlobstore(), workflow = "default", localStart = false, bulk = {}, routes = ROUTES, saved = (pipelines) => pipelines, untriggered = [], starts = {}, derived = (pipelines) => pipelines, media = true, logger = silentLogger, store } = options;
  const hooks: Hooks = {};
  const delivered: Site["delivered"] = [];
  const life = { dead: false };
  const blobstore = defineModule({ name: "blobstore/test", provides: [BLOBSTORE], requires: [], configSchema: z.object({}).strict(), setup: async () => blobs });
  const test = defineModule({
    name: "test/hooks",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => ({}),
    steps: () => ({
      hook: stepFactory((when: string) => async (ctx: Context) => {
        const refused = await (when === "before" ? hooks.before : when === "after" ? hooks.after : hooks.end)?.(ctx.params.id ?? "");
        return refused === undefined ? ok(ctx) : ctx.fail(refused);
      }),
      touch: stepFactory(() => async (ctx: Context) => ok(ctx)),
      clean: stepFactory((field: string) => async (ctx: Context) => {
        const sent = ctx.payload[field];
        if (typeof sent !== "string" || !sent.includes("<script>")) return ok(ctx);
        const value = sent.replaceAll("<script>", "");
        return ok({ ...noteCorrections(ctx, [{ path: pointerTo(field), value, changes: ["disallowed-markup"], markup: [{ element: "script", count: 1 }] }]), payload: { ...ctx.payload, [field]: value } });
      }),
      fill: async (ctx: Context) => ok({ ...ctx, body: { title: "Filled" }, payload: { ...ctx.query, title: "Filled" } }),
      note: async (ctx: Context) => {
        delivered.push({ name: ctx.trigger.name, data: ctx.payload });
        return ok(ctx);
      },
    }),
    describe: () => ({
      hook: (when: string) => ({ effect: "read" as const, summary: `What the test does ${when} the write`, reads: ["params.id"], writes: [] }),
      touch: (what: string) => ({ effect: "write" as const, summary: `Stands for a step that changes ${what}`, reads: [], writes: [] }),
      clean: (field: string) => ({ effect: "none" as const, summary: `Takes the scripts out of ${field}`, reads: [], writes: [`payload.${field}?`, NOTES_CORRECTIONS] }),
      fill: { effect: "read" as const, summary: "Puts another body in place of the one of the request", reads: [], writes: ["body", "payload"], input: { type: "object", additionalProperties: true } },
      note: { effect: "read" as const, summary: "Notes the event that started the run", reads: ["payload"], writes: [] },
    }),
  });
  const known = saved(media ? SAVE : SAVE.filter(({ name }) => !name.endsWith("Media")));
  const composed = deriveBulkPipelines(known, routes);
  const started = new Set(routes.map(({ pipeline }) => `start${pipeline.slice(4)}s`));
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: { file } },
        { use: "blobstore", config: {} },
        { use: "content", config: { locales: ["en", "de", "fr"], defaultLocale: "en", trashRetentionDays: 30, types: { notes: { kind: "multi", fields: { title: { type: "text", required: true, localized: true }, blocks: { type: "json", localized: true }, slug: { type: "slug", unique: true }, status: { type: "enum", options: ["draft", "published"] }, parent: { type: "ref", to: "notes" } } }, pages: { kind: "multi", fields: { title: { type: "text", required: true }, status: { type: "enum", options: ["draft", "published"] }, parent: { type: "ref", to: "pages" } } } } } },
        { use: "references", config: { targets: { pages: { content: "pages" }, notes: { content: "notes" } } } },
        { use: "workflow", config: { collections: { pages: workflow } } },
        { use: "authz", config: { roles: { admin: ["*"], editor: ["pages.*", "notes.*", "media.*"], reader: ["pages.read"] } } },
        { use: "authn", config: { bootstrap: { username: "owner", passwordHash: PASSWORD_HASH, roles: ["admin"] } } },
        { use: "audit", config: { retentionDays: 90 } },
        { use: "events", config: {} },
        delivery === "queue" ? { use: "delivery", config: { pollMs: 5, relayMs, backoffSeconds: [0], lanes: { bulk: routes.map(({ pipeline }) => pipeline) } } } : { use: "delivery", config: {} },
        { use: "hooks", config: {} },
        ...(media ? [{ use: "media", config: { locales: ["en"], defaultLocale: "en" } }] : []),
        { use: "bulk", config: { routes, ...bulk } },
      ],
      triggers: [...composed.triggers, ...["page.updated", "page.deleted", "note.updated", "note.deleted", "note.restored", "media.updated", "media.deleted"].map((event) => ({ event, pipeline: "auditChange" })), { event: "bulk.finished", pipeline: "noteFinished" }, ...[{ event: "user.deleted", pipeline: "removeUserBulkJobs" }, { cron: "0 0 1 1 *", pipeline: "advanceBulkJobs" }].filter(({ pipeline }) => !untriggered.includes(pipeline))],
      http: null,
    },
    modules: { persistence: mortal(life, store), blobstore, content: contentModule, references: referencesModule, workflow: workflowModule, authz: authzModule, authn: authnModule, audit: auditModule, events: eventsInmemory, delivery: delivery === "queue" ? eventsQueue : eventsDirect, hooks: test, bulk: bulkModule, ...(media ? { media: mediaModule } : {}) },
    pipelines: [...known, ...CONTROL.filter(({ name }) => !name.startsWith("start") || started.has(name)), ...Object.entries(starts).map(([name, argument]) => definePipeline({ name, steps: [...SIGNED, `bulk.start:${argument}`] })), ...derived(composed.pipelines)],
    logger,
    localStart,
    validateOutput: true,
  });
  await kestrel.start();

  const db = kestrel.contracts.get(PERSISTENCE);
  const http = { kind: "http" as const, name: "test" };
  const tokens = new Map<string, string>();
  const signIn = async (user: string): Promise<string> => {
    const token = String(record((await kestrel.run("login", { trigger: http, body: { username: user, password: PASSWORD } })).result).token);
    tokens.set(user, token);
    return token;
  };
  const run: Site["run"] = async (pipeline, user, { params = {}, body = {}, query = {} } = {}) => {
    const send = (token: string) => kestrel.run(pipeline, { trigger: http, headers: { authorization: `Bearer ${token}` }, params, body, query, payload: { ...query, ...body } });
    const token = tokens.get(user);
    const result = token === undefined ? undefined : await send(token);
    return result === undefined || result.status === 401 ? send(await signIn(user)) : result;
  };
  const answered = async <T = Record<string, unknown>>(pipeline: string, user: string, input?: RunInput): Promise<T> => {
    const result = await run(pipeline, user, input);
    if (result.status !== 200) throw new Error(`${pipeline}: ${result.status} ${result.error ?? ""} ${JSON.stringify(result.details ?? {})}`);
    return boundaryCast<T>(result.result, "json");
  };
  const job: Site["job"] = (user, id) => answered("bulkJob", user, { params: { id }, query: { limit: "100" } });
  const advance = () => kestrel.run("advanceBulkJobs", { trigger: { kind: "cron", name: "test" } });

  const site: Site = {
    kestrel,
    hooks,
    delivered,
    run,
    answered,
    addUser: async (name, roles) => String((await answered("createUser", "owner", { body: { username: name, password: PASSWORD, roles } })).id),
    addPages: async (titles, body = {}) => {
      const pages: Array<{ id: string; updatedAt: number }> = [];
      for (const title of titles) {
        const { id, updatedAt } = await answered("createPage", "owner", { body: { title, status: "draft", ...body } });
        pages.push({ id: String(id), updatedAt: Number(updatedAt) });
      }
      return pages;
    },
    page: async (id) => {
      const row = expectOk(await db.findOne("pages", { id }));
      return row === null ? null : record(row);
    },
    note: async (id, locale) => expectOk(await kestrel.contracts.get(CONTENT).get("notes", id, { locale })),
    addMedia: async (name) => {
      const uploaded = await kestrel.run("uploadMedia", { trigger: http, headers: { authorization: `Bearer ${tokens.get("owner") ?? (await signIn("owner"))}` }, files: [{ field: "file", filename: name, contentType: "application/pdf", data: new TextEncoder().encode(`%PDF-1.4 ${name}`) }] });
      if (uploaded.status !== 200) throw new Error(`uploadMedia: ${uploaded.status} ${uploaded.error ?? ""}`);
      return String(record(uploaded.result).id);
    },
    listed: (ids) => Promise.all(ids.map(async (id) => ({ id, updatedAt: Number(record(expectOk(await db.findOne("media_items", { id }))).updatedAt) }))),
    start: (pipeline, user, entries, { requestKey = `key-${(requestKeys += 1)}`, body, query } = {}) =>
      answered(pipeline, user, { body: { requestKey, selection: { kind: "entries", entries }, ...(body === undefined ? {} : { body }), ...(query === undefined ? {} : { query }) } }),
    job,
    advance,
    until: async (user, id, state) => {
      let last: unknown = null;
      for (let round = 0; round < 400; round += 1) {
        last = await advance();
        await new Promise((resolve) => setTimeout(resolve, 2));
        const seen = await job(user, id);
        if (seen.state === state) return seen;
      }
      throw new Error(`the job never was ${state}: ${JSON.stringify([last, await job(user, id), await site.entryRows(id)])}`);
    },
    jobRows: async () => expectOk(await db.findMany<JobRow>(JOBS, {}, { sort: { id: "asc" } })).items,
    entryRows: async (jobId) => expectOk(await db.findMany<EntryRow>(ENTRIES, { jobId }, { sort: { position: "asc" }, limit: 500 })).items,
    audited: async () => expectOk(await db.findMany<{ id: string; event: string; params: Record<string, string> }>("audit_entries", {}, { sort: { at: "asc" }, limit: 500 })).items.map(({ event, params }) => `${event} ${params.id ?? ""}`),
    age: async () => {
      expectOk(await db.updateMany(JOBS, {}, { updatedAt: Date.now() - 86_400_000 }));
    },
    folder: async (id) => expectOk(await kestrel.contracts.get(MEDIA).file(id))?.folder ?? null,
    kill: () => {
      life.dead = true;
    },
    stop: async () => {
      open.delete(site);
      await kestrel.stop();
    },
  };
  open.add(site);
  return site;
}

/** Boots servers after each other on one database file and one blob store, as a restart does. */
export function server(options: SiteOptions = {}): (more?: SiteOptions) => Promise<Site> {
  const kept = { file: join(tempDir("kestrel-bulk-"), "site.db"), blobs: createFakeBlobstore(), ...options };
  return (more = {}) => bootSite({ ...kept, ...more });
}

/** Ends the process of `site` once the entry `id` reaches `moment`, and answers the server that starts next, on which every job looks as if nothing had moved it for a day. */
export async function endsAt(site: Site, moment: keyof Hooks, id: string | undefined, boot: () => Promise<Site>): Promise<Site> {
  await new Promise<void>((resolve) => {
    site.hooks[moment] = (entry) => {
      if (entry !== id) return;
      site.kill();
      resolve();
    };
  });
  await site.stop();
  const next = await boot();
  await next.age();
  return next;
}
