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
