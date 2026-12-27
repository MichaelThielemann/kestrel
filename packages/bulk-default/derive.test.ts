import { describe, expect, it } from "vitest";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import type { PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { deriveBulkPipelines, scheduledEvent, type BulkRoute } from "./derive.ts";

const UPDATE: PipelineDefinition = {
  name: "updatePage",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:pages.write",
    "validate.check:pages.body",
    { atomic: ["references.check:pages", "content.update:pages?expectedUpdatedAt=required", "site.indexPath:pages"] },
    "site.announcePaths",
    "events.emit:page.updated",
  ],
};
const DELETE: PipelineDefinition = {
  name: "deletePage",
  steps: [
    "authn.requireUser",
    "authz.require:pages.delete",
    { atomic: ["references.guard:pages", "content.trash:pages", "content.remove:pages"] },
    "events.emit:page.deleted",
  ],
};
const REMOVE_MEDIUM: PipelineDefinition = {
  name: "deleteMedia",
  steps: [
    "authn.requireUser",
    "authz.require:media.delete",
    "references.guard:media",
    "media.remove",
    "events.emit:media.deleted",
  ],
};

const change: BulkRoute = { pipeline: "bulkUpdatePage", source: "updatePage", kind: "change", collection: "pages" };
const remove: BulkRoute = { pipeline: "bulkDeletePage", source: "deletePage", kind: "delete", collection: "pages" };
const RESTORE: PipelineDefinition = {
  name: "restorePage",
  steps: [
    "authn.requireUser",
    "content.loadTrash:pages?kind=document",
    { atomic: ["content.createWithId:pages?origin=trash", "content.dropTrash:pages", "references.index:pages"] },
    "events.emit:page.restored",
  ],
};
const restore: BulkRoute = { pipeline: "bulkRestorePage", source: "restorePage", kind: "restore", collection: "pages" };
const removeMedium: BulkRoute = { pipeline: "bulkDeleteMedia", source: "deleteMedia", kind: "deleteMedia" };

const reading =
  (reads: Record<string, readonly string[]>) =>
  (spec: string): StepDescription | undefined => {
    const found = reads[spec.split(":")[0] ?? spec];
    return found === undefined ? undefined : { summary: spec, reads: found, writes: [] };
  };
const refusals = (
  saved: PipelineDefinition[],
  route: BulkRoute,
  describe?: (spec: string) => StepDescription | undefined,
): string[] =>
  deriveBulkPipelines(saved, [route], describe === undefined ? {} : { describe }).refused.map(
    ({ pipeline, message }) => `${pipeline} ${message}`,
  );

describe("the pipeline of a bulk action", () => {
  it("is the one of the single entry with the loaded entry in front, the job's user in place of the caller and the record in the atomic group", () => {
    const derived = deriveBulkPipelines([UPDATE], [change]);
    expect(derived.refused).toEqual([]);
    expect(derived.pipelines).toEqual([
      {
        name: "bulkUpdatePage",
        steps: [
          "bulk.loadEntry:bulkUpdatePage",
          "authn.identifyActor",
          "authz.requireRole",
          "authz.require:pages.write",
          "validate.check:pages.body",
          {
            atomic: [
              "references.check:pages",
              "content.update:pages?expectedUpdatedAt=required",
              "bulk.recordCorrectedWrite",
              "site.indexPath:pages",
            ],
          },
          "site.announcePaths",
          "events.emit:page.updated",
        ],
      },
    ]);
    expect(derived.triggers).toEqual([{ event: "bulk.bulkUpdatePage.scheduled", pipeline: "bulkUpdatePage" }]);
    expect(scheduledEvent("bulkUpdatePage")).toBe("bulk.bulkUpdatePage.scheduled");
  });

  it("compares the version of a document before it deletes it, once", () => {
    const steps = [
      "bulk.loadEntry:bulkDeletePage",
      "authn.identifyActor",
      "authz.require:pages.delete",
      {
        atomic: [
          "bulk.recordWrite",
          "content.expect:pages",
          "references.guard:pages",
          "content.trash:pages",
          "content.remove:pages",
        ],
      },
      "events.emit:page.deleted",
    ];
    expect(deriveBulkPipelines([DELETE], [remove]).pipelines).toEqual([{ name: "bulkDeletePage", steps }]);
    const versioned: PipelineDefinition = {
      name: "deletePage",
      steps: [
        "authn.requireUser",
        "authz.require:pages.delete",
        { atomic: ["content.expect:pages", "references.guard:pages", "content.remove:pages"] },
      ],
    };
    expect(JSON.stringify(deriveBulkPipelines([versioned], [remove]).pipelines).match(/content\.expect/g)).toHaveLength(
      1,
    );
    const group = ["references.guard:pages", "content.trash:pages", "content.remove:pages"];
    const inside: PipelineDefinition["steps"] = [
      "authn.requireUser",
      "authz.require:pages.delete",
      { atomic: ["content.expect:pages?optional", ...group] },
      "events.emit:page.deleted",
    ];
    const before: PipelineDefinition["steps"] = [
      "authn.requireUser",
      "authz.require:pages.delete",
      "content.expect:pages?optional",
      { atomic: group },
      "events.emit:page.deleted",
    ];
    const requiredBefore: PipelineDefinition["steps"] = [
      "authn.requireUser",
      "authz.require:pages.delete",
      "content.expect:pages",
      { atomic: group },
      "events.emit:page.deleted",
    ];
    const both: PipelineDefinition["steps"] = [
      "authn.requireUser",
      "authz.require:pages.delete",
      "content.expect:pages",
      { atomic: ["content.expect:pages?optional", ...group] },
      "events.emit:page.deleted",
    ];
    const last: PipelineDefinition["steps"] = [
      "authn.requireUser",
      "authz.require:pages.delete",
      { atomic: [...group, "content.expect:pages"] },
      "events.emit:page.deleted",
    ];
    for (const source of [inside, before, requiredBefore, both, last])
      expect(deriveBulkPipelines([{ name: "deletePage", steps: source }], [remove]).pipelines).toEqual([
        { name: "bulkDeletePage", steps },
      ]);
    const other: PipelineDefinition["steps"] = [
      "authn.requireUser",
      "authz.require:pages.delete",
      "content.expect:news",
      { atomic: group },
      "events.emit:page.deleted",
    ];
    expect(deriveBulkPipelines([{ name: "deletePage", steps: other }], [remove]).pipelines).toEqual([
      { name: "bulkDeletePage", steps: [...steps.slice(0, 3), "content.expect:news", ...steps.slice(3)] },
    ]);
  });

  it("runs the steps of a medium unchanged and records behind the event that it was raised, since blobs are in no transaction", () => {
    expect(deriveBulkPipelines([REMOVE_MEDIUM], [removeMedium]).pipelines).toEqual([
      {
        name: "bulkDeleteMedia",
        steps: [
          "bulk.loadEntry:bulkDeleteMedia",
          "authn.identifyActor",
          "authz.require:media.delete",
          "references.guard:media",
          "media.remove",
          "events.emit:media.deleted",
          "bulk.recordWrite",
        ],
      },
    ]);
    const silent: PipelineDefinition = { name: "deleteMedia", steps: ["authn.requireUser", "media.remove"] };
    expect(deriveBulkPipelines([silent], [removeMedium]).pipelines).toEqual([
      { name: "bulkDeleteMedia", steps: ["bulk.loadEntry:bulkDeleteMedia", "authn.identifyActor", "media.remove"] },
    ]);
  });

  it("is the one that restores an entry from the trash, with the record behind the step that names the translations left", () => {
    expect(deriveBulkPipelines([RESTORE], [restore]).pipelines).toEqual([
      {
        name: "bulkRestorePage",
        steps: [
          "bulk.loadEntry:bulkRestorePage",
          "authn.identifyActor",
          "content.loadTrash:pages?kind=document",
          {
            atomic: [
              "content.createWithId:pages?origin=trash",
              "content.dropTrash:pages",
              "bulk.recordRestore",
              "references.index:pages",
            ],
          },
          "events.emit:page.restored",
        ],
      },
    ]);
  });

  it("is the one that restores a translation, with a look at what the document holds in its language behind the step that names both", () => {
    const steps: PipelineDefinition["steps"] = [
      "authn.requireUser",
      "content.loadTrash:pages?kind=translation",
      "content.requireRestorable:pages",
      { atomic: ["content.update:pages?origin=trash", "content.dropTrash:pages"] },
    ];
    const route: BulkRoute = {
      pipeline: "bulkRestorePageTranslation",
      source: "restorePageTranslation",
      kind: "restoreTranslation",
      collection: "pages",
    };
    expect(deriveBulkPipelines([{ name: "restorePageTranslation", steps }], [route]).pipelines).toEqual([
      {
        name: "bulkRestorePageTranslation",
        steps: [
          "bulk.loadEntry:bulkRestorePageTranslation",
          "authn.identifyActor",
          "content.loadTrash:pages?kind=translation",
          "bulk.expectUntranslated",
          "content.requireRestorable:pages",
          { atomic: ["content.update:pages?origin=trash", "content.dropTrash:pages", "bulk.recordRestore"] },
        ],
      },
    ]);
    expect(
      refusals(
        [
          {
            name: "restorePageTranslation",
            steps: steps.filter((step) => typeof step !== "string" || !step.startsWith("content.loadTrash")),
          },
        ],
        route,
      ),
    ).toEqual([expect.stringContaining('"restorePageTranslation" has no step content.loadTrash:pages')]);
  });

  it("is not derived for a restore whose pipeline takes no entry of the collection out of the trash with its write", () => {
    const before: PipelineDefinition = {
      name: "restorePage",
      steps: [
        "authn.requireUser",
        "content.loadTrash:pages",
        "content.dropTrash:pages",
        { atomic: ["content.createWithId:pages?origin=trash"] },
      ],
    };
    const other: PipelineDefinition = {
      name: "restorePage",
      steps: [
        "authn.requireUser",
        "content.loadTrash:news",
        { atomic: ["content.createWithId:news?origin=trash", "content.dropTrash:news"] },
      ],
    };
    const why =
      'bulkRestorePage cannot be derived: "restorePage" has no step content.dropTrash:pages in its atomic group; name the pipeline that restores a document of "pages" from the trash as source';
    expect(refusals([before], restore)).toEqual([why]);
    expect(refusals([other], restore)).toEqual([why]);
  });

  it("is not derived from a pipeline the server does not boot", () => {
    expect(refusals([], change)).toEqual([
      'bulkUpdatePage has no source: the pipeline "updatePage" is not booted; name a booted pipeline as source of the route, or remove the route',
    ]);
  });

  it("is not derived from a pipeline that identifies nobody, whose entries would run without a user", () => {
    expect(refusals([{ name: "updatePage", steps: [{ atomic: ["content.update:pages"] }] }], change)).toEqual([
      'bulkUpdatePage cannot be derived: "updatePage" identifies no user, so its entries would run without the rights of one; put authn.requireUser in front of its steps',
    ]);
  });

  it("is not derived from a pipeline that writes a document outside a transaction or in several", () => {
    const outside: PipelineDefinition = { name: "updatePage", steps: ["authn.requireUser", "content.update:pages"] };
    const twice: PipelineDefinition = {
      name: "updatePage",
      steps: ["authn.requireUser", { atomic: ["content.update:pages"] }, { atomic: ["references.index:pages"] }],
    };
    const why = (groups: number) =>
      `bulkUpdatePage cannot be derived: "updatePage" has ${groups} atomic groups, and with one only it is certain after a restart whether an entry was written; put its writes in one atomic group`;
    expect(refusals([outside], change)).toEqual([why(0)]);
    expect(refusals([twice], change)).toEqual([why(2)]);
  });

  it("is not derived for a delete whose pipeline removes no document of the collection", () => {
    expect(
      refusals(
        [{ ...DELETE, name: "deletePage", steps: ["authn.requireUser", { atomic: ["content.remove:news"] }] }],
        remove,
      ),
    ).toEqual([
      'bulkDeletePage cannot be derived: "deletePage" has no step content.remove:pages in its atomic group; name the pipeline that deletes a document of "pages" as source',
    ]);
  });

  it("is not derived from a pipeline with a step that needs the request, such as a recent sign-in", () => {
    const recent: PipelineDefinition = {
      name: "updatePage",
      steps: ["authn.requireUser", "authn.requireRecentAuth:300", { atomic: ["content.update:pages"] }],
    };
    const describe = reading({
      "authn.requireUser": ["headers"],
      "authn.identifyActor": ["actor"],
      "authn.requireRecentAuth": ["token"],
      "content.update": ["payload"],
    });
    expect(refusals([recent], change, describe)).toEqual([
      'bulkUpdatePage cannot be derived: the step authn.requireRecentAuth:300 of "updatePage" reads token from the request, which the run of an entry does not have; use a source without that step',
    ]);
    expect(refusals([UPDATE], change, describe)).toEqual([]);
  });

  it("is not derived from a pipeline that takes its entry from a route parameter other than id, unless a step before it writes that parameter", () => {
    const describe = (spec: string): StepDescription | undefined => {
      const known: Record<string, Pick<StepDescription, "reads" | "writes">> = {
        "media.removeFolder": { reads: ["params.path"], writes: ["result"] },
        "content.loadTrash": { reads: ["params.entry"], writes: ["body", "params.id"] },
        "content.update": { reads: ["params.id", "params.locale?", "payload"], writes: ["result"] },
        "acme.findEntry": { reads: ["params.id"], writes: ["params.entry"] },
      };
      const found = known[spec.split(":")[0] ?? spec];
      return found === undefined ? undefined : { summary: spec, ...found };
    };
    const folder: PipelineDefinition = {
      name: "deleteMedia",
      steps: ["authn.requireUser", "media.removeFolder", "events.emit:media.deleted"],
    };
    expect(refusals([folder], removeMedium, describe)).toEqual([
      'bulkDeleteMedia cannot be derived: the step media.removeFolder of "deleteMedia" reads the route parameter "path", which no earlier step writes, and the run of an entry has only "id"; use a source that takes its entry from the parameter id',
    ]);
    const fromTrash = (...before: string[]): PipelineDefinition => ({
      name: "updatePage",
      steps: ["authn.requireUser", ...before, "content.loadTrash:pages", { atomic: ["content.update:pages"] }],
    });
    expect(refusals([fromTrash()], change, describe)).toEqual([
      expect.stringContaining('the step content.loadTrash:pages of "updatePage" reads the route parameter "entry"'),
    ]);
    expect(refusals([fromTrash("acme.findEntry")], change, describe)).toEqual([]);
    expect(refusals([RESTORE], restore, describe)).toEqual([]);
    const byId: PipelineDefinition = {
      ...RESTORE,
      steps: RESTORE.steps.map((step) =>
        typeof step === "string" && step.startsWith("content.loadTrash") ? "acme.findEntry" : step,
      ),
    };
    expect(refusals([byId], restore, describe)).toEqual([
      'bulkRestorePage cannot be derived: the step acme.findEntry of "restorePage" reads the route parameter "id", which no earlier step writes, and the run of an entry from the trash has only "entry"; use a source that takes its entry from the parameter entry',
    ]);
  });
});
