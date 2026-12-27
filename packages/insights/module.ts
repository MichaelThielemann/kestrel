import { z } from "zod";
import { INSIGHTS } from "@michaelthielemann/kestrel-contracts/insights2";
import type { Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { ok } from "@michaelthielemann/kestrel/result";
import { createInsights, type InsightsDefault } from "./impl.ts";

export const configSchema = z.object({ recentFailures: z.number().int().min(0).max(500).default(50) }).strict();

const STRINGS: JsonSchema = { type: "array", items: { type: "string" } };
const NULLABLE_NUMBER: JsonSchema = { type: ["number", "null"] };
const JSON_SCHEMA: JsonSchema = { type: "object", additionalProperties: true };
const STEP_DESCRIPTION: JsonSchema = {
  type: "object",
  properties: {
    summary: { type: "string" },
    reads: STRINGS,
    writes: STRINGS,
    input: JSON_SCHEMA,
    output: JSON_SCHEMA,
    extendsOutput: JSON_SCHEMA,
    extendsItems: JSON_SCHEMA,
    terminalOutput: JSON_SCHEMA,
    query: { type: "object", additionalProperties: JSON_SCHEMA },
    errors: { type: "object", additionalProperties: { type: "string" } },
    security: { type: "string", enum: ["required", "optional"] },
    multipart: { type: "boolean" },
    binary: { type: "boolean" },
    atomicSafe: { type: "boolean" },
    anonymous: { type: "string", enum: ["required"] },
    narrows: {
      type: "object",
      properties: {
        shape: { type: "string", enum: ["item", "list", "array", "file"] },
        answers: { type: "object", additionalProperties: STRINGS },
      },
      required: ["shape", "answers"],
    },
  },
  required: ["summary", "reads", "writes"],
};
const VARIABLE: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string" },
    type: { type: "string" },
    required: { type: "boolean" },
    default: {},
    secret: { type: "boolean" },
    set: { type: "boolean" },
    status: {
      type: "string",
      enum: ["set", "default", "missing"],
      description:
        "set: the raw config carries the path; default: it does not and the value comes from the entry's host-supplied defaults or from this node's or an ancestor's default; missing: no value at all",
    },
    source: {
      type: "string",
      description:
        "The name of the host layer that supplied the default; present only when the value comes from the module entry's defaults",
    },
    value: {
      description:
        "The effective value as a JSON snapshot: what the config sets, else the default; null when the variable is missing or redacted",
    },
    redacted: {
      type: "boolean",
      description:
        "The value is withheld: the schema marks the variable secret, its key name looks like a credential, or an ancestor is redacted",
    },
  },
  required: ["path", "type", "required", "secret", "set", "status", "value", "redacted"],
};
const MODULE: JsonSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    use: { type: "string" },
    version: { type: ["string", "null"] },
    provides: STRINGS,
    requires: STRINGS,
    optional: STRINGS,
    config: {
      type: "object",
      properties: { schema: { type: "object" }, variables: { type: "array", items: VARIABLE } },
      required: ["schema", "variables"],
    },
    steps: STRINGS,
    eventHook: { type: "boolean" },
    atomicScope: { type: "boolean" },
    emits: STRINGS,
  },
  required: [
    "name",
    "use",
    "version",
    "provides",
    "requires",
    "optional",
    "config",
    "steps",
    "eventHook",
    "atomicScope",
    "emits",
  ],
};
const PIPELINE_STEP: JsonSchema = {
  type: "object",
  properties: {
    spec: { type: "string" },
    name: { type: "string" },
    module: { type: "string" },
    description: STEP_DESCRIPTION,
    atomic: { type: "number" },
  },
  required: ["spec", "name", "module", "description"],
};
const TRIGGER = (key: string): JsonSchema => ({
  type: "object",
  properties: { [key]: { type: "string" }, pipeline: { type: "string" } },
  required: [key, "pipeline"],
});
const BOOT_WARNING: JsonSchema = {
  type: "object",
  properties: {
    code: { type: "string", description: "The check that produced it; a minor release may add codes" },
    message: { type: "string", description: "What is wrong, why and what follows from it" },
    hint: { type: "string", description: "What to do about it; absent when no fix is certain" },
    stopsDeploy: {
      type: "boolean",
      description:
        "Present and true when the instance may start with the condition but must not be deployed over production data",
    },
    note: {
      type: "boolean",
      description:
        "Present and true when the condition is worth knowing and no fault, because a project settles it only by giving something up",
    },
  },
  required: ["code", "message"],
  additionalProperties: {
    type: "string",
    description: "The context of the condition, e.g. pipeline, step, event, key",
  },
};

export const MANIFEST_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    generatedAt: { type: "number" },
    core: { type: "object", properties: { version: { type: "string" } }, required: ["version"] },
    contracts: STRINGS,
    modules: { type: "array", items: MODULE },
    steps: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          module: { type: "string" },
          factory: { type: "boolean" },
          description: STEP_DESCRIPTION,
        },
        required: ["name", "module", "factory", "description"],
      },
    },
    pipelines: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, steps: { type: "array", items: PIPELINE_STEP } },
        required: ["name", "steps"],
      },
    },
    triggers: {
      type: "object",
      properties: {
        http: {
          type: "array",
          items: {
            type: "object",
            properties: { method: { type: "string" }, path: { type: "string" }, pipeline: { type: "string" } },
            required: ["method", "path", "pipeline"],
          },
        },
        events: { type: "array", items: TRIGGER("event") },
        crons: {
          type: "array",
          items: {
            type: "object",
            properties: {
              expression: { type: "string" },
              pipeline: { type: "string" },
              timezone: {
                type: "string",
                description:
                  "The time zone the expression is read in; absent without `cron.timezone`: read in the time zone of the process",
              },
            },
            required: ["expression", "pipeline"],
          },
        },
      },
      required: ["http", "events", "crons"],
    },
    warnings: { type: "array", items: BOOT_WARNING },
  },
  required: ["generatedAt", "core", "contracts", "modules", "steps", "pipelines", "triggers", "warnings"],
};

const NUMBER: JsonSchema = { type: "number" };
const TIMING = { count: NUMBER, failed: NUMBER, errors: NUMBER, p50Ms: NUMBER, p95Ms: NUMBER, maxMs: NUMBER };
const GROUP: JsonSchema = {
  type: "object",
  description: "One atomic group of a pipeline: how often it ran, how it ended and how long it held the store",
  properties: {
    pipeline: { type: "string" },
    group: { type: "number", description: "The ordinal of the group inside the pipeline, from 1" },
    count: NUMBER,
    rollbacks: { type: "number", description: "Rolled back because a step failed" },
    failed: {
      type: "object",
      description: "Failed by the store, by what it failed at",
      properties: { begin: NUMBER, commit: NUMBER, rollback: NUMBER, timeout: NUMBER },
      required: ["begin", "commit", "rollback", "timeout"],
    },
    holdP50Ms: NUMBER,
    holdP95Ms: NUMBER,
    holdMaxMs: NUMBER,
    waitMaxMs: { type: "number", description: "The longest wait for the store before the group began or gave up" },
  },
  required: ["pipeline", "group", "count", "rollbacks", "failed", "holdP50Ms", "holdP95Ms", "holdMaxMs", "waitMaxMs"],
};
const RECENT_FAILURE: JsonSchema = {
  type: "object",
  properties: {
    at: { type: "number" },
    runId: { type: "string" },
    requestId: { type: "string", description: "The request the run goes back to; absent when there is none" },
    pipeline: { type: "string" },
    trigger: {
      type: "object",
      properties: { kind: { type: "string" }, name: { type: "string" } },
      required: ["kind", "name"],
    },
    status: { type: "number" },
    ms: { type: "number" },
    code: { type: "string" },
    reason: { type: "string", description: "The details.reason of the failure: its cause as a fixed word" },
    step: { type: "string" },
    message: { type: "string", description: "The failure text a client would see, truncated; never a stack" },
  },
  required: ["at", "runId", "pipeline", "trigger", "status", "ms"],
};
export const STATS_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    generatedAt: { type: "number" },
    process: {
      type: "object",
      properties: { pid: { type: "number" }, startedAt: { type: "number" }, uptimeMs: { type: "number" } },
      required: ["pid", "startedAt", "uptimeMs"],
    },
    runs: {
      type: "object",
      properties: {
        active: { type: "number" },
        total: { type: "number" },
        failed: { type: "number" },
        errors: { type: "number" },
      },
      required: ["active", "total", "failed", "errors"],
    },
    pipelines: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, ...TIMING, lastAt: NULLABLE_NUMBER },
        required: ["name", "count", "failed", "errors", "p50Ms", "p95Ms", "maxMs", "lastAt"],
      },
    },
    steps: {
      type: "array",
      items: {
        type: "object",
        properties: { pipeline: { type: "string" }, step: { type: "string" }, ...TIMING },
        required: ["pipeline", "step", "count", "failed", "errors", "p50Ms", "p95Ms", "maxMs"],
      },
    },
    events: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, count: { type: "number" }, lastAt: NULLABLE_NUMBER },
        required: ["name", "count", "lastAt"],
      },
    },
    groups: { type: "array", items: GROUP },
    recentFailures: { type: "array", items: RECENT_FAILURE },
  },
  required: ["generatedAt", "process", "runs", "pipelines", "steps", "events", "groups", "recentFailures"],
};

const described = (description: string): JsonSchema => ({ type: "number", description });
const LOAD_SAMPLE: JsonSchema = {
  type: "object",
  description:
    "What the process used in one stretch of time. In a merged one the shares are the mean, memory and delays the highest, and the counts add up",
  properties: {
    at: described("When it ended, in epoch milliseconds"),
    ms: described(
      "How much time it measured. Where that is less than the time since the end of the one before, the rest could not be measured: in recent before the sample, in sinceStart anywhere in between",
    ),
    rssBytes: described("Resident memory of the process at its end"),
    heapUsedBytes: NUMBER,
    externalBytes: described("Memory held outside the heap, such as buffers"),
    cpuShare: described("CPU time of all threads as a share of one core, so it can be over 1"),
    loopShare: described("Share of the time the event loop was not idle"),
    loopDelayP99Ms: described("How late a timer of 50 ms fired, 99th percentile"),
    loopDelayMaxMs: NUMBER,
    groupShare: described(
      "Share of the time an atomic group held its store, counted where the group ended, so it can be over 1",
    ),
    busyShare: described("Share of the time calls of the modules that report their usage ran, added up"),
    timedOutCalls: described("Calls outside an atomic group that gave up waiting for their turn"),
    abortedGroups: described("Atomic groups that did not begin or were aborted at the time limit"),
  },
  required: [
    "at",
    "ms",
    "rssBytes",
    "heapUsedBytes",
    "externalBytes",
    "cpuShare",
    "loopShare",
    "loopDelayP99Ms",
    "loopDelayMaxMs",
    "groupShare",
    "busyShare",
    "timedOutCalls",
    "abortedGroups",
  ],
};
export const LOAD_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    limitBytes: {
      type: ["number", "null"],
      description: "Memory limit of the process; null when the system sets none",
    },
    peakRssBytes: described("Highest resident memory measured since the start"),
    waits: {
      type: "object",
      description:
        "How long calls waited for their turn since the start, over all modules that report their usage, without the waits of atomic groups",
      properties: { count: NUMBER, over10Ms: NUMBER, timedOut: NUMBER, totalMs: NUMBER, maxMs: NUMBER },
      required: ["count", "over10Ms", "timedOut", "totalMs", "maxMs"],
    },
    groupShareOver50: described(
      "How many samples since the start had a groupShare over 0.5, counted before they were merged",
    ),
    recent: {
      type: "array",
      items: LOAD_SAMPLE,
      description: "The newest samples of about a minute, at most 60, oldest first",
    },
    sinceStart: {
      type: "array",
      items: LOAD_SAMPLE,
      description: "The whole time since the start in at most 360 samples, oldest first",
    },
  },
  required: ["limitBytes", "peakRssBytes", "waits", "groupShareOver50", "recent", "sinceStart"],
};

export default defineModule({
  name: "insights/default",
  provides: [INSIGHTS],
  requires: [],
  configSchema,

  async setup(config, { logger }): Promise<InsightsDefault> {
    return createInsights({ recentFailureSize: config.recentFailures, logger });
  },

  attach: (insights, kestrel) => insights.attach(kestrel),

  steps: (insights) => ({
    readManifest: async (ctx: Context) => ok({ ...ctx, result: { generatedAt: Date.now(), ...insights.manifest() } }),
    readStats: async (ctx: Context) => ok({ ...ctx, result: insights.stats() }),
    readLoad: async (ctx: Context) => ok({ ...ctx, result: insights.load() }),
  }),

  describe: () => ({
    readManifest: {
      effect: "read",
      summary:
        "The static manifest of this instance: modules, contracts, config schemas, steps, pipelines, triggers and boot warnings",
      reads: [],
      writes: ["result"],
      output: MANIFEST_SCHEMA,
    },
    readStats: {
      effect: "read",
      summary:
        "Live counters of this process: runs, pipelines, steps, atomic groups, events, and the most recent failed runs",
      reads: [],
      writes: ["result"],
      output: STATS_SCHEMA,
    },
    readLoad: {
      effect: "read",
      summary:
        "What this process uses: its memory, CPU and event loop per minute and since the start, and how long calls waited for a store",
      reads: [],
      writes: ["result"],
      output: LOAD_SCHEMA,
    },
  }),
});
