import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import eventsModule from "@michaelthielemann/kestrel-events-inmemory";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import revisionsModule from "@michaelthielemann/kestrel-revisions-default";
import {
  WORKFLOW_STEP_ACCESS,
  type WorkflowStepAccess,
  type WorkflowStepName,
} from "@michaelthielemann/kestrel-contracts/workflow.steps";
import "@michaelthielemann/kestrel-contracts/revisions";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import module from "./module.ts";

const ROLES = { editor: ["pages.write", "pages.manage"], publisher: ["pages.*"] };

const testAuthn = defineModule({
  name: "authn/test",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => {
    const identify = async (ctx: Context) => {
      const user = ctx.headers["x-user"];
      if (user === undefined) return ctx.fail("UNAUTHENTICATED", "no user");
      return ok({ ...ctx, identity: { id: `u-${user}`, claims: { username: user, roles: [user] } } });
    };
    return { requireUser: identify, loadIdentity: identify };
  },
  describe: () => ({
    requireUser: {
      effect: "read",
      summary: "a signed-in caller from the x-user header",
      reads: [],
      writes: ["identity"],
    },
    loadIdentity: { effect: "read", summary: "the same caller, under another name", reads: [], writes: ["identity"] },
  }),
});

const testRestore = defineModule({
  name: "test/restore",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({ snapshot: async (ctx: Context) => ok({ ...ctx, payload: { ...ctx.body }, revisionParent: "r-1" }) }),
  describe: () => ({
    snapshot: {
      effect: "none",
      summary: "puts the body on the context as a restored snapshot",
      reads: [],
      writes: ["payload", "revisionParent"],
      input: { type: "object", additionalProperties: true },
    },
  }),
});

const reported: TransferReportLine[] = [];

const testJob = defineModule({
  name: "test/job",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    migration: async (ctx: Context) => {
      const user = ctx.headers["x-user"];
      const identity =
        user === undefined ? {} : { identity: { id: `u-${user}`, claims: { username: user, roles: [user] } } };
      const status = ctx.headers["x-status"];
      const payload = status === undefined ? ctx.payload : { ...ctx.payload, status };
      return ok({
        ...ctx,
        ...identity,
        payload,
        transferJob: { mode: "migration" as const, report: (line: TransferReportLine) => void reported.push(line) },
      });
    },
  }),
  describe: () => ({
    migration: {
      effect: "none",
      summary:
        "marks the run as one of a migration job, acting for the x-user header when it is set and putting the x-status header into the payload past the input schema",
      reads: [],
      writes: ["transferJob", "identity?", "payload?"],
    },
  }),
});

const testCompleteness = defineModule({
  name: "completeness/test",
  provides: [COMPLETENESS],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakeCompleteness({ "pages.body": { entries: { required: ["text"] } } });
  },
});

const PAGES = {
  kind: "multi" as const,
  fields: {
    title: { type: "text" as const, required: true, localized: true },
    body: { type: "json" as const, localized: true },
    status: { type: "enum" as const, options: ["draft", "published"], localized: true },
  },
};

const SIGNED = ["authn.requireUser", "authz.requireRole"];

const PIPELINES: PipelineDefinition[] = [
  definePipeline({
    name: "createPage",
    steps: [...SIGNED, "authz.require:pages.write", { atomic: ["workflow.guard:pages", "content.create:pages"] }],
  }),
  definePipeline({
    name: "updatePage",
    steps: [...SIGNED, "authz.require:pages.write", { atomic: ["workflow.guard:pages", "content.update:pages"] }],
  }),
  definePipeline({
    name: "restorePage",
    steps: [
      ...SIGNED,
      "authz.require:pages.write",
      "test.snapshot",
      { atomic: ["workflow.guard:pages", "content.update:pages"] },
    ],
  }),
  definePipeline({
    name: "deletePageTranslation",
    steps: [
      ...SIGNED,
      "authz.require:pages.write",
      {
        atomic: [
          "workflow.guard:pages?write=removeTranslation",
          "content.removeTranslation:pages",
          "workflow.remove:pages",
        ],
      },
    ],
  }),
  definePipeline({
    name: "deletePage",
    steps: [...SIGNED, "authz.require:pages.delete", { atomic: ["content.remove:pages", "workflow.remove:pages"] }],
  }),
  definePipeline({
    name: "importPage",
    steps: [{ atomic: ["workflow.guard:pages?origin=import", "content.create:pages"] }],
  }),
  definePipeline({
    name: "importUpdatePage",
    steps: [{ atomic: ["workflow.guard:pages?origin=import", "content.update:pages"] }],
  }),
  definePipeline({
    name: "transitionPagePublish",
    steps: [...SIGNED, "authz.require:pages.publish", { atomic: ["workflow.apply:pages?transition=publish"] }],
  }),
  definePipeline({
    name: "transitionPageUnpublish",
    steps: [...SIGNED, "authz.require:pages.publish", { atomic: ["workflow.apply:pages?transition=unpublish"] }],
  }),
  definePipeline({ name: "pageWorkflow", steps: [...SIGNED, "authz.require:pages.manage", "workflow.status:pages"] }),
  definePipeline({
    name: "pageWorkflowHistory",
    steps: [...SIGNED, "authz.require:pages.manage", "workflow.history:pages"],
  }),
];

const MIGRATION: PipelineDefinition[] = [
  definePipeline({
    name: "migratePage",
    steps: ["test.migration", { atomic: ["workflow.guard:pages?origin=import", "content.createWithId:pages"] }],
  }),
  definePipeline({
    name: "migrateUpdatePage",
    steps: ["test.migration", { atomic: ["workflow.guard:pages?origin=import", "content.update:pages"] }],
  }),
];

interface Extras {
  authz?: boolean;
  events?: boolean;
  completeness?: boolean;
  triggers?: ({ event: string; pipeline: string } | { http: string; pipeline: string })[];
}

async function boot(
  pipelines: PipelineDefinition[] = PIPELINES,
  collections: Record<string, unknown> = { pages: "default" },
  extras: Extras = {},
): Promise<Kestrel> {
  const events = extras.events === true;
  const authz = extras.authz !== false;
  const completeness = extras.completeness === true;
  return bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES } },
        },
        ...(authz ? [{ use: "@michaelthielemann/kestrel-authz-roles", config: { roles: ROLES } }] : []),
        { use: "./authn.ts", config: {} },
        { use: "./restore.ts", config: {} },
        { use: "./job.ts", config: {} },
        { use: "@michaelthielemann/kestrel-workflow-default", config: { collections } },
        ...(completeness ? [{ use: "./completeness.ts", config: {} }] : []),
        ...(events
          ? [
              { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
              { use: "@michaelthielemann/kestrel-events-direct", config: {} },
              { use: "@michaelthielemann/kestrel-revisions-default", config: {} },
            ]
          : []),
      ],
      triggers: extras.triggers ?? [],
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "@michaelthielemann/kestrel-content-default": contentModule,
      ...(authz ? { "@michaelthielemann/kestrel-authz-roles": authzModule } : {}),
      "./authn.ts": testAuthn,
      "./restore.ts": testRestore,
      "./job.ts": testJob,
      "@michaelthielemann/kestrel-workflow-default": module,
      ...(completeness ? { "./completeness.ts": testCompleteness } : {}),
      ...(events
        ? {
            "@michaelthielemann/kestrel-events-inmemory": eventsModule,
            "@michaelthielemann/kestrel-events-direct": eventsDirect,
            "@michaelthielemann/kestrel-revisions-default": revisionsModule,
          }
        : {}),
    },
    pipelines,
    logger: silentLogger,
  });
}

const trigger = { kind: "http" as const, name: "test" };
const as = (user: string) => ({ "x-user": user });
type Doc = { id: string; status: string | null; updatedAt: number };
const doc = (result: unknown): Doc => boundaryCast<Doc>(result, "json");

async function createDraft(kestrel: Kestrel, locale = "de"): Promise<Doc> {
  const created = await kestrel.run("createPage", {
    trigger,
    headers: as("editor"),
    query: { locale },
    body: { title: "Prices" },
  });
  expect(created.status).toBe(200);
  return doc(created.result);
}

describe("workflow/default in a booted instance", () => {
  it("starts a new document in the initial state and refuses another status on create", async () => {
    const kestrel = await boot();
    expect((await createDraft(kestrel)).status).toBe("draft");
    const refused = await kestrel.run("createPage", {
      trigger,
      headers: as("editor"),
      body: { title: "Prices", status: "published" },
    });
    expect(refused.status).toBe(409);
  });

  it("refuses a transition to a caller without its permission, and runs it for one with it", async () => {
    const kestrel = await boot();
    const page = await createDraft(kestrel);
    const denied = await kestrel.run("transitionPagePublish", {
      trigger,
      headers: as("editor"),
      params: { id: page.id },
    });
    expect(denied.status).toBe(403);
    const done = await kestrel.run("transitionPagePublish", {
      trigger,
      headers: as("publisher"),
      params: { id: page.id },
    });
    expect(done.status).toBe(200);
    expect(boundaryCast<{ status: string; _workflow: { actor: unknown } }>(done.result, "json")).toMatchObject({
      status: "published",
      _workflow: { actor: { id: "u-publisher", name: "publisher" } },
    });
  });

  it("does not let pages.write without pages.publish change the live state by save, restore or translation removal", async () => {
    const kestrel = await boot();
    const page = await createDraft(kestrel);
    expect(
      (
        await kestrel.run("updatePage", {
          trigger,
          headers: as("editor"),
          params: { id: page.id },
          body: { status: "published" },
        })
      ).status,
    ).toBe(409);
    expect(
      (await kestrel.run("transitionPagePublish", { trigger, headers: as("publisher"), params: { id: page.id } }))
        .status,
    ).toBe(200);
    expect(
      (
        await kestrel.run("updatePage", {
          trigger,
          headers: as("editor"),
          params: { id: page.id },
          body: { status: "draft" },
        })
      ).status,
    ).toBe(409);
    const restored = await kestrel.run("restorePage", {
      trigger,
      headers: as("editor"),
      params: { id: page.id },
      body: { title: "Old prices", status: "draft" },
    });
    expect(restored.status).toBe(200);
    expect(doc(restored.result).status).toBe("published");
    const removal = await kestrel.run("deletePageTranslation", {
      trigger,
      headers: as("editor"),
      params: { id: page.id, locale: "de" },
    });
    expect(removal.status).toBe(409);
  });

  it("lets an ordinary save through that leaves the status alone", async () => {
    const kestrel = await boot();
    const page = await createDraft(kestrel);
    const saved = await kestrel.run("updatePage", {
      trigger,
      headers: as("editor"),
      params: { id: page.id },
      body: { title: "New prices", status: "draft" },
    });
    expect(saved.status).toBe(200);
  });

  it("refuses a stale transition with 409", async () => {
    const kestrel = await boot();
    const page = await createDraft(kestrel);
    const stale = await kestrel.run("transitionPagePublish", {
      trigger,
      headers: as("publisher"),
      params: { id: page.id },
      query: { expectedUpdatedAt: String(page.updatedAt - 1) },
    });
    expect(stale.status).toBe(409);
  });

  it("answers 409 with the empty places a completeness@1 provider listed after it finds, and takes the page offline with them", async () => {
    const kestrel = await boot(PIPELINES, { pages: "default" }, { completeness: true });
    const page = await createDraft(kestrel);
    const transition = (name: string) =>
      kestrel.run(name, { trigger, headers: as("publisher"), params: { id: page.id } });
    const save = (body: unknown) =>
      kestrel.run("updatePage", { trigger, headers: as("editor"), params: { id: page.id }, body: { body } });
    expect((await save([{ text: "a" }, { text: "" }])).status).toBe(200);
    const refused = await transition("transitionPagePublish");
    expect(refused).toMatchObject({
      status: 409,
      details: {
        reason: "blocked",
        code: "incomplete",
        details: { locale: "de", gaps: [{ locale: "de", paths: ["/body/1/text"], total: 1 }], total: 1 },
      },
    });
    expect((await save([{ text: "a" }])).status).toBe(200);
    expect((await transition("transitionPagePublish")).status).toBe(200);
    expect((await save([{ text: "" }])).status).toBe(200);
    expect((await transition("transitionPageUnpublish")).status).toBe(200);
  });

  it("starts an imported document in the initial state and keeps the stored state on an imported update", async () => {
    const kestrel = await boot();
    const imported = await kestrel.run("importPage", { trigger, body: { title: "Imported", status: "published" } });
    expect(doc(imported.result).status).toBe("draft");
    const id = doc(imported.result).id;
    expect(
      (await kestrel.run("transitionPagePublish", { trigger, headers: as("publisher"), params: { id } })).status,
    ).toBe(200);
    const overwritten = await kestrel.run("importUpdatePage", {
      trigger,
      params: { id },
      body: { title: "Imported again", status: "draft" },
    });
    expect(doc(overwritten.result).status).toBe("published");
  });

  it("refuses an imported update of a document in a locked state", async () => {
    const kestrel = await boot(PIPELINES, { pages: { template: "default", states: { published: { locked: true } } } });
    const page = await createDraft(kestrel);
    expect(
      (await kestrel.run("transitionPagePublish", { trigger, headers: as("publisher"), params: { id: page.id } }))
        .status,
    ).toBe(200);
    const refused = await kestrel.run("importUpdatePage", {
      trigger,
      params: { id: page.id },
      body: { title: "Imported again", status: "published" },
    });
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({ reason: "locked" });
  });

  it("reports status and history, and drops them with the document", async () => {
    const kestrel = await boot();
    const page = await createDraft(kestrel);
    await kestrel.run("transitionPagePublish", { trigger, headers: as("publisher"), params: { id: page.id } });
    const status = await kestrel.run("pageWorkflow", { trigger, headers: as("editor"), params: { id: page.id } });
    expect(status.result).toMatchObject({ state: "published", options: [{ transition: "unpublish", blocked: null }] });
    expect(
      boundaryCast<{ total: number }>(
        (await kestrel.run("pageWorkflowHistory", { trigger, headers: as("editor"), params: { id: page.id } })).result,
        "json",
      ).total,
    ).toBe(1);
    await kestrel.run("transitionPageUnpublish", { trigger, headers: as("publisher"), params: { id: page.id } });
    expect(
      (await kestrel.run("deletePage", { trigger, headers: as("publisher"), params: { id: page.id } })).status,
    ).toBe(200);
    const gone = await kestrel.run("pageWorkflowHistory", { trigger, headers: as("editor"), params: { id: page.id } });
    expect(boundaryCast<{ total: number }>(gone.result, "json").total).toBe(0);
  });
});

const FROM_TRASH: PipelineDefinition[] = [
  definePipeline({
    name: "restorePageFromTrash",
    steps: [
      ...SIGNED,
      "authz.require:pages.write",
      { atomic: ["workflow.guard:pages?origin=trash", "content.createWithId:pages"] },
    ],
  }),
  definePipeline({
    name: "restorePageTranslationFromTrash",
    steps: [
      ...SIGNED,
      "authz.require:pages.write",
      { atomic: ["workflow.guard:pages?origin=trash", "content.update:pages"] },
    ],
  }),
];

describe("workflow/default on a restore from the trash", () => {
  const ID = "0b6f3c1e-6a43-4c55-9d1e-2f7a8b9c0d21";
  const restore = (user: string, status: string, kestrel: Kestrel) =>
    kestrel.run("restorePageFromTrash", {
      trigger,
      headers: as(user),
      params: { id: ID },
      body: { title: "Back", status },
    });

  it("brings a once-live document back live for a caller who holds the permission of a transition into that state", async () => {
    const kestrel = await boot([...PIPELINES, ...FROM_TRASH]);
    const run = await restore("publisher", "published", kestrel);
    expect(run.status, run.error).toBe(200);
    expect(doc(run.result).status).toBe("published");
  });

  it("brings it back in the initial state for a caller without that permission, instead of refusing or going live", async () => {
    const kestrel = await boot([...PIPELINES, ...FROM_TRASH]);
    const run = await restore("editor", "published", kestrel);
    expect(run.status, run.error).toBe(200);
    expect(doc(run.result).status).toBe("draft");
  });

  it("keeps the initial state as it is, whoever restores", async () => {
    const kestrel = await boot([...PIPELINES, ...FROM_TRASH]);
    expect(doc((await restore("editor", "draft", kestrel)).result).status).toBe("draft");
  });

  it("brings a removed translation back in the initial state for a caller who may not publish it, and live for one who may", async () => {
    const kestrel = await boot([...PIPELINES, ...FROM_TRASH]);
    const page = await createDraft(kestrel);
    const english = (user: string) =>
      kestrel.run("restorePageTranslationFromTrash", {
        trigger,
        headers: as(user),
        params: { id: page.id },
        query: { locale: "en" },
        body: { locale: "en", title: "Back", status: "published" },
      });
    const byEditor = await english("editor");
    expect(byEditor.status, byEditor.error).toBe(200);
    expect(doc(byEditor.result).status).toBe("draft");
    const bySecond = await createDraft(kestrel);
    const byPublisher = await kestrel.run("restorePageTranslationFromTrash", {
      trigger,
      headers: as("publisher"),
      params: { id: bySecond.id },
      query: { locale: "en" },
      body: { locale: "en", title: "Back", status: "published" },
    });
    expect(byPublisher.status, byPublisher.error).toBe(200);
    expect(doc(byPublisher.result).status).toBe("published");
  });

  it("is a real origin: any other name is refused at wiring", async () => {
    await expect(
      boot([
        ...PIPELINES,
        definePipeline({
          name: "restorePageFromTrash",
          steps: [{ atomic: ["workflow.guard:pages?origin=bin", "content.createWithId:pages"] }],
        }),
      ]),
    ).rejects.toThrow(/unknown origin "bin"/);
  });
});

describe("workflow/default in a migration job", () => {
  const ID = "0b6f3c1e-6a43-4c55-9d1e-2f7a8b9c0d11";
  const migrate = (user: string | null, status: string, kestrel: Kestrel) =>
    kestrel.run("migratePage", {
      trigger,
      headers: user === null ? {} : as(user),
      params: { id: ID },
      body: { title: "Moved", status },
    });

  afterEach(() => {
    reported.length = 0;
  });

  it("keeps the file's state for a creator who holds the permission of a transition into it", async () => {
    const kestrel = await boot([...PIPELINES, ...MIGRATION]);
    const run = await migrate("publisher", "published", kestrel);
    expect(run.status).toBe(200);
    expect(doc(run.result).status).toBe("published");
    expect(reported).toEqual([]);
    const history = await kestrel.run("pageWorkflowHistory", { trigger, headers: as("editor"), params: { id: ID } });
    expect(boundaryCast<{ total: number }>(history.result, "json").total).toBe(0);
  });

  it("starts the document in the initial state and reports the state for a creator without that permission", async () => {
    const kestrel = await boot([...PIPELINES, ...MIGRATION]);
    const run = await migrate("editor", "published", kestrel);
    expect(doc(run.result).status).toBe("draft");
    expect(reported).toEqual([
      { reason: "state-not-kept", document: ID, locale: "de", field: "status", value: "published", written: "draft" },
    ]);
  });

  it("keeps the initial state without a report line, whoever creates it", async () => {
    const kestrel = await boot([...PIPELINES, ...MIGRATION]);
    expect(doc((await migrate(null, "draft", kestrel)).result).status).toBe("draft");
    expect(reported).toEqual([]);
  });

  it("starts the document in the initial state and reports a state the workflow does not know", async () => {
    const kestrel = await boot([...PIPELINES, ...MIGRATION]);
    const run = await kestrel.run("migratePage", {
      trigger,
      headers: { ...as("publisher"), "x-status": "archived" },
      params: { id: ID },
      body: { title: "Moved" },
    });
    expect(doc(run.result).status).toBe("draft");
    expect(reported).toEqual([
      expect.objectContaining({ document: ID, locale: "de", value: "archived", written: "draft" }),
    ]);
    const inBody = await kestrel.run("migratePage", {
      trigger,
      headers: as("publisher"),
      params: { id: "0b6f3c1e-6a43-4c55-9d1e-2f7a8b9c0d12" },
      body: { title: "Moved", status: "archived" },
    });
    expect(inBody.status).toBe(400);
    expect(inBody.step).toBe("content.createWithId:pages");
  });

  it("starts the document in the initial state and reports the state without an identity or without an authz@1 provider", async () => {
    const kestrel = await boot([...PIPELINES, ...MIGRATION]);
    expect(doc((await migrate(null, "published", kestrel)).result).status).toBe("draft");
    const bare = await boot(MIGRATION, { pages: "default" }, { authz: false });
    expect(doc((await migrate("publisher", "published", bare)).result).status).toBe("draft");
    expect(reported).toEqual([
      expect.objectContaining({ value: "published", written: "draft" }),
      expect.objectContaining({ value: "published", written: "draft" }),
    ]);
  });

  it("keeps the stored state of a document the migration writes onto, and reports the file's state", async () => {
    const kestrel = await boot([...PIPELINES, ...MIGRATION]);
    const page = await createDraft(kestrel);
    expect(
      (await kestrel.run("transitionPagePublish", { trigger, headers: as("publisher"), params: { id: page.id } }))
        .status,
    ).toBe(200);
    const run = await kestrel.run("migrateUpdatePage", {
      trigger,
      headers: as("publisher"),
      params: { id: page.id },
      body: { title: "Moved", status: "draft" },
    });
    expect(doc(run.result).status).toBe("published");
    expect(reported).toEqual([
      {
        reason: "state-not-kept",
        document: page.id,
        locale: "de",
        field: "status",
        value: "draft",
        written: "published",
      },
    ]);
  });

  it("ignores a migration job on the context of a write without origin=import", async () => {
    const pipelines = [
      ...PIPELINES,
      definePipeline({
        name: "jobUpdatePage",
        steps: ["test.migration", { atomic: ["workflow.guard:pages", "content.update:pages"] }],
      }),
    ];
    const kestrel = await boot(pipelines);
    const page = await createDraft(kestrel);
    const refused = await kestrel.run("jobUpdatePage", {
      trigger,
      headers: as("publisher"),
      params: { id: page.id },
      body: { status: "published" },
    });
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({ reason: "transition-required" });
    expect(reported).toEqual([]);
  });
});

describe("workflow/default boot checks", () => {
  const without = (name: string, steps: PipelineDefinition["steps"]): PipelineDefinition[] => [
    ...PIPELINES.filter((p) => p.name !== name),
    definePipeline({ name, steps }),
  ];

  it("fails boot for a transition without authz.require of its permission", async () => {
    await expect(
      boot(
        without("transitionPagePublish", [
          ...SIGNED,
          "authz.require:pages.write",
          { atomic: ["workflow.apply:pages?transition=publish"] },
        ]),
      ),
    ).rejects.toThrow(/without authz\.require:pages\.publish/);
  });

  it("fails boot for a transition outside an atomic group", async () => {
    await expect(
      boot(
        without("transitionPagePublish", [
          ...SIGNED,
          "authz.require:pages.publish",
          "workflow.apply:pages?transition=publish",
        ]),
      ),
    ).rejects.toThrow(/workflow\.apply:pages\?transition=publish outside an atomic group/);
  });

  it("fails boot for a transition without a signed-in caller", async () => {
    await expect(
      boot(
        without("transitionPagePublish", [
          "authn.loadIdentity",
          "authz.require:pages.publish",
          "workflow.apply:pages?transition=publish",
        ]),
      ),
    ).rejects.toThrow(/without authn\.requireUser/);
  });

  it("fails boot for a content write of a workflow collection without the guard in its atomic group", async () => {
    await expect(
      boot(
        without("updatePage", [
          ...SIGNED,
          "authz.require:pages.write",
          "workflow.guard:pages",
          { atomic: ["content.update:pages"] },
        ]),
      ),
    ).rejects.toThrow(/without workflow\.guard:pages before it in the same atomic group/);
    await expect(
      boot(without("updatePage", [...SIGNED, "authz.require:pages.write", "content.update:pages"])),
    ).rejects.toThrow(/without workflow\.guard:pages/);
  });

  it("fails boot for a translation removal guarded without write=removeTranslation, and the reverse", async () => {
    await expect(
      boot(
        without("deletePageTranslation", [
          ...SIGNED,
          "authz.require:pages.write",
          { atomic: ["workflow.guard:pages", "content.removeTranslation:pages"] },
        ]),
      ),
    ).rejects.toThrow(/write=removeTranslation/);
    await expect(
      boot(
        without("updatePage", [
          ...SIGNED,
          "authz.require:pages.write",
          { atomic: ["workflow.guard:pages?write=removeTranslation", "content.update:pages"] },
        ]),
      ),
    ).rejects.toThrow(/only for a translation removal/);
  });

  it("fails boot for an unknown step argument, transition or origin", async () => {
    await expect(
      boot(
        without("updatePage", [
          ...SIGNED,
          { atomic: ["workflow.guard:pages?origin=migration", "content.update:pages"] },
        ]),
      ),
    ).rejects.toThrow(/unknown origin "migration"/);
    await expect(
      boot(without("updatePage", [...SIGNED, { atomic: ["workflow.guard:pages?mode=x", "content.update:pages"] }])),
    ).rejects.toThrow(/unknown argument "mode"/);
    await expect(
      boot(
        without("transitionPagePublish", [
          ...SIGNED,
          "authz.require:pages.publish",
          "workflow.apply:pages?transition=launch",
        ]),
      ),
    ).rejects.toThrow(/no transition "launch"/);
  });

  it("fails boot for a definition that does not fit the content model", async () => {
    await expect(boot(PIPELINES, { pages: { live: "online" } })).rejects.toThrow(/live state "online"/);
  });
});

function stepIn(node: unknown, spec: string): { description: StepDescription } | undefined {
  if (Array.isArray(node)) return node.map((item) => stepIn(item, spec)).find((found) => found !== undefined);
  if (typeof node !== "object" || node === null) return undefined;
  if ("spec" in node && node.spec === spec && "description" in node)
    return boundaryCast<{ description: StepDescription }>(node, "host");
  return stepIn(Object.values(node), spec);
}

describe("workflow/default describe()", () => {
  it("declares exactly the reads, writes, query and input of WORKFLOW_STEP_ACCESS for every step of the workflow step set it registers", async () => {
    const kestrel = await boot();
    const registered = kestrel.describe().steps.filter((step) => step.module === "workflow/default");
    const own = ["workflow.emitMissed", "workflow.loadMissed", "workflow.translationRefusals"];
    const steps = registered.filter((step) => !own.includes(step.name));
    expect(registered.length - steps.length).toBe(own.length);
    expect(steps.length).toBeGreaterThan(0);
    const importGuard = stepIn(
      kestrel.describe().pipelines.find((pipeline) => pipeline.name === "importPage"),
      "workflow.guard:pages?origin=import",
    );
    expect(importGuard?.description.reads).toEqual([...WORKFLOW_STEP_ACCESS["workflow.guard"].reads]);
    for (const step of steps) {
      const declared: WorkflowStepAccess | undefined =
        WORKFLOW_STEP_ACCESS[boundaryCast<WorkflowStepName>(step.name, "host")];
      expect(declared, step.name).toBeDefined();
      const description: StepDescription = step.description;
      const bare = (keys: readonly string[]) => keys.map((key) => key.replace(/\?$/, "")).sort();
      const reads =
        step.name === "workflow.guard"
          ? declared.reads.filter((read) => read !== "identity?" && read !== "transferJob?")
          : declared.reads;
      expect([...description.reads], step.name).toEqual([...reads]);
      expect([...description.writes], step.name).toEqual([...declared.writes]);
      expect(Object.keys(description.query ?? {}).sort(), step.name).toEqual(bare(declared.query));
      const input = boundaryCast<{ properties?: Record<string, unknown>; required?: string[] } | undefined>(
        description.input,
        "host",
      );
      expect(Object.keys(input?.properties ?? {}).sort(), step.name).toEqual(bare(declared.input));
      expect([...(input?.required ?? [])].sort(), step.name).toEqual(
        declared.input.filter((key) => !key.endsWith("?")).sort(),
      );
    }
  });
});

describe("workflow/default schedules in a booted instance", () => {
  const MINUTE = 60_000;
  const SCHEDULING: PipelineDefinition[] = [
    ...PIPELINES,
    definePipeline({
      name: "schedulePagePublish",
      steps: [...SIGNED, "authz.require:pages.publish", "workflow.schedule:pages?transition=publish"],
    }),
    definePipeline({ name: "emitDueTransitions", steps: ["workflow.emitDue"] }),
    definePipeline({
      name: "runScheduledPagesTransition",
      steps: [{ atomic: ["workflow.applyScheduled:pages", "revisions.record:pages?author=schedule"] }],
    }),
    definePipeline({ name: "pageRevisions", steps: [...SIGNED, "authz.require:pages.manage", "revisions.list:pages"] }),
  ];
  const DUE = [{ event: "workflow.due", pipeline: "runScheduledPagesTransition" }];
  const cron = { kind: "cron" as const, name: "emitDueTransitions" };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("warns of a pipeline that plans a transition outside an atomic group, and of none inside one", async () => {
    const spec = "workflow.schedule:pages?transition=publish";
    const grouped = SCHEDULING.map((pipeline) =>
      pipeline.name === "schedulePagePublish"
        ? definePipeline({
            name: "schedulePagePublish",
            steps: [...SIGNED, "authz.require:pages.publish", { atomic: [spec] }],
          })
        : pipeline,
    );
    const warned = async (pipelines: PipelineDefinition[]) => {
      const kestrel = await boot(pipelines, { pages: "default" }, { events: true, triggers: DUE });
      return kestrel.warnings.filter(
        (warning) => "check" in warning && warning.check === "schedule-outside-atomic-group",
      );
    };
    expect(await warned(grouped)).toEqual([]);
    expect(await warned(SCHEDULING)).toEqual([
      expect.objectContaining({
        pipeline: "schedulePagePublish",
        message: `pipeline "schedulePagePublish" runs ${spec} outside an atomic group; when removing the earlier plan fails or two processes plan at once, both plans stay and the earlier time runs`,
        hint: `put ${spec} into an { atomic: [...] } group`,
      }) as unknown,
    ]);
  });

  it("runs a planned publish at its time through workflow.due, with the schedule as revision author", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const kestrel = await boot(SCHEDULING, { pages: "default" }, { events: true, triggers: DUE });
    await kestrel.start();
    const page = await createDraft(kestrel);
    const planned = await kestrel.run("schedulePagePublish", {
      trigger,
      headers: as("publisher"),
      params: { id: page.id },
      body: { at: Date.now() + 10 * MINUTE },
    });
    expect(planned.status).toBe(200);
    expect((await kestrel.run("emitDueTransitions", { trigger: cron })).result).toEqual({
      emitted: 0,
      late: 0,
      failed: [],
    });
    vi.setSystemTime(Date.now() + 11 * MINUTE);
    expect((await kestrel.run("emitDueTransitions", { trigger: cron })).result).toEqual({
      emitted: 1,
      late: 0,
      failed: [],
    });
    const status = await kestrel.run("pageWorkflow", { trigger, headers: as("editor"), params: { id: page.id } });
    expect(status.result).toMatchObject({ state: "published", schedules: [] });
    const history = await kestrel.run("pageWorkflowHistory", {
      trigger,
      headers: as("editor"),
      params: { id: page.id },
    });
    expect(boundaryCast<{ items: unknown[] }>(history.result, "json").items).toEqual([
      expect.objectContaining({
        actor: { id: null, name: "schedule" },
        scheduledBy: { id: "u-publisher", name: "publisher" },
      }),
    ]);
    const revisions = await kestrel.run("pageRevisions", { trigger, headers: as("editor"), params: { id: page.id } });
    expect(boundaryCast<{ items: { author: unknown }[] }>(revisions.result, "json").items[0]?.author).toEqual({
      id: null,
      name: "schedule",
    });
    expect((await kestrel.run("emitDueTransitions", { trigger: cron })).result).toEqual({
      emitted: 0,
      late: 0,
      failed: [],
    });
    await kestrel.stop();
  });

  it("lets the server answer between two transitions that are due at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const kestrel = await boot(SCHEDULING, { pages: "default" }, { events: true, triggers: DUE });
    await kestrel.start();
    let raised = 0;
    kestrel.contracts.get(EVENTS).on("workflow.due", async () => void (raised += 1));
    for (let n = 0; n < 4; n++) {
      const page = await createDraft(kestrel);
      expect(
        (
          await kestrel.run("schedulePagePublish", {
            trigger,
            headers: as("publisher"),
            params: { id: page.id },
            body: { at: Date.now() + MINUTE },
          })
        ).status,
      ).toBe(200);
    }
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    let seen = 0;
    let most = 0;
    let watching = true;
    const watch = (): void => {
      most = Math.max(most, raised - seen);
      seen = raised;
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    try {
      expect((await kestrel.run("emitDueTransitions", { trigger: cron })).result).toEqual({
        emitted: 4,
        late: 0,
        failed: [],
      });
    } finally {
      watching = false;
      now.mockRestore();
    }
    most = Math.max(most, raised - seen);
    expect(most).toBe(1);
    await kestrel.stop();
  });

  it("answers a missed publish with the empty places, in the run and in the status", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const kestrel = await boot(SCHEDULING, { pages: "default" }, { events: true });
    const page = await createDraft(kestrel);
    const planned = await kestrel.run("schedulePagePublish", {
      trigger,
      headers: as("publisher"),
      params: { id: page.id },
      body: { at: Date.now() + MINUTE },
    });
    expect(
      (
        await kestrel.run("updatePage", {
          trigger,
          headers: as("editor"),
          params: { id: page.id },
          body: { title: "" },
        })
      ).status,
    ).toBe(200);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    const run = await kestrel.run("runScheduledPagesTransition", {
      trigger: { kind: "event", name: "workflow.due" },
      payload: { collection: "pages", scheduleId: doc(planned.result).id },
    });
    const blocked = {
      code: "incomplete",
      details: { locale: "de", gaps: [{ locale: "de", paths: ["/title"], total: 1 }], total: 1 },
    };
    expect(run).toMatchObject({ status: 200, result: { skipped: "missed", blocked } });
    const status = await kestrel.run("pageWorkflow", { trigger, headers: as("editor"), params: { id: page.id } });
    expect(status.result).toMatchObject({
      state: "draft",
      options: [{ transition: "publish", blocked }],
      schedules: [{ state: "missed", blocked }],
    });
  });

  it("raises workflow.due for every won schedule when one emit fails, and lists the failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const emitted: unknown[] = [];
    const flakyEvents = defineModule({
      name: "events/flaky",
      provides: [EVENTS],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return {
          async emit(_name: string, data: Record<string, unknown>) {
            if (emitted.length === 0) {
              emitted.push(null);
              throw new Error("bus down");
            }
            emitted.push(data.scheduleId);
          },
          on: () => () => undefined,
        };
      },
    });
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
          {
            use: "@michaelthielemann/kestrel-content-default",
            config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES } },
          },
          { use: "@michaelthielemann/kestrel-authz-roles", config: { roles: ROLES } },
          { use: "./authn.ts", config: {} },
          { use: "./restore.ts", config: {} },
          { use: "./flaky.ts", config: {} },
          { use: "@michaelthielemann/kestrel-workflow-default", config: { collections: { pages: "default" } } },
        ],
        triggers: [],
        http: null,
      },
      modules: {
        "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
        "@michaelthielemann/kestrel-content-default": contentModule,
        "@michaelthielemann/kestrel-authz-roles": authzModule,
        "./authn.ts": testAuthn,
        "./restore.ts": testRestore,
        "./flaky.ts": flakyEvents,
        "@michaelthielemann/kestrel-workflow-default": module,
      },
      pipelines: SCHEDULING.filter(
        (pipeline) => pipeline.name !== "runScheduledPagesTransition" && pipeline.name !== "pageRevisions",
      ),
      logger: silentLogger,
    });
    const pages = [await createDraft(kestrel), await createDraft(kestrel)];
    for (const page of pages)
      expect(
        (
          await kestrel.run("schedulePagePublish", {
            trigger,
            headers: as("publisher"),
            params: { id: page.id },
            body: { at: Date.now() + MINUTE },
          })
        ).status,
      ).toBe(200);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    const result = boundaryCast<{ emitted: number; failed: { message: string }[] }>(
      (await kestrel.run("emitDueTransitions", { trigger: cron })).result,
      "json",
    );
    expect(result.emitted).toBe(1);
    expect(result.failed).toEqual([expect.objectContaining({ message: "bus down" })]);
    expect(emitted).toHaveLength(2);
  });

  it("ends a workflow.due of another collection without a write", async () => {
    const kestrel = await boot(SCHEDULING, { pages: "default" }, { events: true, triggers: DUE });
    const run = await kestrel.run("runScheduledPagesTransition", {
      trigger: { kind: "event", name: "workflow.due" },
      payload: { collection: "news", scheduleId: "s-1" },
    });
    expect(run.result).toEqual({ skipped: "collection" });
    const gone = await kestrel.run("runScheduledPagesTransition", {
      trigger: { kind: "event", name: "workflow.due" },
      payload: { collection: "pages", scheduleId: "s-1" },
    });
    expect(gone.result).toEqual({ skipped: "gone" });
  });

  it("fails boot for workflow.emitDue without an events@1 provider, and for a schedule runner with an HTTP trigger", async () => {
    await expect(
      boot([...PIPELINES, definePipeline({ name: "emitDueTransitions", steps: ["workflow.emitDue"] })]),
    ).rejects.toThrow(/raises workflow\.due through events@1, and no module provides it/);
    const overHttp = [
      ...SCHEDULING,
      definePipeline({
        name: "dueOverHttp",
        steps: [...SIGNED, "authz.require:pages.manage", { atomic: ["workflow.applyScheduled:pages"] }],
      }),
    ];
    await expect(
      boot(
        overHttp,
        { pages: "default" },
        { events: true, triggers: [...DUE, { http: "POST /due", pipeline: "dueOverHttp" }] },
      ),
    ).rejects.toThrow(/has an HTTP trigger/);
  });
});

describe("workflow/default status of an unknown locale", () => {
  it("answers 404 with the reason a transition gives", async () => {
    const kestrel = await boot();
    const page = await createDraft(kestrel);
    const answer = await kestrel.run("pageWorkflow", {
      trigger,
      headers: as("editor"),
      params: { id: page.id },
      query: { locale: "xx" },
    });
    expect(answer).toMatchObject({
      status: 404,
      error: 'workflow/default: locale "xx" is not configured',
      details: { reason: "unknown-locale" },
    });
  });
});
