import { describe, expect, it } from "vitest";
import type { Manifest } from "@michaelthielemann/kestrel";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import revisionsModule, {
  configSchema as revisionsConfig,
  type Instance,
} from "@michaelthielemann/kestrel-revisions-default";
import { CONTENT, type ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline, isAtomicGroup, type PipelineEntry } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { configSchema } from "./config.ts";
import {
  compareWithManifest,
  deriveTransferPipelines,
  manifestPipelines,
  moduleOfSteps,
  type ExportRoute,
  type TransferRoute,
} from "./derive.ts";

const SAVE = [
  definePipeline({
    name: "createPage",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.write",
      "validate.check:pages.body",
      "project.audit",
      { atomic: ["workflow.guard:pages", "references.check:pages", "content.create:pages", "site.indexPath:pages"] },
      "site.announcePaths",
      "events.emit:page.created",
    ],
  }),
  definePipeline({
    name: "uploadMedia",
    steps: [
      "authn.requireUser",
      "authz.require:media.write",
      "sanitize.svg",
      "media.upload",
      "events.emit:media.uploaded",
    ],
  }),
  definePipeline({
    name: "createUser",
    steps: [
      "authn.requireUser",
      "authz.require:users.manage",
      "authn.requireRecentAuth:300",
      "authz.validateRoles:roles",
      "authn.createUser",
      "events.emit:user.created",
    ],
  }),
];

const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importMedia", save: "uploadMedia", kind: "upload" },
  { pipeline: "importUser", save: "createUser", kind: "user" },
];

const moduleOf = moduleOfSteps([
  { name: "authz/roles", steps: ["authz.requireRole", "authz.require", "authz.validateRoles"] },
  { name: "validate/jsonschema", steps: ["validate.check"] },
  { name: "sanitize/svg", steps: ["sanitize.svg"] },
  { name: "project/audit", steps: ["project.audit"] },
]);

const steps = (name: string) =>
  deriveTransferPipelines(SAVE, ROUTES, { moduleOf }).pipelines.find((pipeline) => pipeline.name === name)?.steps;

describe("deriveTransferPipelines", () => {
  it("mirrors a save pipeline with the entry's origin changed and every other step kept in place", () => {
    expect(steps("importCreatePage")).toEqual([
      "transfer.loadEntry:importCreatePage",
      "authn.identifyActor",
      "references.remap:pages",
      "authz.requireRole",
      "authz.require:pages.write",
      "validate.check:pages.body",
      "project.audit",
      {
        atomic: [
          "workflow.guard:pages?origin=import",
          "references.check:pages?origin=import",
          "content.createWithId:pages?origin=import",
          "transfer.recordWrite",
          "site.indexPath:pages?origin=import",
        ],
      },
      "site.announcePaths",
      "events.emit:page.created",
    ]);
    expect(steps("importMedia")).toEqual([
      "transfer.loadEntry:importMedia",
      "authn.identifyActor",
      "authz.require:media.write",
      "sanitize.svg",
      "media.uploadWithId",
      "events.emit:media.uploaded",
    ]);
    expect(steps("importUser")).toEqual([
      "transfer.loadEntry:importUser",
      "authn.identifyActor",
      "authz.require:users.manage",
      "authz.validateRoles:roles",
      "authn.importUser",
      "events.emit:user.created",
    ]);
  });

  it("compares the roles of an entry with the rights of its user also where the save pipeline fixes them", () => {
    const signUp = definePipeline({ name: "createUser", steps: ["authn.createUserWithRoles:member"] });
    const derived = deriveTransferPipelines([signUp], [{ pipeline: "importUser", save: "createUser", kind: "user" }], {
      moduleOf,
    }).pipelines.map(({ steps: run }) => run);
    expect(derived).toEqual([
      ["transfer.loadEntry:importUser", "authn.importUser"],
      ["transfer.loadEntry:importUser", "authn.planImport", "transfer.recordCheck:importCheck,accountState"],
    ]);
  });

  it.each([
    ["updateUser", "authn.updateUser", "authn.updateImportedUser"],
    ["activateUser", "authn.activateUser", "authn.activateImportedUser"],
    ["deactivateUser", "authn.deactivateUser", "authn.deactivateImportedUser"],
  ] as const)(
    "%s: writes a stored account only in the state its check compared, and notes the one it leaves in the same atomic group",
    (kind, own, held) => {
      const derive = (...steps: Parameters<typeof definePipeline>[0]["steps"]) =>
        deriveTransferPipelines([definePipeline({ name: "save", steps })], [{ pipeline: "load", save: "save", kind }], {
          moduleOf,
        });
      const group = { atomic: [held, "transfer.recordAccount"] };
      expect(derive(own, "project.audit").pipelines[0]?.steps).toEqual([
        "transfer.loadEntry:load",
        group,
        "project.audit",
      ]);
      expect(derive({ atomic: ["project.lock", own, "project.audit"] }).pipelines[0]?.steps).toEqual([
        "transfer.loadEntry:load",
        { atomic: ["project.lock", ...group.atomic, "project.audit"] },
      ]);
      const others = ["authn.updateUser", "authn.activateUser", "authn.deactivateUser"].filter((step) => step !== own);
      for (const unheld of [derive("project.changeUser"), derive("project.changeUser", { atomic: others })]) {
        expect(unheld.pipelines).toEqual([]);
        expect(unheld.refused).toEqual([
          {
            pipeline: "load",
            message: `the save pipeline "save" does not run ${own}, so an import could write over an account that somebody changed after the check; run ${own} in it, or remove the route "load"`,
          },
        ]);
      }
    },
  );

  it("checks with the steps known to write nothing, the owning module's plan steps and transfer.recordCheck, and names the steps it leaves out", () => {
    const derived = deriveTransferPipelines(SAVE, ROUTES, { moduleOf });
    expect(steps("checkCreatePage")).toEqual([
      "transfer.loadEntry:importCreatePage",
      "authn.identifyActor",
      "references.remap:pages",
      "authz.requireRole",
      "authz.require:pages.write",
      "validate.check:pages.body",
      "content.planImport:pages?origin=new",
      "site.planImport:pages",
      "transfer.recordCheck:importCheck,foundRefs,importLoss",
    ]);
    expect(steps("checkMedia")).toEqual([
      "transfer.loadEntry:importMedia",
      "authn.identifyActor",
      "authz.require:media.write",
      "sanitize.svg",
      "media.planImport",
      "transfer.recordCheck:importCheck",
    ]);
    expect(steps("checkUser")).toEqual([
      "transfer.loadEntry:importUser",
      "authn.identifyActor",
      "authz.require:users.manage",
      "authz.validateRoles:roles",
      "authn.planImport",
      "transfer.recordCheck:importCheck,accountState",
    ]);
    expect(derived.notChecked).toContainEqual({ pipeline: "checkCreatePage", step: "project.audit" });
    expect(derived.triggers).toContainEqual({
      event: "transfer.importCreatePage.scheduled",
      pipeline: "importCreatePage",
    });
    expect(derived.triggers).toContainEqual({
      event: "transfer.checkCreatePage.scheduled",
      pipeline: "checkCreatePage",
    });
  });

  it("corrects redirects in the check pass without judging them, where the step is known", () => {
    const save = [
      definePipeline({
        name: "setRedirects",
        steps: ["authn.requireUser", "redirects.validate", { atomic: ["content.set:redirects"] }, "redirects.export"],
      }),
    ];
    const routes: TransferRoute[] = [
      { pipeline: "importSetRedirects", save: "setRedirects", kind: "set", collection: "redirects" },
    ];
    const check = (of: Parameters<typeof moduleOfSteps>[0]) => {
      const { pipelines, notChecked } = deriveTransferPipelines(save, routes, { moduleOf: moduleOfSteps(of) });
      expect(notChecked).toEqual([{ pipeline: "checkSetRedirects", step: "redirects.validate" }]);
      return pipelines.find(({ name }) => name === "checkSetRedirects")?.steps;
    };
    const plan = ["content.planImport:redirects?completeWhen=true", "transfer.recordCheck:importCheck,importLoss"];
    expect(check([{ name: "redirects/default", steps: ["redirects.correct", "redirects.validate"] }])).toEqual([
      "transfer.loadEntry:importSetRedirects",
      "authn.identifyActor",
      "redirects.correct",
      ...plan,
    ]);
    expect(check([{ name: "redirects/default", steps: ["redirects.validate"] }])).toEqual([
      "transfer.loadEntry:importSetRedirects",
      "authn.identifyActor",
      ...plan,
    ]);
    expect(check([{ name: "project/redirects", steps: ["redirects.correct", "redirects.validate"] }])).toEqual([
      "transfer.loadEntry:importSetRedirects",
      "authn.identifyActor",
      ...plan,
    ]);
  });

  it("judges the required fields of an entry as an import, in the check pass before it is written", () => {
    const judge = "content.complete:pages?status=published&initial=draft";
    const save = [
      definePipeline({
        name: "createPage",
        steps: [
          { atomic: ["workflow.guard:pages", `${judge}&origin=new`, "content.create:pages", "site.indexPath:pages"] },
        ],
      }),
      definePipeline({ name: "updatePage", steps: [{ atomic: [judge, "content.update:pages"] }] }),
      definePipeline({
        name: "setSettings",
        steps: [{ atomic: ["content.complete:settings", "content.set:settings"] }],
      }),
    ];
    const routes: TransferRoute[] = [
      { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
      { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
      { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
    ];
    const derived = deriveTransferPipelines(save, routes, { moduleOf });
    const of = (name: string) =>
      derived.pipelines
        .find((pipeline) => pipeline.name === name)
        ?.steps.flatMap((step) => (isAtomicGroup(step) ? step.atomic : [step]));
    expect(of("importCreatePage")).toEqual(
      expect.arrayContaining([`${judge}&origin=import`, "content.createWithId:pages?origin=import"]),
    );
    expect(of("importUpdatePage")).toContain(`${judge}&origin=import`);
    expect(of("importSetSettings")).toContain("content.complete:settings?origin=import");
    const plan = "content.planComplete:pages?status=published&initial=draft";
    expect(of("checkCreatePage")?.slice(-4)).toEqual([
      "content.planImport:pages?origin=new",
      `${plan}&guarded=true`,
      "site.planImport:pages",
      "transfer.recordCheck:importCheck,importLoss,importGaps",
    ]);
    expect(of("checkUpdatePage")).toContain(plan);
    expect(of("checkSetSettings")).toContain("content.planComplete:settings");
    expect(derived.notChecked.filter(({ step }) => step.startsWith("content."))).toEqual([]);
  });

  it("drops a required precondition from the content writes it mirrors, since an import run has read no document", () => {
    const save = [
      definePipeline({
        name: "updatePage",
        steps: [
          "authn.requireUser",
          {
            atomic: ["workflow.guard:pages", "content.update:pages?expectedUpdatedAt=required", "site.indexPath:pages"],
          },
        ],
      }),
      definePipeline({
        name: "setSettings",
        steps: ["authn.requireUser", "content.set:settings?expectedUpdatedAt=required"],
      }),
    ];
    const routes: TransferRoute[] = [
      { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
      { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
    ];
    const derived = deriveTransferPipelines(save, routes, { moduleOf }).pipelines;
    const of = (name: string) => derived.find((pipeline) => pipeline.name === name)?.steps;
    expect(of("importUpdatePage")).toEqual([
      "transfer.loadEntry:importUpdatePage",
      "authn.identifyActor",
      {
        atomic: [
          "workflow.guard:pages?origin=import",
          "content.update:pages?origin=import",
          "transfer.recordWrite",
          "site.indexPath:pages?origin=import",
        ],
      },
    ]);
    expect(of("importSetSettings")).toEqual([
      "transfer.loadEntry:importSetSettings",
      "authn.identifyActor",
      "content.set:settings?origin=import",
      "transfer.recordWrite",
    ]);
    expect(of("checkUpdatePage")).toContain("content.planImport:pages");
    expect(of("checkSetSettings")).toContain("content.planImport:settings?completeWhen=true");
  });

  it("imports the texts of a medium with media.importTexts, which keeps what somebody typed, and without the step that asks for a version", () => {
    const save = [
      definePipeline({
        name: "updateMedia",
        steps: [
          "authn.requireUser",
          "authz.require:media.write",
          "media.expectTexts",
          "media.update",
          "events.emit:media.updated",
        ],
      }),
    ];
    const derived = deriveTransferPipelines(
      save,
      [{ pipeline: "importMediaDetails", save: "updateMedia", kind: "details" }],
      { moduleOf },
    ).pipelines;
    expect(derived.find((pipeline) => pipeline.name === "importMediaDetails")?.steps).toEqual([
      "transfer.loadEntry:importMediaDetails",
      "authn.identifyActor",
      "authz.require:media.write",
      "media.importTexts",
      "events.emit:media.updated",
    ]);
  });

  const UPDATE_WITH_COPIES = [
    definePipeline({
      name: "updatePage",
      steps: [
        "authn.requireUser",
        {
          atomic: [
            "workflow.guard:pages",
            "revisions.keepLive:pages",
            "content.update:pages?expectedUpdatedAt=required",
            "revisions.dropCopy:pages?absorb=true",
          ],
        },
      ],
    }),
  ];
  const importUpdate = () =>
    deriveTransferPipelines(
      UPDATE_WITH_COPIES,
      [{ pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" }],
      { moduleOf },
    ).pipelines.find((pipeline) => pipeline.name === "importUpdatePage")?.steps;

  it("runs revisions.keepLive of an import with origin=import and leaves revisions.dropCopy out, so an import never deletes a working copy", () => {
    expect(importUpdate()).toEqual([
      "transfer.loadEntry:importUpdatePage",
      "authn.identifyActor",
      {
        atomic: [
          "workflow.guard:pages?origin=import",
          "revisions.keepLive:pages?origin=import",
          "content.update:pages?origin=import",
          "transfer.recordWrite",
        ],
      },
    ]);
  });

  it.each(["published", "draft"])("writes over a %s page and keeps its working copy", async (status) => {
    const model: ContentModel = {
      locales: ["en"],
      defaultLocale: "en",
      types: { pages: { kind: "multi", fields: { title: { type: "text" }, status: { type: "text" } } } },
    };
    const db = createFakePersistence();
    const content = await createContentDefault(model, db);
    const providers = new Map<string, unknown>([
      [PERSISTENCE.name, db],
      [CONTENT.name, content],
    ]);
    const deps: Deps = {
      get: <T>(contract: Contract<T>) => boundaryCast<T>(providers.get(contract.name), "host"),
      find: <T>(contract: Contract<T>) => boundaryCast<T | undefined>(providers.get(contract.name), "host"),
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    };
    const revisions = boundaryCast<Instance>(
      await revisionsModule.setup(revisionsConfig.parse({ workingCopies: ["pages"] }), deps),
      "host",
    );
    const run = (steps: PipelineEntry[], input: Record<string, unknown>) =>
      runPipeline(definePipeline({ name: "test", steps }), input, {
        modules: [
          { module: revisionsModule, instance: revisions },
          { module: contentModule, instance: { ...content, maxLimit: 200 } },
        ],
        atomicScope: db.scope.bind(db),
      });
    const created = await content.create("pages", { title: "Stored", status });
    if (!created.ok) throw new Error(created.error.message);
    const { id, updatedAt } = created.value;
    const edit = { title: "Draft", status };
    expect(
      (
        await run(["revisions.saveCopy:pages"], {
          params: { id },
          query: { expectedUpdatedAt: updatedAt },
          body: edit,
          payload: { expectedUpdatedAt: updatedAt, ...edit },
        })
      ).status,
    ).toBe(200);
    const group = (importUpdate() ?? []).filter(isAtomicGroup).map((entry) => ({
      atomic: entry.atomic.filter((spec) => !spec.startsWith("workflow.") && !spec.startsWith("transfer.")),
    }));
    expect(
      (await run(group, { params: { id }, body: { title: "Imported" }, payload: { title: "Imported" } })).status,
    ).toBe(200);
    const page = await content.get("pages", id, {});
    expect(page.ok && page.value?.title).toBe("Imported");
    expect((await run(["revisions.readCopy:pages"], { params: { id } })).result).toMatchObject({
      snapshot: { title: "Draft" },
    });
  });

  it("refuses a route for a content collection named media or users, which the areas of a transfer file own", () => {
    for (const collection of ["media", "users"])
      expect(
        configSchema.safeParse({
          routes: [{ pipeline: "importCreateMedia", save: "createMedia", kind: "create", collection }],
        }).success,
      ).toBe(false);
    expect(configSchema.safeParse({ routes: ROUTES }).success).toBe(true);
  });

  it("checks a step by the module that registers it, not by its name", () => {
    const foreign = moduleOfSteps([
      { name: "acme/authz", steps: ["authz.requireRole", "authz.require"] },
      { name: "validate/jsonschema", steps: ["validate.check"] },
    ]);
    const derived = deriveTransferPipelines(SAVE, ROUTES, { moduleOf: foreign });
    expect(derived.pipelines.find((pipeline) => pipeline.name === "checkCreatePage")?.steps).toEqual([
      "transfer.loadEntry:importCreatePage",
      "authn.identifyActor",
      "references.remap:pages",
      "validate.check:pages.body",
      "content.planImport:pages?origin=new",
      "site.planImport:pages",
      "transfer.recordCheck:importCheck,foundRefs,importLoss",
    ]);
    expect(derived.notChecked).toContainEqual({ pipeline: "checkCreatePage", step: "authz.require:pages.write" });
  });

  it("refuses a save pipeline whose mirrored step reads the request, and a route whose save pipeline is not booted", () => {
    const derived = deriveTransferPipelines(
      SAVE,
      [...ROUTES, { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" }],
      {
        describe: (spec) =>
          spec === "project.audit" ? { summary: "audit", reads: ["headers.user-agent"], writes: [] } : undefined,
      },
    );
    expect(derived.refused).toEqual([
      {
        pipeline: "createPage",
        step: "project.audit",
        message: "the step project.audit reads headers.user-agent from the request, which an import run does not have",
      },
      { pipeline: "importUpdatePage", message: 'the save pipeline "updatePage" is not booted' },
    ]);
  });

  it("finds a booted import pipeline that differs, and an HTTP or cron trigger on a derived pipeline", () => {
    const derived = deriveTransferPipelines(SAVE, ROUTES);
    const all = [...SAVE, ...derived.pipelines];
    const manifest: Manifest = {
      core: { version: "0.0.0" },
      contracts: [],
      modules: [],
      steps: [],
      pipelines: all.map((pipeline) => ({
        name: pipeline.name,
        steps: pipeline.steps.flatMap((entry, index) =>
          typeof entry === "string"
            ? [{ spec: entry, name: entry, module: "", description: { summary: "", reads: [], writes: [] } }]
            : entry.atomic.map((spec) => ({
                spec,
                name: spec,
                module: "",
                description: { summary: "", reads: [], writes: [] },
                atomic: index,
              })),
        ),
      })),
      triggers: {
        http: [{ method: "POST", path: "/import", pipeline: "importUser" }],
        events: derived.triggers,
        crons: [{ expression: "0 3 * * *", pipeline: "importMedia" }],
      },
      warnings: [],
    };
    expect(manifestPipelines(manifest)).toEqual(
      all.map((pipeline) => ({ name: pipeline.name, steps: [...pipeline.steps] })),
    );
    expect(compareWithManifest(manifest, ROUTES).problems).toEqual([
      { pipeline: "importUser", message: "must not have an HTTP trigger (POST /import)" },
      { pipeline: "importMedia", message: "must not have a cron trigger (0 3 * * *)" },
    ]);
    const changed = {
      ...manifest,
      pipelines: manifest.pipelines.map((pipeline) =>
        pipeline.name === "importMedia"
          ? { ...pipeline, steps: pipeline.steps.filter((step) => step.spec !== "sanitize.svg") }
          : pipeline,
      ),
      triggers: { ...manifest.triggers, http: [], crons: [] },
    };
    expect(compareWithManifest(changed, ROUTES).problems.map((problem) => problem.pipeline)).toEqual(["importMedia"]);
  });

  it("mirrors a read pipeline as an export pipeline between the chunk's load and its append, and refuses one that reads the request", () => {
    const read = [
      definePipeline({
        name: "listAllPages",
        steps: [
          "authn.requireUser",
          "authz.requireRole",
          "authz.require:pages.manage",
          "content.list:pages",
          "site.attachPaths:pages",
          "authz.fields:pages?shape=list",
        ],
      }),
      definePipeline({
        name: "listMedia",
        steps: ["authn.identifyUser", "authz.require:media.read", "project.audit", "media.list", "images.attach"],
      }),
    ];
    const exports: ExportRoute[] = [
      { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages" },
      { pipeline: "exportMedia", read: "listMedia", area: "media" },
      { pipeline: "exportUsers", read: "listUsers", area: "users" },
    ];
    const derived = deriveTransferPipelines(
      read,
      [],
      { describe: (spec) => (spec === "project.audit" ? { summary: "audit", reads: ["ip"], writes: [] } : undefined) },
      exports,
    );
    expect(derived.pipelines.find((pipeline) => pipeline.name === "exportPages")?.steps).toEqual([
      "transfer.loadExportChunk:exportPages",
      "authn.identifyActor",
      "authz.requireRole",
      "authz.require:pages.manage",
      "content.list:pages",
      "site.attachPaths:pages",
      "authz.keepFields:pages",
      "transfer.appendExport",
    ]);
    expect(derived.triggers).toContainEqual({ event: "transfer.exportPages.scheduled", pipeline: "exportPages" });
    expect(derived.refused).toEqual([
      {
        pipeline: "listMedia",
        step: "project.audit",
        message: "the step project.audit reads ip from the request, which an export run does not have",
      },
      { pipeline: "exportUsers", message: 'the read pipeline "listUsers" is not booted' },
    ]);
    expect(
      configSchema.safeParse({ exports: [{ pipeline: "exportPages", read: "listAllPages", area: "content" }] }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        exports: [{ pipeline: "readPages", read: "listAllPages", area: "content", collection: "pages" }],
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        exports: [...exports, { pipeline: "exportMoreMedia", read: "listMedia", area: "media" }],
      }).success,
    ).toBe(false);
  });
});
