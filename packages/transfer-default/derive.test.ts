import { describe, expect, it } from "vitest";
import type { Manifest } from "@michaelthielemann/kestrel";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { compareWithManifest, deriveTransferPipelines, manifestPipelines, type TransferRoute } from "./derive.ts";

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

const steps = (name: string) => deriveTransferPipelines(SAVE, ROUTES).pipelines.find((pipeline) => pipeline.name === name)?.steps;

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
    const derived = deriveTransferPipelines(SAVE, ROUTES);
    expect(steps("checkCreatePage")).toEqual(["transfer.loadEntry:importCreatePage", "authn.identifyActor", "references.remap:pages", "authz.requireRole", "authz.require:pages.write", "validate.check:pages.body", "content.planImport:pages", "site.planImport:pages", "transfer.recordCheck"]);
    expect(steps("checkMedia")).toEqual(["transfer.loadEntry:importMedia", "authn.identifyActor", "authz.require:media.write", "sanitize.svg", "media.planImport", "transfer.recordCheck"]);
    expect(steps("checkUser")).toEqual(["transfer.loadEntry:importUser", "authn.identifyActor", "authz.require:users.manage", "authz.validateRoles:roles", "authn.planImport", "transfer.recordCheck"]);
    expect(derived.notChecked).toContainEqual({ pipeline: "checkCreatePage", step: "project.audit" });
    expect(derived.triggers).toContainEqual({ event: "transfer.importCreatePage.scheduled", pipeline: "importCreatePage" });
    expect(derived.triggers).toContainEqual({ event: "transfer.checkCreatePage.scheduled", pipeline: "checkCreatePage" });
  });

  it("refuses a save pipeline whose mirrored step reads the request, and a route whose save pipeline is not booted", () => {
    const derived = deriveTransferPipelines(SAVE, [...ROUTES, { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" }], (spec) => (spec === "project.audit" ? { summary: "audit", reads: ["headers.user-agent"], writes: [] } : undefined));
    expect(derived.refused).toEqual([
      { pipeline: "createPage", step: "project.audit", message: "the step project.audit reads headers.user-agent from the request, which an import run does not have" },
      { pipeline: "importUpdatePage", message: 'the save pipeline "updatePage" is not booted' },
    ]);
  });

  it("finds a booted import pipeline that differs, and an HTTP trigger on a derived pipeline", () => {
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
      triggers: { http: [{ method: "POST", path: "/import", pipeline: "importUser" }], events: derived.triggers, crons: [] },
      warnings: [],
    };
    expect(manifestPipelines(manifest)).toEqual(all.map((pipeline) => ({ name: pipeline.name, steps: [...pipeline.steps] })));
    expect(compareWithManifest(manifest, ROUTES).problems).toEqual([{ pipeline: "importUser", message: "must not have an HTTP trigger (POST /import)" }]);
    const changed = { ...manifest, pipelines: manifest.pipelines.map((pipeline) => (pipeline.name === "importMedia" ? { ...pipeline, steps: pipeline.steps.filter((step) => step.spec !== "sanitize.svg") } : pipeline)), triggers: { ...manifest.triggers, http: [] } };
    expect(compareWithManifest(changed, ROUTES).problems.map((problem) => problem.pipeline)).toEqual(["importMedia"]);
  });
});
