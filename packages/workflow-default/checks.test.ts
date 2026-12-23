import { describe, expect, it } from "vitest";
import type { Manifest } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { bootProblems } from "./checks.ts";
import type { ExpandedWorkflow } from "./definitions.ts";

const WORKFLOWS = boundaryCast<Record<string, ExpandedWorkflow>>({ pages: { definition: { transitions: {} } } }, "host");

function manifestWith(description: StepDescription): Manifest {
  return boundaryCast<Manifest>(
    {
      modules: [{ name: "content/custom", provides: ["content@1"] }],
      triggers: { http: [] },
      pipelines: [{ name: "savePage", steps: [{ spec: "content.save:pages", name: "content.save", module: "content/custom", description }] }],
    },
    "host",
  );
}

const STORES = { summary: "Store a page", reads: [], writes: ["result"], input: { type: "object" } } satisfies StepDescription;

describe("workflow/default write detection", () => {
  it("takes a step that declares effect write and stores a document as a write of the collection", () => {
    expect(bootProblems(manifestWith({ ...STORES, effect: "write" }), WORKFLOWS, true)).toEqual([expect.stringContaining('writes "pages" with content.save:pages without workflow.guard:pages before it')]);
  });

  it("takes a step that declares storesDocument false as no write, whatever else its description says", () => {
    expect(bootProblems(manifestWith({ ...STORES, effect: "write", errors: { 409: "stale" }, storesDocument: false }), WORKFLOWS, true)).toEqual([]);
  });

  it("takes a step that declares effect read or none as no write, whatever else its description says", () => {
    expect(bootProblems(manifestWith({ ...STORES, effect: "read" }), WORKFLOWS, true)).toEqual([]);
    expect(bootProblems(manifestWith({ ...STORES, effect: "none", errors: { 409: "taken" } }), WORKFLOWS, true)).toEqual([]);
  });

  it("derives a write from the description of a step that declares no effect", () => {
    expect(bootProblems(manifestWith(STORES), WORKFLOWS, true)).toHaveLength(1);
    expect(bootProblems(manifestWith({ summary: "Refusable write", reads: [], writes: ["result"], errors: { 409: "stale" } }), WORKFLOWS, true)).toHaveLength(1);
    expect(bootProblems(manifestWith({ summary: "Read a page", reads: [], writes: ["result"] }), WORKFLOWS, true)).toEqual([]);
  });

  it("keeps a delete, which declares effect write but stores no document, outside the guard check", () => {
    expect(bootProblems(manifestWith({ effect: "write", summary: "Delete a page", reads: ["params.id"], writes: ["result"], errors: { 400: "missing id" } }), WORKFLOWS, true)).toEqual([]);
  });
});

describe("workflow/default restore from the trash", () => {
  const CREATES = { effect: "write", summary: "Create a page under a given id", reads: ["params.id", "body"], writes: ["result"], input: { type: "object" } } satisfies StepDescription;

  function restoreManifest(steps: readonly string[]): Manifest {
    return boundaryCast<Manifest>(
      {
        modules: [{ name: "content/custom", provides: ["content@1"] }],
        triggers: { http: [] },
        pipelines: [
          {
            name: "restorePageFromTrash",
            steps: steps.map((spec) => ({ spec, name: spec.split(":")[0], module: "content/custom", atomic: 1, description: spec.startsWith("content.createWithId") ? CREATES : { effect: "read", summary: "Read", reads: [], writes: [] } })),
          },
        ],
      },
      "host",
    );
  }

  it("names a restore that writes the page with createWithId and has no guard before it", () => {
    expect(bootProblems(restoreManifest(["content.loadTrash:pages", "content.createWithId:pages", "content.dropTrash:pages"]), WORKFLOWS, true)).toEqual([
      expect.stringContaining('writes "pages" with content.createWithId:pages without workflow.guard:pages before it in the same atomic group'),
    ]);
  });

  it("accepts the same restore once workflow.guard sits before the write in its atomic group", () => {
    expect(bootProblems(restoreManifest(["content.loadTrash:pages", "workflow.guard:pages", "content.createWithId:pages", "content.dropTrash:pages"]), WORKFLOWS, true)).toEqual([]);
  });
});

describe("workflow/default reports of missed schedules", () => {
  function reporting(spec: string, http: boolean): Manifest {
    return boundaryCast<Manifest>(
      {
        modules: [],
        triggers: { http: http ? [{ method: "POST", path: "/cron", pipeline: "report" }] : [] },
        pipelines: [{ name: "report", steps: [{ spec, name: spec.split(":")[0], module: "workflow/default", description: { effect: "read", summary: "Report", reads: [], writes: [] } }] }],
      },
      "host",
    );
  }

  it("names a cron pipeline that raises them without a provider of events@1", () => {
    expect(bootProblems(reporting("workflow.emitMissed", false), WORKFLOWS, false)).toEqual(['workflow/default: pipeline "report" runs workflow.emitMissed, which raises workflow.missed through events@1, and no module provides it']);
    expect(bootProblems(reporting("workflow.emitMissed", false), WORKFLOWS, true)).toEqual([]);
  });

  it("names an HTTP trigger on a pipeline that raises or loads them", () => {
    for (const spec of ["workflow.emitMissed", "workflow.loadMissed:pages"]) {
      expect(bootProblems(reporting(spec, true), WORKFLOWS, true)).toEqual([`workflow/default: pipeline "report" runs ${spec} and has an HTTP trigger; it may run only from a cron or an event`]);
      expect(bootProblems(reporting(spec, false), WORKFLOWS, true)).toEqual([]);
    }
  });
});
