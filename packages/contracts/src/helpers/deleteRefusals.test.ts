import { describe, expect, it } from "vitest";
import { ADDS_TO_TRANSLATION, deletePipelineSteps, missingTranslationAnswers, STARTS_TRANSLATION, unstartedTranslationAnswers } from "./deleteRefusals.ts";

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

const answering = (spec: string, writes: string[] = []) => ({ ...step(spec), module: spec.startsWith("content.") ? "content/test" : "other", description: { writes, errors: {} } });
const starts = answering("x.start:pages?deletedBy=remove", [STARTS_TRANSLATION]);
const adds = answering("y.add:pages?deletedBy=remove", [ADDS_TO_TRANSLATION]);
const wired = (...asks: ReturnType<typeof answering>[]) => ({ modules: [{ name: "content/test", provides: ["content@1"] }], pipelines: [{ name: "asks", steps: asks }, { name: "remove", steps: [answering("content.removeTranslation:pages")] }] });
const refusing = (_deletedBy: string, removed: readonly string[]) => removed;

describe("translation warnings", () => {
  it("report a started answer without the step that adds to it, naming both", () => {
    expect(missingTranslationAnswers(wired(starts), "y.add", refusing, "c", "left out")).toEqual([
      { check: "c", pipeline: "asks", message: 'pipeline "asks" runs x.start:pages?deletedBy=remove without y.add:pages?deletedBy=remove after it; left out' },
    ]);
    expect(missingTranslationAnswers(wired(starts, adds), "y.add", refusing, "c", "")).toEqual([]);
  });

  it("report a step that adds before anything started the answer, once per delete pipeline", () => {
    const other = answering("z.add:pages?deletedBy=remove", [ADDS_TO_TRANSLATION]);
    expect(unstartedTranslationAnswers(wired(adds, other, starts), "x.start", "c")).toHaveLength(1);
    expect(unstartedTranslationAnswers(wired(starts, adds, other), "x.start", "c")).toEqual([]);
  });
});
