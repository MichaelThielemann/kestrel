import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ExplainGraph } from "../src/inspect/graph.ts";
import { copyProject, FIXTURES, removeDir, runCli } from "./harness.ts";

const FIXTURE = join(FIXTURES, "explain-queue");
const CONSENT = ["--run-setup", "./modules/things.ts"];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function explainJson(root: string, args: readonly string[]): Promise<ExplainGraph> {
  const result = await runCli(["explain", ...args, "--json", "--root", root, ...CONSENT]);
  expect(result.code).toBe(0);
  return boundaryCast<ExplainGraph>(JSON.parse(result.stdout), "json");
}

function withConfig(label: string, replace: (source: string) => string): string {
  const dir = copyProject(FIXTURE, label);
  dirs.push(dir);
  const file = join(dir, "kestrel.config.ts");
  writeFileSync(file, replace(readFileSync(file, "utf8")));
  return dir;
}

describe("kestrel explain", { timeout: 60_000 }, () => {
  it("shows the atomic group, the emitted event, the relay and each listener's queue delivery, marking the back edge as a cycle", async () => {
    const graph = await explainJson(FIXTURE, ["makeThing"]);
    expect(graph.root).toEqual({ kind: "pipeline", name: "makeThing" });
    expect(graph.delivery).toEqual({ provider: "events/queue", mode: "queue" });
    const make = graph.pipelines.find((p) => p.name === "makeThing");
    expect(make?.triggers.http).toEqual([{ method: "POST", path: "/things" }]);
    expect(make?.steps.map((s) => [s.index, s.spec, s.atomic ?? null, s.emits ?? null, s.relay ?? null])).toEqual([
      [1, "things.create", 1, null, null],
      [2, "events.emit:thing.done", 1, "thing.done", null],
      [3, "events.relay", null, null, true],
    ]);
    expect(make?.steps[0]).toMatchObject({
      module: "things/local",
      reads: ["payload"],
      writes: ["result"],
      summary: "creates a thing",
    });
    const event = graph.events.find((e) => e.name === "thing.done");
    expect(event?.listeners).toEqual([
      { pipeline: "onA", delivery: { mode: "queue", lane: "main", relayed: true } },
      { pipeline: "onB", delivery: { mode: "queue", lane: "slow", relayed: false }, cycle: true },
    ]);
    expect(graph.pipelines.map((p) => p.name)).toEqual(["makeThing", "onA", "onB"]);

    const text = await runCli(["explain", "makeThing", "--root", FIXTURE, ...CONSENT]);
    expect(text.stdout).toContain("[atomic 1] things.create");
    expect(text.stdout).toContain("relays in the request: onA");
    expect(text.stdout).toContain("→ onB                  queue · lane slow · cycle");
    const chart = await runCli(["explain", "makeThing", "--mermaid", "--root", FIXTURE, ...CONSENT]);
    expect(chart.stdout.startsWith("flowchart LR")).toBe(true);
  });

  it("names the zone beside a cron trigger when the config sets one", async () => {
    const dir = withConfig("explain-zone", (source) =>
      source.replace(
        "triggers: [",
        'cron: { timezone: "Europe/Berlin" },\n  triggers: [{ cron: "0 3 * * *", pipeline: "makeThing" }, ',
      ),
    );
    const result = await runCli(["explain", "makeThing", "--root", dir, ...CONSENT]);
    expect(result.stdout).toContain("cron 0 3 * * * (Europe/Berlin)");
  });

  it("reads the queue's lanes and relayed pipelines from the effective config, defaults included", async () => {
    const dir = withConfig("explain-defaults", (source) =>
      source.replace('config: { lanes: { slow: ["onB"] }, relayPipelines: ["onA"] }', "config: {}"),
    );
    const graph = await explainJson(dir, ["makeThing"]);
    expect(graph.events.find((e) => e.name === "thing.done")?.listeners.map((l) => l.delivery)).toEqual([
      { mode: "queue", lane: "main", relayed: true },
      { mode: "queue", lane: "main", relayed: true },
    ]);
  });

  it("does not report a listener in another lane as relayed when relayPipelines is the default", async () => {
    const dir = withConfig("explain-lane-default", (source) =>
      source.replace(
        'config: { lanes: { slow: ["onB"] }, relayPipelines: ["onA"] }',
        'config: { lanes: { slow: ["onB"] } }',
      ),
    );
    const graph = await explainJson(dir, ["makeThing"]);
    expect(graph.events.find((e) => e.name === "thing.done")?.listeners.map((l) => l.delivery)).toEqual([
      { mode: "queue", lane: "main", relayed: true },
      { mode: "queue", lane: "slow", relayed: false },
    ]);
    const text = await runCli(["explain", "makeThing", "--root", dir, ...CONSENT]);
    expect(text.stdout).toContain("relays in the request: onA\n");
    expect(text.stdout).not.toContain("relays in the request: onA, onB");
  });

  it("does not report a delayed listener as relayed when relayPipelines is the default", async () => {
    const dir = withConfig("explain-delay-default", (source) =>
      source.replace(
        'config: { lanes: { slow: ["onB"] }, relayPipelines: ["onA"] }',
        "config: { delayMs: { onA: 1000 } }",
      ),
    );
    const graph = await explainJson(dir, ["makeThing"]);
    expect(graph.events.find((e) => e.name === "thing.done")?.listeners.map((l) => l.delivery)).toEqual([
      { mode: "queue", lane: "main", relayed: false },
      { mode: "queue", lane: "main", relayed: true },
    ]);
    const text = await runCli(["explain", "makeThing", "--root", dir, ...CONSENT]);
    expect(text.stdout).toContain("relays in the request: onB");
    expect(text.stdout).not.toContain("relays in the request: onA");
  });

  it("treats a delay of 0 as relayed", async () => {
    const dir = withConfig("explain-delay-zero", (source) =>
      source.replace(
        'config: { lanes: { slow: ["onB"] }, relayPipelines: ["onA"] }',
        "config: { delayMs: { onA: 0 } }",
      ),
    );
    const graph = await explainJson(dir, ["makeThing"]);
    expect(graph.events.find((e) => e.name === "thing.done")?.listeners[0]?.delivery).toEqual({
      mode: "queue",
      lane: "main",
      relayed: true,
    });
  });

  it("names a lane whose name reads like a credential and does not report its pipeline as relayed", async () => {
    const dir = withConfig("explain-lane-auth", (source) =>
      source.replace(
        'config: { lanes: { slow: ["onB"] }, relayPipelines: ["onA"] }',
        'config: { lanes: { auth: ["onB"] } }',
      ),
    );
    const graph = await explainJson(dir, ["makeThing"]);
    expect(graph.events.find((e) => e.name === "thing.done")?.listeners.map((l) => l.delivery)).toEqual([
      { mode: "queue", lane: "main", relayed: true },
      { mode: "queue", lane: "auth", relayed: false },
    ]);
    const text = await runCli(["explain", "makeThing", "--root", dir, ...CONSENT]);
    expect(text.stdout).toContain("queue · lane auth");
    expect(text.stdout).not.toContain("lane unknown");
    expect(text.stdout).not.toContain("relays in the request: onB");
  });

  it("reads every lane when credential-like and plain lane names sit side by side", async () => {
    const dir = withConfig("explain-lane-mixed", (source) =>
      source.replace(
        'config: { lanes: { slow: ["onB"] }, relayPipelines: ["onA"] }',
        'config: { lanes: { auth: ["onB"], slow: ["onA"] } }',
      ),
    );
    const graph = await explainJson(dir, ["makeThing"]);
    expect(graph.events.find((e) => e.name === "thing.done")?.listeners.map((l) => l.delivery)).toEqual([
      { mode: "queue", lane: "slow", relayed: false },
      { mode: "queue", lane: "auth", relayed: false },
    ]);
  });

  it("reports neither lane nor relayed when the manifest redacts a lanes record that is not marked as holding names", async () => {
    const dir = withConfig("explain-lane-redacted", (source) =>
      source.replace(
        '{ use: "@michaelthielemann/kestrel-events-queue", config: { lanes: { slow: ["onB"] }, relayPipelines: ["onA"] } }',
        '{ use: "./modules/queue.ts", config: { lanes: { auth: ["onB"] } } }',
      ),
    );
    writeFileSync(
      join(dir, "modules", "queue.ts"),
      [
        'import { z } from "zod";',
        'import { defineModule } from "@michaelthielemann/kestrel/defineModule";',
        "export default defineModule({",
        '  name: "events/queue",',
        "  provides: [],",
        "  requires: [],",
        "  configSchema: z.object({ lanes: z.record(z.string(), z.array(z.string())).default({}) }).strict(),",
        "  async setup() {",
        "    return {};",
        "  },",
        "  triggers: { event: () => () => {} },",
        "});",
        "",
      ].join("\n"),
    );
    const args = ["explain", "makeThing", "--root", dir, ...CONSENT, "--run-setup", "./modules/queue.ts"];
    const json = await runCli([...args, "--json"]);
    expect(json.code).toBe(0);
    const graph = boundaryCast<ExplainGraph>(JSON.parse(json.stdout), "json");
    expect(graph.events.find((e) => e.name === "thing.done")?.listeners.map((l) => l.delivery)).toEqual([
      { mode: "queue" },
      { mode: "queue" },
    ]);
    const text = await runCli(args);
    expect(text.stdout).toContain("queue · lane unknown · relay unknown");
  });

  describe("depth limit", () => {
    const DIAMOND = join(FIXTURES, "explain-diamond");

    it("keeps a pipeline within the limit that was first reached over a longer path", async () => {
      const graph = await explainJson(DIAMOND, ["origin", "--depth", "2"]);
      expect(graph.pipelines.map((p) => p.name)).toEqual(["origin", "left", "right", "tail"]);
      const text = await runCli(["explain", "origin", "--depth", "2", "--root", DIAMOND, ...CONSENT]);
      expect(graph.pipelines.find((p) => p.name === "tail")?.steps.map((step) => step.spec)).toEqual([
        "things.note",
        "events.emit:fan.out",
      ]);
      expect(text.stdout).toMatch(/\n {6,}tail {2}.*\n {6,}1 {2}things\.note/);
    });

    it("terminates on a cycle that is reached again over a shorter path", async () => {
      const graph = await explainJson(DIAMOND, ["origin", "--depth", "6"]);
      expect(graph.pipelines.map((p) => p.name)).toEqual(["origin", "left", "right", "tail"]);
      expect(
        graph.events.find((e) => e.name === "fan.out")?.listeners.map((l) => [l.pipeline, l.cycle ?? false]),
      ).toEqual([
        ["left", true],
        ["right", true],
      ]);
      const chart = await runCli(["explain", "origin", "--depth", "6", "--mermaid", "--root", DIAMOND, ...CONSENT]);
      expect(chart.stdout.split("\n").filter((line) => line.startsWith("  subgraph "))).toHaveLength(4);
    });
  });

  it("lists the senders and listeners of an event", async () => {
    const graph = await explainJson(FIXTURE, ["--event", "thing.done"]);
    expect(graph.root).toEqual({ kind: "event", name: "thing.done" });
    const event = graph.events.find((e) => e.name === "thing.done");
    expect(event?.emittedBy).toEqual([
      { pipeline: "makeThing", step: 2 },
      { pipeline: "onB", step: 2 },
    ]);
    expect(event?.listeners.map((l) => l.pipeline)).toEqual(["onA", "onB"]);
  });

  it("lists a module as the sender of an event it computes from its config, and prints it under the pipelines using its steps", async () => {
    const root = withConfig("computed-emits", (source) =>
      source
        .replace(
          `{ use: "./modules/things.ts", config: {} }`,
          `{ use: "./modules/things.ts", config: { kinds: ["big"] } }`,
        )
        .replace(`triggers: [`, `triggers: [\n    { event: "thing.big.ready", pipeline: "onA" },`),
    );
    const graph = await explainJson(root, ["--event", "thing.big.ready"]);
    const event = graph.events.find((e) => e.name === "thing.big.ready");
    expect(event?.emittedBy).toEqual([{ module: "things/local" }]);
    expect(event?.listeners.map((l) => l.pipeline)).toEqual(["onA"]);
    const text = await runCli(["explain", "makeThing", "--root", root, ...CONSENT]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("may emit (things/local): thing.big.ready");
  });

  it("exits 2 for an unknown pipeline and names close matches", async () => {
    const result = await runCli(["explain", "makeThin", "--root", FIXTURE, ...CONSENT]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unknown pipeline "makeThin"; did you mean "makeThing"?');
  });

  it("reports direct delivery with events-direct", async () => {
    const dir = withConfig("explain-direct", (source) =>
      source.replace(
        '{ use: "@michaelthielemann/kestrel-events-queue", config: { lanes: { slow: ["onB"] }, relayPipelines: ["onA"] } }',
        '{ use: "@michaelthielemann/kestrel-events-direct", config: {} }',
      ),
    );
    writeFileSync(
      join(dir, "package.json"),
      readFileSync(join(dir, "package.json"), "utf8").replace("kestrel-events-queue", "kestrel-events-direct"),
    );
    const graph = await explainJson(dir, ["makeThing"]);
    expect(graph.delivery).toEqual({ provider: "events/direct", mode: "direct" });
    expect(graph.events[0]?.listeners[0]?.delivery).toEqual({ mode: "direct" });
  });

  it("still explains a pipeline whose module was not set up, from its raw steps", async () => {
    const result = await runCli(["explain", "makeThing", "--json", "--root", FIXTURE]);
    expect(result.code).toBe(0);
    const graph = boundaryCast<ExplainGraph>(JSON.parse(result.stdout), "json");
    expect(graph.pipelines[0]).toMatchObject({ name: "makeThing", checked: false });
    expect(graph.pipelines[0]?.steps.map((s) => s.spec)).toEqual([
      "things.create",
      "events.emit:thing.done",
      "events.relay",
    ]);
    expect(result.stderr).toContain("unchecked");
  });
});
