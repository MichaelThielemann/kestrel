import { describe, expect, it } from "vitest";
import { deletePipelineSteps } from "./deleteRefusals.ts";

const step = (spec: string) => ({ spec, name: spec.split(":")[0] ?? spec });
const manifest = (asked: string) => ({
  pipelines: [
    { name: "asks", steps: [step(asked)] },
    { name: "deletePage", steps: [step("references.guard:pages"), step("content.remove:pages")] },
  ],
});

describe("deletePipelineSteps", () => {
  it("tells whether the delete pipeline runs exactly that step spec", () => {
    const runs = deletePipelineSteps(manifest("x.asks:pages?deletedBy=deletePage"), "x", ["x.asks"]);
    expect(runs("deletePage", "references.guard:pages")).toBe(true);
    expect(runs("deletePage", "references.guard:media")).toBe(false);
  });

  it("throws for an asking step that names no pipeline, and ignores other steps", () => {
    expect(() => deletePipelineSteps(manifest("x.asks:pages?deletedBy=gone"), "x", ["x.asks"])).toThrow('x: pipeline "asks": x.asks:pages?deletedBy=gone names the delete pipeline "gone", which does not exist');
    expect(() => deletePipelineSteps(manifest("x.other:pages?deletedBy=gone"), "x", ["x.asks"])).not.toThrow();
    expect(() => deletePipelineSteps(manifest("x.asks:pages"), "x", ["x.asks"])).not.toThrow();
  });
});
