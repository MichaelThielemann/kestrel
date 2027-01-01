import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import type { Context, ContextInput } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { PERSISTENCE, type Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import {
  describeFindings,
  walkFailures,
  type WalkReport,
} from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { StoreFaults } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import eventsModule from "@michaelthielemann/kestrel-events-inmemory";
import revisionsModule from "@michaelthielemann/kestrel-revisions-default";
import workflowModule from "./module.ts";

const LOCALE = { locale: "de" };
const TABLES = [
  "pages",
  "content_trash",
  "revisions_entries",
  "revisions_heads",
  "workflow_history",
  "workflow_schedules",
];
type Input = Partial<ContextInput>;
type Row = Record<string, unknown>;

const SAVED = "revisions.record:pages";
const PIPELINES = [
  definePipeline({ name: "create", steps: [{ atomic: ["workflow.guard:pages", "content.create:pages", SAVED] }] }),
  definePipeline({ name: "update", steps: [{ atomic: ["workflow.guard:pages", "content.update:pages", SAVED] }] }),
  definePipeline({
    name: "publish",
    steps: [
      "authn.requireUser",
      "authz.require:pages.publish",
      { atomic: ["workflow.apply:pages?transition=publish", SAVED] },
    ],
  }),
  definePipeline({
    name: "plan",
    steps: ["authn.requireUser", "authz.require:pages.publish", "workflow.schedule:pages?transition=publish"],
  }),
  definePipeline({
    name: "runPlan",
    steps: [{ atomic: ["workflow.applyScheduled:pages", `${SAVED}?author=schedule`] }],
  }),
  definePipeline({
    name: "restoreRevision",
    steps: ["revisions.restore:pages", { atomic: ["workflow.guard:pages", "content.update:pages", SAVED] }],
  }),
  definePipeline({
    name: "trash",
    steps: [{ atomic: ["content.trash:pages", "content.remove:pages", "workflow.remove:pages"] }],
  }),
  definePipeline({
    name: "untrash",
    steps: [
      "content.loadTrash:pages?kind=document",
      "content.planImport:pages",
      {
        atomic: [
          "workflow.guard:pages?origin=trash",
          "content.createWithId:pages?origin=trash",
          "content.dropTrash:pages",
          SAVED,
        ],
      },
    ],
  }),
  definePipeline({
    name: "purge",
    steps: ["content.selectTrash:pages", { atomic: ["revisions.removeTrashed:pages", "content.purgeTrash:pages"] }],
  }),
];

const persistenceModuleOf = (db: FakePersistence) =>
  defineModule({
    name: "persistence/test",
    provides: [PERSISTENCE],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => db,
    atomicScope: (store, info, body) => store.scope(info, body),
  });

const signIn = defineModule({
  name: "authn/test",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => ({}),
  steps: () => ({
    requireUser: async (ctx: Context) => ok({ ...ctx, identity: { id: "u-owner", claims: { roles: ["owner"] } } }),
  }),
  describe: () => ({ requireUser: { summary: "the caller is the owner", reads: [], writes: ["identity"] } }),
});

async function started(db: FakePersistence): Promise<Kestrel> {
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: {} },
        {
          use: "content",
          config: {
            locales: ["de", "en"],
            defaultLocale: "de",
            trashRetentionDays: 30,
            types: {
              pages: {
                kind: "multi",
                fields: {
                  title: { type: "text", required: true, localized: true },
                  status: { type: "enum", options: ["draft", "published"], localized: true },
                },
              },
            },
          },
        },
        { use: "authz", config: { roles: { owner: ["*"] } } },
        { use: "signin", config: {} },
        { use: "events", config: {} },
        { use: "revisions", config: { keep: 2 } },
        { use: "workflow", config: { collections: { pages: "default" } } },
      ],
      triggers: [],
      http: null,
    },
    modules: {
      persistence: persistenceModuleOf(db),
      content: contentModule,
      authz: authzModule,
      signin: signIn,
      events: eventsModule,
      revisions: revisionsModule,
      workflow: workflowModule,
    },
    pipelines: PIPELINES,
    logger: silentLogger,
  });
  await kestrel.start();
  return kestrel;
}

async function site(faults: StoreFaults) {
  const db = createFakePersistence();
  const kestrel = await started(faults.persistence(db));
  const run = (pipeline: string, input: Input) =>
    kestrel.run(pipeline, { trigger: { kind: "http", name: "test" }, ...input });
  const must = async (pipeline: string, input: Input): Promise<Row> => {
    const { status, error, result } = await run(pipeline, input);
    if (status !== 200) throw new Error(`${pipeline} answered ${status} ${error}`);
    return isRecord(result) ? result : {};
  };
  const rowsOf = async (table: string) => expectOk(await db.findMany<Document>(table, {})).items;
  const first = async (table: string): Promise<string> => (await rowsOf(table))[0]?.id ?? "";
  const stored = async (): Promise<string> => JSON.stringify(await Promise.all(TABLES.map(rowsOf)));
  const id = String((await must("create", { params: LOCALE, body: { title: "one", status: "draft" } })).id);
  const params = { id, ...LOCALE };
  for (const title of ["two", "three"]) await must("update", { params, body: { title } });
  const stop = async (): Promise<void> => {
    if (!faults.dead) await kestrel.stop();
  };
  return { stop, run, must, rowsOf, first, stored, params };
}

type Site = Awaited<ReturnType<typeof site>>;
type Request = [pipeline: string, input: Input];

const IN_A_MINUTE = 60_000;
const NO_PLAN = "no plan is stored";
const planAt = (params: Record<string, string>, at: number): Request => ["plan", { params, body: { at } }];

const OPERATIONS: Record<string, (site: Site) => Promise<Request>> = {
  "a save": async ({ params }) => ["update", { params, body: { title: "four" } }],
  "a publication": async ({ params }) => ["publish", { params }],
  "a planned publication": async ({ must, first, params }) => {
    await must(...planAt(params, Date.now() + IN_A_MINUTE));
    ahead += 2 * IN_A_MINUTE;
    return ["runPlan", { payload: { collection: "pages", scheduleId: await first("workflow_schedules") } }];
  },
  "a return to an earlier version": async ({ first, params }) => [
    "restoreRevision",
    { params: { ...params, revisionId: await first("revisions_entries") } },
  ],
  "a move to the trash": async ({ params }) => ["trash", { params }],
  "a return from the trash": async ({ must, first, params }) => {
    await must("trash", { params });
    return ["untrash", { params: { entry: await first("content_trash") } }];
  },
  "a deletion for good": async ({ must, first, params }) => {
    await must("trash", { params });
    return ["purge", { body: { ids: [await first("content_trash")] } }];
  },
};

const realNow = Date.now.bind(Date);
let ahead = 0;
beforeEach(() => {
  ahead = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + ahead);
});
afterEach(() => void vi.restoreAllMocks());

const walkGroup = (operation: (site: Site) => Promise<Request>): Promise<WalkReport> =>
  walkFailures({
    kinds: ["refused", "kept", "dead"],
    setUp: async (faults) => {
      const made = await site(faults);
      const request = await operation(made);
      return { site: made, request, faults, before: await made.stored(), status: 0, left: [] as string[] };
    },
    operation: async (s) => {
      s.status = (await s.site.run(...s.request)).status;
      return { ok: s.status === 200 };
    },
    repair: async (s, { dead }) => {
      if (s.status === 200 || (s.faults.hit?.method === "commit" && !dead)) return;
      if ((await s.site.stored()) !== s.before) s.left.push("it stored a part of the change");
      if (dead) return;
      if (s.status < 500) s.left.push(`the failure of the store was answered with ${s.status}`);
      s.status = (await s.site.run(...s.request)).status;
      if (s.status !== 200) s.left.push(`the same request again was answered with ${s.status}`);
    },
    problems: async ({ site: { stored }, before, status, left }) =>
      status === 200 && (await stored()) === before ? [...left, "it was answered with 200 and stored nothing"] : left,
    tearDown: ({ site: { stop } }) => stop(),
  });

const walkNewPlan = (): Promise<WalkReport> =>
  walkFailures({
    setUp: async (faults) => {
      const made = await site(faults);
      await made.must(...planAt(made.params, Date.now() + IN_A_MINUTE));
      return made;
    },
    operation: async ({ run, params }) => {
      const { status } = await run(...planAt(params, Date.now() + 2 * IN_A_MINUTE));
      return { ok: status === 200 };
    },
    repair: async () => {},
    problems: async ({ rowsOf }) => {
      const plans = (await rowsOf("workflow_schedules")).length;
      return plans === 1 ? [] : [plans === 0 ? NO_PLAN : `${plans} plans are stored`];
    },
    tearDown: ({ stop }) => stop(),
  });

describe("workflow/default: each call to the store fails once", () => {
  it.each(Object.keys(OPERATIONS))("%s is stored whole or not at all", async (name) => {
    const { calls, findings } = await walkGroup(OPERATIONS[name]!);
    expect(describeFindings(findings)).toEqual([]);
    expect(calls.at(-1)).toMatchObject({ method: "commit" });
  });

  describe("a new time for a planned publication", () => {
    it("never leaves two plans", async () => {
      const { findings } = await walkNewPlan();
      expect(describeFindings(findings.filter(({ problem }) => problem !== NO_PLAN))).toEqual([]);
    });

    it.fails("leaves the earlier plan when the new one is not stored", async () => {
      const { findings } = await walkNewPlan();
      expect(describeFindings(findings.filter(({ problem }) => problem === NO_PLAN))).toEqual([]);
    });
  });
});
