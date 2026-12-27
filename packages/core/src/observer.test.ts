import { describe, expect, it } from "vitest";
import { silentLogger } from "./logger.ts";
import { createObserverHub } from "./observer.ts";

describe("createObserverHub", () => {
  it("names the run, the pipeline and the error of an observer that throws, and calls the others", () => {
    const lines: Record<string, unknown>[] = [];
    const hub = createObserverHub({ ...silentLogger, error: (message, data) => void lines.push({ message, ...data }) });
    const seen: string[] = [];
    hub.observe({
      runStart: () => {
        throw new TypeError("no such row");
      },
      stepStart: () => {
        throw new TypeError("no such step");
      },
    });
    hub.observe({ runStart: (event) => void seen.push(event.runId) });
    hub.observer.runStart?.({
      runId: "r1",
      requestId: "req-1",
      pipeline: "savePage",
      trigger: { kind: "http", name: "PATCH /pages/a" },
      at: 1,
    });
    hub.observer.stepStart?.({ runId: "r1", pipeline: "savePage", step: "content.update", at: 2 });
    const stack = expect.stringContaining("TypeError: no such") as unknown;
    expect(seen).toEqual(["r1"]);
    expect(lines).toEqual([
      {
        message: "run observer runStart threw TypeError",
        runId: "r1",
        requestId: "req-1",
        pipeline: "savePage",
        error: "no such row",
        stack,
      },
      {
        message: "run observer stepStart threw TypeError",
        runId: "r1",
        pipeline: "savePage",
        step: "content.update",
        error: "no such step",
        stack,
      },
    ]);
  });
});
