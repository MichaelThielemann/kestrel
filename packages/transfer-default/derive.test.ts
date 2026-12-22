import { describe, expect, it } from "vitest";
import type { Manifest } from "@michaelthielemann/kestrel";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { configSchema } from "./config.ts";
import { compareWithManifest, deriveTransferPipelines, manifestPipelines, moduleOfSteps, type ExportRoute, type TransferRoute } from "./derive.ts";

const SAVE = [
  definePipeline({
    name: "createPage",
    steps: ["authn.requireUser", "authz.requireRole", "authz.require:pages.write", "validate.check:pages.body", "project.audit", { atomic: ["workflow.guard:pages", "references.check:pages", "content.create:pages", "site.indexPath:pages"] }, "site.announcePaths", "events.emit:page.created"],
  }),
  definePipeline({ name: "uploadMedia", steps: ["authn.requireUser", "authz.require:media.write", "sanitize.svg", "media.upload", "events.emit:media.uploaded"] }),
  definePipeline({ name: "createUser", steps: ["authn.requireUser", "authz.require:users.manage", "authn.requireRecentAuth:300", "authz.validateRoles:roles", "authn.createUser", "events.emit:user.created"] }),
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

const steps = (name: string) => deriveTransferPipelines(SAVE, ROUTES, { moduleOf }).pipelines.find((pipeline) => pipeline.name === name)?.steps;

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
      { atomic: ["workflow.guard:pages?origin=import", "references.check:pages", "content.createWithId:pages", "site.indexPath:pages"] },
      "site.announcePaths",
      "events.emit:page.created",
    ]);
    expect(steps("importMedia")).toEqual(["transfer.loadEntry:importMedia", "authn.identifyActor", "authz.require:media.write", "sanitize.svg", "media.uploadWithId", "events.emit:media.uploaded"]);
    expect(steps("importUser")).toEqual(["transfer.loadEntry:importUser", "authn.identifyActor", "authz.require:users.manage", "authz.validateRoles:roles", "authn.importUser", "events.emit:user.created"]);
  });

  it("checks with the steps known to write nothing, the owning module's plan steps and transfer.recordCheck, and names the steps it leaves out", () => {
    const derived = deriveTransferPipelines(SAVE, ROUTES, { moduleOf });
    expect(steps("checkCreatePage")).toEqual(["transfer.loadEntry:importCreatePage", "authn.identifyActor", "references.remap:pages", "authz.requireRole", "authz.require:pages.write", "validate.check:pages.body", "content.planImport:pages", "site.planImport:pages", "transfer.recordCheck"]);
    expect(steps("checkMedia")).toEqual(["transfer.loadEntry:importMedia", "authn.identifyActor", "authz.require:media.write", "sanitize.svg", "media.planImport", "transfer.recordCheck"]);
    expect(steps("checkUser")).toEqual(["transfer.loadEntry:importUser", "authn.identifyActor", "authz.require:users.manage", "authz.validateRoles:roles", "authn.planImport", "transfer.recordCheck"]);
    expect(derived.notChecked).toContainEqual({ pipeline: "checkCreatePage", step: "project.audit" });
    expect(derived.triggers).toContainEqual({ event: "transfer.importCreatePage.scheduled", pipeline: "importCreatePage" });
    expect(derived.triggers).toContainEqual({ event: "transfer.checkCreatePage.scheduled", pipeline: "checkCreatePage" });
  });

  it("drops a required precondition from the content writes it mirrors, since an import run has read no document", () => {
    const save = [
      definePipeline({ name: "updatePage", steps: ["authn.requireUser", { atomic: ["workflow.guard:pages", "content.update:pages?expectedUpdatedAt=required", "site.indexPath:pages"] }] }),
      definePipeline({ name: "setSettings", steps: ["authn.requireUser", "content.set:settings?expectedUpdatedAt=required"] }),
    ];
    const routes: TransferRoute[] = [
      { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
      { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
    ];
    const derived = deriveTransferPipelines(save, routes, { moduleOf }).pipelines;
    const of = (name: string) => derived.find((pipeline) => pipeline.name === name)?.steps;
    expect(of("importUpdatePage")).toEqual(["transfer.loadEntry:importUpdatePage", "authn.identifyActor", { atomic: ["workflow.guard:pages?origin=import", "content.update:pages", "site.indexPath:pages"] }]);
    expect(of("importSetSettings")).toEqual(["transfer.loadEntry:importSetSettings", "authn.identifyActor", "content.set:settings"]);
    expect(of("checkUpdatePage")).toContain("content.planImport:pages");
    expect(of("checkSetSettings")).toContain("content.planImport:settings");
  });

  it("runs revisions.keepLive of an import with origin=import, so the import overwrites a live locale and leaves a working copy pending", () => {
    const save = [definePipeline({ name: "updatePage", steps: ["authn.requireUser", { atomic: ["workflow.guard:pages", "revisions.keepLive:pages", "content.update:pages?expectedUpdatedAt=required"] }] })];
    const derived = deriveTransferPipelines(save, [{ pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" }], { moduleOf }).pipelines;
    expect(derived.find((pipeline) => pipeline.name === "importUpdatePage")?.steps).toEqual(["transfer.loadEntry:importUpdatePage", "authn.identifyActor", { atomic: ["workflow.guard:pages?origin=import", "revisions.keepLive:pages?origin=import", "content.update:pages"] }]);
  });

  it("refuses a route for a content collection named media or users, which the areas of a transfer file own", () => {
    for (const collection of ["media", "users"]) expect(configSchema.safeParse({ routes: [{ pipeline: "importCreateMedia", save: "createMedia", kind: "create", collection }] }).success).toBe(false);
    expect(configSchema.safeParse({ routes: ROUTES }).success).toBe(true);
  });

  it("checks a step by the module that registers it, not by its name", () => {
    const foreign = moduleOfSteps([{ name: "acme/authz", steps: ["authz.requireRole", "authz.require"] }, { name: "validate/jsonschema", steps: ["validate.check"] }]);
    const derived = deriveTransferPipelines(SAVE, ROUTES, { moduleOf: foreign });
    expect(derived.pipelines.find((pipeline) => pipeline.name === "checkCreatePage")?.steps).toEqual(["transfer.loadEntry:importCreatePage", "authn.identifyActor", "references.remap:pages", "validate.check:pages.body", "content.planImport:pages", "site.planImport:pages", "transfer.recordCheck"]);
    expect(derived.notChecked).toContainEqual({ pipeline: "checkCreatePage", step: "authz.require:pages.write" });
  });

  it("refuses a save pipeline whose mirrored step reads the request, and a route whose save pipeline is not booted", () => {
    const derived = deriveTransferPipelines(SAVE, [...ROUTES, { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" }], { describe: (spec) => (spec === "project.audit" ? { summary: "audit", reads: ["headers.user-agent"], writes: [] } : undefined) });
    expect(derived.refused).toEqual([
      { pipeline: "createPage", step: "project.audit", message: "the step project.audit reads headers.user-agent from the request, which an import run does not have" },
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
        steps: pipeline.steps.flatMap((entry, index) => (typeof entry === "string" ? [{ spec: entry, name: entry, module: "", description: { summary: "", reads: [], writes: [] } }] : entry.atomic.map((spec) => ({ spec, name: spec, module: "", description: { summary: "", reads: [], writes: [] }, atomic: index })))),
      })),
      triggers: { http: [{ method: "POST", path: "/import", pipeline: "importUser" }], events: derived.triggers, crons: [{ expression: "0 3 * * *", pipeline: "importMedia" }] },
      warnings: [],
    };
    expect(manifestPipelines(manifest)).toEqual(all.map((pipeline) => ({ name: pipeline.name, steps: [...pipeline.steps] })));
    expect(compareWithManifest(manifest, ROUTES).problems).toEqual([
      { pipeline: "importUser", message: "must not have an HTTP trigger (POST /import)" },
      { pipeline: "importMedia", message: "must not have a cron trigger (0 3 * * *)" },
    ]);
    const changed = { ...manifest, pipelines: manifest.pipelines.map((pipeline) => (pipeline.name === "importMedia" ? { ...pipeline, steps: pipeline.steps.filter((step) => step.spec !== "sanitize.svg") } : pipeline)), triggers: { ...manifest.triggers, http: [], crons: [] } };
    expect(compareWithManifest(changed, ROUTES).problems.map((problem) => problem.pipeline)).toEqual(["importMedia"]);
  });

  it("mirrors a read pipeline as an export pipeline between the chunk's load and its append, and refuses one that reads the request", () => {
    const read = [
      definePipeline({ name: "listAllPages", steps: ["authn.requireUser", "authz.requireRole", "authz.require:pages.manage", "content.list:pages", "site.attachPaths:pages", "authz.fields:pages?shape=list"] }),
      definePipeline({ name: "listMedia", steps: ["authn.identifyUser", "authz.require:media.read", "project.audit", "media.list", "images.attach"] }),
    ];
    const exports: ExportRoute[] = [
      { pipeline: "exportPages", read: "listAllPages", area: "content", collection: "pages" },
      { pipeline: "exportMedia", read: "listMedia", area: "media" },
      { pipeline: "exportUsers", read: "listUsers", area: "users" },
    ];
    const derived = deriveTransferPipelines(read, [], { describe: (spec) => (spec === "project.audit" ? { summary: "audit", reads: ["ip"], writes: [] } : undefined) }, exports);
    expect(derived.pipelines.find((pipeline) => pipeline.name === "exportPages")?.steps).toEqual(["transfer.loadExportChunk:exportPages", "authn.identifyActor", "authz.requireRole", "authz.require:pages.manage", "content.list:pages", "site.attachPaths:pages", "authz.fields:pages?shape=list", "transfer.appendExport"]);
    expect(derived.triggers).toContainEqual({ event: "transfer.exportPages.scheduled", pipeline: "exportPages" });
    expect(derived.refused).toEqual([
      { pipeline: "listMedia", step: "project.audit", message: "the step project.audit reads ip from the request, which an export run does not have" },
      { pipeline: "exportUsers", message: 'the read pipeline "listUsers" is not booted' },
    ]);
    expect(configSchema.safeParse({ exports: [{ pipeline: "exportPages", read: "listAllPages", area: "content" }] }).success).toBe(false);
    expect(configSchema.safeParse({ exports: [{ pipeline: "readPages", read: "listAllPages", area: "content", collection: "pages" }] }).success).toBe(false);
    expect(configSchema.safeParse({ exports: [...exports, { pipeline: "exportMoreMedia", read: "listMedia", area: "media" }] }).success).toBe(false);
  });
});
