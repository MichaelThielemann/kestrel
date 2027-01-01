import { createHash } from "node:crypto";
import { z } from "zod";
import { boot, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, ContextInput } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { PERSISTENCE, type Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { walkFailures, type FailureWalk, type WalkReport } from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { FaultKind, StoreFaults } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import type { ReportEntry } from "../control.ts";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "../derive.ts";
import transferModule from "../module.ts";
import { ENTRIES } from "../store.ts";

const NO_CONFIG = z.object({}).strict();
const ADMIN = ["authn.requireUser", "authz.requireRole"];
const USERS = [...ADMIN, "authz.require:users.manage", "authn.requireRecentAuth:300"];

const SAVE: PipelineDefinition[] = [
  definePipeline({ name: "createPage", steps: [...ADMIN, "authz.require:pages.write", { atomic: ["references.check:pages", "content.create:pages", "references.index:pages"] }] }),
  definePipeline({ name: "updatePage", steps: [...ADMIN, "authz.require:pages.write", { atomic: ["references.check:pages", "content.update:pages", "references.index:pages"] }] }),
  definePipeline({ name: "createUser", steps: [...USERS, "authn.createUser"] }),
  definePipeline({ name: "updateUser", steps: [...USERS, { atomic: ["authn.updateUser"] }] }),
  definePipeline({ name: "activateUser", steps: [...USERS, "authn.activateUser"] }),
  definePipeline({ name: "deactivateUser", steps: [...USERS, { atomic: ["authn.deactivateUser"] }] }),
];
const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
  { pipeline: "importUser", save: "createUser", kind: "user" },
  { pipeline: "importUpdateUser", save: "updateUser", kind: "updateUser" },
  { pipeline: "importActivateUser", save: "activateUser", kind: "activateUser" },
  { pipeline: "importDeactivateUser", save: "deactivateUser", kind: "deactivateUser" },
];
const DERIVED = deriveTransferPipelines(SAVE, ROUTES, {
  moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]),
});
const CONTROL: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  ...Object.entries({
    createUpload: "createUpload",
    uploadPart: "uploadPart",
    stage: "stage",
    checkTransfer: "check",
    confirmTransfer: "confirm",
    cancelTransfer: "cancel",
    retryTransfer: "retry",
    readJob: "job",
    readReport: "report",
  }).map(([name, step]) => definePipeline({ name, steps: ["caller.admin", `transfer.${step}`] })),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

const caller = defineModule({
  name: "caller/test",
  provides: [],
  requires: [],
  configSchema: NO_CONFIG,
  setup: async () => ({}),
  steps: () => ({
    admin: async (ctx: Context) =>
      ok({ ...ctx, identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: ["admin"] } } }),
  }),
  describe: () => ({ admin: { summary: "the caller is the administrator named in x-user-id", reads: [], writes: ["identity"] } }),
});

type Db = ReturnType<typeof createFakePersistence>;
type Blobs = ReturnType<typeof createFakeBlobstore>;

async function started(db: Db, blobs: Blobs): Promise<Kestrel> {
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: {} },
        { use: "blobstore", config: {} },
        {
          use: "content",
          config: {
            locales: ["de", "en"],
            defaultLocale: "de",
            types: {
              pages: {
                kind: "multi",
                fields: {
                  title: { type: "text", required: true, localized: true },
                  parent: { type: "ref", to: "pages" },
                  related: { type: "ref", to: "pages" },
                },
              },
            },
          },
        },
        { use: "references", config: { targets: { pages: { content: "pages" } } } },
        { use: "authz", config: { roles: { admin: ["pages.*", "users.*"], editor: ["pages.*"] } } },
        { use: "authn", config: {} },
        { use: "caller", config: {} },
        { use: "events", config: {} },
        { use: "delivery", config: {} },
        { use: "transfer", config: { routes: ROUTES, stuckAfterSeconds: 60 } },
      ],
      triggers: DERIVED.triggers,
      http: null,
    },
    modules: {
      persistence: defineModule({
        name: "persistence/test",
        provides: [PERSISTENCE],
        requires: [],
        configSchema: NO_CONFIG,
        setup: async () => db,
        atomicScope: (store, info, body) => store.scope(info, body),
      }),
      blobstore: defineModule({ name: "blobstore/test", provides: [BLOBSTORE], requires: [], configSchema: NO_CONFIG, setup: async () => blobs }),
      content: contentModule,
      references: referencesModule,
      authz: authzModule,
      authn: authnModule,
      caller,
      events: eventsInmemory,
      delivery: eventsDirect,
      transfer: transferModule,
    },
    pipelines: [...SAVE, ...DERIVED.pipelines, ...CONTROL],
    logger: silentLogger,
  });
  await kestrel.start();
  return kestrel;
}

const A = "0a0a0a0a-0000-4000-8000-00000000000a";
const B = "0b0b0b0b-0000-4000-8000-00000000000b";

interface Titles {
  a: string;
  aEn: string;
  b: string;
}
const FIRST: Titles = { a: "Start", aEn: "Home", b: "Team" };
const SECOND: Titles = { a: "Start neu", aEn: "Home new", b: "Team neu" };

function fileOf(titles: Titles, active: boolean): Uint8Array {
  const pages = [
    { id: A, locales: { de: { title: titles.a, parent: null, related: B }, en: { title: titles.aEn, parent: null, related: B } } },
    { id: B, locales: { de: { title: titles.b, parent: A, related: null } } },
  ];
  const users = [{ id: "0d0d0d0d-0000-4000-8000-00000000000d", username: "clara", roles: ["editor"], active }];
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: {
      content: { pages: { kind: "multi", locales: ["de", "en"], fields: { title: "text", parent: "ref", related: "ref" }, count: pages.length } },
      users: { count: users.length },
    },
  };
  return new TextEncoder().encode(JSON.stringify({ manifest, content: { pages }, media: [], users }));
}

const ROUNDS = 40;
const QUIET_TURNS = 5;
const LONGEST_RUN_MS = 1_000;

async function settled(faults: StoreFaults, db: Db): Promise<void> {
  const isRunning = async (): Promise<boolean> => expectOk(await db.count(ENTRIES, { state: "running" })) > 0;
  for (let wait = 0; wait < (faults.hit === undefined ? LONGEST_RUN_MS : 50); wait += 5) {
    let seen = -1;
    for (let quiet = 0; quiet < QUIET_TURNS; quiet++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (faults.calls.length !== seen) quiet = 0;
      seen = faults.calls.length;
    }
    if (!(await isRunning())) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The reason the report names for a language or an account state whose entry was not imported. */
export const SKIPPED_PART = "parent-not-imported";

/** Moves the clock of `Date.now` forward, which the test replaces. */
export interface Clock {
  ahead: (ms: number) => void;
}

const accounts = new Map<string, Promise<Document>>();

async function createdAccount(username: string): Promise<Document> {
  const db = createFakePersistence();
  const kestrel = await started(db, createFakeBlobstore());
  const body = { username, password: "a long enough password", roles: ["admin"] };
  await kestrel.run("seedUser", { trigger: { kind: "event", name: "seed" }, body });
  await kestrel.stop();
  const row = expectOk(await db.findOne<Document>("authn_users", { username }));
  if (row === null) throw new Error(`the account ${username} was not created`);
  return row;
}

async function createSite(faults: StoreFaults, clock: Clock) {
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  faults.arm();
  const s = { kestrel: await started(faults.persistence(db), faults.blobstore(blobs)), admin: "", isRestarted: false };
  await settled(faults, db);
  const run = (pipeline: string, input: Partial<ContextInput> = {}) =>
    s.kestrel.run(pipeline, { trigger: { kind: "http", name: "test" }, headers: { "x-user-id": s.admin }, ...input });
  const must = async (pipeline: string, input: Partial<ContextInput> = {}): Promise<Record<string, unknown>> => {
    const { status, error, result } = await run(pipeline, input);
    if (status !== 200) throw new Error(`${pipeline} answered ${status} ${error}`);
    return boundaryCast<Record<string, unknown>>(result, "json");
  };
  const addUser = async (username: string): Promise<string> => {
    const account = accounts.get(username) ?? createdAccount(username);
    accounts.set(username, account);
    return expectOk(await db.createOne<Document>("authn_users", await account)).id;
  };
  s.admin = await addUser("admin");
  const uploaded = async (file: Uint8Array): Promise<string> => {
    const sha256 = createHash("sha256").update(file).digest("hex");
    const id = String((await must("createUpload", { body: { size: file.length, sha256 } })).id);
    await must("uploadPart", {
      params: { id },
      payload: { part: "0" },
      files: [{ field: "file", filename: "site.json", contentType: "application/json", data: file }],
    });
    return id;
  };
  const phaseOf = async (id: string): Promise<string> => {
    const { status, result } = await run("readJob", { params: { id } });
    return status === 200 ? String(boundaryCast<Record<string, unknown>>(result, "json").phase) : "";
  };
  const reportOf = async (id: string): Promise<ReportEntry[]> => {
    const { status, result } = await run("readReport", { params: { id }, query: { limit: "500" } });
    return status === 200 ? boundaryCast<{ items: ReportEntry[] }>(result, "json").items : [];
  };
  return {
    db,
    run,
    must,
    addUser,
    uploaded,
    phaseOf,
    reportOf,
    imported: async (id: string): Promise<boolean> => {
      let checks = 0;
      for (let round = 1; round <= ROUNDS; round++) {
        const phase = await phaseOf(id);
        if (phase === "finished") return true;
        const isUnchecked = phase === "staged" || (phase === "checked" && checks < 2 && (await reportOf(id)).some(({ failure }) => failure !== null));
        if (isUnchecked) {
          checks += 1;
          await run("checkTransfer", { params: { id }, body: { mode: "migration" } });
        } else if (phase === "checked") await run("confirmTransfer", { params: { id }, body: { conflictMode: "overwrite" } });
        await run("advanceTransfers");
        await settled(faults, db);
        if (faults.dead) await new Promise((resolve) => setTimeout(resolve, 2));
        if (round % 4 === 0) clock.ahead(61_000);
      }
      return false;
    },
    restart: async (): Promise<void> => {
      s.kestrel = await started(db, blobs);
      s.isRestarted = true;
    },
    close: async (): Promise<void> => {
      if (!faults.dead || s.isRestarted) await s.kestrel.stop();
    },
  };
}

type Site = Awaited<ReturnType<typeof createSite>>;

const isOpen = ({ outcome, reason }: ReportEntry): boolean => outcome === "failed" || reason === "relink-not-run";

async function unlikeTheFile({ db, reportOf }: Site, id: string, titles: Titles): Promise<string[]> {
  const pages = expectOk(await db.findMany<Document & Record<string, unknown>>("pages", {})).items;
  const users = expectOk(await db.findMany<Document & { username: string; active: boolean; roles: string[] }>("authn_users", {})).items;
  const stored = JSON.stringify(pages);
  const clara = users.find(({ username }) => username === "clara");
  const found = Object.values(titles).filter((title) => !stored.includes(`"${title}"`)).map((title) => `${title} is not stored`);
  if (clara === undefined) found.push("the account is not stored");
  else {
    if (clara.active) found.push("the account is not deactivated");
    if (clara.roles.join() !== "editor") found.push("the account has other roles");
  }
  for (const { area, outcome, reason } of await reportOf(id))
    if (!["created", "updated", "unchanged", "deferred"].includes(outcome ?? "")) found.push(`the report says ${area} ${outcome} ${reason}`);
  return [...new Set(found)];
}

type Walked = [clock: Clock, kinds: readonly FaultKind[], only?: FailureWalk<never>["only"]];

/** The problem of a job that neither a second request nor the cron job takes further. */
export const STUCK = "the job stays staging and cannot be cancelled";

/** Fails each call to a store once while an uploaded file is staged; the repair sends the request again, or cancels the job. */
export function walkStage(...[clock, kinds, only]: Walked): Promise<WalkReport> {
  return walkFailures({
    kinds,
    ...(only === undefined ? {} : { only }),
    setUp: async (faults) => {
      const site = await createSite(faults, clock);
      return { site, id: await site.uploaded(fileOf(FIRST, true)), isCancelled: false };
    },
    operation: async ({ site, id }) => ({ ok: (await site.run("stage", { params: { id } })).status === 200 }),
    repair: async (s, { dead }) => {
      const { site, id } = s;
      if (dead) await site.restart();
      clock.ahead(61_000);
      await site.run("advanceTransfers");
      if ((await site.phaseOf(id)) === "staged" || (await site.run("stage", { params: { id } })).status === 200) return;
      s.isCancelled = (await site.run("cancelTransfer", { params: { id } })).status === 200;
    },
    problems: async ({ site, id, isCancelled }) => {
      const phase = await site.phaseOf(id);
      return phase === "staged" || isCancelled ? [] : [phase === "staging" ? STUCK : `the job is ${phase}`];
    },
    tearDown: ({ site }) => site.close(),
  });
}

/**
 * Fails each call to a store once while a staged file is checked, confirmed and imported, into an empty site or over an
 * earlier import. The repair lets the cron job go on and retries what the report names as failed.
 */
export function walkImport(target: "an empty site" | "an earlier import", ...[clock, kinds, only]: Walked): Promise<WalkReport> {
  const isOver = target === "an earlier import";
  const titles = isOver ? SECOND : FIRST;
  return walkFailures({
    kinds,
    ...(only === undefined ? {} : { only }),
    setUp: async (faults) => {
      const site = await createSite(faults, clock);
      const staged = async (file: Uint8Array): Promise<string> => {
        const id = await site.uploaded(file);
        await site.must("stage", { params: { id } });
        return id;
      };
      if (isOver) {
        await site.addUser("clara");
        if (!(await site.imported(await staged(fileOf(FIRST, true))))) throw new Error("the earlier import did not end");
      }
      return { site, id: await staged(fileOf(titles, false)), early: [] as string[] };
    },
    operation: async ({ site, id }) => ({ ok: (await site.imported(id)) && !(await site.reportOf(id)).some(isOpen) }),
    repair: async ({ site, id, early }, { dead }) => {
      if (dead) await site.restart();
      clock.ahead(61_000);
      if (!(await site.imported(id))) return void early.push(`the job stays ${await site.phaseOf(id)}`);
      if (!(await site.reportOf(id)).some(isOpen)) return;
      await site.must("retryTransfer", { params: { id } });
      if (!(await site.imported(id))) early.push(`the job stays ${await site.phaseOf(id)} after the retry`);
    },
    problems: async ({ site, id, early }) => [...early, ...(await unlikeTheFile(site, id, titles))],
    tearDown: ({ site }) => site.close(),
  });
}
