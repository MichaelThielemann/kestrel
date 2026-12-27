import { describe, expect, it } from "vitest";
import {
  compareWithBooted,
  manifestPipelines,
  mapSteps,
  moduleOfSteps,
  requestBoundSteps,
  stepNameOf,
  stepTargetOf,
  type BootedServer,
  type StepList,
} from "./jobs.pipelines.ts";

const manifest = (pipelines: readonly StepList[], triggers: Partial<BootedServer["triggers"]> = {}): BootedServer => ({
  pipelines: pipelines.map(({ name, steps }) => ({
    name,
    steps: steps.flatMap((entry, atomic) =>
      typeof entry === "string" ? [{ spec: entry }] : entry.atomic.map((spec) => ({ spec, atomic })),
    ),
  })),
  triggers: { http: [], events: [], crons: [], ...triggers },
});

const SAVE: StepList = {
  name: "savePage",
  steps: [
    "authn.requireUser",
    { atomic: ["content.update:pages?expectedUpdatedAt=required", "site.indexPath:pages"] },
    { atomic: ["links.extract:pages"] },
    "events.emit:page.updated",
  ],
};

describe("pipelines derived from booted ones", () => {
  it("read a step spec by its name and target", () => {
    expect(stepNameOf("content.update:pages?expectedUpdatedAt=required")).toBe("content.update");
    expect(stepTargetOf("content.update:pages?expectedUpdatedAt=required")).toBe("pages");
    expect(stepNameOf("events.relay")).toBe("events.relay");
    expect(stepTargetOf("events.relay")).toBeUndefined();
  });

  it("replace steps in their place and drop an atomic group left without any", () => {
    expect(
      mapSteps(SAVE.steps, (spec) =>
        spec.startsWith("links.") ? [] : spec.startsWith("content.") ? [spec, "acme.note"] : [spec],
      ),
    ).toEqual([
      "authn.requireUser",
      { atomic: ["content.update:pages?expectedUpdatedAt=required", "acme.note", "site.indexPath:pages"] },
      "events.emit:page.updated",
    ]);
  });

  it("name the steps that need a request, with what they read of it", () => {
    const reads: Record<string, string[]> = {
      "authn.requireUser": ["token"],
      "events.emit:page.updated": ["params.id", "headers.user-agent?"],
    };
    expect(requestBoundSteps(SAVE.steps, (spec) => ({ summary: "", reads: reads[spec] ?? [], writes: [] }))).toEqual([
      { step: "authn.requireUser", path: "token" },
      { step: "events.emit:page.updated", path: "headers.user-agent?" },
    ]);
  });

  it("find the module that registers a step", () => {
    const moduleOf = moduleOfSteps([{ name: "acme/one", steps: ["one.run"] }]);
    expect([moduleOf("one.run"), moduleOf("two.run")]).toEqual(["acme/one", undefined]);
  });

  it("come back from a manifest with their atomic groups", () => {
    expect(manifestPipelines(manifest([SAVE]))).toEqual([{ name: SAVE.name, steps: [...SAVE.steps] }]);
  });

  it("are compared with what the server booted, and every difference is named", () => {
    const names = { source: "save pipeline", derive: "deriveAcmePipelines" };
    const derived = {
      pipelines: [
        { name: "bulkSave", steps: ["acme.load", ...SAVE.steps] },
        { name: "bulkGone", steps: ["acme.load"] },
      ],
      triggers: [{ event: "acme.bulkSave", pipeline: "bulkSave" }],
    };
    const booted = manifest([SAVE, { name: "bulkSave", steps: ["acme.load", "events.emit:page.updated"] }], {
      http: [{ method: "POST", path: "/save", pipeline: "bulkSave" }],
      crons: [{ expression: "* * * * *", pipeline: "bulkSave" }],
    });
    expect(compareWithBooted(booted, derived, names)).toEqual([
      {
        pipeline: "bulkSave",
        message: `differs from its save pipeline: booted ["acme.load","events.emit:page.updated"], derived ${JSON.stringify(["acme.load", ...SAVE.steps])}`,
      },
      { pipeline: "bulkGone", message: "is not booted; derive it from the save pipeline with deriveAcmePipelines" },
      { pipeline: "bulkSave", message: "has no event trigger for acme.bulkSave" },
      { pipeline: "bulkSave", message: "must not have an HTTP trigger (POST /save)" },
      { pipeline: "bulkSave", message: "must not have a cron trigger (* * * * *)" },
    ]);
    expect(
      compareWithBooted(manifest([SAVE, ...derived.pipelines], { events: derived.triggers }), derived, names),
    ).toEqual([]);
  });
});
