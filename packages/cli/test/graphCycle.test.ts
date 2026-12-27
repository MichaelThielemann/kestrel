import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { PipelineDefinition } from "@michaelthielemann/kestrel";
import { buildGraph } from "../src/inspect/graph.ts";

function pipeline(name: string, emits: string[]): PipelineDefinition {
  return boundaryCast<PipelineDefinition>({ name, steps: emits.map((event) => `events.emit:${event}`) }, "host");
}

const PIPELINES = [
  pipeline("A", ["e1", "e4"]),
  pipeline("B", ["e2"]),
  pipeline("C", ["e3"]),
  pipeline("P", ["ep"]),
  pipeline("Y", ["ey"]),
  pipeline("Z", ["ez"]),
];
const LISTENS: [string, string][] = [
  ["e1", "B"],
  ["e1", "P"],
  ["e2", "C"],
  ["e3", "P"],
  ["ep", "Y"],
  ["ey", "Z"],
  ["e4", "Z"],
  ["ez", "Y"],
];

function cycleEdges(
  pipelines: readonly PipelineDefinition[],
  listens: readonly [string, string][],
  depth: number,
): string[] {
  const result = buildGraph(
    {
      manifest: undefined,
      pipelines,
      triggers: listens.map(([event, target]) => ({ event, pipeline: target })),
      problems: [],
      notChecked: [],
    },
    { kind: "pipeline", name: "A" },
    depth,
  );
  if (!result.ok) throw new Error(result.message);
  return result.graph.events
    .flatMap((e) => e.listeners.filter((l) => l.cycle === true).map((l) => `${e.name}->${l.pipeline}`))
    .sort();
}

describe("explain cycle marks", () => {
  it("marks every edge that closes a cycle, whatever order the listeners are listed in", () => {
    const forward = cycleEdges(PIPELINES, LISTENS, 3);
    const backward = cycleEdges([...PIPELINES].reverse(), [...LISTENS].reverse(), 3);
    expect(forward).toEqual(["ey->Z", "ez->Y"]);
    expect(backward).toEqual(forward);
  });

  it("marks no edge in an acyclic graph", () => {
    expect(cycleEdges(PIPELINES.slice(0, 4), LISTENS.slice(0, 5), 4)).toEqual([]);
  });
});
