import type { Manifest, PipelineManifest } from "../packages/core/src/index.ts";
import type { ShippedSteps } from "./shippedSteps.ts";

type ManifestStep = PipelineManifest["steps"][number];

/** How the pipeline of a {@link shippedManifest} is started. */
export type StartedBy = "http" | "events" | "crons" | "none";

function manifestStep({ steps }: ShippedSteps, spec: string): ManifestStep {
  const [name = spec] = spec.split(/[:?]/, 1);
  const step = steps.find((shipped) => shipped.name === name);
  if (step === undefined) throw new Error(`no module ships the step "${name}"`);
  return {
    spec,
    name,
    module: step.owner,
    description: typeof step.describe === "function" ? step.describe(spec.slice(name.length + 1)) : step.describe,
  };
}

/** The part of a manifest the checks of the booted pipelines read, for `pipelines` of shipped steps, of which `start` starts the first. */
export function shippedManifest(
  shipped: ShippedSteps,
  pipelines: Readonly<Record<string, readonly string[]>>,
  start: StartedBy = "http",
): Pick<Manifest, "pipelines" | "triggers" | "modules"> {
  const [first = ""] = Object.keys(pipelines);
  return {
    modules: shipped.modules.map(({ name, provides = [] }) => ({
      name,
      use: name,
      version: null,
      provides: provides.map((contract) => contract.name),
      requires: [],
      optional: [],
      emits: [],
      eventHook: false,
      steps: [],
      atomicScope: false,
      config: { schema: {}, variables: [] },
    })),
    pipelines: Object.entries(pipelines).map(([name, specs]) => ({
      name,
      steps: specs.map((spec) => manifestStep(shipped, spec)),
    })),
    triggers: {
      http: start === "http" ? [{ method: "POST", path: "/pages", pipeline: first }] : [],
      events: start === "events" ? [{ event: "x", pipeline: first }] : [],
      crons: start === "crons" ? [{ expression: "* * * * *", pipeline: first }] : [],
    },
  };
}
